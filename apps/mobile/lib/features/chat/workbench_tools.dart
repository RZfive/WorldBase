import 'package:flutter/cupertino.dart';
import 'package:flutter/material.dart' show SelectableText, SelectionArea;
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../core/daily_suggestions_provider.dart';
import '../../core/glass.dart';
import '../settings/daily_suggestions_page.dart';
import '../../core/ios_ui.dart';
import '../../core/markdown_renderer.dart';
import '../../core/providers.dart';
import '../settings/settings_tab.dart';
import 'local_tools.dart';
import 'task_execution.dart';
import 'workbench_chrome.dart';

class WorkbenchTools extends StatelessWidget {
  const WorkbenchTools({
    super.key,
    required this.onInsert,
    required this.onStudio,
    required this.onGroup,
    required this.onApps,
  });

  final ValueChanged<String> onInsert;
  final VoidCallback onStudio;
  final VoidCallback onGroup;
  final VoidCallback onApps;

  @override
  Widget build(BuildContext context) {
    final nav = Navigator.of(context);
    void closeThen(VoidCallback action) {
      nav.pop();
      action();
    }

    Future<void> local(LocalTool tool) async {
      final result = await nav.push<String>(
        CupertinoPageRoute(builder: (_) => LocalToolPage(tool: tool)),
      );
      if (result != null && context.mounted) {
        closeThen(() => onInsert(result));
      }
    }

    return WorkbenchPage(
      title: '工具库',
      child: ListView(
        padding: const EdgeInsets.only(top: 12, bottom: 20),
        children: [
          IosSection(
            header: '本机小工具',
            footer: '无需连接电脑或模型。记录保存在这台设备上。',
            children: [
              for (final tool in LocalTool.values)
                IosRow(
                  icon: tool.icon,
                  iconColor: tool.color,
                  title: tool.title,
                  subtitle: tool.description,
                  onTap: () => local(tool),
                ),
            ],
          ),
          const SizedBox(height: 18),
          IosSection(
            header: '创作',
            children: [
              IosRow(
                icon: CupertinoIcons.lightbulb,
                iconColor: iosOrange,
                title: '每日推荐',
                onTap: () async {
                  final prompt = await nav.push<String>(
                    CupertinoPageRoute(builder: (_) => const _IdeasPage()),
                  );
                  if (prompt != null && context.mounted) {
                    closeThen(() => onInsert(prompt));
                  }
                },
              ),
              IosRow(
                icon: CupertinoIcons.wand_stars,
                iconColor: iosIndigo,
                title: '生成小工具',
                subtitle: '用对话描述用途，生成后在应用广场打开',
                onTap: () =>
                    closeThen(() => onInsert('请为我创建一个能在手机上使用的轻应用，用途是')),
              ),
              IosRow(
                icon: CupertinoIcons.square_grid_2x2,
                iconColor: iosBlue,
                title: '应用广场',
                onTap: () => closeThen(onApps),
              ),
              IosRow(
                icon: CupertinoIcons.paintbrush_fill,
                iconColor: iosPurple,
                title: '绘图工作室',
                onTap: () => closeThen(onStudio),
              ),
              IosRow(
                icon: CupertinoIcons.person_2_fill,
                iconColor: iosTeal,
                title: '群聊',
                onTap: () => closeThen(onGroup),
              ),
              IosRow(
                icon: CupertinoIcons.cube_box,
                iconColor: iosOrange,
                title: '技能',
                onTap: () => nav.push(cupertinoRoute(const SkillsPage())),
              ),
            ],
          ),
        ],
      ),
    );
  }
}

/// Inspiration stays in the tools list. Selecting an idea only fills a draft.
class _IdeasPage extends ConsumerWidget {
  const _IdeasPage();
  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final state = ref.watch(dailySuggestionsProvider);
    final source = ref.read(dailySuggestionsProvider.notifier);
    final sections = {
      '今日推荐': state.daily,
      '知识探索': state.knowledge,
      '试试这些': state.explore,
    };
    final p = DawnPalette.of(context);
    return WorkbenchPage(
      title: '每日推荐',
      action: WorkbenchIcon(
        label: '推荐设置',
        icon: CupertinoIcons.slider_horizontal_3,
        onTap: () => Navigator.of(
          context,
        ).push(cupertinoRoute(const DailySuggestionsPage())),
      ),
      child: ListView(
        padding: const EdgeInsets.fromLTRB(16, 0, 16, 22),
        children: [
          if (state.generating || !state.loaded)
            const Padding(
              padding: EdgeInsets.all(12),
              child: CupertinoActivityIndicator(),
            ),
          if (state.loaded && sections.values.every((rows) => rows.isEmpty))
            const IosEmptyHint(
              icon: CupertinoIcons.lightbulb,
              title: '今天的推荐已看完',
              subtitle: '可以在右上角调整推荐内容',
            ),
          for (final section in sections.entries)
            if (section.value.isNotEmpty) ...[
              WorkbenchCaption(section.key),
              WorkbenchPanel(
                child: Column(
                  children: [
                    for (final (i, item) in section.value.indexed) ...[
                      if (i > 0) const WorkbenchDivider(),
                      Row(
                        children: [
                          Expanded(
                            child: CupertinoButton(
                              alignment: Alignment.centerLeft,
                              padding: const EdgeInsets.fromLTRB(15, 13, 5, 13),
                              onPressed: () {
                                source.recordPick(item);
                                Navigator.of(context).pop(item.prompt);
                              },
                              child: Column(
                                crossAxisAlignment: CrossAxisAlignment.start,
                                children: [
                                  Text(
                                    item.title,
                                    style: TextStyle(
                                      fontSize: 15,
                                      fontWeight: FontWeight.w500,
                                      color: p.ink,
                                    ),
                                  ),
                                  if (item.description.isNotEmpty) ...[
                                    const SizedBox(height: 4),
                                    Text(
                                      item.description,
                                      maxLines: 2,
                                      overflow: TextOverflow.ellipsis,
                                      style: TextStyle(
                                        fontSize: 13,
                                        color: p.ink2,
                                        height: 1.45,
                                      ),
                                    ),
                                  ],
                                ],
                              ),
                            ),
                          ),
                          WorkbenchButton(
                            label: '不感兴趣',
                            onTap: () => source.dismiss(item),
                            child: Icon(
                              CupertinoIcons.xmark,
                              size: 13,
                              color: p.ink2,
                            ),
                          ),
                        ],
                      ),
                    ],
                  ],
                ),
              ),
              const SizedBox(height: 10),
            ],
        ],
      ),
    );
  }
}

class WorkbenchTasks extends ConsumerWidget {
  const WorkbenchTasks({
    super.key,
    required this.onConversation,
    required this.onStudio,
    required this.onGroup,
  });

  final ValueChanged<ConversationMeta> onConversation;
  final VoidCallback onStudio;
  final VoidCallback onGroup;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    ref.watch(chatProvider);
    final chat = ref.read(chatProvider.notifier);
    final running = chat.runningConversationIds;
    final activeRooms = ref.watch(activeRoomsProvider).values;
    final items =
        ref.watch(conversationsProvider).value ?? const <ConversationMeta>[];
    final queue = ref.watch(studioQueueProvider).tasks;
    final activeImages = queue
        .where((task) => task.status == 'queued' || task.status == 'running')
        .toList();
    final failed = queue.where((task) => task.status == 'error');
    final p = DawnPalette.of(context);
    final nav = Navigator.of(context);
    void open(VoidCallback action) {
      nav.pop();
      action();
    }

    Widget session(ConversationMeta c, {required bool active}) {
      final tool = chat.latestExecution(c.id);
      final waiting =
          tool?.toolPhase == ToolPhase.running ||
          tool?.imageStatus == 'waiting';
      final label = tool == null ? '' : operationLabel(tool.toolName);
      final failed = tool?.isError == true;
      final missing =
          tool?.toolPhase == ToolPhase.recorded ||
          tool?.toolPhase == ToolPhase.interrupted;
      return IosRow(
        icon: failed
            ? CupertinoIcons.exclamationmark_circle
            : CupertinoIcons.chat_bubble,
        iconColor: failed ? iosRed : iosBlue,
        title: c.title.isEmpty ? '新对话' : c.title,
        subtitle: active
            ? waiting
                  ? '正在$label'
                  : '正在生成回复'
            : failed
            ? '$label · 执行失败'
            : missing
            ? '$label · 未收到结果'
            : '$label · 已完成',
        trailing: active
            ? CupertinoActivityIndicator(color: p.indigo, radius: 7)
            : null,
        onTap: () => open(() => onConversation(c)),
      );
    }

    final recent = items
        .where(
          (c) => !running.contains(c.id) && chat.latestExecution(c.id) != null,
        )
        .where(
          (c) => ![
            'waiting',
            'queued',
          ].contains(chat.latestExecution(c.id)?.imageStatus),
        )
        .take(8)
        .toList();
    final count = running.length + activeRooms.length + activeImages.length;
    return WorkbenchPage(
      title: '本机任务',
      child: ListView(
        padding: const EdgeInsets.fromLTRB(0, 8, 0, 24),
        children: [
          if (count == 0)
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 15, 16, 20),
              child: Row(
                children: [
                  Icon(
                    CupertinoIcons.check_mark_circled,
                    color: p.ink2,
                    size: 18,
                  ),
                  const SizedBox(width: 8),
                  Expanded(
                    child: Text(
                      '当前没有运行中的任务',
                      style: TextStyle(color: p.ink2, fontSize: 14),
                    ),
                  ),
                ],
              ),
            )
          else
            IosSection(
              header: '进行中 · $count',
              children: [
                for (final id in running)
                  session(
                    items.where((c) => c.id == id).firstOrNull ??
                        ConversationMeta(
                          id: id,
                          title: '运行中的对话',
                          updatedAt: '',
                        ),
                    active: true,
                  ),
                for (final room in activeRooms)
                  IosRow(
                    icon: CupertinoIcons.person_2,
                    iconColor: iosTeal,
                    title: room.topic,
                    subtitle: '群聊中',
                    trailing: const CupertinoActivityIndicator(radius: 7),
                    onTap: () => open(
                      () => onConversation(
                        ConversationMeta(
                          id: room.conversationId,
                          title: room.topic,
                          updatedAt: room.createdAt,
                        ),
                      ),
                    ),
                  ),
                for (final task in activeImages.take(6))
                  IosRow(
                    icon: CupertinoIcons.paintbrush,
                    iconColor: iosPurple,
                    title: task.label,
                    subtitle: task.status == 'running' ? '正在生成图片' : '图片排队中',
                    trailing: task.status == 'running'
                        ? const CupertinoActivityIndicator(radius: 7)
                        : null,
                    onTap: () => open(onStudio),
                  ),
              ],
            ),
          const SizedBox(height: 10),
          IosSection(
            header: '任务管理',
            children: [
              IosRow(
                icon: CupertinoIcons.person_2,
                iconColor: iosTeal,
                title: '群聊',
                onTap: () => open(onGroup),
              ),
              IosRow(
                icon: CupertinoIcons.calendar,
                iconColor: iosOrange,
                title: '定时任务',
                subtitle: '查看和管理计划',
                onTap: () => nav.push(cupertinoRoute(const SchedulesPage())),
              ),
              IosRow(
                icon: CupertinoIcons.photo,
                iconColor: iosPurple,
                title: '绘图队列',
                subtitle: [
                  if (activeImages.isNotEmpty) '${activeImages.length} 项进行中',
                  if (failed.isNotEmpty) '${failed.length} 项失败',
                  if (activeImages.isEmpty && failed.isEmpty)
                    queue.isEmpty ? '暂无绘图记录' : '${queue.length} 项已完成',
                ].join(' · '),
                onTap: () => open(onStudio),
              ),
            ],
          ),
          if (recent.isNotEmpty) ...[
            const SizedBox(height: 12),
            IosSection(
              header: '最近打开的对话',
              children: [for (final c in recent) session(c, active: false)],
            ),
          ],
        ],
      ),
    );
  }
}

class WorkbenchReader extends StatefulWidget {
  const WorkbenchReader({
    super.key,
    required this.title,
    required this.markdown,
    required this.onInsert,
    this.fromDesktop = false,
    this.startInSource = false,
    this.allowNetworkImages = true,
  });

  final String title;
  final String markdown;
  final ValueChanged<String> onInsert;
  final bool fromDesktop;
  final bool startInSource;
  final bool allowNetworkImages;

  @override
  State<WorkbenchReader> createState() => _WorkbenchReaderState();
}

class _WorkbenchReaderState extends State<WorkbenchReader> {
  late bool source = widget.startInSource;
  bool copied = false;
  double _scale = 1;
  final _renderScroll = ScrollController();
  final _sourceScroll = ScrollController();

  @override
  void dispose() {
    _renderScroll.dispose();
    _sourceScroll.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final p = DawnPalette.of(context);
    final media = MediaQuery.of(context);
    final scale = media.textScaler.scale(16) / 16;
    final isShort = media.size.height - media.padding.vertical < 330;
    return WorkbenchPage(
      title: widget.title,
      action: WorkbenchButton(
        label: source ? '预览' : '查看源码',
        onTap: () => setState(() => source = !source),
        child: Text(
          source ? '预览' : '源码',
          style: TextStyle(fontSize: 14, color: p.indigo),
        ),
      ),
      footer: Padding(
        padding: EdgeInsets.fromLTRB(16, 4, 16, isShort ? 2 : 8),
        child: WorkbenchGlass(
          radius: 26,
          child: Padding(
            padding: const EdgeInsets.symmetric(horizontal: 5, vertical: 2),
            child: Row(
              mainAxisSize: MainAxisSize.min,
              children: [
                WorkbenchButton(
                  label: '调整字号',
                  onTap: () => setState(
                    () => _scale = _scale == 1
                        ? 1.18
                        : _scale > 1
                        ? .9
                        : 1,
                  ),
                  child: Text(
                    'Aa',
                    style: TextStyle(
                      color: _scale == 1 ? p.ink : p.indigo,
                      fontSize: 17,
                      fontWeight: FontWeight.w500,
                    ),
                  ),
                ),
                WorkbenchButton(
                  label: copied ? '已复制' : '复制原文',
                  onTap: () async {
                    await Clipboard.setData(
                      ClipboardData(text: widget.markdown),
                    );
                    if (mounted) setState(() => copied = true);
                  },
                  child: Icon(
                    copied
                        ? CupertinoIcons.check_mark
                        : CupertinoIcons.doc_on_doc,
                    color: copied ? p.indigo : p.ink,
                    size: 17,
                  ),
                ),
                Container(width: 1, height: 18, color: p.separator),
                Flexible(
                  child: CupertinoButton(
                    padding: const EdgeInsets.symmetric(horizontal: 14),
                    onPressed: () {
                      Navigator.of(context).pop();
                      widget.onInsert(
                        '> ${widget.markdown.replaceAll('\n', '\n> ')}\n\n',
                      );
                    },
                    child: Text(
                      widget.fromDesktop ? '带到本机对话' : '引用并追问',
                      textAlign: TextAlign.center,
                      style: TextStyle(
                        fontSize: 14,
                        fontWeight: FontWeight.w500,
                        color: p.indigo,
                      ),
                    ),
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
      child: MediaQuery(
        data: media.copyWith(textScaler: TextScaler.linear(scale * _scale)),
        child: SingleChildScrollView(
          key: PageStorageKey(source),
          controller: source ? _sourceScroll : _renderScroll,
          padding: EdgeInsets.fromLTRB(
            media.size.width > 610 ? 34 : 18,
            12,
            media.size.width > 610 ? 34 : 18,
            24,
          ),
          child: source
              ? SelectableText(
                  widget.markdown,
                  style: TextStyle(
                    color: p.ink,
                    fontFamily: 'monospace',
                    fontFamilyFallback: const [
                      'Menlo',
                      'PingFang SC',
                      'Noto Sans CJK SC',
                    ],
                    fontSize: 14,
                    height: 1.6,
                  ),
                )
              : SelectionArea(
                  child: MarkdownMessage(
                    data: widget.markdown,
                    isUser: false,
                    allowNetworkImages:
                        !widget.fromDesktop && widget.allowNetworkImages,
                  ),
                ),
        ),
      ),
    );
  }
}
