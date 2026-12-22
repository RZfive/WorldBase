import 'dart:convert';

import 'package:flutter/cupertino.dart';
import 'package:flutter/material.dart' show SelectableText;

import '../../core/glass.dart';
import '../../core/markdown_renderer.dart';
import '../../core/providers.dart';
import '../../core/workbench.dart';

String operationLabel(String? name) => switch (name) {
  'read_file' => '读取文件',
  'write_file' => '写入文件',
  'edit_file' || 'apply_patch' => '修改文件',
  'list_files' || 'list_directory' => '查看目录',
  'read_transcript_range' => '阅读历史消息',
  'recall_context' => '回忆相关内容',
  'search_transcript' => '搜索对话',
  'search_files' || 'grep' => '搜索文件',
  'web_search' || 'search_web' => '搜索网页',
  'fetch_url' || 'web_fetch' => '读取网页',
  'generate_image' => '生成图片',
  'edit_image' => '编辑图片',
  'create_lightweight_app' => '生成小工具',
  'read_lightweight_app' => '读取小工具',
  'create_agent' => '创建助手',
  'create_agent_group' => '创建群组',
  'ask_user' => '等待回答',
  'run_command' => '执行命令',
  'update_plan' => '更新计划',
  'run_skill' => '运行技能',
  'create_schedule' => '添加定时任务',
  null || '' => '工具调用',
  _ => name.replaceAll('_', ' '),
};

String _formatOutput(String text) {
  final data = text.trimLeft();
  if (!data.startsWith('{') && !data.startsWith('[')) return text;
  try {
    return const JsonEncoder.withIndent('  ').convert(jsonDecode(data));
  } catch (_) {
    return text;
  }
}

String _summary(UiMessage message) {
  final args = message.toolArguments;
  if (!message.isError &&
      message.imageStatus == null &&
      args != null &&
      args.length < 8192) {
    try {
      final map = jsonDecode(args);
      if (map is Map) {
        for (final field in const [
          'path',
          'file',
          'filename',
          'query',
          'title',
          'name',
          'pattern',
        ]) {
          final value = map[field];
          if (value is String && value.trim().isNotEmpty) return value;
        }
      }
    } catch (_) {
      // Plain text arguments stay in the details.
    }
  }
  final data = message.text.trimLeft();
  if (data.isEmpty ||
      (!message.isError && (data.startsWith('{') || data.startsWith('[')))) {
    return '';
  }
  return data.split('\n').first;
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
    final running =
        m.toolPhase == ToolPhase.running || m.imageStatus == 'waiting';
    final label = operationLabel(m.toolName);
    final queued = m.imageStatus == 'queued';
    final incomplete =
        m.toolPhase == ToolPhase.interrupted ||
        m.toolPhase == ToolPhase.recorded;
    final status = m.isError
        ? '失败'
        : running
        ? '执行中'
        : queued
        ? '已排队'
        : incomplete
        ? '未收到结果'
        : '已完成';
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
    final app = showApp ? _createdApp(m.text) : null;
    final summary = app?.name ?? _summary(m);
    final showDetails =
        args?.isNotEmpty == true ||
        m.text.isNotEmpty ||
        m.toolName?.isNotEmpty == true;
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
            Semantics(
              button: showDetails,
              expanded: _expanded,
              child: CupertinoButton(
                padding: const EdgeInsets.fromLTRB(13, 11, 12, 11),
                onPressed: showDetails
                    ? () => setState(() => _expanded = !_expanded)
                    : null,
                child: Row(
                  children: [
                    if (running)
                      CupertinoActivityIndicator(radius: 8, color: tone)
                    else
                      Icon(
                        m.isError
                            ? CupertinoIcons.exclamationmark_circle
                            : queued || incomplete
                            ? CupertinoIcons.clock
                            : CupertinoIcons.check_mark_circled,
                        color: tone,
                        size: 17,
                      ),
                    const SizedBox(width: 9),
                    Expanded(
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Text(
                            label,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: TextStyle(
                              fontWeight: FontWeight.w500,
                              fontSize: 14.5,
                              color: p.ink,
                            ),
                          ),
                          if (summary.isNotEmpty && !_expanded) ...[
                            const SizedBox(height: 3),
                            Text(
                              summary,
                              maxLines: m.isError ? 2 : 1,
                              overflow: TextOverflow.ellipsis,
                              style: TextStyle(
                                fontSize: 12.5,
                                color: p.ink2,
                                height: 1.36,
                              ),
                            ),
                          ],
                        ],
                      ),
                    ),
                    const SizedBox(width: 6),
                    Text(
                      status,
                      style: TextStyle(
                        fontSize: 12.5,
                        color: tone,
                        fontWeight: FontWeight.w500,
                      ),
                    ),
                    if (showDetails) ...[
                      const SizedBox(width: 6),
                      AnimatedRotation(
                        turns: _expanded ? .5 : 0,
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
              ),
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
