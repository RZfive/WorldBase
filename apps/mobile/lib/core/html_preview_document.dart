/// Sandboxed, self-contained document builder for inline interactive HTML
/// demos in mobile chat messages. Mirrors the desktop builder: restrictive CSP,
/// no network access, and a small JavaScript channel bridge for height updates.
library;

const htmlPreviewCsp =
    "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; "
    "img-src data: blob:; font-src data:; media-src data: blob:; "
    "connect-src 'none'; frame-src 'none'; object-src 'none'; "
    "form-action 'none'; base-uri 'none'";

const _lightFallbacks = <String, String>{
  '--wb-bg': '#ffffff',
  '--wb-surface': '#f3f5fa',
  '--wb-text': '#202735',
  '--wb-text-strong': '#0f1220',
  '--wb-muted': '#4f5c70',
  '--wb-border': 'rgba(29, 33, 51, 0.12)',
  '--wb-accent': '#5262b3',
  '--wb-accent-strong': '#3242c4',
  '--wb-accent-soft': 'rgba(82, 98, 179, 0.12)',
  '--wb-danger': '#c23a3a',
  '--wb-success': '#177e4e',
};

const _darkFallbacks = <String, String>{
  '--wb-bg': '#151d29',
  '--wb-surface': '#1e2938',
  '--wb-text': '#eef2f8',
  '--wb-text-strong': '#f8fafc',
  '--wb-muted': '#a7b4c6',
  '--wb-border': 'rgba(148, 163, 184, 0.18)',
  '--wb-accent': '#7d89ff',
  '--wb-accent-strong': '#a1adeb',
  '--wb-accent-soft': 'rgba(125, 137, 255, 0.16)',
  '--wb-danger': '#f87171',
  '--wb-success': '#22c55e',
};

String? _sanitizeCssValue(String? value) {
  final trimmed = (value ?? '').trim();
  if (trimmed.isEmpty) return null;
  if (RegExp(r'[\r\n;{}<>]').hasMatch(trimmed)) return null;
  if (RegExp(r'\b(?:var|url|expression)\s*\(', caseSensitive: false)
      .hasMatch(trimmed)) {
    return null;
  }
  return trimmed;
}

final _themeVariableName = RegExp(r'^--wb-[a-z-]+$');

Map<String, String> resolveHtmlPreviewVariables(
  bool darkMode,
  Map<String, String> provided,
) {
  final resolved = Map<String, String>.from(
    darkMode ? _darkFallbacks : _lightFallbacks,
  );
  for (final entry in provided.entries) {
    if (!_themeVariableName.hasMatch(entry.key)) continue;
    final safe = _sanitizeCssValue(entry.value);
    if (safe != null) resolved[entry.key] = safe;
  }
  return resolved;
}

const _baseStyle = r'''
*, *::before, *::after { box-sizing: border-box; }
html { background: transparent; }
body {
  margin: 0;
  padding: 0;
  display: flow-root;
  background: transparent;
  color: var(--wb-text, #202735);
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
  font-size: 14px;
  line-height: 1.55;
  -webkit-font-smoothing: antialiased;
}
button, input, select, textarea { font: inherit; color: inherit; }
''';

const htmlPreviewBridgeScript = r'''(function () {
  var root = document.documentElement;
  var lastHeight = 0;
  var frame = 0;
  function post(message) {
    try {
      if (window.HtmlPreviewBridge) {
        window.HtmlPreviewBridge.postMessage(JSON.stringify(message));
      }
    } catch (error) {}
  }
  function measure() {
    var body = document.body;
    if (!body || !body.isConnected) return;
    var rect = body.getBoundingClientRect();
    var style = window.getComputedStyle(body);
    var height = Math.ceil(rect.height + (parseFloat(style.marginTop) || 0) + (parseFloat(style.marginBottom) || 0));
    if (!(height > 0)) return;
    if (Math.abs(height - lastHeight) < 1) return;
    lastHeight = height;
    post({ event: 'resize', height: height });
  }
  function schedule() {
    if (frame) return;
    frame = window.requestAnimationFrame(function () {
      frame = 0;
      measure();
    });
  }
  document.addEventListener('click', function (event) {
    var target = event.target instanceof Element ? event.target.closest('a[href]') : null;
    if (!target) return;
    var href = target.getAttribute('href') || '';
    if (href.charAt(0) === '#') return;
    event.preventDefault();
  }, true);
  document.addEventListener('submit', function (event) {
    event.preventDefault();
  }, true);
  function settle() {
    schedule();
    setTimeout(schedule, 120);
    setTimeout(schedule, 450);
  }
  function observe() {
    schedule();
    if (typeof ResizeObserver === 'function') {
      var observer = new ResizeObserver(schedule);
      observer.observe(document.documentElement);
      if (document.body) observer.observe(document.body);
    }
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(schedule);
  }
  if (document.readyState === 'complete') {
    observe();
    settle();
  } else {
    document.addEventListener('DOMContentLoaded', function () {
      observe();
      schedule();
    }, { once: true });
    window.addEventListener('load', settle, { once: true });
  }
  schedule();
  post({ event: 'ready' });
})();''';

String _createHeadInjection(bool darkMode, Map<String, String> variables) {
  final theme = darkMode ? 'dark' : 'light';
  final declarations = variables.entries
      .map((entry) => '${entry.key}: ${entry.value};')
      .join(' ');
  final themeScript =
      'document.documentElement.dataset.theme="$theme";'
      'document.documentElement.style.colorScheme="$theme";';
  return '<meta charset="utf-8">'
      '<meta name="viewport" content="width=device-width, initial-scale=1">'
      '<meta http-equiv="Content-Security-Policy" content="$htmlPreviewCsp">'
      '<meta name="color-scheme" content="$theme">'
      '<style id="worldbase-html-preview-style">'
      ':root { color-scheme: $theme; $declarations }$_baseStyle</style>'
      '<script>$themeScript</script>';
}

String _insertBeforeDocumentEnd(String document, String tail) {
  final lower = document.toLowerCase();
  final bodyEnd = lower.lastIndexOf('</body>');
  if (bodyEnd >= 0) {
    return document.substring(0, bodyEnd) + tail + document.substring(bodyEnd);
  }
  final htmlEnd = lower.lastIndexOf('</html>');
  if (htmlEnd >= 0) {
    return document.substring(0, htmlEnd) + tail + document.substring(htmlEnd);
  }
  return document + tail;
}

String buildHtmlPreviewDocument(
  String code, {
  bool darkMode = false,
  Map<String, String> variables = const {},
}) {
  final theme = darkMode ? 'dark' : 'light';
  final resolved = resolveHtmlPreviewVariables(darkMode, variables);
  final head = _createHeadInjection(darkMode, resolved);
  final tail = '<script>$htmlPreviewBridgeScript</script>';
  final source = code;
  final leading = source.replaceFirst(
    RegExp(r'^\s*(?:<!--[\s\S]*?-->\s*)*'),
    '',
  );
  final isDocument = RegExp(
    r'^(?:<!doctype\s+html|<html[\s>]|<head[\s>]|<body[\s>])',
    caseSensitive: false,
  ).hasMatch(leading);

  if (!isDocument) {
    return '<!doctype html><html lang="zh-CN" data-theme="$theme">'
        '<head>$head</head><body>$source$tail</body></html>';
  }

  final headOpen = RegExp(r'<head(?:\s[^>]*)?>', caseSensitive: false)
      .firstMatch(source);
  String document;
  if (headOpen != null) {
    final end = headOpen.end;
    document = '${source.substring(0, end)}$head${source.substring(end)}';
  } else {
    final htmlOpen = RegExp(r'<html(?:\s[^>]*)?>', caseSensitive: false)
        .firstMatch(source);
    if (htmlOpen != null) {
      final end = htmlOpen.end;
      document =
          '${source.substring(0, end)}<head>$head</head>${source.substring(end)}';
    } else {
      final doctype = RegExp(r'<!doctype[^>]*>', caseSensitive: false)
          .firstMatch(source);
      if (doctype != null) {
        final end = doctype.end;
        document =
            '${source.substring(0, end)}<head>$head</head>${source.substring(end)}';
      } else {
        document = '<head>$head</head>$source';
      }
    }
  }
  return _insertBeforeDocumentEnd(document, tail);
}
