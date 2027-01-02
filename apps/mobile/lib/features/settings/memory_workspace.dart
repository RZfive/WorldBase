import 'dart:async';

import 'package:flutter/cupertino.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../core/glass.dart';
import '../../core/ios_ui.dart';
import '../../core/memory_compaction.dart';
import '../../core/providers.dart';
import '../../core/workbench.dart';
import 'memory_entry.dart';
import 'memory_controls.dart';
import 'memory_reflections.dart';

class MemoryWorkspace extends ConsumerStatefulWidget {
  const MemoryWorkspace({
    super.key,
    required this.client,
    this.scopeNames = const {},
  });

  final HarnessClient client;
  final Map<(String, String), String> scopeNames;

  @override
  ConsumerState<MemoryWorkspace> createState() => _MemoryWorkspaceState();
}

class _MemoryWorkspaceState extends ConsumerState<MemoryWorkspace> {
  static const _pageSize = 200;
  final _query = TextEditingController();
  final _scroll = ScrollController();
  Timer? _debounce;
  int _generation = 0;
  int _indexRequest = 0;
  int _limit = _pageSize;
  String _filter = 'all';
  List<WorkspaceMemoryEntry>? _entries;
  List<MemoryInsight> _insights = const [];
  bool _firstLoad = true;
  bool _overviewPartial = false;
  Map<String, dynamic>? _preferences;
  Map<String, dynamic>? _index;
  bool _more = false;
  bool _loading = true;
  bool _failed = false;
  bool _saving = false;
  bool _compacting = false;
  String _compactProgress = '';

  @override
  void initState() {
    super.initState();
    _load();
    _resumeCompaction();
  }

  @override
  void dispose() {
    _debounce?.cancel();
    _query.dispose();
    _scroll.dispose();
    super.dispose();
  }

  void _search(String text, {bool immediate = false}) {
    _debounce?.cancel();
    // A previous reply must never replace the next search during debounce.
    _generation++;
    setState(() {
      if (_filter == 'overview' && text.trim().isNotEmpty) _filter = 'all';
      _limit = _pageSize;
      _entries = null;
      _more = false;
      _loading = true;
      _failed = false;
    });
    if (_scroll.hasClients) _scroll.jumpTo(0);
    if (immediate || text.trim().isEmpty) {
      _load(refreshIndex: false);
    } else {
      _debounce = Timer(
        const Duration(milliseconds: 240),
        () => _load(refreshIndex: false),
      );
    }
  }

  Future<void> _readIndex() async {
    final request = ++_indexRequest;
    Map<String, dynamic>? status;
    try {
      final prefs = await widget.client.memoryPreferences();
      if (mounted && request == _indexRequest) {
        setState(() => _preferences = prefs);
      }
    } catch (_) {
      // Older hosts can still display and edit the catalog.
    }
    try {
      status = await widget.client.memoryIndexStatus();
    } catch (_) {
      // Index availability is independent of access to the local catalog.
    }
    if (mounted && request == _indexRequest) {
      setState(() => _index = status ?? const {});
    }
  }

  Future<void> _load({bool refreshIndex = true}) async {
    if (!mounted) return;
    _debounce?.cancel();
    final version = ++_generation;
    final query = _query.text.trim();
    if (refreshIndex) _readIndex();
    setState(() {
      _loading = true;
      _failed = false;
    });
    try {
      // memory.list has a limit but no cursor. Ask for one extra row so
      // filtered counts never claim to cover more than the loaded window.
      final library = await widget.client.memoryLibrary(
        query: query.isEmpty ? null : query,
        limit: _limit + 1,
      );
      if (!mounted || version != _generation) return;
      final results = library.entries;
      setState(() {
        _more = results.length > _limit;
        _entries = results
            .take(_limit)
            .where((e) => e.status != 'deleted')
            .toList();
        final visible = _entries!.map((e) => e.id).toSet();
        _insights = library.insights
            .where(
              (i) =>
                  i.sources.isNotEmpty &&
                  i.sources.every(
                    (e) => visible.contains(e.id) && e.inactiveReason == null,
                  ),
            )
            .toList();
        _overviewPartial = library.partial;
        if (_firstLoad && _insights.isNotEmpty && query.isEmpty) {
          _filter = 'overview';
        }
        _firstLoad = false;
        if (_filter == 'overview' && _insights.isEmpty) _filter = 'all';
        _loading = false;
      });
    } catch (_) {
      if (!mounted || version != _generation) return;
      setState(() {
        _entries = null;
        _insights = const [];
        _more = false;
        _loading = false;
        _failed = true;
      });
    }
  }

  Future<void> _resumeCompaction() async {
    try {
      final status = await widget.client.memoryCompactionStatus();
      final id = status['id'];
      if (mounted &&
          !_compacting &&
          id is String &&
          status['status'] == 'running') {
        await _observeCompaction(id: id);
      }
    } catch (_) {
      // The memory list remains usable even while the local service reconnects.
    }
  }

  Future<void> _runCompaction() async {
    if (_compacting) return;
    final target = ref.read(chatTargetProvider);
    final confirmed = await showCupertinoDialog<bool>(
      context: context,
      builder: (ctx) => CupertinoAlertDialog(
        title: const Text('AI 整理记忆'),
        content: Padding(
          padding: const EdgeInsets.only(top: 8),
          child: Text(
            '将符合条件的记忆分批发送给 ${target.label}，可能产生费用。整理范围不受当前筛选影响。'
            '模型会合并、改写或删除重复和无效内容，结果自动保存。个人记忆和置顶内容不会发送。',
            style: const TextStyle(fontSize: 13),
          ),
        ),
        actions: [
          CupertinoDialogAction(
            onPressed: () => Navigator.pop(ctx, false),
            child: const Text('取消'),
          ),
          CupertinoDialogAction(
            isDefaultAction: true,
            onPressed: () => Navigator.pop(ctx, true),
            child: const Text('开始整理'),
          ),
        ],
      ),
    );
    if (confirmed != true || !mounted || _compacting) return;
    await _observeCompaction(target: target);
  }

  Future<void> _observeCompaction({String? id, ChatTarget? target}) async {
    setState(() {
      _compacting = true;
      _compactProgress = '正在扫描记忆…';
    });
    final client = widget.client;
    try {
      final task =
          id ??
          await client.startMemoryCompaction(
            providerId: target?.providerId,
            model: target?.model,
          );
      await for (final update in observeMemoryCompaction(
        task,
        read: client.memoryCompactionStatus,
        isVisible: () => mounted,
      )) {
        if (!mounted) return;
        setState(() => _compactProgress = update.label);
        if (update.result != null) {
          await _load();
          if (mounted && ModalRoute.of(context)?.isCurrent == true) {
            _showCompactResult(update.result!);
          }
        }
      }
    } catch (error) {
      if (mounted && ModalRoute.of(context)?.isCurrent == true) {
        await showCupertinoDialog<void>(
          context: context,
          builder: (ctx) => CupertinoAlertDialog(
            title: const Text('整理未完成'),
            content: Text(
              error is CompactionFailure
                  ? error.message
                  : '请稍后重新打开记忆查看进度。手机不会自动重试。',
            ),
            actions: [
              CupertinoDialogAction(
                isDefaultAction: true,
                onPressed: () => Navigator.pop(ctx),
                child: const Text('好'),
              ),
            ],
          ),
        );
      }
    } finally {
      if (mounted) {
        setState(() {
          _compacting = false;
          _compactProgress = '';
        });
      }
    }
  }

  void _showCompactResult(Map<String, dynamic> result) {
    int readInt(String key) => (result[key] as num?)?.toInt() ?? 0;
    showCupertinoDialog<void>(
      context: context,
      builder: (ctx) => CupertinoAlertDialog(
        title: const Text('整理完成'),
        content: Padding(
          padding: const EdgeInsets.only(top: 8),
          child: Text(
            '扫描 ${readInt('scanned')} 条 · 删除 '
            '${readInt('removedUseless')} 条 · '
            '合并 ${readInt('merged')} 条 · 更新 ${readInt('updated')} 条',
            style: const TextStyle(fontSize: 13),
          ),
        ),
        actions: [
          CupertinoDialogAction(
            isDefaultAction: true,
            onPressed: () => Navigator.pop(ctx),
            child: const Text('好'),
          ),
        ],
      ),
    );
  }

  Future<void> _saveChange(Future<bool> Function() change) async {
    if (_saving) return;
    setState(() => _saving = true);
    try {
      if (!await change()) throw StateError('missing memory');
    } catch (_) {
      if (!mounted) return;
      await showCupertinoDialog<void>(
        context: context,
        builder: (ctx) => CupertinoAlertDialog(
          title: const Text('未能确认更改'),
          content: const Text('这条记忆可能已变更。请刷新后检查。'),
          actions: [
            CupertinoDialogAction(
              onPressed: () => Navigator.pop(ctx),
              child: const Text('刷新'),
            ),
          ],
        ),
      );
    } finally {
      if (mounted) {
        setState(() => _saving = false);
        await _load();
      }
    }
  }

  Future<void> _edit([WorkspaceMemoryEntry? entry]) async {
    FocusScope.of(context).unfocus();
    final saved = await showWorkbenchForm<bool>(
      context: context,
      builder: (_) => MemoryEditor(
        client: widget.client,
        entry: entry,
        scopeNames: widget.scopeNames,
      ),
    );
    if (!mounted || saved != true) return;
    if (entry == null) {
      _query.clear();
      _filter = 'all';
      _limit = _pageSize;
      if (_scroll.hasClients) _scroll.jumpTo(0);
    }
    await _load();
  }

  Future<void> _inspect(WorkspaceMemoryEntry entry) async {
    FocusScope.of(context).unfocus();
    final action = await showWorkbenchForm<MemoryAction>(
      context: context,
      builder: (_) => MemoryDetails(
        entry: entry,
        scopeName: widget.scopeNames[(entry.scopeType, entry.scopeId)],
      ),
    );
    if (!mounted) return;
    if (action == MemoryAction.edit) await _edit(entry);
    if (action == MemoryAction.delete) {
      await _saveChange(() => widget.client.deleteWorkspaceMemory(entry.id));
    }
  }

  String get _indexLabel {
    final method = memoryMethodLabel(_preferences);
    if (method != null) return method;
    if (_index == null) return '正在检查检索状态';
    final docs = _index?['documents'];
    final counts = docs is Map && docs['total'] is num && docs['indexed'] is num
        ? ' ${docs['indexed']}/${docs['total']}'
        : '';
    return switch (_index?['state']) {
      'disabled' => '关键词检索',
      'ready' => '关键词与语义检索',
      'indexing' => '正在建立语义索引$counts',
      'waiting' => '语义索引排队中',
      'empty' => '暂无内容可索引',
      'failed' => '语义检索异常，仍可按关键词查找',
      _ => '暂时无法读取检索状态',
    };
  }

  Future<void> _showInfo() async {
    FocusScope.of(context).unfocus();
    final model = _index?['modelId'];
    final message = <String>[
      '记忆保存在这台设备上。助手会按权限把相关内容随对话发送给所用模型。',
      '在「Agent」里编辑助手，可调整它在本机对话中能使用和自动记录的内容。',
      '达到容量上限时，系统优先清理未置顶、较少使用的自动记录。置顶也能避免被 AI 整理。删除记忆会保留原对话。',
      '列表按关键词查找。\n助手检索 · $_indexLabel${model is String && model.isNotEmpty ? ' · $model' : ''}',
      if (_index?['embeddingEnabled'] == true)
        '向量模型会收到索引内容和普通查询。即使关闭聊天脱敏，向量请求也会遮蔽识别到的敏感字段。含可识别邮箱、手机号等标识的查询只在本机精确查找。',
    ];
    await showCupertinoDialog<void>(
      context: context,
      builder: (ctx) => CupertinoAlertDialog(
        title: const Text('助手如何使用记忆'),
        content: Padding(
          padding: const EdgeInsets.only(top: 8),
          child: Text(message.join('\n\n'), textAlign: TextAlign.left),
        ),
        actions: [
          CupertinoDialogAction(
            onPressed: () {
              Navigator.pop(ctx);
              _load();
            },
            child: const Text('刷新状态'),
          ),
          CupertinoDialogAction(
            isDefaultAction: true,
            onPressed: () => Navigator.pop(ctx),
            child: const Text('好'),
          ),
        ],
      ),
    );
  }

  bool _matches(WorkspaceMemoryEntry entry) => switch (_filter) {
    'all' => true,
    'pinned' => entry.pinned,
    'inactive' => entry.inactiveReason != null,
    'workflow' => entry.memoryType == 'step',
    'learning' => entry.observation == '观察中' && entry.inactiveReason == null,
    _ => entry.scopeType == _filter,
  };

  Widget _header(DawnPalette p) {
    final entries = _entries ?? const <WorkspaceMemoryEntry>[];
    final lessons = MemoryReflection.read(_preferences, widget.scopeNames);
    final filters = {
      if (_insights.isNotEmpty && _query.text.trim().isEmpty)
        'overview': '当前记忆',
      'all': _entries == null
          ? '全部'
          : '全部 ${entries.length}${_more ? '+' : ''}',
      'pinned': '已置顶',
      'user': '个人',
      'agent': '助手',
      if (_filter == 'workflow' || entries.any((e) => e.memoryType == 'step'))
        'workflow': '流程',
      if (_filter == 'learning' ||
          entries.any(
            (e) => e.observation == '观察中' && e.inactiveReason == null,
          ))
        'learning': '观察中',
      if (_filter == 'inactive' || entries.any((e) => e.inactiveReason != null))
        'inactive': '暂不使用',
      for (final key in ['project', 'group', 'channel'])
        if (_filter == key || entries.any((e) => e.scopeType == key))
          key: memoryScopeLabel(key),
    };
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Row(
          children: [
            Expanded(
              child: Text(
                '长期记忆',
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: TextStyle(
                  fontSize: 19,
                  fontWeight: FontWeight.w600,
                  color: p.ink,
                ),
              ),
            ),
            WorkbenchButton(
              label: '记忆与学习',
              onTap: () async {
                FocusScope.of(context).unfocus();
                await showWorkbenchForm<void>(
                  context: context,
                  builder: (_) => MemoryControls(
                    client: widget.client,
                    changed: (v) {
                      if (mounted) setState(() => _preferences = v);
                    },
                  ),
                );
                if (mounted) await _readIndex();
              },
              child: Icon(
                CupertinoIcons.slider_horizontal_3,
                color: p.indigo,
                size: 20,
              ),
            ),
            WorkbenchButton(
              label: 'AI 整理',
              onTap: _compacting || _saving ? null : _runCompaction,
              child: _compacting
                  ? const CupertinoActivityIndicator(radius: 8)
                  : Row(
                      children: [
                        Icon(
                          CupertinoIcons.sparkles,
                          size: 16,
                          color: p.indigo,
                        ),
                        const SizedBox(width: 4),
                        Text(
                          'AI 整理',
                          style: TextStyle(fontSize: 14, color: p.indigo),
                        ),
                      ],
                    ),
            ),
            const SizedBox(width: 6),
            WorkbenchButton(
              label: '新建记忆',
              onTap: _saving ? null : () => _edit(),
              child: Icon(
                CupertinoIcons.plus_circle_fill,
                color: p.indigo,
                size: 28,
              ),
            ),
          ],
        ),
        if (_compacting)
          Semantics(
            liveRegion: true,
            child: Padding(
              padding: const EdgeInsets.only(bottom: 8),
              child: Text(
                _compactProgress,
                style: TextStyle(color: p.indigo, fontSize: 13),
              ),
            ),
          ),
        CupertinoSearchTextField(
          controller: _query,
          placeholder: '搜索内容、标签或原文',
          style: TextStyle(color: p.ink, fontSize: 15),
          onChanged: _search,
          onSubmitted: (text) => _search(text, immediate: true),
        ),
        SingleChildScrollView(
          scrollDirection: Axis.horizontal,
          child: Row(
            children: [
              for (final item in filters.entries)
                WorkbenchButton(
                  label: item.value,
                  selected: _filter == item.key,
                  onTap: () => setState(() => _filter = item.key),
                  child: Container(
                    padding: const EdgeInsets.symmetric(
                      horizontal: 12,
                      vertical: 6,
                    ),
                    decoration: BoxDecoration(
                      color: _filter == item.key
                          ? p.indigo.withValues(alpha: .13)
                          : null,
                      borderRadius: BorderRadius.circular(20),
                    ),
                    child: Text(
                      item.value,
                      style: TextStyle(
                        fontSize: 13,
                        fontWeight: _filter == item.key
                            ? FontWeight.w600
                            : FontWeight.w400,
                        color: _filter == item.key ? p.indigo : p.ink2,
                      ),
                    ),
                  ),
                ),
            ],
          ),
        ),
        CupertinoButton(
          padding: const EdgeInsets.symmetric(horizontal: 3),
          onPressed: _showInfo,
          child: Row(
            children: [
              Icon(CupertinoIcons.info_circle, color: p.ink2, size: 15),
              const SizedBox(width: 5),
              Expanded(
                child: Text(
                  '本机保存 · $_indexLabel',
                  style: TextStyle(color: p.ink2, fontSize: 13),
                ),
              ),
              Icon(CupertinoIcons.chevron_right, color: p.ink3, size: 13),
            ],
          ),
        ),
        if (lessons.isNotEmpty &&
            _query.text.trim().isEmpty &&
            (_filter == 'all' || _filter == 'overview'))
          MemoryReflectionCard(
            items: lessons,
            enabled:
                _preferences?['useMemory'] == true &&
                _preferences?['learnWorkflows'] == true,
            onDismiss: _saving
                ? null
                : (key) => _saveChange(() async {
                    final updated = await widget.client.memoryPreferences(
                      key == null
                          ? {'clearReflections': true}
                          : {'dismissReflection': key},
                    );
                    if (mounted) {
                      _indexRequest++;
                      setState(() => _preferences = updated);
                    }
                    final remaining = MemoryReflection.read(
                      updated,
                      widget.scopeNames,
                    );
                    return key == null
                        ? remaining.isEmpty
                        : remaining.every((e) => e.id != key);
                  }),
          ),
        if (_filter == 'overview')
          Padding(
            padding: const EdgeInsets.only(bottom: 10),
            child: Text(
              _overviewPartial || _more
                  ? '仅汇总部分记录。可在全部中继续载入。'
                  : '按当前有效的记录归纳，轻点查看依据和修订。',
              style: TextStyle(color: p.ink2, fontSize: 13),
            ),
          ),
        if (_more && _filter != 'overview')
          Padding(
            padding: const EdgeInsets.only(bottom: 10),
            child: Text(
              '已载入前 $_limit 条，可在列表末尾继续载入。',
              style: TextStyle(color: p.ink2, fontSize: 12),
            ),
          ),
      ],
    );
  }

  Widget _end(DawnPalette p, bool empty) {
    if (_failed) {
      return IosRow(
        icon: CupertinoIcons.arrow_clockwise,
        iconColor: p.indigo,
        title: '无法读取记忆，点按重试',
        onTap: _load,
      );
    }
    if (_loading) {
      return const Padding(
        padding: EdgeInsets.all(24),
        child: CupertinoActivityIndicator(),
      );
    }
    final filtered = _query.text.trim().isNotEmpty || _filter != 'all';
    return Column(
      children: [
        if (empty) ...[
          const SizedBox(height: 32),
          Icon(
            filtered ? CupertinoIcons.search : CupertinoIcons.book,
            size: 30,
            color: p.ink3,
          ),
          const SizedBox(height: 12),
          Text(
            filtered ? (_more ? '已载入的记忆中没有匹配项' : '没有匹配的记忆') : '还没有长期记忆',
            style: TextStyle(
              fontSize: 16,
              fontWeight: FontWeight.w600,
              color: p.ink,
            ),
          ),
          if (!filtered)
            Padding(
              padding: const EdgeInsets.only(top: 6),
              child: Text(
                '可以记下常用语言、写作习惯或工作背景。',
                textAlign: TextAlign.center,
                style: TextStyle(fontSize: 13, color: p.ink2),
              ),
            ),
          CupertinoButton(
            onPressed: filtered
                ? () {
                    _query.clear();
                    _filter = 'all';
                    _search('');
                  }
                : () => _edit(),
            child: Text(filtered ? '清除搜索和筛选' : '添加第一条记忆'),
          ),
        ],
        if (_more)
          CupertinoButton(
            onPressed: () {
              _limit += _pageSize;
              _load(refreshIndex: false);
            },
            child: const Text('继续载入'),
          ),
      ],
    );
  }

  @override
  Widget build(BuildContext context) {
    final p = DawnPalette.of(context);
    final visible =
        _entries?.where(_matches).toList() ?? const <WorkspaceMemoryEntry>[];
    final overview = _filter == 'overview';
    final length = overview ? _insights.length : visible.length;
    return ListView.builder(
      controller: _scroll,
      keyboardDismissBehavior: ScrollViewKeyboardDismissBehavior.onDrag,
      padding: const EdgeInsets.fromLTRB(16, 0, 16, 22),
      itemCount: length + 2,
      itemBuilder: (context, i) {
        if (i == 0) return _header(p);
        if (i > length) return _end(p, length == 0);
        if (overview) {
          final item = _insights[i - 1];
          final source = item.sources.first;
          return MemoryInsightTile(
            key: ValueKey('insight-${source.id}'),
            view: item,
            scopeName: widget.scopeNames[(source.scopeType, source.scopeId)],
            open: _saving ? null : _inspect,
          );
        }
        final entry = visible[i - 1];
        return MemoryTile(
          key: ValueKey(entry.id),
          entry: entry,
          scopeName: widget.scopeNames[(entry.scopeType, entry.scopeId)],
          open: _saving ? null : () => _inspect(entry),
          pin: _saving
              ? null
              : () => _saveChange(
                  () =>
                      widget.client.pinWorkspaceMemory(entry.id, !entry.pinned),
                ),
        );
      },
    );
  }
}
