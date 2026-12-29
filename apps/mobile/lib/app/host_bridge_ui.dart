import 'dart:async';
import 'dart:convert';

import 'package:flutter/cupertino.dart';

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:webview_flutter/webview_flutter.dart';

import '../core/conversation_activity.dart';
import '../core/glass.dart';
import '../core/harness_client.dart';
import '../core/ios_ui.dart';
import '../core/markdown_renderer.dart';
import '../core/workbench.dart';

/// 活跃 WebView 控制器持有者：供页面自动化反向请求使用。
class WebviewControllerHolder {
  WebviewControllerHolder._();

  static final WebviewControllerHolder instance = WebviewControllerHolder._();

  WebViewController? controller;
  String title = '';
  String url = '';
}

const _pageActionTypes = {
  'click',
  'input',
  'fill',
  'select',
  'batch_input',
  'extract',
  'evaluate',
  'hover',
  'focus',
  'press_key',
  'scroll',
  'wait',
};

/// Normalizes both the native mobile action envelope and Electron's canonical
/// single-action fields. Kept public so the host contract can be unit-tested.
List<Map<String, dynamic>> normalizePageAutomationActions(
  Map<String, dynamic> payload,
) {
  final envelopeAction = payload['action'] as String? ?? 'read';
  final rawActions = envelopeAction == 'interact'
      ? (payload['actions'] as List? ?? const [])
      : _pageActionTypes.contains(envelopeAction)
      ? [
          <String, dynamic>{...payload, 'type': envelopeAction},
        ]
      : const <dynamic>[];
  return rawActions.whereType<Map>().map((raw) {
    final action = raw.cast<String, dynamic>();
    final type = (action['type'] ?? action['action']) as String? ?? '';
    return switch (type) {
      'fill' || 'input' => <String, dynamic>{
        ...action,
        'type': 'input',
        'text': action['text'] ?? action['value'] ?? '',
        'append': action['append'] == true,
      },
      'scroll' => <String, dynamic>{
        ...action,
        'type': type,
        'top': action['top'] ?? action['dy'] ?? 0,
        'left': action['left'] ?? action['dx'] ?? 0,
      },
      'evaluate' => <String, dynamic>{
        ...action,
        'type': type,
        'script': action['script'] ?? action['js'] ?? '',
      },
      'extract' => <String, dynamic>{
        ...action,
        'type': type,
        'maxChars': action['maxChars'] ?? action['max_chars'] ?? 60000,
      },
      'wait' => <String, dynamic>{
        ...action,
        'type': type,
        'timeoutMs': action['timeoutMs'] ?? action['timeout_ms'] ?? 0,
      },
      'batch_input' => <String, dynamic>{
        ...action,
        'type': type,
        'fields': (action['fields'] as List? ?? const [])
            .whereType<Map>()
            .map(
              (field) => <String, dynamic>{
                ...field.cast<String, dynamic>(),
                'text': field['text'] ?? field['value'] ?? '',
                'append': field['append'] == true,
              },
            )
            .toList(),
      },
      _ => <String, dynamic>{...action, 'type': type},
    };
  }).toList();
}

/// Pin a batch to the visible HTTP(S) document. A navigation, a tab switch
/// or losing the page must invalidate the remainder of the batch.
String? pageAutomationOrigin(String? url) {
  final uri = Uri.tryParse(url ?? '');
  if (uri == null ||
      !{'http', 'https'}.contains(uri.scheme) ||
      uri.host.isEmpty ||
      uri.userInfo.isNotEmpty)
    return null;
  return uri.origin;
}

// Arbitrary page scripts run with the user's cookies. Expose common read
// expressions through a closed list instead of evaluating supplied code.
String? pageReadExpression(Object? input) {
  if (input is! String) return null;
  final expr = input.trim().replaceFirst(RegExp(r';$'), '').trim();
  const allowed = {
    'document.title',
    'location.origin',
    'location.pathname',
    'document.body.innerText',
    'document.readyState',
    'window.scrollY',
    'window.scrollX',
    'document.links.length',
    'document.forms.length',
  };
  return allowed.contains(expr) ? expr : null;
}

const _protectedField = r"""
  const protectedField = el => !!el && (
    el.matches('input[type="password"],input[type="hidden"],input[type="file"],[hidden]') ||
    !!el.closest('[hidden],[aria-hidden="true"]') ||
    /password|passcode|secret|token|one.time.code|otp|cc.number|cc.csc|credit.card|api.key/i.test(
      [el.name, el.id, el.autocomplete, el.getAttribute('aria-label')].join(' ')));
""";

/// Executes the same page automation contract used by Electron.
Future<dynamic> runPageAutomation(Map<String, dynamic> payload) async {
  final controller = WebviewControllerHolder.instance.controller;
  if (controller == null) {
    return {'ok': false, 'error': '请先从「工具库 → 网页快捷方式」打开要操作的网页'};
  }
  final origin = pageAutomationOrigin(await controller.currentUrl());
  const changedPage = {'ok': false, 'error': '网页来源无效或已更换，请重新选择并授权当前网页'};
  if (origin == null) return changedPage;
  Future<bool> currentPage() async =>
      pageAutomationOrigin(await controller.currentUrl()) == origin &&
      identical(controller, WebviewControllerHolder.instance.controller);
  if (!await currentPage()) return changedPage;
  final envelopeAction = payload['action'] as String? ?? 'read';
  if (envelopeAction == 'read') {
    final requested =
        (payload['maxChars'] ?? payload['max_chars']) as num? ?? 12000;
    final page = await _capturePageSnapshot(
      controller,
      origin,
      maxChars: requested.toInt().clamp(400, 60000),
    );
    if (!await currentPage()) return changedPage;
    return {'ok': true, 'page': page};
  }

  final actions = normalizePageAutomationActions(payload);
  if (actions.isEmpty) {
    return {'ok': false, 'error': 'unknown action: $envelopeAction'};
  }
  final results = <Map<String, dynamic>>[];
  for (final action in actions) {
    if (!await currentPage()) return changedPage;
    final actionResult = await _runPageAction(controller, origin, action);
    if (!await currentPage()) return changedPage;
    results.add(actionResult);
    if (actionResult['ok'] != true) break;
  }
  final ok = results.every((result) => result['ok'] == true);
  final response = <String, dynamic>{'ok': ok};
  if (results.length == 1) response.addAll(results.single);
  response['results'] = results;
  if (!ok) {
    response['error'] = results
        .where((result) => result['ok'] != true)
        .map((result) => result['error'])
        .whereType<String>()
        .join('; ');
  }
  try {
    response['page'] = await _capturePageSnapshot(controller, origin);
    if (!await currentPage()) return changedPage;
  } catch (_) {
    return {'ok': false, 'error': '页面操作可能已完成，但无法核对原页面，请先查看页面状态再继续'};
  }
  return response;
}

Future<Map<String, dynamic>> _capturePageSnapshot(
  WebViewController controller,
  String origin, {
  int maxChars = 12000,
}) async {
  final result = await controller.runJavaScriptReturningResult('''
    (() => {
      if (location.origin !== ${jsonEncode(origin)}) throw new Error('Origin changed');
      $_protectedField
      const normalizeText = (value) => String(value || '').replace(/\\s+/g, ' ').trim();
      const escapeCss = (value) => (globalThis.CSS && typeof CSS.escape === 'function')
        ? CSS.escape(String(value))
        : String(value).replace(/[^a-zA-Z0-9_-]/g, (character) => '\\\\' + character);
      const buildSelector = (element) => {
        if (!(element instanceof Element)) return null;
        if (element.id) return '#' + escapeCss(element.id);
        const tokens = [
          ['data-testid', element.getAttribute('data-testid')],
          ['data-test', element.getAttribute('data-test')],
          ['data-id', element.getAttribute('data-id')],
          ['name', element.getAttribute('name')],
          ['aria-label', element.getAttribute('aria-label')],
          ['aria-labelledby', element.getAttribute('aria-labelledby')],
          ['placeholder', element.getAttribute('placeholder')],
          ['title', element.getAttribute('title')],
        ].filter((entry) => entry[1]);
        if (tokens.length > 0) {
          const token = tokens[0];
          return element.tagName.toLowerCase() + '[' + token[0] + '="' + escapeCss(token[1]) + '"]';
        }
        const path = [];
        let node = element;
        while (node instanceof Element && path.length < 6) {
          let segment = node.tagName.toLowerCase();
          if (segment === 'html' || segment === 'body') {
            path.unshift(segment);
            break;
          }
          const parent = node.parentElement;
          if (parent) {
            const siblings = Array.from(parent.children).filter((child) => child.tagName === node.tagName);
            if (siblings.length > 1) segment += ':nth-of-type(' + (siblings.indexOf(node) + 1) + ')';
          }
          path.unshift(segment);
          node = parent;
        }
        return path.join(' > ');
      };
      const findLabel = (element) => {
        if (element.id) {
          const label = document.querySelector('label[for="' + escapeCss(element.id) + '"]');
          if (label) return normalizeText(label.textContent);
        }
        let parent = element.parentElement;
        for (let index = 0; index < 3 && parent; index++) {
          if (parent.tagName.toLowerCase() === 'label') return normalizeText(parent.textContent);
          parent = parent.parentElement;
        }
        const labelledBy = element.getAttribute('aria-labelledby');
        const labelledElement = labelledBy ? document.getElementById(labelledBy) : null;
        return labelledElement ? normalizeText(labelledElement.textContent) : null;
      };
      const interactiveElements = Array.from(document.querySelectorAll(
        'a,button,input,textarea,select,[role="button"],[role="link"],[role="tab"],[onclick]'
      )).filter(el => !protectedField(el)).slice(0, 64).map((element) => ({
        selector: buildSelector(element),
        tag: element.tagName.toLowerCase(),
        text: normalizeText(element.textContent || element.getAttribute('placeholder') || element.getAttribute('aria-label')).slice(0, 240),
        role: element.getAttribute('role'),
      })).filter((entry) => Boolean(entry.selector));
      const formFields = Array.from(document.querySelectorAll('input,textarea,select'))
        .filter(el => !protectedField(el)).slice(0, 64).map((element) => {
          const field = {
            selector: buildSelector(element),
            tag: element.tagName.toLowerCase(),
            type: element.getAttribute('type') || null,
            name: element.getAttribute('name') || null,
            label: findLabel(element),
            placeholder: element.getAttribute('placeholder') || null,
            hasValue: Boolean(element.value),
          };
          if (element instanceof HTMLSelectElement) {
            field.options = Array.from(element.options).map((option) => ({
              value: option.value,
              label: normalizeText(option.textContent || option.value || ''),
            }));
          }
          return field;
        }).filter((entry) => Boolean(entry.selector));
      const rawText = normalizeText(document.body?.innerText || '');
      return JSON.stringify({
        url: location.origin + location.pathname,
        title: document.title,
        origin: location.origin || null,
        textPreview: rawText.slice(0, $maxChars),
        fullTextAvailable: rawText.length <= $maxChars,
        interactiveElements,
        formFields,
        capturedAt: Date.now(),
      });
    })()
  ''');
  return _decodeJavaScriptMap(result);
}

Future<Map<String, dynamic>> _runPageAction(
  WebViewController controller,
  String origin,
  Map<String, dynamic> action,
) async {
  final type = action['type'] as String? ?? '';
  if (type == 'wait') {
    final timeout = ((action['timeoutMs'] as num?)?.toInt() ?? 0).clamp(
      0,
      30000,
    );
    await Future<void>.delayed(Duration(milliseconds: timeout));
    return {'ok': true, 'type': type, 'timeoutMs': timeout};
  }
  if (type == 'evaluate') {
    final expression = pageReadExpression(action['script']);
    if (expression == null) {
      return {
        'ok': false,
        'type': type,
        'error': '仅可查询网页的只读属性，请使用 extract、click 或 input 等受控操作',
      };
    }
    action = {'type': type, 'script': expression};
  }
  final encoded = jsonEncode(sanitizeJsonForTransport(action));
  try {
    final result = await controller.runJavaScriptReturningResult('''
      (() => {
        if (location.origin !== ${jsonEncode(origin)}) throw new Error('Origin changed');
        $_protectedField
        const payload = $encoded;
        const normalizeText = (value) => String(value || '').replace(/\\s+/g, ' ').trim();
        const ensureElement = (selector) => {
          const element = document.querySelector(selector);
          if (protectedField(element)) throw new Error('Protected field');
          if (!element) throw new Error('Element not found for selector: ' + selector);
          return element;
        };
        const setInputValue = (element, text, append) => {
          if (!(element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement)) {
            throw new Error('Selected element does not accept text input: ' + payload.selector);
          }
          element.focus();
          const nextValue = append ? element.value + String(text || '') : String(text || '');
          element.value = nextValue;
          element.dispatchEvent(new Event('input', { bubbles: true }));
          element.dispatchEvent(new Event('change', { bubbles: true }));
          return nextValue.length;
        };
        try {
          let output;
          switch (payload.type) {
            case 'click': {
              const element = ensureElement(payload.selector);
              element.scrollIntoView({ block: 'center', inline: 'center' });
              element.click();
              output = { ok: true, type: payload.type, selector: payload.selector };
              break;
            }
            case 'input': {
              const element = ensureElement(payload.selector);
              output = { ok: true, type: payload.type, selector: payload.selector,
                textLength: setInputValue(element, payload.text, Boolean(payload.append)) };
              break;
            }
            case 'select': {
              const element = ensureElement(payload.selector);
              if (!(element instanceof HTMLSelectElement)) throw new Error('Selected element is not a <select>');
              if (typeof payload.value === 'string') {
                element.value = payload.value;
              } else if (typeof payload.label === 'string') {
                const match = Array.from(element.options).find((option) =>
                  normalizeText(option.textContent) === payload.label || option.value === payload.label);
                if (!match) throw new Error('No option matched label: ' + payload.label);
                element.value = match.value;
              } else if (typeof payload.index === 'number') {
                if (payload.index < 0 || payload.index >= element.options.length) throw new Error('Option index out of range');
                element.value = element.options[payload.index].value;
              } else {
                throw new Error('select requires value, label, or index');
              }
              element.dispatchEvent(new Event('change', { bubbles: true }));
              output = { ok: true, type: payload.type, selector: payload.selector };
              break;
            }
            case 'batch_input': {
              if (!Array.isArray(payload.fields)) throw new Error('batch_input requires a fields array');
              let filled = 0;
              let skipped = 0;
              for (const field of payload.fields) {
                const element = document.querySelector(field?.selector || '');
                if (!element || protectedField(element)) { skipped++; continue; }
                try {
                  if (element instanceof HTMLSelectElement) {
                    element.value = String(field.text || '');
                    element.dispatchEvent(new Event('change', { bubbles: true }));
                  } else {
                    setInputValue(element, field.text, Boolean(field.append));
                  }
                  filled++;
                } catch (_) { skipped++; }
              }
              output = { ok: true, type: payload.type, filled, skipped };
              break;
            }
            case 'extract': {
              const element = typeof payload.selector === 'string' && payload.selector.trim()
                ? ensureElement(payload.selector) : document.body;
              const text = normalizeText(element?.innerText || '');
              const offset = Math.max(0, Number(payload.offset) || 0);
              const limit = Number(payload.maxChars) > 0 ? Math.min(60000, Number(payload.maxChars)) : 60000;
              const slice = text.slice(offset, offset + limit);
              output = { ok: true, type: payload.type, selector: payload.selector,
                text: slice, offset, truncated: offset + slice.length < text.length, totalLength: text.length };
              break;
            }
            case 'evaluate': {
              if (typeof payload.script !== 'string' || !payload.script.trim()) throw new Error('evaluate requires a non-empty script string');
              output = { ok: true, type: payload.type, result: ({
                'document.title': document.title,
                'location.origin': location.origin,
                'location.pathname': location.pathname,
                'document.body.innerText': (document.body?.innerText || '').slice(0, 60000),
                'document.readyState': document.readyState,
                'window.scrollY': window.scrollY, 'window.scrollX': window.scrollX,
                'document.links.length': document.links.length, 'document.forms.length': document.forms.length
              })[payload.script] };
              break;
            }
            case 'hover': {
              const element = ensureElement(payload.selector);
              element.scrollIntoView({ block: 'center', inline: 'center' });
              element.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
              element.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
              output = { ok: true, type: payload.type, selector: payload.selector };
              break;
            }
            case 'focus': {
              ensureElement(payload.selector).focus();
              output = { ok: true, type: payload.type, selector: payload.selector };
              break;
            }
            case 'press_key': {
              const element = payload.selector ? ensureElement(payload.selector) : (document.activeElement || document.body);
              if (protectedField(element)) throw new Error('Protected field');
              element.focus();
              element.dispatchEvent(new KeyboardEvent('keydown', { key: payload.key, bubbles: true }));
              element.dispatchEvent(new KeyboardEvent('keypress', { key: payload.key, bubbles: true }));
              if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
                if (String(payload.key || '').length === 1) element.value += payload.key;
                else if (payload.key === 'Backspace') element.value = element.value.slice(0, -1);
                element.dispatchEvent(new Event('input', { bubbles: true }));
              }
              element.dispatchEvent(new KeyboardEvent('keyup', { key: payload.key, bubbles: true }));
              output = { ok: true, type: payload.type, selector: payload.selector, key: payload.key };
              break;
            }
            case 'scroll': {
              window.scrollTo({ top: Number(payload.top) || 0, left: Number(payload.left) || 0, behavior: 'auto' });
              output = { ok: true, type: payload.type, top: window.scrollY, left: window.scrollX };
              break;
            }
            default:
              throw new Error('Unsupported browser automation action: ' + payload.type);
          }
          return JSON.stringify(output);
        } catch (error) {
          return JSON.stringify({ ok: false, type: payload.type, error: String(error?.message || error) });
        }
      })()
    ''');
    return _decodeJavaScriptMap(result);
  } catch (error) {
    return {'ok': false, 'type': type, 'error': error.toString()};
  }
}

Map<String, dynamic> _decodeJavaScriptMap(Object result) {
  Object? decoded = result;
  for (var attempt = 0; attempt < 2 && decoded is String; attempt++) {
    decoded = jsonDecode(decoded);
  }
  if (decoded is Map) return decoded.cast<String, dynamic>();
  throw const FormatException('page automation returned a non-object result');
}

class AskUserQuestion {
  const AskUserQuestion({
    required this.id,
    required this.question,
    required this.options,
  });

  final String id;
  final String question;
  final List<String> options;
}

List<String> _askUserOptions(Object? value) {
  if (value is! List) return const [];
  final seen = <String>{};
  return value
      .whereType<String>()
      .map((option) => option.trim())
      .where((option) => option.isNotEmpty && seen.add(option))
      .take(4)
      .toList();
}

/// Accepts the bundled Rust payload and the previous single-question shape.
List<AskUserQuestion> normalizeAskUserQuestions(Map<String, dynamic> payload) {
  final rawQuestions = payload['questions'] is List
      ? payload['questions'] as List
      : [
          {'question': payload['question'], 'options': payload['choices']},
        ];
  final questions = <AskUserQuestion>[];
  for (final raw in rawQuestions.take(4)) {
    if (raw is! Map) continue;
    final item = raw.cast<Object?, Object?>();
    final question = item['question'] is String
        ? (item['question'] as String).trim()
        : '';
    final options = _askUserOptions(item['options'] ?? item['choices']);
    if (question.isEmpty || options.isEmpty) continue;
    final rawId = item['id'];
    questions.add(
      AskUserQuestion(
        id: rawId is String && rawId.trim().isNotEmpty
            ? rawId.trim()
            : 'q_${questions.length + 1}',
        question: question,
        options: options,
      ),
    );
  }
  return questions;
}

Map<String, dynamic> buildAskUserResponse(
  List<AskUserQuestion> questions,
  List<String> answers,
) => {
  'answers': [
    for (var index = 0; index < questions.length; index++)
      {
        'question': questions[index].question,
        'answer': index < answers.length ? answers[index].trim() : '',
      },
  ],
};

class AskUserDialog extends StatefulWidget {
  const AskUserDialog({required this.questions, super.key});

  final List<AskUserQuestion> questions;

  @override
  State<AskUserDialog> createState() => _AskUserDialogState();
}

class _AskUserDialogState extends State<AskUserDialog> {
  late final List<TextEditingController> _customControllers;
  late final List<String?> _selectedOptions;

  @override
  void initState() {
    super.initState();
    _customControllers = [
      for (var index = 0; index < widget.questions.length; index++)
        TextEditingController(),
    ];
    _selectedOptions = List<String?>.filled(widget.questions.length, null);
  }

  @override
  void dispose() {
    for (final controller in _customControllers) {
      controller.dispose();
    }
    super.dispose();
  }

  String _answerAt(int index) {
    final custom = _customControllers[index].text.trim();
    return custom.isNotEmpty ? custom : (_selectedOptions[index] ?? '');
  }

  bool get _complete => List.generate(
    widget.questions.length,
    _answerAt,
  ).every((answer) => answer.isNotEmpty);

  void _select(int questionIndex, String option) {
    setState(() {
      _selectedOptions[questionIndex] = option;
      _customControllers[questionIndex].clear();
    });
  }

  void _submit() {
    Navigator.of(context).pop(<String>[
      for (var index = 0; index < widget.questions.length; index++)
        _answerAt(index),
    ]);
  }

  @override
  Widget build(BuildContext context) {
    final p = DawnPalette.of(context);
    return WorkbenchSheet(
      title: 'Agent 想问你',
      showClose: false,
      shrink: true,
      footer: Padding(
        padding: const EdgeInsets.fromLTRB(12, 4, 16, 10),
        child: Row(
          children: [
            CupertinoButton(
              onPressed: () => Navigator.pop(context),
              child: Text('忽略', style: TextStyle(fontSize: 15, color: p.ink2)),
            ),
            const SizedBox(width: 12),
            Expanded(
              child: CupertinoButton(
                key: const ValueKey('ask-user-submit'),
                borderRadius: BorderRadius.circular(26),
                color: const Color(0xff495fe2),
                padding: const EdgeInsets.symmetric(vertical: 12),
                disabledColor: p.ink.withValues(alpha: .08),
                onPressed: _complete ? _submit : null,
                child: Text(
                  '提交',
                  style: TextStyle(
                    color: _complete ? CupertinoColors.white : p.ink2,
                    fontSize: 16,
                    fontWeight: FontWeight.w600,
                  ),
                ),
              ),
            ),
          ],
        ),
      ),
      child: SingleChildScrollView(
        padding: const EdgeInsets.fromLTRB(16, 6, 16, 10),
        keyboardDismissBehavior: ScrollViewKeyboardDismissBehavior.onDrag,
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            for (final (index, q) in widget.questions.indexed) ...[
              if (index > 0) const SizedBox(height: 20),
              Padding(
                padding: const EdgeInsets.fromLTRB(4, 0, 4, 10),
                child: Text(
                  '${index + 1}. ${q.question}',
                  style: TextStyle(
                    fontSize: 16,
                    height: 1.42,
                    fontWeight: FontWeight.w600,
                    color: p.ink,
                  ),
                ),
              ),
              WorkbenchPanel(
                child: Column(
                  children: [
                    for (final (n, option) in q.options.indexed) ...[
                      if (n > 0) const WorkbenchDivider(inset: 45),
                      CupertinoButton(
                        key: ValueKey('ask-user-option-$index-$n'),
                        padding: const EdgeInsets.symmetric(
                          horizontal: 14,
                          vertical: 12,
                        ),
                        onPressed: () => _select(index, option),
                        child: Row(
                          children: [
                            Icon(
                              _selectedOptions[index] == option
                                  ? CupertinoIcons.check_mark_circled_solid
                                  : CupertinoIcons.circle,
                              size: 19,
                              color: _selectedOptions[index] == option
                                  ? p.indigo
                                  : p.ink3,
                            ),
                            const SizedBox(width: 11),
                            Expanded(
                              child: Text(
                                option,
                                style: TextStyle(
                                  fontSize: 15,
                                  color: p.ink,
                                  height: 1.42,
                                ),
                              ),
                            ),
                          ],
                        ),
                      ),
                    ],
                    const WorkbenchDivider(),
                    CupertinoTextField(
                      key: ValueKey('ask-user-custom-$index'),
                      controller: _customControllers[index],
                      decoration: const BoxDecoration(),
                      padding: const EdgeInsets.all(14),
                      placeholder: '其他（自定义回答）',
                      minLines: 1,
                      maxLines: 3,
                      style: TextStyle(fontSize: 15, color: p.ink),
                      onChanged: (value) => setState(() {
                        if (value.trim().isNotEmpty) {
                          _selectedOptions[index] = null;
                        }
                      }),
                    ),
                  ],
                ),
              ),
            ],
          ],
        ),
      ),
    );
  }
}

class ExecutionPermission extends StatelessWidget {
  const ExecutionPermission({super.key, required this.permission});
  final PendingPermission permission;
  @override
  Widget build(BuildContext context) {
    final p = DawnPalette.of(context);
    return WorkbenchSheet(
      title: '执行授权',
      showClose: false,
      shrink: true,
      footer: Padding(
        padding: const EdgeInsets.fromLTRB(16, 6, 16, 12),
        child: Row(
          children: [
            for (final allow in [false, true]) ...[
              if (allow) const SizedBox(width: 12),
              Expanded(
                child: CupertinoButton(
                  borderRadius: BorderRadius.circular(26),
                  color: allow
                      ? const Color(0xff495fe2)
                      : p.ink.withValues(alpha: .07),
                  onPressed: () => Navigator.pop(context, allow),
                  padding: const EdgeInsets.symmetric(vertical: 12),
                  child: Text(
                    allow ? '允许' : '拒绝',
                    style: TextStyle(
                      color: allow
                          ? CupertinoColors.white
                          : CupertinoColors.systemRed.resolveFrom(context),
                      fontSize: 16,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                ),
              ),
            ],
          ],
        ),
      ),
      child: SingleChildScrollView(
        padding: const EdgeInsets.fromLTRB(16, 6, 16, 10),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Row(
              children: [
                Icon(
                  CupertinoIcons.shield_lefthalf_fill,
                  color: p.indigo,
                  size: 21,
                ),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(
                    permission.toolName == 'create_lightweight_app'
                        ? '允许将小工具保存到这台手机？'
                        : '「${permission.toolName}」请求执行',
                    style: TextStyle(
                      fontSize: 16,
                      color: p.ink,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                ),
              ],
            ),
            const SizedBox(height: 14),
            WorkbenchPanel(
              child: Padding(
                padding: const EdgeInsets.all(14),
                child: Text(
                  permission.argsSummary.isEmpty
                      ? '未提供参数说明'
                      : permission.argsSummary,
                  style: TextStyle(
                    fontSize: 14,
                    height: 1.55,
                    color: p.ink,
                    fontFamily: 'monospace',
                    fontFamilyFallback: const [
                      'Menlo',
                      'PingFang SC',
                      'Noto Sans CJK SC',
                    ],
                  ),
                ),
              ),
            ),
            Padding(
              padding: const EdgeInsets.fromLTRB(4, 10, 4, 2),
              child: Text(
                permission.toolName == 'create_lightweight_app'
                    ? '保存后可以在工具库中找到它。使用时会运行 AI 生成的代码。每次向模型发送内容前，都会请你确认。'
                    : '请核对上面的操作和目标。本次选择只对当前请求生效。',
                style: TextStyle(color: p.ink2, fontSize: 13, height: 1.5),
              ),
            ),
          ],
        ),
      ),
    );
  }
}

/// 全局弹层：权限确认 + ask_user 反向请求 + 页面自动化反向请求。
class GlobalDialogHost extends ConsumerStatefulWidget {
  const GlobalDialogHost({required this.child, super.key});

  final Widget child;

  @override
  ConsumerState<GlobalDialogHost> createState() => _GlobalDialogHostState();
}

class _QueuedHostDialog {
  _QueuedHostDialog.permission(PendingPermission request)
    : streamId = request.streamId,
      requestId = request.requestId,
      permission = request,
      hostRequest = null;

  _QueuedHostDialog.askUser(HostRequest request)
    : streamId = request.streamId,
      requestId = request.requestId,
      permission = null,
      hostRequest = request;

  final String streamId;
  final String requestId;
  final PendingPermission? permission;
  final HostRequest? hostRequest;

  bool cancelled = false;
  NavigatorState? navigator;
  Route<dynamic>? route;
}

class _GlobalDialogHostState extends ConsumerState<GlobalDialogHost> {
  StreamSubscription<PendingPermission>? _permSub;
  StreamSubscription<HostRequest>? _hostSub;
  StreamSubscription<EventFrame>? _eventSub;
  final List<_QueuedHostDialog> _dialogQueue = [];
  final Set<String> _terminalStreams = {};
  _QueuedHostDialog? _activeDialog;
  bool _disposing = false;

  @override
  void initState() {
    super.initState();
    _permSub = HarnessClient.instance.permissionRequests.listen(
      (request) => _enqueueDialog(_QueuedHostDialog.permission(request)),
    );
    _hostSub = HarnessClient.instance.hostRequests.listen(_handleHostRequest);
    _eventSub = HarnessClient.instance.events.listen(_handleEvent);
  }

  @override
  void dispose() {
    _disposing = true;
    _permSub?.cancel();
    _hostSub?.cancel();
    _eventSub?.cancel();
    for (final request in _dialogQueue) {
      request.cancelled = true;
    }
    _dialogQueue.clear();
    final active = _activeDialog;
    if (active != null) _cancelDialog(active);
    super.dispose();
  }

  void _enqueueDialog(_QueuedHostDialog request) {
    if (_disposing ||
        request.requestId.isEmpty ||
        _terminalStreams.contains(request.streamId)) {
      return;
    }
    if (request.permission != null) {
      bool duplicate(_QueuedHostDialog item) =>
          item.permission != null &&
          item.streamId == request.streamId &&
          item.requestId == request.requestId;
      final active = _activeDialog;
      if ((active != null && duplicate(active)) ||
          _dialogQueue.any(duplicate)) {
        return;
      }
    }
    _dialogQueue.add(request);
    _drainDialogQueue();
  }

  void _drainDialogQueue() {
    if (_disposing || !mounted || _activeDialog != null) return;
    while (_dialogQueue.isNotEmpty) {
      final request = _dialogQueue.removeAt(0);
      if (request.cancelled || _terminalStreams.contains(request.streamId)) {
        continue;
      }
      _activeDialog = request;
      unawaited(_runDialog(request));
      return;
    }
  }

  void _handleEvent(EventFrame frame) {
    final streamId = frame.streamId;
    if (streamId.isEmpty) return;
    final terminal = frame.kind == 'done' || frame.kind == 'error';
    if (terminal) {
      _terminalStreams.add(streamId);
      if (_terminalStreams.length > 512) {
        _terminalStreams.remove(_terminalStreams.first);
      }
    } else if (frame.kind != 'permission_resolved') {
      return;
    }

    // A resolved permission does not end the stream or cancel its questions.
    bool finished(_QueuedHostDialog request) =>
        request.streamId == streamId &&
        (terminal ||
            (request.permission != null &&
                request.requestId == frame.data['requestId']));
    _dialogQueue.removeWhere(finished);
    final active = _activeDialog;
    if (active != null && finished(active)) _cancelDialog(active);
  }

  void _cancelDialog(_QueuedHostDialog request) {
    request.cancelled = true;
    final route = request.route;
    final navigator = request.navigator;
    if (route != null && navigator != null && route.isActive) {
      navigator.removeRoute(route);
    }
  }

  bool _canRespond(_QueuedHostDialog request) =>
      !_disposing &&
      mounted &&
      !request.cancelled &&
      !_terminalStreams.contains(request.streamId);

  Future<T?> _pushDialog<T>(_QueuedHostDialog request, WidgetBuilder builder) {
    final navigator = Navigator.of(context, rootNavigator: true);
    final route = CupertinoDialogRoute<T>(
      context: context,
      barrierDismissible: false,
      builder: builder,
    );
    request.navigator = navigator;
    request.route = route;
    return navigator.push<T>(route).whenComplete(() {
      if (identical(request.route, route)) {
        request.route = null;
        request.navigator = null;
      }
    });
  }

  Future<void> _runDialog(_QueuedHostDialog request) async {
    try {
      final permission = request.permission;
      if (permission != null) {
        final allow = await _pushDialog<bool>(
          request,
          (_) => ExecutionPermission(permission: permission),
        );
        if (_canRespond(request)) {
          await HarnessClient.instance.respondPermission(
            permission.requestId,
            allow == true,
          );
        }
        return;
      }

      final hostRequest = request.hostRequest!;
      final questions = normalizeAskUserQuestions(hostRequest.payload);
      if (questions.isEmpty) {
        if (_canRespond(request)) {
          await HarnessClient.instance.respondHost(hostRequest.requestId, {
            'answers': const [],
            'error': 'ask_user payload has no valid questions',
          });
        }
        return;
      }
      final answers = await _pushDialog<List<String>>(
        request,
        (_) => AskUserDialog(questions: questions),
      );
      if (_canRespond(request)) {
        await HarnessClient.instance.respondHost(
          hostRequest.requestId,
          answers != null
              ? buildAskUserResponse(questions, answers)
              : {'answers': const [], 'ignored': true},
        );
      }
    } catch (_) {
      // A disconnect or teardown can invalidate a response after the dialog
      // closes. The stream lifecycle remains authoritative in that case.
    } finally {
      // ask_user has no permission_resolved event. Retire only this prompt
      // so questions queued for the same conversation remain visible.
      if (mounted && !_disposing) {
        ref
            .read(conversationActivitiesProvider.notifier)
            .resolve(request.streamId, request.requestId);
      }
      if (identical(_activeDialog, request)) _activeDialog = null;
      _drainDialogQueue();
    }
  }

  void _handleHostRequest(HostRequest req) {
    if (req.kind == 'ask_user') {
      _enqueueDialog(_QueuedHostDialog.askUser(req));
    } else {
      unawaited(_handleNonDialogHostRequest(req));
    }
  }

  Future<void> _handleNonDialogHostRequest(HostRequest req) async {
    if (_disposing || _terminalStreams.contains(req.streamId)) return;
    final result = switch (req.kind) {
      'page_automation' => await runPageAutomation(req.payload),
      // Mobile has no equivalent of Electron's `shell.openPath`. Keep the
      // host contract explicit so callers can distinguish an unsupported
      // platform from a malformed request or a missing document.
      'document.openOriginal' => {
        'success': false,
        'supported': false,
        'error': 'Opening original documents is not supported on mobile hosts',
      },
      'scheduler.progress' ||
      'scheduler.report' => _acceptSchedulerRequest(req),
      'document.draftStaged' => _acceptDocumentDraftStaged(req),
      _ => {'ok': false, 'error': 'unknown host request: ${req.kind}'},
    };
    if (_disposing || !mounted || _terminalStreams.contains(req.streamId)) {
      return;
    }
    await HarnessClient.instance.respondHost(req.requestId, result);
  }

  /// 定时任务的进度/报告回流（Rust 在合成流 worldbase-scheduler-* 上发起）。
  /// 桌面端把 report 写入执行日志；移动端按契约应答后把报告弹窗呈现。
  Map<String, Object?> _acceptSchedulerRequest(HostRequest req) {
    if (req.kind == 'scheduler.report') _showSchedulerReport(req.payload);
    return {'success': true};
  }

  /// AI 通过 doc_draft 工具staged 一份文档草稿后的通知。先按契约应答
  /// （15s 超时、非致命），再弹窗让用户决定写回 / 丢弃。
  Map<String, Object?> _acceptDocumentDraftStaged(HostRequest req) {
    unawaited(_showDraftStagedDialog(req.payload));
    return {'success': true};
  }

  Future<void> _showDraftStagedDialog(Map<String, dynamic> payload) async {
    final artifactId = payload['artifactId']?.toString() ?? '';
    if (artifactId.isEmpty || _disposing || !mounted) return;
    final p = DawnPalette.of(context);
    final fileType = payload['fileType']?.toString() ?? '';
    final summary = payload['summary']?.toString() ?? '';
    final sourceSha = payload['sourceSha256']?.toString() ?? '';
    final dataLossRisk = payload['dataLossRisk'];
    final risky =
        dataLossRisk == true ||
        dataLossRisk.toString() == 'true' ||
        dataLossRisk.toString() == 'high';
    final changes = payload['changes'];
    final changeHint = changes is List && changes.isNotEmpty
        ? '（${changes.length} 处修改）'
        : '';

    final action = await showCupertinoDialog<String>(
      context: context,
      useRootNavigator: true,
      barrierDismissible: false,
      builder: (ctx) => CupertinoAlertDialog(
        title: const Text('AI 生成了文档草稿'),
        content: Padding(
          padding: const EdgeInsets.only(top: 8),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(
                '${fileType.isEmpty ? '文档' : fileType.toUpperCase()}$changeHint',
                style: const TextStyle(
                  fontSize: 13,
                  fontWeight: FontWeight.w600,
                ),
              ),
              const SizedBox(height: 6),
              if (summary.isNotEmpty)
                Text(summary, style: TextStyle(fontSize: 13, color: p.ink2)),
              if (risky) ...[
                const SizedBox(height: 6),
                const Text(
                  '注意：草稿可能覆盖文件的现有内容。',
                  style: TextStyle(fontSize: 13, color: iosOrange),
                ),
              ],
            ],
          ),
        ),
        actions: [
          CupertinoDialogAction(
            onPressed: () => Navigator.of(ctx).pop('ignore'),
            child: const Text('忽略'),
          ),
          CupertinoDialogAction(
            onPressed: () => Navigator.of(ctx).pop('discard'),
            child: const Text('丢弃', style: TextStyle(color: iosRed)),
          ),
          CupertinoDialogAction(
            isDefaultAction: true,
            onPressed: () => Navigator.of(ctx).pop('apply'),
            child: const Text(
              '写回原文件',
              style: TextStyle(color: iosBlue, fontWeight: FontWeight.w600),
            ),
          ),
        ],
      ),
    );
    if (action == null || action == 'ignore' || !mounted) return;
    try {
      if (action == 'apply') {
        await HarnessClient.instance.applyDocumentDraft(
          artifactId,
          sourceSha256: sourceSha,
        );
        _toast('草稿已写回原文件');
      } else {
        await HarnessClient.instance.discardDocumentDraft(artifactId);
        _toast('草稿已丢弃');
      }
    } catch (e) {
      if (mounted) {
        await showCupertinoDialog<void>(
          context: context,
          useRootNavigator: true,
          builder: (ctx) => CupertinoAlertDialog(
            title: const Text('操作失败'),
            content: Text('$e'),
            actions: [
              CupertinoDialogAction(
                isDefaultAction: true,
                onPressed: () => Navigator.of(ctx).pop(),
                child: const Text('好'),
              ),
            ],
          ),
        );
      }
    }
  }

  void _toast(String message) {
    if (!mounted) return;
    final overlay = Overlay.of(context, rootOverlay: true);
    late final OverlayEntry entry;
    entry = OverlayEntry(
      builder: (_) => Positioned(
        bottom: 96,
        left: 32,
        right: 32,
        child: IgnorePointer(
          child: GlassContainer(
            level: GlassLevel.l2,
            radius: 12,
            padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 10),
            child: Text(
              message,
              textAlign: TextAlign.center,
              style: const TextStyle(fontSize: 13),
            ),
          ),
        ),
      ),
    );
    overlay.insert(entry);
    Timer(const Duration(seconds: 2), () {
      if (entry.mounted) entry.remove();
    });
  }

  void _showSchedulerReport(Map<String, dynamic> payload) {
    final taskName = payload['taskName']?.toString() ?? '';
    final resultText = payload['resultText']?.toString() ?? '';
    final error = payload['error']?.toString() ?? '';
    final trigger = payload['trigger']?.toString() == 'manual'
        ? '手动运行'
        : '定时触发';
    final failed = error.isNotEmpty;
    if (!mounted) return;
    showCupertinoModalPopup<void>(
      context: context,
      useRootNavigator: true,
      builder: (_) => ScheduleReport(
        title: taskName.isEmpty ? '定时任务' : taskName,
        trigger: trigger,
        failed: failed,
        body: failed ? error : resultText,
      ),
    );
  }

  @override
  Widget build(BuildContext context) => widget.child;
}

class ScheduleReport extends StatelessWidget {
  const ScheduleReport({
    super.key,
    required this.title,
    required this.trigger,
    required this.failed,
    required this.body,
  });
  final String title;
  final String trigger;
  final bool failed;
  final String body;
  @override
  Widget build(BuildContext context) {
    final p = DawnPalette.of(context);
    return WorkbenchSheet(
      title: failed ? '定时任务失败' : '定时任务完成',
      shrink: true,
      child: SingleChildScrollView(
        padding: const EdgeInsets.fromLTRB(16, 10, 16, 24),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Row(
              children: [
                Icon(
                  failed
                      ? CupertinoIcons.exclamationmark_circle
                      : CupertinoIcons.check_mark_circled,
                  color: failed ? iosRed : p.indigo,
                  size: 19,
                ),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(
                    title,
                    style: TextStyle(
                      color: p.ink,
                      fontSize: 16,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                ),
                const SizedBox(width: 6),
                Text(trigger, style: TextStyle(color: p.ink2, fontSize: 13)),
              ],
            ),
            const SizedBox(height: 14),
            WorkbenchPanel(
              child: Padding(
                padding: const EdgeInsets.all(14),
                child: MarkdownMessage(
                  data: body.isEmpty ? '没有文本结果' : body,
                  isUser: false,
                  allowNetworkImages: false,
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }
}
