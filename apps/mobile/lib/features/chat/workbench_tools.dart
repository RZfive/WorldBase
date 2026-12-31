import 'package:flutter/cupertino.dart';
import 'package:flutter/material.dart' show SelectableText, SelectionArea;
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../core/daily_suggestions_provider.dart';
import '../../core/glass.dart';
import '../../core/ios_ui.dart';
import '../../core/markdown_renderer.dart';
import '../../core/providers.dart';
import '../launchpad/launchpad_tab.dart';
import '../settings/daily_suggestions_page.dart';
import '../settings/settings_tab.dart';
import 'legacy_tool_records.dart';
import 'task_summary.dart';
import 'workbench_chrome.dart';

class WorkbenchTools extends ConsumerWidget {
  const WorkbenchTools({
    super.key,
    required this.onInsert,
    required this.onStudio,
    required this.onGenerate,
    this.initialRequest = '',
  });

  final ValueChanged<String> onInsert;
  final VoidCallback onStudio;
  final ValueChanged<String> onGenerate;
  final String initialRequest;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final nav = Navigator.of(context);
    final legacy = ref.watch(legacyToolRecordsProvider).value ?? '';
    void closeThen(VoidCallback action) {
      nav.pop();
      action();
    }

    return WorkbenchPage(
      title: '工具库',
      action: WorkbenchIcon(
        label: '添加网页快捷方式',
        icon: CupertinoIcons.link,
        onTap: () => addWebShortcut(context, ref),
      ),
      child: CustomScrollView(
        keyboardDismissBehavior: ScrollViewKeyboardDismissBehavior.onDrag,
        slivers: [
          SliverToBoxAdapter(
            child: _ToolComposer(
              initialRequest: initialRequest,
              onGenerate: (request) => closeThen(() => onGenerate(request)),
            ),
          ),
          const ToolLibrary(),
          SliverToBoxAdapter(
            child: Padding(
              padding: const EdgeInsets.only(top: 8, bottom: 24),
              child: IosSection(
                header: '更多',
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
                    icon: CupertinoIcons.paintbrush_fill,
                    iconColor: iosPurple,
                    title: '绘图工作室',
                    onTap: () => closeThen(onStudio),
                  ),
                  IosRow(
                    icon: CupertinoIcons.cube_box,
                    iconColor: iosIndigo,
                    title: '技能',
                    onTap: () => nav.push(cupertinoRoute(const SkillsPage())),
                  ),
                  if (legacy.isNotEmpty)
                    IosRow(
                      icon: CupertinoIcons.archivebox,
                      iconColor: iosTeal,
                      title: '旧版小工具记录',
                      subtitle: '查看和复制之前保存在本机的内容',
                      onTap: () => nav.push(
                        cupertinoRoute(
                          WorkbenchReader(
                            title: '旧版小工具记录',
                            markdown: legacy,
                            startInSource: true,
                            allowNetworkImages: false,
                            onInsert: (text) => closeThen(() => onInsert(text)),
                          ),
                        ),
                      ),
                    ),
                ],
              ),
            ),
          ),
        ],
      ),
    );
  }
}

class _ToolComposer extends StatefulWidget {
  const _ToolComposer({required this.initialRequest, required this.onGenerate});

  final String initialRequest;
  final ValueChanged<String> onGenerate;

  @override
  State<_ToolComposer> createState() => _ToolComposerState();
}

class _ToolComposerState extends State<_ToolComposer> {
  late final _input = TextEditingController(text: widget.initialRequest);

  @override
  void dispose() {
    _input.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final p = DawnPalette.of(context);
    return Padding(
      padding: const EdgeInsets.fromLTRB(16, 12, 16, 8),
      child: WorkbenchPanel(
        child: Container(
          decoration: BoxDecoration(
            gradient: LinearGradient(
              begin: Alignment.topLeft,
              end: Alignment.bottomRight,
              colors: [
                p.indigo.withValues(alpha: .09),
                p.indigo.withValues(alpha: 0),
              ],
            ),
          ),
          padding: const EdgeInsets.fromLTRB(16, 17, 14, 11),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Row(
                children: [
                  Icon(CupertinoIcons.sparkles, size: 20, color: p.indigo),
                  const SizedBox(width: 8),
                  Expanded(
                    child: Text(
                      '想做个什么小工具？',
                      style: TextStyle(
                        color: p.ink,
                        fontSize: 18,
                        fontWeight: FontWeight.w600,
                      ),
                    ),
                  ),
                ],
              ),
              CupertinoTextField(
                key: const ValueKey('tool-request'),
                controller: _input,
                decoration: const BoxDecoration(),
                placeholder: '比如，输入咖啡豆重量，算出手冲用水量',
                style: TextStyle(fontSize: 15, height: 1.5, color: p.ink),
                placeholderStyle: TextStyle(
                  fontSize: 15,
                  height: 1.5,
                  color: p.ink2,
                ),
                padding: const EdgeInsets.symmetric(vertical: 13),
                minLines: 2,
                maxLines: 5,
                keyboardType: TextInputType.multiline,
                onTapOutside: (_) =>
                    FocusManager.instance.primaryFocus?.unfocus(),
              ),
              Row(
                children: [
                  Expanded(
                    child: Text(
                      '在新对话中生成',
                      style: TextStyle(color: p.ink2, fontSize: 12.5),
                    ),
                  ),
                  const SizedBox(width: 8),
                  ValueListenableBuilder(
                    valueListenable: _input,
                    builder: (_, value, _) {
                      final text = value.text.trim();
                      return CupertinoButton(
                        key: const ValueKey('generate-tool'),
                        padding: const EdgeInsets.symmetric(
                          horizontal: 15,
                          vertical: 9,
                        ),
                        color: p.ink,
                        disabledColor: p.ink.withValues(alpha: .09),
                        borderRadius: BorderRadius.circular(24),
                        onPressed: text.isEmpty
                            ? null
                            : () => widget.onGenerate(text),
                        child: Text(
                          '发送给 AI',
                          style: TextStyle(
                            color: text.isEmpty ? p.ink2 : p.cardBg,
                            fontSize: 14,
                            fontWeight: FontWeight.w600,
                          ),
                        ),
                      );
                    },
                  ),
                ],
              ),
            ],
          ),
        ),
      ),
    );
  }
}

/// Inspiration stays in the tools list. Selecting an idea only fills a draft.
class _IdeasPage extends ConsumerStatefulWidget {
  const _IdeasPage();

  @override
  ConsumerState<_IdeasPage> createState() => _IdeasPageState();
}

class _IdeasPageState extends ConsumerState<_IdeasPage> {
  static const _all = '全部';
  String _filter = _all;
  bool _shuffling = false;
  String? _shuffleError;
  String? _generateError;

  Future<void> _shuffle() async {
    if (_shuffling) return;
    setState(() {
      _shuffling = true;
      _shuffleError = null;
    });
    try {
      await ref.read(dailySuggestionsProvider.notifier).shuffleKnowledge();
    } catch (_) {
      _shuffleError = '暂时没有可换的知识卡片，请稍后再试。';
    } finally {
      if (mounted) setState(() => _shuffling = false);
    }
  }

  Future<void> _generate() async {
    setState(() => _generateError = null);
    try {
      await ref.read(dailySuggestionsProvider.notifier).generateNow();
    } catch (_) {
      if (mounted) setState(() => _generateError = '生成失败，请稍后再试。');
    }
  }

  @override
  Widget build(BuildContext context) {
    final state = ref.watch(dailySuggestionsProvider);
    final source = ref.read(dailySuggestionsProvider.notifier);
    final groups = {
      '个性化': state.daily,
      '知识探索': state.knowledge,
      '能力探索': state.explore,
    }..removeWhere((_, cards) => cards.isEmpty);
    final selected = groups.length > 1 && groups.containsKey(_filter)
        ? _filter
        : _all;
    final items =
        groups[selected] ?? groups.values.expand((items) => items).toList();
    final p = DawnPalette.of(context);
    // A manual generation updates all model-backed groups in a single operation.
    final canGenerate = state.preferences.needsModel && selected == _all;
    final previous = state.lastGeneration;
    final now =
        ref.read(dailySuggestionDepsProvider).now?.call() ?? DateTime.now();
    final exhausted =
        previous?.manualRefreshRemaining == 0 &&
        previous?.date == formatLocalDate(now);
    final status = switch (previous) {
      _ when state.generating => '正在生成推荐…',
      _ when exhausted => '今天的生成次数已用完，明天可继续。',
      _ when state.providerMissing => '未找到可用模型，请在推荐设置中检查模型供应商。',
      DailySuggestionGenerationState(status: 'failed') => '上次生成失败，可稍后再试。',
      _ => _generateError,
    };
    return WorkbenchPage(
      title: '每日推荐',
      action: WorkbenchIcon(
        label: '推荐设置',
        icon: CupertinoIcons.slider_horizontal_3,
        onTap: () =>
            Navigator.of(context)
                .push(cupertinoRoute(const DailySuggestionsPage())),
      ),
      child: !state.loaded
          ? const Center(child: CupertinoActivityIndicator())
          : ListView(
              padding: const EdgeInsets.fromLTRB(16, 4, 16, 22),
              children: [
                if (groups.length > 1)
                  Wrap(
                    spacing: 4,
                    children: [
                      for (final label in [_all, ...groups.keys])
                        WorkbenchButton(
                          label: label,
                          selected: label == selected,
                          onTap: () => setState(() => _filter = label),
                          child: AnimatedContainer(
                            duration: workbenchMotion(context, 180),
                            padding: const EdgeInsets.symmetric(
                              horizontal: 10,
                              vertical: 7,
                            ),
                            decoration: BoxDecoration(
                              color: label == selected
                                  ? p.ink
                                  : p.ink.withValues(alpha: .055),
                              borderRadius: BorderRadius.circular(24),
                            ),
                            child: Text(
                              label,
                              style: TextStyle(
                                fontSize: 13,
                                fontWeight: FontWeight.w600,
                                color: label == selected ? p.cardBg : p.ink2,
                              ),
                            ),
                          ),
                        ),
                    ],
                  ),
                if (items.isNotEmpty || canGenerate)
                  WorkbenchCaption(
                    items.isEmpty ? '暂无推荐' : '${items.length} 张 · 轻点卡片填入草稿',
                    action: canGenerate && !exhausted
                        ? _IdeaRefresh(
                            title: '换一批',
                            label: '用模型生成一批新推荐',
                            busy: state.generating,
                            onTap: _generate,
                          )
                        : null,
                  ),
                if (canGenerate && status != null)
                  Padding(
                    padding: const EdgeInsets.fromLTRB(6, 0, 6, 10),
                    child: Semantics(
                      liveRegion: true,
                      child: Text(
                        status,
                        style: TextStyle(fontSize: 13, color: p.ink2),
                      ),
                    ),
                  ),
                if (items.isEmpty && !state.generating)
                  const Padding(
                    padding: EdgeInsets.only(top: 64),
                    child: IosEmptyHint(
                      icon: CupertinoIcons.lightbulb,
                      title: '今天的推荐已看完',
                      subtitle: '可以在右上角调整推荐内容',
                    ),
                  ),
                for (final item in items)
                  _IdeaCard(
                    key: ValueKey(item.id),
                    item: item,
                    onPick: () {
                      source.recordPick(item);
                      Navigator.of(context).pop(item.prompt);
                    },
                    onDismiss: () {
                      if (selected != _all && items.length == 1) {
                        setState(() => _filter = _all);
                      }
                      source.dismiss(item);
                    },
                    footer: item.isRandomKnowledge
                        ? _shuffleFooter(state.knowledgeShuffleRemaining)
                        : null,
                  ),
              ],
            ),
    );
  }

  Widget _shuffleFooter(int remaining) => Padding(
    padding: const EdgeInsets.symmetric(horizontal: 10),
    child: WorkbenchCaption(
      _shuffleError ?? (remaining > 0 ? '今天还可换 $remaining 次' : '今日换卡次数已用完'),
      action: remaining == 0
          ? null
          : _IdeaRefresh(
              title: '换一张',
              label: '换一张随机知识',
              busy: _shuffling,
              onTap: _shuffle,
            ),
    ),
  );
}

class _IdeaRefresh extends StatelessWidget {
  const _IdeaRefresh({
    required this.title,
    required this.label,
    required this.busy,
    required this.onTap,
  });
  final String title;
  final String label;
  final bool busy;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final p = DawnPalette.of(context);
    return WorkbenchButton(
      label: label,
      onTap: busy ? null : onTap,
      child: Row(
        mainAxisSize: MainAxisSize.min,
        spacing: 5,
        children: [
          if (busy)
            const CupertinoActivityIndicator(radius: 7)
          else
            Icon(CupertinoIcons.arrow_2_circlepath, color: p.ink, size: 16),
          Text(
            title,
            style: TextStyle(
              fontSize: 14,
              color: p.ink,
              fontWeight: FontWeight.w500,
            ),
          ),
        ],
      ),
    );
  }
}

class _IdeaCard extends StatelessWidget {
  const _IdeaCard({
    super.key,
    required this.item,
    required this.onPick,
    required this.onDismiss,
    this.footer,
  });

  final WorkSuggestion item;
  final VoidCallback onPick;
  final VoidCallback onDismiss;
  final Widget? footer;

  @override
  Widget build(BuildContext context) {
    final p = DawnPalette.of(context);
    final (icon, color, category) = switch (item.layer) {
      'daily' => (
        CupertinoIcons.sparkles,
        Color.lerp(p.indigo, p.ink, .2)!,
        suggestionTypeCopy[SuggestionType.fromKey(item.type)]?.label ?? '个性化推荐',
      ),
      'knowledge' => (
        CupertinoIcons.book,
        p.isDark ? const Color(0xff76dbca) : const Color(0xff087366),
        [
          item.knowledge?.source.label ?? '知识探索',
          if (item.knowledge?.disciplineLabel.isNotEmpty ?? false)
            item.knowledge!.disciplineLabel,
        ].join(' · '),
      ),
      _ => (
        CupertinoIcons.compass,
        p.isDark ? const Color(0xffc4afff) : const Color(0xff7050af),
        suggestionFeatureLabels[item.featureTag] ?? '能力探索',
      ),
    };
    final label = [
      category,
      if (item.isDaily && item.source == 'static') '内置',
      if (item.source == 'llm' && !item.isRandomKnowledge) 'AI',
    ].join(' · ');
    final content = WorkbenchButton(
      label: [
        label,
        item.title,
        if (item.description.isNotEmpty) item.description,
        '填入草稿',
      ].join('，'),
      onTap: onPick,
      child: Padding(
        padding: const EdgeInsets.fromLTRB(16, 14, 16, 16),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          spacing: 10,
          children: [
            Padding(
              // Leave room for the separate dismiss button, including at large text sizes.
              padding: const EdgeInsets.only(right: 34),
              child: Row(
                spacing: 8,
                children: [
                  Container(
                    padding: const EdgeInsets.all(5),
                    decoration: BoxDecoration(
                      color: color.withValues(alpha: .1),
                      borderRadius: BorderRadius.circular(8),
                    ),
                    child: Icon(icon, color: color, size: 16),
                  ),
                  Expanded(
                    child: Text(
                      label,
                      style: TextStyle(
                        color: color,
                        fontSize: 13,
                        fontWeight: FontWeight.w600,
                      ),
                    ),
                  ),
                ],
              ),
            ),
            Row(
              spacing: 12,
              children: [
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    spacing: 6,
                    children: [
                      Text(
                        item.title,
                        style: TextStyle(
                          fontSize: 17,
                          height: 1.35,
                          fontWeight: FontWeight.w600,
                          color: p.ink,
                        ),
                      ),
                      if (item.description.isNotEmpty)
                        Text(
                          item.description,
                          style: TextStyle(
                            fontSize: 14,
                            color: p.ink2,
                            height: 1.45,
                          ),
                        ),
                    ],
                  ),
                ),
                Icon(CupertinoIcons.square_pencil, color: color, size: 18),
              ],
            ),
          ],
        ),
      ),
    );
    return Padding(
      padding: const EdgeInsets.only(bottom: 12),
      child: WorkbenchPanel(
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Stack(
              children: [
                content,
                Positioned(
                  top: 5,
                  right: 4,
                  child: WorkbenchButton(
                    label: '不感兴趣，${item.title}',
                    onTap: onDismiss,
                    child: Icon(CupertinoIcons.xmark, size: 14, color: p.ink2),
                  ),
                ),
              ],
            ),
            if (footer != null) const WorkbenchDivider(),
            ?footer,
          ],
        ),
      ),
    );
  }
}

class WorkbenchTasks extends ConsumerWidget {
  const WorkbenchTasks({
    super.key,
    required this.onConversation,
    required this.onStudio,
  });

  final ValueChanged<ConversationMeta> onConversation;
  final VoidCallback onStudio;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    ref.watch(chatProvider);
    final chat = ref.read(chatProvider.notifier);
    final running = chat.runningConversationIds;
    final items =
        ref.watch(conversationsProvider).value ?? const <ConversationMeta>[];
    final activeChats = running
        .map(
          (id) =>
              items.where((c) => c.id == id).firstOrNull ??
              ConversationMeta(id: id, title: '运行中的对话', updatedAt: ''),
        )
        .where((c) => !c.isGroup)
        .toList();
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
      final subtitle = tool == null
          ? '正在生成回复'
          : TaskSummary(tool).subtitle(active: active);
      final failed = tool?.isError == true;
      return IosRow(
        icon: failed
            ? CupertinoIcons.exclamationmark_circle
            : CupertinoIcons.chat_bubble,
        iconColor: failed ? iosRed : iosBlue,
        title: c.title.isEmpty ? '新对话' : c.title,
        subtitle: subtitle,
        trailing: active
            ? CupertinoActivityIndicator(color: p.indigo, radius: 7)
            : null,
        onTap: () => open(() => onConversation(c)),
      );
    }

    final recent = items
        .where((c) {
          if (c.isGroup || running.contains(c.id)) return false;
          final tool = chat.latestExecution(c.id);
          return tool != null &&
              tool.imageStatus != 'waiting' &&
              tool.imageStatus != 'queued';
        })
        .take(8)
        .toList();
    final count = activeChats.length + activeImages.length;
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
                for (final c in activeChats) session(c, active: true),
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
              header: '对话执行记录',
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
