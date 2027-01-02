import 'package:flutter/cupertino.dart';

import '../../core/glass.dart';
import '../../core/harness_client.dart';
import '../../core/workbench.dart';

String memoryScopeLabel(String scope) => switch (scope) {
  'user' => '个人',
  'agent' => '助手',
  'project' => '项目',
  'group' => '群聊',
  'channel' => '频道',
  _ => scope,
};

String? _date(String? date, {bool short = false}) {
  final time = date == null ? null : DateTime.tryParse(date)?.toLocal();
  if (time == null) return null;
  final simple = time.toString();
  return short ? simple.substring(0, 10) : simple.substring(0, 16);
}

const _evidenceTags = {
  'user-stated',
  'ai-selected',
  'standing-rule',
  'workflow-edit',
  'observed',
};

extension MemoryPresentation on WorkspaceMemoryEntry {
  List<String> get visibleTags =>
      tags.where((s) => !_evidenceTags.contains(s)).toList();

  bool get pausedWorkflow =>
      status == 'pending_confirmation' &&
      origin == 'automatic' &&
      memoryType == 'step' &&
      tags.contains('observed');

  String? get observation {
    if (inactiveReason != null) return null;
    if (origin != 'automatic' || pinned || memoryType != 'step') return null;
    if (tags.contains('tools')) return '旧操作记录';
    if (!tags.contains('observed')) return null;
    return (evidenceCount ?? 1) < 2 ? '观察中' : '重复验证';
  }

  String get category => switch (memoryType) {
    'user_trait' => '偏好与背景',
    'agent_skill' => '技能',
    'step' => '操作步骤',
    'knowledge' => '知识',
    _ => memoryType,
  };

  String get scope => memoryScopeLabel(scopeType);

  bool get derivedTitle {
    if (title == summary || title == summary.characters.take(24).toString()) {
      return true;
    }
    if (origin == 'tool' && title == summary.split('\n').first.trim()) {
      return true;
    }
    final prefix = String.fromCharCodes(summary.runes.take(60));
    return title == prefix || title == '$prefix…';
  }

  String? get inactiveReason {
    if (status == 'pending_confirmation') return '待确认';
    if (status == 'superseded') return '已被替代';
    if (status != 'active') return '暂不使用';
    final until = DateTime.tryParse(expiresAt ?? '');
    if (until != null && !until.isAfter(DateTime.now())) return '已过期';
    return needsRepair ? '待修复' : null;
  }

  String get originLabel => switch (origin) {
    'manual' => '手动保存',
    'automatic' => '自动记录',
    'tool' => '工具写入',
    'legacy' => '早期记录',
    _ when sourceConversationId != null || sourceSessionId != null => '来自对话',
    _ => '未注明来源',
  };

  // Some older rows copied the user turn verbatim into the details field.
  // Do not reveal the same excerpt outside the explicit source disclosure.
  String? get extraDetails {
    String normalize(String? s) =>
        (s ?? '').trim().replaceAll(RegExp(r'\s+'), ' ');
    final content = normalize(details);
    return content.isEmpty ||
            content == normalize(summary) ||
            content == normalize(sourceText)
        ? null
        : details;
  }
}

class MemoryTile extends StatelessWidget {
  const MemoryTile({
    super.key,
    required this.entry,
    this.scopeName,
    required this.open,
    required this.pin,
  });

  final WorkspaceMemoryEntry entry;
  final String? scopeName;
  final VoidCallback? open;
  final VoidCallback? pin;

  @override
  Widget build(BuildContext context) {
    final p = DawnPalette.of(context);
    final status = entry.inactiveReason;
    final line = [
      entry.scope,
      ?scopeName,
      entry.category,
      ?entry.observation,
      if (entry.revision > 1) '第 ${entry.revision} 版',
      status ?? _date(entry.updatedAt, short: true),
    ].whereType<String>().join(' · ');
    return Padding(
      padding: const EdgeInsets.only(bottom: 10),
      child: WorkbenchPanel(
        radius: 16,
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Expanded(
              child: CupertinoButton(
                padding: const EdgeInsets.fromLTRB(15, 13, 0, 14),
                alignment: Alignment.centerLeft,
                onPressed: open,
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      line,
                      maxLines: 2,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        fontSize: 12.5,
                        color: status == null ? p.ink2 : p.indigo,
                      ),
                    ),
                    const SizedBox(height: 5),
                    Text(
                      entry.derivedTitle ? entry.summary : entry.title,
                      maxLines: 3,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        fontSize: 16,
                        fontWeight: FontWeight.w600,
                        color: p.ink,
                      ),
                    ),
                    if (!entry.derivedTitle) ...[
                      const SizedBox(height: 4),
                      Text(
                        entry.summary,
                        maxLines: 3,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(
                          fontSize: 14,
                          height: 1.42,
                          color: p.ink2,
                        ),
                      ),
                    ],
                  ],
                ),
              ),
            ),
            WorkbenchButton(
              label: '${entry.pinned ? '取消置顶' : '置顶'}「${entry.title}」',
              onTap: pin,
              selected: entry.pinned,
              child: Icon(
                entry.pinned ? CupertinoIcons.pin_fill : CupertinoIcons.pin,
                size: 19,
                color: entry.pinned ? p.indigo : p.ink2,
              ),
            ),
          ],
        ),
      ),
    );
  }
}

enum MemoryAction { edit, delete }

class MemoryDetails extends StatefulWidget {
  const MemoryDetails({super.key, required this.entry, this.scopeName});
  final WorkspaceMemoryEntry entry;
  final String? scopeName;

  @override
  State<MemoryDetails> createState() => _MemoryDetailsState();
}

class _MemoryDetailsState extends State<MemoryDetails>
    with WidgetsBindingObserver {
  bool _showSource = false;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state != AppLifecycleState.resumed && _showSource) {
      setState(() => _showSource = false);
    }
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    super.dispose();
  }

  Future<void> _confirmDeletion() async {
    final confirmed = await showCupertinoDialog<bool>(
      context: context,
      builder: (ctx) => CupertinoAlertDialog(
        title: const Text('删除这条记忆？'),
        content: const Text('删除后无法恢复。原对话会保留。'),
        actions: [
          CupertinoDialogAction(
            onPressed: () => Navigator.pop(ctx, false),
            child: const Text('取消'),
          ),
          CupertinoDialogAction(
            isDestructiveAction: true,
            onPressed: () => Navigator.pop(ctx, true),
            child: const Text('确认删除'),
          ),
        ],
      ),
    );
    if (mounted && confirmed == true) {
      Navigator.pop(context, MemoryAction.delete);
    }
  }

  @override
  Widget build(BuildContext context) {
    final p = DawnPalette.of(context);
    final e = widget.entry;
    final text = TextStyle(fontSize: 15, height: 1.5, color: p.ink);
    final meta = TextStyle(fontSize: 13, height: 1.55, color: p.ink2);
    final info = [
      [
        e.scope,
        ?widget.scopeName,
        e.category,
        if (e.pinned) '已置顶',
        ?e.inactiveReason,
      ].join(' · '),
      if (widget.scopeName == null &&
          e.scopeId.isNotEmpty &&
          e.scopeId != 'local-user')
        '${e.scope} ID  ${e.scopeId}',
      [
        e.originLabel,
        if ((e.evidenceCount ?? 0) > 1) '已记录 ${e.evidenceCount} 次',
        if (e.revision > 1) '第 ${e.revision} 版',
        ?e.observation,
      ].join(' · '),
      if (_date(e.createdAt) case final date?) '创建于 $date',
      if (e.updatedAt != e.createdAt && _date(e.updatedAt) != null)
        '更新于 ${_date(e.updatedAt)}',
      if (_date(e.lastConfirmedAt) case final date?) '最近确认于 $date',
      if (_date(e.lastUsedAt) case final date?) '上次提供给模型 $date',
      if (_date(e.expiresAt) case final date?) '到期时间 $date',
    ];
    return WorkbenchSheet(
      title: '记忆详情',
      shrink: true,
      action: CupertinoButton(
        padding: EdgeInsets.zero,
        onPressed: () => Navigator.pop(context, MemoryAction.edit),
        child: Text('编辑', style: TextStyle(fontSize: 15, color: p.indigo)),
      ),
      child: SingleChildScrollView(
        padding: const EdgeInsets.fromLTRB(18, 8, 18, 12),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Text(
              e.derivedTitle ? e.summary : e.title,
              style: text.copyWith(fontWeight: FontWeight.w600, fontSize: 18),
            ),
            if (e.pausedWorkflow) ...[
              const SizedBox(height: 6),
              Text(
                '这条流程已暂停，近期做法有变化或你已指出它过时。连续两次验证同一流程后恢复推荐，也可以在项目对话中说明新流程。',
                style: meta.copyWith(color: p.indigo),
              ),
            ],
            if (e.needsRepair) ...[
              const SizedBox(height: 6),
              Text(
                '含无法还原的占位符，已暂停召回。请根据原文编辑，或删除这条记忆。',
                style: meta.copyWith(color: p.indigo),
              ),
            ],
            if (!e.derivedTitle) ...[
              const SizedBox(height: 6),
              Text(e.summary, style: text),
            ],
            if (e.extraDetails case final details?) ...[
              const SizedBox(height: 8),
              Text(details, style: text),
            ],
            if (e.visibleTags.isNotEmpty) ...[
              const SizedBox(height: 8),
              Text(
                e.visibleTags.map((tag) => '#$tag').join('  '),
                style: meta.copyWith(color: p.indigo),
              ),
            ],
            const SizedBox(height: 14),
            WorkbenchPanel(
              radius: 14,
              child: Padding(
                padding: const EdgeInsets.all(13),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    Text(info.join('\n'), style: meta),
                    if (e.sourceText?.trim().isNotEmpty == true) ...[
                      CupertinoButton(
                        padding: EdgeInsets.zero,
                        alignment: Alignment.centerLeft,
                        onPressed: () =>
                            setState(() => _showSource = !_showSource),
                        child: Text(
                          _showSource
                              ? '隐藏原文'
                              : e.tags.contains('workflow-edit')
                              ? '查看最近一次修改的原话'
                              : '查看原文',
                          style: TextStyle(fontSize: 14, color: p.indigo),
                        ),
                      ),
                      if (_showSource)
                        Text(
                          e.sourcePredicate == null
                              ? e.sourceText!
                              : '${e.sourcePredicate} … ${e.sourceText}',
                          style: text,
                        ),
                    ],
                  ],
                ),
              ),
            ),
            const SizedBox(height: 8),
            CupertinoButton(
              onPressed: _confirmDeletion,
              child: Text(
                '删除记忆',
                style: TextStyle(
                  color: CupertinoColors.systemRed.resolveFrom(context),
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }
}

class MemoryEditor extends StatefulWidget {
  const MemoryEditor({
    super.key,
    required this.client,
    this.entry,
    required this.scopeNames,
  });
  final HarnessClient client;
  final WorkspaceMemoryEntry? entry;
  final Map<(String, String), String> scopeNames;

  @override
  State<MemoryEditor> createState() => _MemoryEditorState();
}

class _MemoryEditorState extends State<MemoryEditor> {
  late final _initialTitle = widget.entry?.derivedTitle == true
      ? ''
      : widget.entry?.title ?? '';
  late final _title = TextEditingController(text: _initialTitle);
  late final _summary = TextEditingController(text: widget.entry?.summary);
  late final _details = TextEditingController(text: widget.entry?.extraDetails);
  late final _tags = TextEditingController(
    text: widget.entry?.visibleTags.join('，'),
  );
  String _type = 'knowledge';
  static const _personal = ('user', 'local-user');
  var _scope = _personal;
  bool _saving = false;
  bool _conflict = false;
  String? _error;

  bool get _dirty =>
      _type != 'knowledge' ||
      _scope != _personal ||
      _summary.text != (widget.entry?.summary ?? '') ||
      _title.text != _initialTitle ||
      _details.text != (widget.entry?.extraDetails ?? '') ||
      _tags.text != (widget.entry?.visibleTags.join('，') ?? '');

  Future<void> _discard() async {
    final discard = await showCupertinoDialog<bool>(
      context: context,
      builder: (ctx) => CupertinoAlertDialog(
        title: const Text('放弃未保存的修改？'),
        actions: [
          CupertinoDialogAction(
            onPressed: () => Navigator.pop(ctx, false),
            child: const Text('继续编辑'),
          ),
          CupertinoDialogAction(
            isDestructiveAction: true,
            onPressed: () => Navigator.pop(ctx, true),
            child: const Text('放弃修改'),
          ),
        ],
      ),
    );
    if (mounted && discard == true) Navigator.pop(context, _conflict);
  }

  Future<void> _chooseScope() async {
    FocusScope.of(context).unfocus();
    final scope = await showCupertinoModalPopup<(String, String)>(
      context: context,
      builder: (ctx) => CupertinoActionSheet(
        title: const Text('哪些助手可以参考'),
        actions: [
          CupertinoActionSheetAction(
            onPressed: () => Navigator.pop(ctx, _personal),
            child: const Text('获准使用个人记忆的助手'),
          ),
          for (final item in widget.scopeNames.entries)
            if (item.key.$1 == 'agent' && item.key.$2.isNotEmpty)
              CupertinoActionSheetAction(
                onPressed: () => Navigator.pop(ctx, item.key),
                child: Text('仅 ${item.value}'),
              ),
        ],
        cancelButton: CupertinoActionSheetAction(
          onPressed: () => Navigator.pop(ctx),
          child: const Text('取消'),
        ),
      ),
    );
    if (mounted && scope != null) setState(() => _scope = scope);
  }

  @override
  void dispose() {
    for (final field in [_title, _summary, _details, _tags]) {
      field.dispose();
    }
    super.dispose();
  }

  Future<void> _save() async {
    if (_saving) return;
    final summary = _summary.text.trim();
    if (summary.isEmpty) {
      setState(() => _error = '请填写要记住的内容。');
      return;
    }
    final previous = widget.entry;
    final corrected = previous != null && previous.summary.trim() != summary;
    final title = _title.text.trim();
    final details = _details.text.trim();
    final generated = !corrected && previous?.derivedTitle == true
        ? previous!.title
        : summary.characters.take(24).toString();
    final entry = WorkspaceMemoryEntry(
      id: previous?.id ?? '',
      scopeType: previous?.scopeType ?? _scope.$1,
      scopeId: previous?.scopeId ?? _scope.$2,
      memoryType:
          previous?.memoryType ?? (_scope == _personal ? _type : 'knowledge'),
      title: title.isEmpty ? generated : title,
      summary: summary,
      details: !corrected && previous?.extraDetails == null && details.isEmpty
          ? previous?.details
          : details,
      tags: _tags.text == previous?.visibleTags.join('，')
          ? previous!.tags
          : <String>{
              ...?previous?.tags.where(_evidenceTags.contains),
              ..._tags.text
                  .split(RegExp(r'[,，]'))
                  .map((s) => s.trim())
                  .where((s) => s.isNotEmpty && !_evidenceTags.contains(s)),
            }.toList(),
      // A corrected statement no longer has the old verbatim text as evidence.
      sourceText: corrected ? null : previous?.sourceText,
      sourcePredicate: corrected ? null : previous?.sourcePredicate,
      sourceConversationId: previous?.sourceConversationId,
      sourceSessionId: previous?.sourceSessionId,
      sourceMessageIds: previous?.sourceMessageIds ?? const [],
      importance: previous?.importance ?? .5,
      confidence: previous?.confidence ?? .5,
      pinned: previous?.pinned ?? false,
      lastUsedAt: previous?.lastUsedAt,
      createdAt: previous?.createdAt ?? '',
      updatedAt: previous?.updatedAt ?? '',
    );
    setState(() {
      _saving = true;
      _error = null;
    });
    try {
      await widget.client.saveWorkspaceMemory(entry);
      if (mounted) Navigator.pop(context, true);
    } catch (error) {
      if (mounted) {
        final message = error.toString();
        setState(() {
          _saving = false;
          _conflict = message.contains('memory changed while editing');
          _error = switch (message) {
            _ when _conflict => '这条记忆已更新或删除。请复制要保留的内容，再刷新列表。',
            _ when message.contains('memory capacity reached') =>
              '记忆空间已满。请先删除不再需要的记忆。',
            _ when message.contains('memory exceeds 16 KiB') =>
              '单条记忆最多 16 KiB。请精简内容后再保存。',
            _ => '保存失败。请检查内容后重试。',
          };
        });
      }
    }
  }

  Widget _field(
    TextEditingController field,
    String label, {
    int lines = 1,
    String? placeholder,
  }) {
    final p = DawnPalette.of(context);
    return Padding(
      padding: const EdgeInsets.only(top: 12),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(label, style: TextStyle(fontSize: 13, color: p.ink2)),
          const SizedBox(height: 5),
          CupertinoTextField(
            controller: field,
            enabled: !_saving,
            onChanged: (_) => setState(() {}),
            minLines: lines,
            maxLines: lines == 1 ? 1 : null,
            placeholder: placeholder,
            padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
            decoration: BoxDecoration(
              color: p.cardBg,
              borderRadius: BorderRadius.circular(10),
              border: Border.all(color: p.separator),
            ),
            style: TextStyle(fontSize: 15, color: p.ink),
          ),
        ],
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final p = DawnPalette.of(context);
    final entry = widget.entry;
    return PopScope<bool>(
      canPop: !_saving && !_dirty,
      onPopInvokedWithResult: (popped, _) {
        if (!popped && !_saving) _discard();
      },
      child: WorkbenchSheet(
        title: entry == null ? '新建记忆' : '编辑记忆',
        shrink: true,
        showClose: !_saving,
        footer: WorkbenchSubmit(
          title: _conflict
              ? '放弃本次修改并刷新'
              : entry == null
              ? '创建'
              : '保存',
          busy: _saving,
          error: _error,
          onTap: _conflict
              ? () => Navigator.pop(context, true)
              : entry != null && !_dirty
              ? null
              : _save,
        ),
        child: SingleChildScrollView(
          padding: const EdgeInsets.fromLTRB(16, 6, 16, 12),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              if (entry == null &&
                  widget.scopeNames.keys.any((key) => key.$1 == 'agent'))
                CupertinoButton(
                  padding: EdgeInsets.zero,
                  onPressed: _saving ? null : _chooseScope,
                  child: Row(
                    children: [
                      Expanded(
                        child: Text(
                          _scope == _personal
                              ? '个人记忆'
                              : '仅 ${widget.scopeNames[_scope]}',
                          style: TextStyle(color: p.indigo, fontSize: 15),
                        ),
                      ),
                      Icon(
                        CupertinoIcons.chevron_down,
                        size: 14,
                        color: p.indigo,
                      ),
                    ],
                  ),
                ),
              if (entry == null && _scope == _personal) ...[
                CupertinoSlidingSegmentedControl<String>(
                  groupValue: _type,
                  children: const {
                    'knowledge': Text('知识'),
                    'user_trait': Text('偏好与背景'),
                  },
                  onValueChanged: (value) {
                    if (!_saving && value != null) {
                      setState(() => _type = value);
                    }
                  },
                ),
                const SizedBox(height: 8),
              ],
              Text(
                entry == null
                    ? _scope == _personal
                          ? '保存为个人记忆。获准使用个人记忆的助手可以参考。'
                          : '此助手获准使用专属记忆时可以参考。未置顶的内容可参与 AI 整理。'
                    : '${entry.scope} · ${entry.category}${entry.sourceText == null ? '' : '。更改记忆内容会解除与旧原文的关联。'}',
                style: TextStyle(fontSize: 13, height: 1.4, color: p.ink2),
              ),
              _field(
                _summary,
                '记忆内容',
                lines: 3,
                placeholder: '例如，写周报时先列结论，再列数据。',
              ),
              _field(_title, '标题', placeholder: '留空则从内容生成'),
              _field(_details, '补充说明', lines: 2, placeholder: '可选'),
              _field(_tags, '标签', placeholder: '可选，用逗号分隔'),
            ],
          ),
        ),
      ),
    );
  }
}

class MemoryInsightTile extends StatefulWidget {
  const MemoryInsightTile({
    super.key,
    required this.view,
    required this.open,
    this.scopeName,
  });
  final MemoryInsight view;
  final ValueChanged<WorkspaceMemoryEntry>? open;
  final String? scopeName;
  @override
  State<MemoryInsightTile> createState() => _MemoryInsightTileState();
}

class _MemoryInsightTileState extends State<MemoryInsightTile> {
  bool expanded = false;

  @override
  Widget build(BuildContext context) {
    final p = DawnPalette.of(context);
    final view = widget.view;
    final title = switch (view.category) {
      'communication' => '沟通方式',
      'interests' => '喜好与忌口',
      'defaults' => '工作偏好',
      'workflow' => '工作流程',
      'checkpoint' => '项目进度',
      'project' => '项目约定',
      'personal' => '关于你',
      _ => '参考信息',
    };
    final first = view.sources.first;
    final count = view.sources.fold<int>(
      0,
      (n, e) => n + (e.evidenceCount ?? 1),
    );
    final scope =
        widget.scopeName ??
        (first.scopeId == 'local-user' ? '本机授权对话' : first.scope);
    final single = view.sources.length == 1;
    final basis = [
      if (!single)
        '归纳自 ${view.sources.length} 条记录'
      else ...[
        switch (view.basis) {
          'observed' => '已验证 $count 次',
          'stated' when count > 1 => '已记录 $count 次',
          'stated' => '来自你的说明',
          _ => first.originLabel,
        },
        if (first.revision > 1) '第 ${first.revision} 版',
        if (first.pinned) '已置顶',
      ],
    ].join(' · ');
    return Padding(
      padding: const EdgeInsets.only(bottom: 10),
      child: WorkbenchPanel(
        radius: 16,
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Semantics(
              expanded: expanded,
              child: CupertinoButton(
                padding: const EdgeInsets.all(14),
                onPressed: () => setState(() => expanded = !expanded),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Row(
                      children: [
                        Icon(
                          view.category == 'workflow'
                              ? CupertinoIcons.list_bullet
                              : CupertinoIcons.square_stack_3d_up,
                          size: 18,
                          color: p.indigo,
                        ),
                        const SizedBox(width: 8),
                        Expanded(
                          child: Text(
                            '$title · $scope',
                            style: TextStyle(fontSize: 13, color: p.ink2),
                          ),
                        ),
                        Icon(
                          expanded
                              ? CupertinoIcons.chevron_down
                              : CupertinoIcons.chevron_right,
                          size: 14,
                          color: p.ink3,
                        ),
                      ],
                    ),
                    const SizedBox(height: 9),
                    if (view.basis == 'observed' &&
                        first.title.trim().isNotEmpty &&
                        first.title != view.summary)
                      Text(
                        first.title,
                        style: TextStyle(
                          fontSize: 14,
                          fontWeight: FontWeight.w600,
                          color: p.ink,
                        ),
                      ),
                    Text(
                      view.summary,
                      style: TextStyle(color: p.ink, fontSize: 16, height: 1.5),
                    ),
                    const SizedBox(height: 7),
                    Text(
                      basis,
                      style: TextStyle(color: p.indigo, fontSize: 13),
                    ),
                  ],
                ),
              ),
            ),
            if (expanded)
              for (final entry in view.sources) ...[
                const WorkbenchDivider(),
                CupertinoButton(
                  padding: const EdgeInsets.symmetric(
                    horizontal: 14,
                    vertical: 12,
                  ),
                  onPressed: widget.open == null
                      ? null
                      : () => widget.open!(entry),
                  child: Row(
                    children: [
                      Expanded(
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            if (!single ||
                                entry.summary.trim() != view.summary.trim())
                              Text(
                                entry.summary,
                                style: TextStyle(
                                  color: p.ink,
                                  fontSize: 14,
                                  height: 1.45,
                                ),
                              ),
                            Text(
                              [
                                entry.originLabel,
                                if (!single && entry.revision > 1)
                                  '第 ${entry.revision} 版',
                                ?_date(entry.updatedAt, short: true),
                              ].join(' · '),
                              style: TextStyle(fontSize: 12, color: p.ink2),
                            ),
                          ],
                        ),
                      ),
                      const SizedBox(width: 6),
                      Text(
                        '详情',
                        style: TextStyle(fontSize: 14, color: p.indigo),
                      ),
                      Icon(
                        CupertinoIcons.chevron_right,
                        color: p.indigo,
                        size: 13,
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
