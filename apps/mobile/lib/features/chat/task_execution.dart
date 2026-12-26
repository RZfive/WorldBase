import 'dart:convert';

import 'package:flutter/cupertino.dart';
import 'package:flutter/material.dart' show SelectableText;

import '../../core/glass.dart';
import '../../core/markdown_renderer.dart';
import '../../core/providers.dart';
import '../../core/workbench.dart';
import 'task_summary.dart';

export 'task_summary.dart' show operationLabel;

String _formatOutput(String text) {
  final data = text.trimLeft();
  if (!data.startsWith('{') && !data.startsWith('[')) return text;
  try {
    return const JsonEncoder.withIndent('  ').convert(jsonDecode(data));
  } catch (_) {
    return text;
  }
}

LightApp? _createdApp(String receipt) {
  try {
    final data = jsonDecode(receipt);
    if (data is Map && data['app'] is Map<String, dynamic>) {
      return LightApp.fromJson(data['app']);
    }
  } catch (_) {
    // Older conversations can have a plain text receipt. Open the library.
  }
  return null;
}

class TaskExecution extends StatefulWidget {
  const TaskExecution({
    super.key,
    required this.message,
    required this.onRead,
    required this.onOpenApp,
    this.onWaitForImages,
  });
  final UiMessage message;
  final void Function(String text, bool source) onRead;
  final ValueChanged<LightApp?> onOpenApp;
  final VoidCallback? onWaitForImages;
  @override
  State<TaskExecution> createState() => _TaskExecutionState();
}

class _TaskExecutionState extends State<TaskExecution> {
  bool _expanded = false;

  // UiMessage is mutated in place for image progress. Cache parsing across
  // transcript rebuilds, but don't use object identity to detect updates.
  Record? _last;
  late TaskSummary _summary;
  LightApp? _app;

  void _refresh(UiMessage m) {
    final key = (
      m.id,
      m.toolName,
      m.toolArguments,
      m.text,
      m.toolPhase,
      m.isError,
      m.imageStatus,
      m.imageReceived,
      m.imageExpected,
    );
    if (_last == key) return;
    _last = key;
    _app =
        m.toolName == 'create_lightweight_app' &&
            !m.isError &&
            (m.toolPhase == ToolPhase.completed || m.toolPhase == null)
        ? _createdApp(m.text)
        : null;
    _summary = TaskSummary(m, appName: _app?.name);
  }

  @override
  void didUpdateWidget(TaskExecution oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (widget.message.id != oldWidget.message.id &&
        (widget.message.toolCallId == null ||
            widget.message.toolCallId != oldWidget.message.toolCallId)) {
      _expanded = false;
    }
  }

  @override
  Widget build(BuildContext context) {
    final p = DawnPalette.of(context);
    final m = widget.message;
    _refresh(m);
    final running = _summary.running;
    final queued = _summary.queued;
    final incomplete = _summary.incomplete;
    final tone = m.isError
        ? CupertinoColors.systemRed.resolveFrom(context)
        : running || queued
        ? p.indigo
        : incomplete
        ? p.ink2
        : p.isDark
        ? const Color(0xff68d3ae)
        : const Color(0xff197b5c);
    final args = m.toolArguments;
    final showApp =
        m.toolName == 'create_lightweight_app' &&
        !m.isError &&
        !running &&
        !incomplete;
    final app = showApp ? _app : null;
    final showDetails =
        args?.isNotEmpty == true ||
        m.text.isNotEmpty ||
        m.toolName?.isNotEmpty == true ||
        m.toolCallId?.isNotEmpty == true;
    return Padding(
      padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 4),
      child: Container(
        clipBehavior: Clip.antiAlias,
        decoration: BoxDecoration(
          borderRadius: BorderRadius.circular(16),
          color: m.isError
              ? tone.withValues(alpha: .05)
              : p.ink.withValues(alpha: p.isDark ? .05 : .023),
          border: Border.all(
            color: (m.isError ? tone : p.ink).withValues(
              alpha: m.isError ? .18 : .08,
            ),
            width: .7,
          ),
        ),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            _TaskHeading(
              summary: _summary,
              expanded: _expanded,
              tone: tone,
              onPressed: showDetails
                  ? () => setState(() => _expanded = !_expanded)
                  : null,
            ),
            AnimatedSize(
              duration: workbenchMotion(context, 190),
              alignment: Alignment.topCenter,
              curve: Curves.easeOutCubic,
              child: !_expanded
                  ? const SizedBox(width: double.infinity)
                  : Padding(
                      padding: const EdgeInsets.fromLTRB(13, 0, 13, 11),
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.stretch,
                        children: [
                          const WorkbenchDivider(inset: 0),
                          if (m.toolName?.isNotEmpty == true)
                            Padding(
                              padding: const EdgeInsets.only(top: 9, bottom: 4),
                              child: Text(
                                m.toolName!,
                                style: TextStyle(
                                  fontFamily: 'monospace',
                                  fontFamilyFallback: const [
                                    'Menlo',
                                    'PingFang SC',
                                    'Noto Sans CJK SC',
                                  ],
                                  fontSize: 12.5,
                                  color: p.ink2,
                                ),
                              ),
                            ),
                          if (m.toolCallId?.isNotEmpty == true)
                            SelectableText(
                              '调用 ID · ${m.toolCallId}',
                              style: TextStyle(color: p.ink2, fontSize: 12),
                            ),
                          if (args != null && args.isNotEmpty)
                            _detail(context, '调用参数', args, raw: true),
                          if (m.text.isNotEmpty)
                            _detail(
                              context,
                              m.isError ? '失败原因' : '执行结果',
                              m.text,
                              raw: false,
                            ),
                        ],
                      ),
                    ),
            ),
            if (m.imageEntries.isNotEmpty)
              SizedBox(
                height: 112,
                child: ListView.separated(
                  scrollDirection: Axis.horizontal,
                  padding: const EdgeInsets.fromLTRB(12, 0, 12, 12),
                  itemCount: m.imageEntries.length,
                  separatorBuilder: (_, _) => const SizedBox(width: 8),
                  itemBuilder: (_, index) {
                    final uri = HarnessClient.instance
                        .resourceUri('/studio/${m.imageEntries[index].id}')
                        .toString();
                    return GestureDetector(
                      onTap: () => Navigator.of(context).push(
                        CupertinoPageRoute<void>(
                          builder: (_) => WorkbenchPage(
                            title: '生成结果',
                            child: InteractiveViewer(
                              minScale: .7,
                              maxScale: 5,
                              child: Center(
                                child: Image.network(
                                  uri,
                                  fit: BoxFit.contain,
                                  errorBuilder: (_, _, _) =>
                                      const Text('无法读取图片'),
                                ),
                              ),
                            ),
                          ),
                        ),
                      ),
                      child: ClipRRect(
                        borderRadius: BorderRadius.circular(12),
                        child: Image.network(
                          uri,
                          width: 100,
                          height: 100,
                          fit: BoxFit.cover,
                          errorBuilder: (_, _, _) => SizedBox(
                            width: 100,
                            child: Icon(CupertinoIcons.photo, color: p.ink2),
                          ),
                        ),
                      ),
                    );
                  },
                ),
              ),
            if (queued && widget.onWaitForImages != null || showApp)
              CupertinoButton(
                padding: const EdgeInsets.symmetric(horizontal: 10),
                onPressed: showApp
                    ? () => widget.onOpenApp(app)
                    : widget.onWaitForImages,
                child: Text(
                  showApp ? (app == null ? '打开工具库' : '打开小工具') : '等待生成并显示',
                  style: TextStyle(fontSize: 14, color: p.indigo),
                ),
              ),
          ],
        ),
      ),
    );
  }

  Widget _detail(
    BuildContext context,
    String label,
    String data, {
    required bool raw,
  }) {
    final p = DawnPalette.of(context);
    final json =
        data.trimLeft().startsWith('{') || data.trimLeft().startsWith('[');
    final long = data.length > 520 || data.split('\n').length > 10;
    final preview = long
        ? data.characters.take(400).join()
        : _formatOutput(data);
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Row(
          children: [
            Expanded(
              child: Text(
                label,
                style: TextStyle(color: p.ink2, fontSize: 12.5),
              ),
            ),
            WorkbenchButton(
              label: '查看完整$label',
              onTap: () {
                widget.onRead(data, raw || json);
              },
              child: Row(
                mainAxisSize: MainAxisSize.min,
                children: [
                  Text('查看全文', style: TextStyle(color: p.indigo, fontSize: 13)),
                  const SizedBox(width: 3),
                  Icon(
                    CupertinoIcons.arrow_up_right,
                    size: 13,
                    color: p.indigo,
                  ),
                ],
              ),
            ),
          ],
        ),
        if (raw || json || long)
          SelectableText(
            preview,
            maxLines: long ? 8 : null,
            style: TextStyle(
              color: p.ink,
              fontFamily: 'monospace',
              fontFamilyFallback: const [
                'Menlo',
                'PingFang SC',
                'Noto Sans CJK SC',
              ],
              fontSize: 13,
              height: 1.52,
            ),
          )
        else
          MarkdownMessage(data: data, isUser: false, allowNetworkImages: false),
      ],
    );
  }
}

class _TaskHeading extends StatelessWidget {
  const _TaskHeading({
    required this.summary,
    required this.expanded,
    required this.tone,
    required this.onPressed,
  });

  final TaskSummary summary;
  final bool expanded;
  final Color tone;
  final VoidCallback? onPressed;

  @override
  Widget build(BuildContext context) {
    final p = DawnPalette.of(context);
    return Semantics(
      button: onPressed != null,
      expanded: expanded,
      child: CupertinoButton(
        padding: const EdgeInsets.fromLTRB(13, 11, 12, 11),
        onPressed: onPressed,
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Row(
              children: [
                if (summary.running)
                  CupertinoActivityIndicator(radius: 8, color: tone)
                else
                  Icon(
                    summary.failed
                        ? CupertinoIcons.exclamationmark_circle
                        : summary.queued || summary.incomplete
                        ? CupertinoIcons.clock
                        : CupertinoIcons.check_mark_circled,
                    color: tone,
                    size: 17,
                  ),
                const SizedBox(width: 9),
                Expanded(
                  child: Text(
                    summary.label,
                    maxLines: 2,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(
                      fontWeight: FontWeight.w500,
                      fontSize: 14.5,
                      color: p.ink,
                    ),
                  ),
                ),
                const SizedBox(width: 6),
                ConstrainedBox(
                  constraints: const BoxConstraints(maxWidth: 112),
                  child: Text(
                    summary.status,
                    maxLines: 2,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(
                      fontSize: 12.5,
                      color: tone,
                      fontWeight: FontWeight.w500,
                    ),
                  ),
                ),
                if (onPressed != null) ...[
                  const SizedBox(width: 6),
                  AnimatedRotation(
                    turns: expanded ? .5 : 0,
                    duration: workbenchMotion(context, 180),
                    child: Icon(
                      CupertinoIcons.chevron_down,
                      color: p.ink2,
                      size: 12,
                    ),
                  ),
                ],
              ],
            ),
            if (summary.summary.isNotEmpty && !expanded)
              Padding(
                padding: const EdgeInsets.only(top: 3, left: 26),
                child: Text(
                  summary.summary,
                  maxLines: 2,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(fontSize: 12.5, color: p.ink2, height: 1.36),
                ),
              ),
          ],
        ),
      ),
    );
  }
}
