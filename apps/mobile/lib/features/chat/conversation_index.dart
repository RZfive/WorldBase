import 'dart:async';

import 'package:flutter/cupertino.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../../core/glass.dart';
import '../../core/ios_ui.dart';
import '../../core/providers.dart';
import 'workbench_chrome.dart';

enum HistoryShortcut { groups, tools, tasks, settings }

enum _ActivityFilter {
  attention('待处理'),
  running('进行中'),
  unread('未读');

  const _ActivityFilter(this.label);
  final String label;

  static _ActivityFilter? of(ConversationActivity? status) => switch (status) {
    ConversationActivity.approval || ConversationActivity.question => attention,
    ConversationActivity.generating ||
    ConversationActivity.reviewing => running,
    ConversationActivity.unread => unread,
    _ => null,
  };
}

Color _activityColor(_ActivityFilter filter, DawnPalette p) => switch (filter) {
  _ActivityFilter.attention =>
    p.isDark ? const Color(0xffffc471) : const Color(0xff8a4800),
  _ActivityFilter.running => p.indigo,
  _ActivityFilter.unread =>
    p.isDark ? const Color(0xff73d9b6) : const Color(0xff087253),
};

class _ActivityLabel extends StatelessWidget {
  const _ActivityLabel(this.activity);
  final ConversationActivity activity;

  @override
  Widget build(BuildContext context) {
    final p = DawnPalette.of(context);
    final action = _activityColor(_ActivityFilter.attention, p);
    final (label, icon, color) = switch (activity) {
      ConversationActivity.approval => (
        '待审核',
        CupertinoIcons.exclamationmark_shield_fill,
        action,
      ),
      ConversationActivity.question => (
        '待回答',
        CupertinoIcons.question_circle_fill,
        action,
      ),
      ConversationActivity.reviewing => (
        'AI 审核中',
        CupertinoIcons.shield_lefthalf_fill,
        p.indigo,
      ),
      ConversationActivity.generating => ('生成中', null, p.indigo),
      ConversationActivity.unread => (
        '已完成 · 未读',
        CupertinoIcons.checkmark_circle_fill,
        _activityColor(_ActivityFilter.unread, p),
      ),
      ConversationActivity.failed => (
        '失败',
        CupertinoIcons.exclamationmark_circle_fill,
        p.isDark ? const Color(0xffff8980) : const Color(0xffbc342d),
      ),
      ConversationActivity.stopped => (
        '已停止',
        CupertinoIcons.stop_circle,
        p.ink2,
      ),
    };
    return ConstrainedBox(
      constraints: const BoxConstraints(maxWidth: 112),
      child: FittedBox(
        fit: BoxFit.scaleDown,
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            if (icon != null)
              Icon(icon, size: 14, color: color)
            else
              CupertinoActivityIndicator(
                radius: 6,
                color: color,
                animating: !MediaQuery.disableAnimationsOf(context),
              ),
            const SizedBox(width: 4),
            Text(
              label,
              style: TextStyle(
                color: color,
                fontWeight: FontWeight.w600,
                fontSize: 12,
              ),
            ),
          ],
        ),
      ),
    );
  }
}

/// Owned by the chat shell so that opening a drawer, folding and resizing
/// all keep the same filter and reading position.
class HistoryViewState {
  final search = TextEditingController();
  final pinned = <String>{};
  final archived = <String>{};
  final savedRows = <String, ConversationMeta>{};
  bool showArchive = false;
  double offset = 0;
  SharedPreferences? _prefs;

  Future<void> restore() async {
    if (_prefs != null) return;
    final prefs = await SharedPreferences.getInstance();
    pinned.addAll(prefs.getStringList('chat.pinned') ?? const []);
    archived.addAll(prefs.getStringList('chat.archived') ?? const []);
    _prefs = prefs;
  }

  Future<void> save() async {
    final prefs = _prefs;
    if (prefs == null) return;
    await prefs.setStringList('chat.pinned', pinned.toList());
    await prefs.setStringList('chat.archived', archived.toList());
  }

  void dispose() => search.dispose();
}

class ConversationIndex extends ConsumerStatefulWidget {
  const ConversationIndex({
    super.key,
    required this.view,
    required this.drafts,
    required this.onSelect,
    required this.onNew,
    required this.onClose,
    required this.onShortcut,
    required this.onDeleted,
    this.activeId,
    this.persistent = false,
  });

  final HistoryViewState view;
  final String? activeId;
  final Map<String, ConversationMeta> drafts;
  final ValueChanged<ConversationMeta> onSelect;
  final VoidCallback onNew;
  final VoidCallback? onClose;
  final ValueChanged<HistoryShortcut> onShortcut;
  final ValueChanged<String> onDeleted;
  final bool persistent;

  @override
  ConsumerState<ConversationIndex> createState() => _ConversationIndexState();
}

class _ConversationIndexState extends ConsumerState<ConversationIndex> {
  HistoryViewState get view => widget.view;
  String get _query => view.search.text.trim();
  late final _scroll = ScrollController(
    initialScrollOffset: view.offset,
    keepScrollOffset: false,
  );
  Timer? _debounce;
  final _results = <ConversationMeta>[];
  bool _moreMatches = true;
  bool _resolving = false;
  bool _resolveAgain = false;
  bool _busy = false;
  bool _failed = false;
  _ActivityFilter? _filter;
  int _revision = 0;
  late String _lastQuery;

  @override
  void initState() {
    super.initState();
    _scroll.addListener(_moved);
    _lastQuery = _query;
    view.search.addListener(_onSearch);
    unawaited(_restore());
    if (_query.isNotEmpty) _load();
  }

  Future<void> _restore() async {
    try {
      await view.restore();
      if (!mounted) return;
      setState(() {});
      await _resolveSaved();
    } catch (_) {
      // A missing preferences plugin must never block access to the chats.
    }
  }

  Future<void> _resolveSaved() async {
    if (_resolving) {
      // Preferences can restore unread IDs after a pinned lookup starts.
      _resolveAgain = true;
      return;
    }
    final selected = {
      ...view.pinned,
      if (view.showArchive) ...view.archived,
      ...ref.read(conversationActivitiesProvider).keys,
    };
    if (selected.isEmpty) return;
    _resolving = true;
    try {
      final history = await ref.read(conversationsProvider.future);
      if (!mounted) return;
      selected.removeAll(history.map((e) => e.id));
      selected.removeAll(view.savedRows.keys);
      final missing = selected.toList();
      for (int i = 0; i < missing.length; i += ConversationsNotifier.pageSize) {
        final ids = missing
            .skip(i)
            .take(ConversationsNotifier.pageSize)
            .toList();
        final page = await ref.read(conversationsProvider.notifier).lookup(ids);
        if (!mounted) return;
        setState(() {
          for (final c in page) {
            if (selected.contains(c.id) &&
                (view.pinned.contains(c.id) ||
                    view.archived.contains(c.id) ||
                    ref
                        .read(conversationActivitiesProvider)
                        .containsKey(c.id))) {
              view.savedRows[c.id] = c;
            }
          }
        });
      }
    } catch (_) {
      // Keep the visible history usable when a background lookup fails.
    } finally {
      _resolving = false;
      if (_resolveAgain && mounted) {
        _resolveAgain = false;
        unawaited(_resolveSaved());
      }
    }
  }

  @override
  void dispose() {
    view.search.removeListener(_onSearch);
    _scroll.dispose();
    _debounce?.cancel();
    super.dispose();
  }

  void _moved() {
    view.offset = _scroll.offset.clamp(0, double.infinity);
    if (_scroll.position.extentAfter < 220 && _hasMore && !_busy && !_failed) {
      _load();
    }
  }

  bool get _hasMore => _query.isEmpty
      ? _filter == null && ref.read(conversationsProvider.notifier).hasMore
      : _moreMatches;

  void _onSearch() {
    if (_lastQuery == _query) return;
    _lastQuery = _query;
    _queryChanged();
  }

  void _queryChanged() {
    _revision++;
    _debounce?.cancel();
    setState(() {
      _busy = _query.isNotEmpty;
      _moreMatches = true;
      _failed = false;
      _results.clear();
      view.offset = 0;
    });
    if (_scroll.hasClients) _scroll.jumpTo(0);
    if (_query.isNotEmpty) {
      _debounce = Timer(const Duration(milliseconds: 220), _load);
    }
  }

  Future<void> _load() async {
    final revision = ++_revision;
    final source = ref.read(conversationsProvider.notifier);
    setState(() {
      _busy = true;
      _failed = false;
    });
    try {
      if (_query.isEmpty) {
        await source.loadNext();
      } else {
        final matches = await source.search(_query, _results.length);
        if (!mounted || revision != _revision) return;
        _results.addAll(matches);
        _moreMatches = matches.length == ConversationsNotifier.pageSize;
      }
    } catch (_) {
      if (mounted && revision == _revision) _failed = true;
    } finally {
      if (mounted && revision == _revision) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final p = DawnPalette.of(context);
    final history = ref.watch(conversationsProvider);
    final activities = ref.watch(conversationActivitiesProvider);
    ref.listen(conversationActivitiesProvider, (previous, next) {
      if (_filter != null &&
          !next.entries.any(
            (entry) =>
                view.archived.contains(entry.key) == view.showArchive &&
                _ActivityFilter.of(entry.value) == _filter,
          )) {
        _filter = null;
      }
      if (next.keys.any((id) => previous?.containsKey(id) != true)) {
        unawaited(_resolveSaved());
      }
    });
    final counts = <_ActivityFilter, int>{};
    for (final entry in activities.entries) {
      if (view.archived.contains(entry.key) != view.showArchive) continue;
      final filter = _ActivityFilter.of(entry.value);
      if (filter != null) counts[filter] = (counts[filter] ?? 0) + 1;
    }
    final selectedFilter = counts.containsKey(_filter) ? _filter : null;
    final narrow = widget.persistent;
    return LayoutBuilder(
      builder: (context, box) {
        final short = box.maxHeight < 235;
        return ColoredBox(
          color: p.isDark ? const Color(0xff191a1e) : const Color(0xfffafbfc),
          child: Column(
            children: [
              if (!short)
                Padding(
                  padding: const EdgeInsets.symmetric(
                    horizontal: 8,
                    vertical: 3,
                  ),
                  child: Row(
                    children: [
                      if (widget.onClose != null)
                        WorkbenchIcon(
                          icon: narrow
                              ? CupertinoIcons.sidebar_left
                              : CupertinoIcons.chevron_left,
                          label: narrow ? '收起侧栏' : '回到当前对话',
                          onTap: widget.onClose!,
                        )
                      else
                        const SizedBox(width: 44),
                      Expanded(
                        child: Text(
                          '我的对话',
                          textAlign: TextAlign.center,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: TextStyle(
                            color: p.ink,
                            fontSize: 17,
                            fontWeight: FontWeight.w600,
                          ),
                        ),
                      ),
                      if (narrow)
                        const SizedBox(width: 44)
                      else
                        WorkbenchIcon(
                          icon: CupertinoIcons.square_pencil,
                          label: '新对话',
                          onTap: widget.onNew,
                        ),
                    ],
                  ),
                ),
              Padding(
                padding: EdgeInsets.symmetric(
                  horizontal: narrow ? 10 : 16,
                  vertical: 4,
                ),
                child: Row(
                  children: [
                    if (short && widget.onClose != null)
                      WorkbenchButton(
                        label: '关闭列表',
                        onTap: widget.onClose,
                        child: Icon(
                          CupertinoIcons.chevron_left,
                          size: 17,
                          color: p.ink,
                        ),
                      ),
                    Expanded(
                      child: CupertinoSearchTextField(
                        controller: view.search,
                        placeholder: '搜索标题或消息',
                        padding: const EdgeInsets.symmetric(
                          vertical: 9,
                          horizontal: 6,
                        ),
                        style: TextStyle(color: p.ink, fontSize: 15),
                        placeholderStyle: TextStyle(
                          color: p.ink2,
                          fontSize: 14,
                        ),
                        backgroundColor: p.ink.withValues(alpha: .055),
                        borderRadius: BorderRadius.circular(12),
                      ),
                    ),
                  ],
                ),
              ),
              if (!short)
                Padding(
                  padding: const EdgeInsets.symmetric(horizontal: 6),
                  child: Row(
                    children: [
                      for (final (action, label, icon) in const [
                        (HistoryShortcut.groups, '群聊', CupertinoIcons.person_2),
                        (
                          HistoryShortcut.tools,
                          '工具库',
                          CupertinoIcons.square_grid_2x2,
                        ),
                        (
                          HistoryShortcut.tasks,
                          '任务',
                          CupertinoIcons.check_mark_circled,
                        ),
                        (
                          HistoryShortcut.settings,
                          '我的',
                          CupertinoIcons.person_crop_circle,
                        ),
                      ])
                        Expanded(
                          child: WorkbenchButton(
                            label: label,
                            onTap: () => widget.onShortcut(action),
                            child: FittedBox(
                              fit: BoxFit.scaleDown,
                              child: Flex(
                                direction: box.maxWidth < 300
                                    ? Axis.vertical
                                    : Axis.horizontal,
                                mainAxisSize: MainAxisSize.min,
                                children: [
                                  Icon(icon, color: p.ink2, size: 16),
                                  const SizedBox(height: 3, width: 5),
                                  Text(
                                    label,
                                    style: TextStyle(
                                      color: p.ink,
                                      fontSize: narrow ? 12 : 13,
                                    ),
                                  ),
                                ],
                              ),
                            ),
                          ),
                        ),
                    ],
                  ),
                ),
              Container(height: .5, color: p.separator),
              if (counts.isNotEmpty && (!short || selectedFilter != null))
                Row(
                  mainAxisAlignment: MainAxisAlignment.center,
                  children: [
                    for (final filter in _ActivityFilter.values)
                      if (counts[filter] case final count?)
                        Flexible(child: _filterButton(filter, count, p)),
                  ],
                ),
              Expanded(
                child: _entries(
                  p,
                  history.value ?? const [],
                  activities,
                  selectedFilter,
                  history.isLoading,
                  history.hasError,
                ),
              ),
            ],
          ),
        );
      },
    );
  }

  Widget _filterButton(_ActivityFilter filter, int count, DawnPalette p) {
    final active = _filter == filter;
    final color = _activityColor(filter, p);
    return WorkbenchButton(
      label: '${active ? '取消筛选' : '筛选'}${filter.label}，$count 个对话',
      selected: active,
      onTap: () {
        setState(() => _filter = active ? null : filter);
        if (_scroll.hasClients) _scroll.jumpTo(0);
      },
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 3),
        child: Container(
          decoration: BoxDecoration(
            color: color.withValues(alpha: active ? .18 : .065),
            borderRadius: BorderRadius.circular(9),
            border: Border.all(color: active ? color : const Color(0x00000000)),
          ),
          padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 5),
          child: FittedBox(
            fit: BoxFit.scaleDown,
            child: Text(
              '${filter.label} $count',
              style: TextStyle(
                color: color,
                fontSize: 12,
                fontWeight: FontWeight.w600,
              ),
            ),
          ),
        ),
      ),
    );
  }

  Widget _entries(
    DawnPalette p,
    List<ConversationMeta> history,
    Map<String, ConversationActivity> activities,
    _ActivityFilter? filter,
    bool loading,
    bool loadFailed,
  ) {
    final query = _query.toLowerCase();
    bool matches(ConversationMeta c) => c.title.toLowerCase().contains(query);
    final all = <String, ConversationMeta>{
      for (final c in widget.drafts.values.where(matches)) c.id: c,
      for (final c in view.savedRows.values.where(matches)) c.id: c,
      for (final c in history.where(matches)) c.id: c,
      for (final c in _results) c.id: c,
    };
    final now = DateTime.now();
    final today = DateTime.utc(now.year, now.month, now.day);
    final groups = <String, List<ConversationMeta>>{
      '置顶': [],
      '今天': [],
      '昨天': [],
      '过去 7 天': [],
      '更早': [],
    };
    for (final c in all.values) {
      if (view.archived.contains(c.id) != view.showArchive) continue;
      if (filter != null && _ActivityFilter.of(activities[c.id]) != filter) {
        continue;
      }
      final when = DateTime.tryParse(c.updatedAt)?.toLocal();
      final days = when == null
          ? 8
          : today
                .difference(DateTime.utc(when.year, when.month, when.day))
                .inDays;
      final section = view.pinned.contains(c.id)
          ? '置顶'
          : days <= 0
          ? '今天'
          : days == 1
          ? '昨天'
          : days <= 7
          ? '过去 7 天'
          : '更早';
      groups[section]!.add(c);
    }
    final entries = <Object>[];
    for (final group in groups.entries) {
      if (group.value.isEmpty) continue;
      entries.add(group.key);
      entries.addAll(group.value);
    }
    final empty = entries.isEmpty;
    if (empty) entries.add(view.showArchive ? '已归档' : '对话');
    final more = _hasMore || _failed || (loadFailed && history.isEmpty);
    return ListView.builder(
      key: const ValueKey('conversation-index'),
      controller: _scroll,
      padding: const EdgeInsets.only(bottom: 12),
      keyboardDismissBehavior: ScrollViewKeyboardDismissBehavior.onDrag,
      itemCount: entries.length + 1,
      itemBuilder: (context, index) {
        if (index == entries.length) {
          if (_busy || loading) {
            return const Padding(
              padding: EdgeInsets.all(16),
              child: CupertinoActivityIndicator(),
            );
          }
          if (more) {
            return CupertinoButton(
              onPressed: () => loadFailed && _query.isEmpty
                  ? ref.read(conversationsProvider.notifier).refresh()
                  : _load(),
              child: Text(
                _failed || loadFailed ? '加载失败，重试' : '加载更多',
                style: const TextStyle(fontSize: 13),
              ),
            );
          }
          if (!empty) return const SizedBox.shrink();
          return Padding(
            padding: const EdgeInsets.all(24),
            child: Text(
              query.isNotEmpty || filter != null
                  ? '没有匹配的对话'
                  : view.showArchive
                  ? '没有归档的对话'
                  : '还没有对话',
              textAlign: TextAlign.center,
              style: TextStyle(fontSize: 14, color: p.ink2),
            ),
          );
        }
        final entry = entries[index];
        if (entry is String) {
          return Padding(
            padding: const EdgeInsets.only(left: 16, right: 8),
            child: SizedBox(
              height: index == 0 ? 44 : 32,
              child: Row(
                children: [
                  Expanded(
                    child: Text(
                      entry,
                      style: TextStyle(
                        fontSize: 12,
                        color: p.ink2,
                        fontWeight: FontWeight.w500,
                      ),
                    ),
                  ),
                  if (index == 0)
                    WorkbenchButton(
                      label: view.showArchive ? '全部对话' : '已归档',
                      onTap: () {
                        setState(() {
                          _filter = null;
                          view.showArchive = !view.showArchive;
                        });
                        if (view.showArchive) unawaited(_resolveSaved());
                        _scroll.jumpTo(0);
                      },
                      child: Padding(
                        padding: const EdgeInsets.symmetric(horizontal: 7),
                        child: Text(
                          view.showArchive ? '全部对话' : '已归档',
                          style: TextStyle(fontSize: 12, color: p.ink2),
                        ),
                      ),
                    ),
                ],
              ),
            ),
          );
        }
        final c = entry as ConversationMeta;
        return _row(c, activities[c.id], p, now);
      },
    );
  }

  Widget _row(
    ConversationMeta c,
    ConversationActivity? activity,
    DawnPalette p,
    DateTime now,
  ) {
    final selected = c.id == widget.activeId;
    final needsAction =
        _ActivityFilter.of(activity) == _ActivityFilter.attention;
    final draft = widget.drafts.containsKey(c.id);
    final date = DateTime.tryParse(c.updatedAt)?.toLocal();
    String two(int n) => n.toString().padLeft(2, '0');
    final stamp = date == null
        ? ''
        : date.year == now.year &&
              date.month == now.month &&
              date.day == now.day
        ? '${two(date.hour)}:${two(date.minute)}'
        : '${date.month}/${date.day}';
    final title = c.title.isEmpty ? '未命名对话' : c.title;
    return Container(
      key: ValueKey('history-${c.id}'),
      margin: const EdgeInsets.symmetric(horizontal: 6),
      decoration: BoxDecoration(
        color: selected ? iosBlue.withValues(alpha: .09) : null,
        borderRadius: BorderRadius.circular(11),
      ),
      child: Row(
        children: [
          Expanded(
            child: GestureDetector(
              behavior: HitTestBehavior.opaque,
              onTap: () => widget.onSelect(c),
              onLongPress: () => _actions(c),
              child: Container(
                constraints: const BoxConstraints(minHeight: 44),
                padding: const EdgeInsets.only(left: 10),
                child: Row(
                  children: [
                    if (c.isGroup || c.forkedFrom != null) ...[
                      Icon(
                        c.isGroup
                            ? CupertinoIcons.person_2
                            : CupertinoIcons.arrow_branch,
                        size: 14,
                        color: p.ink2,
                      ),
                      const SizedBox(width: 5),
                    ],
                    Expanded(
                      child: Text(
                        title,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(
                          fontSize: 15,
                          color: p.ink,
                          fontWeight:
                              selected ||
                                  needsAction ||
                                  activity == ConversationActivity.unread
                              ? FontWeight.w600
                              : FontWeight.w400,
                        ),
                      ),
                    ),
                    const SizedBox(width: 6),
                    if (activity != null)
                      _ActivityLabel(activity)
                    else
                      Text(
                        draft ? '草稿' : stamp,
                        style: TextStyle(
                          color: draft ? iosBlue : p.ink2,
                          fontSize: 11,
                        ),
                      ),
                  ],
                ),
              ),
            ),
          ),
          WorkbenchButton(
            label: '管理$title',
            onTap: () => _actions(c),
            child: Icon(CupertinoIcons.ellipsis, size: 16, color: p.ink2),
          ),
        ],
      ),
    );
  }

  Future<void> _actions(ConversationMeta c) async {
    final pinned = view.pinned.contains(c.id);
    final archived = view.archived.contains(c.id);
    final draft = c.id.startsWith('draft:');
    final action = await showCupertinoModalPopup<String>(
      context: context,
      builder: (ctx) => CupertinoActionSheet(
        title: Text(c.title, maxLines: 2, overflow: TextOverflow.ellipsis),
        actions: [
          if (!draft && !archived)
            CupertinoActionSheetAction(
              onPressed: () => Navigator.pop(ctx, 'pin'),
              child: Text(pinned ? '取消置顶' : '置顶'),
            ),
          if (!draft) ...[
            CupertinoActionSheetAction(
              onPressed: () => Navigator.pop(ctx, 'rename'),
              child: const Text('重命名'),
            ),
            CupertinoActionSheetAction(
              onPressed: () => Navigator.pop(ctx, 'archive'),
              child: Text(archived ? '移回我的对话' : '归档'),
            ),
          ],
          CupertinoActionSheetAction(
            isDestructiveAction: true,
            onPressed: () => Navigator.pop(ctx, 'delete'),
            child: Text(draft ? '删除草稿' : '删除对话'),
          ),
        ],
        cancelButton: CupertinoActionSheetAction(
          onPressed: () => Navigator.pop(ctx),
          child: const Text('取消'),
        ),
      ),
    );
    if (action == null || !mounted) return;
    try {
      switch (action) {
        case 'pin':
          if (!view.pinned.remove(c.id)) {
            view.pinned.add(c.id);
            view.savedRows[c.id] = c;
          } else {
            view.savedRows.remove(c.id);
          }
          if (!pinned && _scroll.hasClients) _scroll.jumpTo(0);
        case 'archive':
          _filter = null;
          if (!view.archived.remove(c.id)) {
            view.archived.add(c.id);
            view.savedRows[c.id] = c;
          } else {
            view.savedRows.remove(c.id);
          }
          view.pinned.remove(c.id);
        case 'delete':
          final confirmed = await showCupertinoDialog<bool>(
            context: context,
            builder: (ctx) => CupertinoAlertDialog(
              title: Text(draft ? '删除这份草稿？' : '删除这段对话？'),
              content: const Text('删除后无法恢复。'),
              actions: [
                CupertinoDialogAction(
                  onPressed: () => Navigator.pop(ctx),
                  child: const Text('取消'),
                ),
                CupertinoDialogAction(
                  isDestructiveAction: true,
                  onPressed: () => Navigator.pop(ctx, true),
                  child: const Text('删除'),
                ),
              ],
            ),
          );
          if (confirmed != true || !mounted) return;
          if (!draft) {
            await ref.read(chatProvider.notifier).deleteConversation(c.id);
          }
          if (!mounted) return;
          view.pinned.remove(c.id);
          view.archived.remove(c.id);
          view.savedRows.remove(c.id);
          widget.onDeleted(c.id);
          if (_query.isNotEmpty) _queryChanged();
        case 'rename':
          var name = c.title;
          final title = await showCupertinoDialog<String>(
            context: context,
            builder: (ctx) => CupertinoAlertDialog(
              title: const Text('重命名对话'),
              content: Padding(
                padding: const EdgeInsets.only(top: 10),
                child: CupertinoTextFormFieldRow(
                  padding: EdgeInsets.zero,
                  initialValue: c.title,
                  maxLength: 80,
                  autofocus: true,
                  onChanged: (value) => name = value,
                ),
              ),
              actions: [
                CupertinoDialogAction(
                  onPressed: () => Navigator.pop(ctx),
                  child: const Text('取消'),
                ),
                CupertinoDialogAction(
                  onPressed: () => Navigator.pop(ctx, name.trim()),
                  child: const Text('保存'),
                ),
              ],
            ),
          );
          if (title == null || title.isEmpty || title == c.title || !mounted) {
            return;
          }
          await HarnessClient.instance.renameConversation(c.id, title);
          if (!mounted) return;
          await ref.read(conversationsProvider.notifier).refresh();
          if (!mounted) return;
          view.savedRows.remove(c.id);
          await _resolveSaved();
          if (mounted && _query.isNotEmpty) _queryChanged();
      }
      if (!mounted) return;
      setState(() {});
      await view.save();
    } catch (_) {
      if (!mounted) return;
      await showCupertinoDialog<void>(
        context: context,
        builder: (ctx) => CupertinoAlertDialog(
          title: const Text('未能保存更改'),
          content: const Text('请检查本机服务后重试。'),
          actions: [
            CupertinoDialogAction(
              onPressed: () => Navigator.pop(ctx),
              child: const Text('好'),
            ),
          ],
        ),
      );
    }
  }
}
