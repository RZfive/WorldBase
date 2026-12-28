import 'package:flutter/cupertino.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../core/glass.dart';
import '../../core/ios_ui.dart';
import '../../core/online_groups.dart';
import '../../core/providers.dart';
import '../../core/workbench.dart';
import '../settings/settings_tab.dart';

typedef ChatRoom = ({String id, String name, bool online});

class RoomAvatar extends StatelessWidget {
  const RoomAvatar(
    this.name, {
    super.key,
    this.agent = false,
    this.group = false,
    this.size = 32,
  });
  final String name;
  final bool agent, group;
  final double size;
  @override
  Widget build(BuildContext context) {
    final p = DawnPalette.of(context);
    final index = name.runes.fold<int>(0, (a, b) => (a * 31 + b) % 5);
    final tone = Color.lerp(
      const [
        Color(0xff5759c7),
        Color(0xff177f92),
        Color(0xff8651b7),
        Color(0xffad5b2e),
        Color(0xff166eae),
      ][index],
      p.ink,
      p.isDark ? .43 : .08,
    )!;
    return Container(
      width: size,
      height: size,
      alignment: Alignment.center,
      decoration: BoxDecoration(
        color: tone.withValues(alpha: p.isDark ? .19 : .105),
        borderRadius: BorderRadius.circular(
          agent || group ? size * .34 : size * .5,
        ),
      ),
      child: group
          ? Icon(CupertinoIcons.person_2_fill, color: tone, size: size * .54)
          : FittedBox(
              fit: BoxFit.scaleDown,
              child: Text(
                name.trim().characters.firstOrNull ?? '群',
                style: TextStyle(
                  fontSize: size * .45,
                  fontWeight: FontWeight.w600,
                  color: tone,
                ),
              ),
            ),
    );
  }
}

class RoomSetupPage extends ConsumerStatefulWidget {
  const RoomSetupPage({super.key, this.existing, this.online = false});
  final AgentGroupDefinition? existing;
  final bool online;

  @override
  ConsumerState<RoomSetupPage> createState() => _RoomSetupState();
}

class _RoomSetupState extends ConsumerState<RoomSetupPage> {
  late bool _online = widget.online;
  final _query = TextEditingController();
  late final _name = TextEditingController(text: widget.existing?.name);
  final _selected = <String>{};
  final _invites = <String>{};
  String? _error;
  bool _saving = false;

  @override
  void initState() {
    super.initState();
    final group = widget.existing;
    if (group != null) {
      _selected.addAll(
        [
          group.coordinatorAgentId,
          ...group.memberAgentIds,
        ].where((id) => id.isNotEmpty),
      );
    }
  }

  @override
  void dispose() {
    _name.dispose();
    _query.dispose();
    super.dispose();
  }

  void _toggle(String id) {
    setState(() {
      final target = _online ? _invites : _selected;
      if (!target.remove(id)) target.add(id);
      _error = null;
    });
  }

  Future<void> _save(List<AgentDefinition> agents) async {
    if (_saving) return;
    FocusScope.of(context).unfocus();
    final controller = ref.read(onlineGroupsProvider.notifier);
    final existing = widget.existing;
    final name = _name.text.trim();
    if (_online && name.isEmpty) {
      setState(() => _error = '请填写群聊名称。');
      return;
    }
    final ids = _selected.where((id) => agents.any((a) => a.id == id)).toList();
    if (!_online && ids.isEmpty) {
      setState(() => _error = '请至少选择一位助手。');
      return;
    }
    setState(() {
      _saving = true;
      _error = null;
    });
    try {
      if (_online) {
        final group = groupMap(
          await controller.change('create', [
            {
              'name': name,
              'joinPolicy': 'invite-only',
              'invitePeerIds': _invites.toList(),
            },
          ]),
        );
        if (mounted) {
          Navigator.pop(context, (
            id: group['id'] as String,
            name: name,
            online: true,
          ));
        }
      } else {
        final title = name.isNotEmpty
            ? name
            : ids
                  .take(3)
                  .map((id) => agents.firstWhere((a) => a.id == id).name)
                  .join('、');
        // Let Rust generate IDs and preserve unrelated desktop-owned options.
        final saved = await HarnessClient.instance.saveAgentGroup(
          AgentGroupDefinition(
            id: existing?.id ?? '',
            name: title,
            icon: existing?.icon ?? '',
            description: existing?.description ?? '',
            coordinatorAgentId: ids.first,
            memberAgentIds: ids,
            maxRounds: existing?.maxRounds ?? 2,
            maxParallelWorkers: existing?.maxParallelWorkers ?? 2,
            sharedMemoryScopes: existing?.sharedMemoryScopes ?? const ['group'],
            visibility: existing?.visibility ?? 'summary_only',
          ),
        );
        if (!mounted) return;
        await ref.read(agentGroupsProvider.notifier).refresh();
        if (mounted) {
          Navigator.pop(context, (
            id: saved.id,
            name: saved.name,
            online: false,
          ));
        }
      }
    } catch (_) {
      if (mounted) setState(() => _error = '群聊保存失败，请检查连接后重试。');
    } finally {
      if (mounted) setState(() => _saving = false);
    }
  }

  Future<void> _manageAgents() async {
    await Navigator.of(context)
        .push(cupertinoRoute(const AgentWorkspacePage()));
    if (mounted) await ref.read(agentsProvider.notifier).refresh();
  }

  @override
  Widget build(BuildContext context) {
    final p = DawnPalette.of(context);
    final agents = ref.watch(agentsProvider);
    final available = (agents.value ?? const <AgentDefinition>[])
        .where((a) => a.providerId != 'local-cli')
        .toList();
    final index = ref.watch(onlineGroupsProvider).value;
    final names = <String, String>{
      if (_online)
        for (final peer in index?.peers ?? const <GroupJson>[])
          if (peer['link'] == 'secure' && peer['instanceId'] is String)
            peer['instanceId']: peer['displayName'] as String? ?? '在线成员',
      if (!_online)
        for (final agent in available) agent.id: agent.name,
    };
    final selected = _online ? _invites : _selected;
    final criteria = _query.text.trim().toLowerCase();
    final matches = names.entries
        .where((m) => m.value.toLowerCase().contains(criteria))
        .toList();
    final lead = _selected.where(names.containsKey).firstOrNull;
    final hasRelay = index?.connected == true;
    return PopScope(
      canPop: !_saving,
      child: WorkbenchPage(
        title: widget.existing == null ? '发起群聊' : '管理群聊',
        close: true,
        footer: WorkbenchSubmit(
          title: widget.existing != null
              ? '保存修改'
              : _online
              ? '创建并邀请'
              : '开始群聊',
          onTap: _online && !hasRelay ? null : () => _save(available),
          error: _error,
          busy: _saving,
        ),
        child: AbsorbPointer(
          absorbing: _saving,
          child: ListView(
            padding: const EdgeInsets.fromLTRB(16, 8, 16, 18),
            keyboardDismissBehavior: ScrollViewKeyboardDismissBehavior.onDrag,
            children: [
              if (widget.existing == null && (hasRelay || _online)) ...[
                CupertinoSlidingSegmentedControl<bool>(
                  groupValue: _online,
                  children: const {false: Text('本机助手'), true: Text('自建群聊')},
                  onValueChanged: (value) {
                    if (value != null) {
                      setState(() {
                        _online = value;
                        _query.clear();
                        _error = null;
                      });
                    }
                  },
                ),
                const SizedBox(height: 14),
              ],
              WorkbenchPanel(
                child: CupertinoTextField(
                  key: const ValueKey('room-name'),
                  controller: _name,
                  decoration: null,
                  placeholder: _online ? '群聊名称' : '群聊名称（选填）',
                  style: TextStyle(fontSize: 16, color: p.ink),
                  padding: const EdgeInsets.all(15),
                ),
              ),
              const SizedBox(height: 8),
              WorkbenchCaption(
                _online ? '邀请在线成员' : '选择助手',
                action: _online
                    ? null
                    : WorkbenchButton(
                        label: '添加助手',
                        onTap: _manageAgents,
                        child: Text(
                          '添加助手',
                          style: TextStyle(color: p.indigo, fontSize: 14),
                        ),
                      ),
              ),
              if (names.length > 6) ...[
                CupertinoSearchTextField(
                  controller: _query,
                  placeholder: '搜索成员',
                  onChanged: (_) => setState(() {}),
                ),
                const SizedBox(height: 10),
              ],
              if (!_online && agents.isLoading)
                const Center(child: CupertinoActivityIndicator())
              else if (!_online && agents.hasError)
                CupertinoButton(
                  onPressed: () => ref.read(agentsProvider.notifier).refresh(),
                  child: const Text('重新加载助手'),
                )
              else if (matches.isEmpty)
                Padding(
                  padding: const EdgeInsets.symmetric(
                    vertical: 22,
                    horizontal: 4,
                  ),
                  child: Text(
                    criteria.isNotEmpty
                        ? '没找到匹配的成员'
                        : _online
                        ? '无需账号。请先在「加入自建群聊」中连接同一台服务器，即可邀请在线的电脑。'
                        : '还没有助手。添加后即可在这里选择群成员。',
                    textAlign: TextAlign.center,
                    style: TextStyle(color: p.ink2, height: 1.55, fontSize: 14),
                  ),
                )
              else
                WorkbenchPanel(
                  child: Column(
                    children: [
                      for (final (i, entry) in matches.indexed) ...[
                        if (i > 0) const WorkbenchDivider(inset: 58),
                        Semantics(
                          selected: selected.contains(entry.key),
                          child: CupertinoButton(
                            key: ValueKey('member-${entry.key}'),
                            onPressed: () => _toggle(entry.key),
                            padding: const EdgeInsets.symmetric(
                              horizontal: 14,
                              vertical: 10,
                            ),
                            child: Row(
                              children: [
                                RoomAvatar(entry.value, agent: !_online),
                                const SizedBox(width: 11),
                                Expanded(
                                  child: Text(
                                    entry.value,
                                    maxLines: 1,
                                    overflow: TextOverflow.ellipsis,
                                    style: TextStyle(
                                      color: p.ink,
                                      fontSize: 15,
                                    ),
                                  ),
                                ),
                                if (!_online && entry.key == lead)
                                  Padding(
                                    padding: const EdgeInsets.only(right: 9),
                                    child: Text(
                                      '主助手',
                                      style: TextStyle(
                                        color: p.indigo,
                                        fontSize: 12,
                                      ),
                                    ),
                                  ),
                                Icon(
                                  selected.contains(entry.key)
                                      ? CupertinoIcons.check_mark_circled_solid
                                      : CupertinoIcons.circle,
                                  size: 21,
                                  color: selected.contains(entry.key)
                                      ? p.indigo
                                      : p.ink3,
                                ),
                              ],
                            ),
                          ),
                        ),
                      ],
                    ],
                  ),
                ),
              if (matches.isNotEmpty)
                Padding(
                  padding: const EdgeInsets.fromLTRB(5, 11, 4, 0),
                  child: Text(
                    _online
                        ? '仅受邀成员可以加入。'
                        : '第一位选中的助手默认回复。用 @ 点名，或输入 @全员 一起讨论。',
                    style: TextStyle(fontSize: 13, color: p.ink2, height: 1.5),
                  ),
                ),
            ],
          ),
        ),
      ),
    );
  }
}
