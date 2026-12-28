import 'dart:async';

import 'package:flutter/cupertino.dart';
import 'package:flutter/material.dart' show Scaffold;
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../core/connect.dart';
import '../../core/glass.dart';
import '../../core/ios_ui.dart';
import '../../core/online_groups.dart';
import '../../core/providers.dart';
import '../connect/account.dart';
import '../connect/controls.dart';
import '../connect/sign_in.dart';
import 'desktop_tasks.dart';
import 'room_chat.dart';
import 'room_join.dart';
import 'room_setup.dart';
import 'workbench_chrome.dart';

/// One group inbox for the desktop's online groups and Agent Workspace rooms.
class GroupPage extends ConsumerStatefulWidget {
  const GroupPage({this.initialGroupId, this.initialConversation, super.key});
  final ConversationMeta? initialConversation;
  final String? initialGroupId;
  @override
  ConsumerState<GroupPage> createState() => _GroupPageState();
}

class _GroupPageState extends ConsumerState<GroupPage>
    with WidgetsBindingObserver {
  ChatRoom? _selected;
  bool _handledInitial = false;
  final _drafts = <(bool, String), RoomDraft>{};
  final _query = TextEditingController();
  Timer? _statusTimer;
  String? _error;
  bool _resolving = false;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted) return;
      final online = ref.read(onlineGroupsProvider);
      if (online.hasValue) {
        unawaited(ref.read(onlineGroupsProvider.notifier).refresh());
      }
      _watchConnection();
    });
  }

  void _watchConnection() {
    _statusTimer?.cancel();
    // Peer announcements and inbox changes come from Rust events. A relay
    // disconnect itself does not mutate a group, so also refresh its status.
    _statusTimer = Timer.periodic(const Duration(seconds: 12), (_) {
      if (mounted && ref.read(onlineGroupsProvider).value?.configured == true) {
        unawaited(ref.read(onlineGroupsProvider.notifier).refresh());
      }
    });
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    _statusTimer?.cancel();
    if (state == AppLifecycleState.resumed) {
      unawaited(ref.read(onlineGroupsProvider.notifier).refresh());
      _watchConnection();
    }
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _statusTimer?.cancel();
    _query.dispose();
    super.dispose();
  }

  void _pick(ChatRoom room) {
    FocusScope.of(context).unfocus();
    setState(() {
      _selected = room;
      _handledInitial = true;
      _error = null;
    });
  }

  void _back() {
    if (widget.initialGroupId != null) {
      Navigator.of(context).pop();
    } else {
      setState(() => _selected = null);
    }
  }

  Future<void> _start({bool join = false}) async {
    FocusScope.of(context).unfocus();
    final result = await Navigator.of(context).push<ChatRoom>(
      CupertinoPageRoute(
        builder: (_) => join ? const JoinRoomPage() : const RoomSetupPage(),
      ),
    );
    if (mounted && result != null) _pick(result);
  }

  Future<void> _official() async {
    if (_resolving) return;
    FocusScope.of(context).unfocus();
    setState(() {
      _resolving = true;
      _error = null;
    });
    try {
      final client = ref.read(connectClientProvider);
      var index = await client.accounts();
      if (!mounted) return;
      String? selected;
      if (index.accounts.isEmpty) {
        final result = await Navigator.of(context)
            .push(CupertinoPageRoute(builder: (_) => ConnectSignInPage(index)));
        if (!mounted || result is! String) return;
        selected = result;
        index = await client.accounts();
      } else if (index.accounts.length == 1) {
        selected = index.accounts.single.spaceId;
      } else {
        selected = await chooseConnectOption(context, '选择群聊账号', {
          for (final user in index.accounts) user.spaceId: user.label,
        });
      }
      if (!mounted || selected == null) return;
      final account = index.accounts
          .where((a) => a.spaceId == selected)
          .firstOrNull;
      if (account == null) throw StateError('账号已变化，请重新选择。');
      await Navigator.of(context).push(
        CupertinoPageRoute(
          builder: (_) => ConnectAccountPage(account, groupsOnly: true),
        ),
      );
    } catch (error) {
      if (mounted) setState(() => _error = connectError(error));
    } finally {
      if (mounted) setState(() => _resolving = false);
    }
  }

  Future<void> _answer(GroupJson entry, bool accept) async {
    if (_resolving) return;
    setState(() {
      _resolving = true;
      _error = null;
    });
    final request = entry['type'] == 'join-request';
    try {
      await ref.read(onlineGroupsProvider.notifier).change(
        request
            ? 'decideJoinRequest'
            : accept
            ? 'acceptInvitation'
            : 'declineInvitation',
        [entry['id'], if (request) accept],
      );
      if (!mounted) return;
      if (accept && !request) {
        final room = ref
            .read(onlineGroupsProvider)
            .value
            ?.room(entry['groupId']);
        if (room != null) _pick((id: room.id, name: room.name, online: true));
      }
    } catch (_) {
      if (mounted) setState(() => _error = '未能处理邀请，请检查连接后重试。');
    } finally {
      if (mounted) setState(() => _resolving = false);
    }
  }

  ChatRoom? _current(List<AgentGroupDefinition>? locals) {
    if (_handledInitial || widget.initialGroupId == null) return _selected;
    final id = widget.initialGroupId!;
    final saved = locals
        ?.where((g) => g.id == id || g.nativeRoomId == id)
        .firstOrNull;
    if (saved != null) return (id: saved.id, name: saved.name, online: false);
    if (locals != null) {
      return (
        id: id,
        name: widget.initialConversation?.title ?? '群聊记录',
        online: false,
      );
    }
    return null;
  }

  @override
  Widget build(BuildContext context) {
    final local = ref.watch(agentGroupsProvider);
    final online = ref.watch(onlineGroupsProvider);
    final selected = _current(local.value);
    final archived =
        !_handledInitial &&
        widget.initialConversation != null &&
        selected != null &&
        local.value?.every(
              (g) => g.id != selected.id && g.nativeRoomId != selected.id,
            ) ==
            true;
    final p = DawnPalette.of(context);
    return LayoutBuilder(
      builder: (context, box) {
        final media = MediaQuery.of(context);
        final layout = WorkbenchLayout.resolve(
          media.padding.deflateSize(box.biggest),
          insets: media.padding,
          features: media.displayFeatures,
        );
        final list = Column(
          children: [
            IosNavBar(
              title: '群聊',
              actions: [
                IosIconButton(
                  icon: CupertinoIcons.plus,
                  tooltip: '发起群聊',
                  onPressed: _start,
                ),
              ],
            ),
            Expanded(child: _list(p, local, online, selected)),
          ],
        );
        final room = selected == null
            ? null
            : RoomChat(
                key: ValueKey((selected.online, selected.id, archived)),
                archivedId: archived ? widget.initialConversation?.id : null,
                room: selected,
                onBack: _back,
                split: layout.split,
                draft: _drafts.putIfAbsent((
                  selected.online,
                  selected.id,
                ), RoomDraft.new),
                onChanged: _pick,
              );
        final showDetail =
            room != null && !layout.split && widget.initialGroupId == null;
        return PopScope(
          canPop: !showDetail,
          onPopInvokedWithResult: (didPop, _) {
            if (!didPop && showDetail) _back();
          },
          child: Scaffold(
            backgroundColor: p.groupedBg,
            body: WorkbenchBackground(
              child: SafeArea(
                child: Row(
                  children: [
                    if (layout.split) ...[
                      SizedBox(width: layout.sidebar, child: list),
                      Container(width: layout.gutter, color: p.separator),
                    ],
                    Expanded(
                      key: const ValueKey('room-content'),
                      child:
                          room ??
                          (layout.split
                              ? Center(
                                  child: Text(
                                    '选择一个群聊',
                                    style: TextStyle(
                                      color: p.ink2,
                                      fontSize: 15,
                                    ),
                                  ),
                                )
                              : widget.initialGroupId != null && local.isLoading
                              ? const Center(
                                  child: CupertinoActivityIndicator(),
                                )
                              : list),
                    ),
                  ],
                ),
              ),
            ),
          ),
        );
      },
    );
  }

  Widget _list(
    DawnPalette p,
    AsyncValue<List<AgentGroupDefinition>> local,
    AsyncValue<OnlineGroupIndex> online,
    ChatRoom? selected,
  ) {
    final index = online.value;
    final agents = ref.watch(agentsProvider).value ?? const <AgentDefinition>[];
    final active = ref.watch(activeRoomsProvider);
    final names = {for (final a in agents) a.id: a.name};
    final query = _query.text.trim().toLowerCase();
    final shared = index?.groups ?? const <OnlineGroup>[];
    final locals = local.value ?? const <AgentGroupDefinition>[];
    final items = <Widget>[];
    Widget label(String text) => Padding(
      padding: const EdgeInsets.fromLTRB(17, 15, 14, 5),
      child: Text(
        text,
        style: TextStyle(
          color: p.ink2,
          fontSize: 13,
          fontWeight: FontWeight.w600,
        ),
      ),
    );
    Widget row(
      ChatRoom room,
      String detail, {
      bool mention = false,
      bool running = false,
    }) {
      final current =
          selected?.id == room.id && selected?.online == room.online;
      return Padding(
        padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 1),
        child: CupertinoButton(
          key: ValueKey('room-${room.online}-${room.id}'),
          color: current ? p.indigo.withValues(alpha: .09) : null,
          borderRadius: BorderRadius.circular(14),
          padding: const EdgeInsets.all(10),
          onPressed: () => _pick(room),
          child: Row(
            children: [
              RoomAvatar(room.name, group: true, size: 36),
              const SizedBox(width: 10),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      room.name,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        fontSize: 15.5,
                        fontWeight: FontWeight.w500,
                        color: p.ink,
                      ),
                    ),
                    if (detail.isNotEmpty) ...[
                      const SizedBox(height: 3),
                      Text(
                        detail,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(fontSize: 13, color: p.ink2),
                      ),
                    ],
                  ],
                ),
              ),
              if (running)
                CupertinoActivityIndicator(radius: 7, color: p.indigo),
              if (mention)
                Icon(CupertinoIcons.at_circle_fill, color: p.indigo, size: 17),
            ],
          ),
        ),
      );
    }

    final connected = index?.connected == true;
    items.add(
      IosRow(
        icon: CupertinoIcons.person_2_fill,
        iconColor: p.indigo,
        title: '官方在线群',
        subtitle: '创建、扫码加入或邀请成员',
        onTap: _resolving ? null : _official,
      ),
    );
    final joinLabel = index?.configured == true
        ? (connected ? '已连接自建服务器' : '自建服务器离线')
        : '免账号 · 使用自建邀请或服务器地址';
    items.add(
      CupertinoButton(
        padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 10),
        onPressed: () => _start(join: true),
        child: Row(
          children: [
            WorkbenchGlass(
              child: SizedBox.square(
                dimension: 36,
                child: Icon(CupertinoIcons.link, size: 18, color: p.indigo),
              ),
            ),
            const SizedBox(width: 10),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    '加入自建群聊',
                    style: TextStyle(
                      fontSize: 15,
                      fontWeight: FontWeight.w500,
                      color: p.ink,
                    ),
                  ),
                  const SizedBox(height: 2),
                  Text(
                    joinLabel,
                    style: TextStyle(fontSize: 12.5, color: p.ink2),
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                  ),
                ],
              ),
            ),
            Icon(CupertinoIcons.chevron_forward, color: p.ink3, size: 13),
          ],
        ),
      ),
    );
    items.add(
      IosRow(
        icon: CupertinoIcons.device_laptop,
        iconColor: p.indigo,
        title: '电脑群聊',
        subtitle: '查看已授权电脑上的助手群聊',
        onTap: () => Navigator.of(context).push(
          CupertinoPageRoute(
            builder: (_) => const DesktopTasksPage(rooms: true),
          ),
        ),
      ),
    );
    if (online.hasError || local.hasError || _error != null) {
      items.add(
        CupertinoButton(
          onPressed: () {
            setState(() => _error = null);
            unawaited(ref.read(onlineGroupsProvider.notifier).refresh());
            unawaited(ref.read(agentGroupsProvider.notifier).refresh());
          },
          child: Text(
            _error ?? '部分群聊未加载，点按重试',
            style: TextStyle(color: p.indigo, fontSize: 13),
          ),
        ),
      );
    }
    if ((index?.inbox.length ?? 0) > 0) {
      items.add(label('群聊邀请与申请'));
      for (final item in index!.inbox) {
        final outgoing = item['direction'] == 'outgoing';
        final request = item['type'] == 'join-request';
        items.add(
          Padding(
            padding: const EdgeInsets.fromLTRB(12, 5, 12, 5),
            child: WorkbenchPanel(
              child: Padding(
                padding: const EdgeInsets.fromLTRB(13, 12, 13, 8),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      item['groupName'] ?? '群聊',
                      style: TextStyle(
                        color: p.ink,
                        fontWeight: FontWeight.w600,
                        fontSize: 15,
                      ),
                    ),
                    const SizedBox(height: 4),
                    Text(
                      outgoing
                          ? '等待对方确认'
                          : '${item['fromName']}${request ? ' 申请加入' : ' 邀请你加入'}',
                      style: TextStyle(color: p.ink2, fontSize: 13),
                    ),
                    if (!outgoing)
                      Wrap(
                        spacing: 18,
                        children: [
                          CupertinoButton(
                            padding: EdgeInsets.zero,
                            onPressed: _resolving
                                ? null
                                : () => _answer(item, true),
                            child: Text(
                              request ? '通过' : '接受',
                              style: TextStyle(fontSize: 14, color: p.indigo),
                            ),
                          ),
                          CupertinoButton(
                            padding: EdgeInsets.zero,
                            onPressed: _resolving
                                ? null
                                : () => _answer(item, false),
                            child: Text(
                              '拒绝',
                              style: TextStyle(fontSize: 14, color: p.ink2),
                            ),
                          ),
                        ],
                      ),
                  ],
                ),
              ),
            ),
          ),
        );
      }
    }
    final results = <Widget>[];
    for (final room in shared) {
      final who = room.members.map(OnlineGroup.displayName).join('、');
      if (!'${room.name} $who'.toLowerCase().contains(query)) continue;
      if (results.isEmpty) results.add(label('自建群聊'));
      final last = room.messages.lastOrNull;
      final summary = last == null
          ? who
          : '${last['senderName'] ?? ''}  ${last['content'] ?? ''}';
      results.add(
        row(
          (id: room.id, name: room.name, online: true),
          summary,
          mention: index!.mentions.contains(room.id),
        ),
      );
    }
    var hasLocal = false;
    for (final group in locals) {
      final who = {
        group.coordinatorAgentId,
        ...group.memberAgentIds,
      }.map((id) => names[id]).whereType<String>().join('、');
      if (!'${group.name} $who'.toLowerCase().contains(query)) continue;
      if (!hasLocal) {
        results.add(label('本机群聊'));
        hasLocal = true;
      }
      results.add(
        row(
          (id: group.id, name: group.name, online: false),
          who,
          running: active.values.any((r) => r.logicalGroupId == group.id),
        ),
      );
    }
    items.addAll(results);
    if (results.isEmpty) {
      items.add(
        Padding(
          padding: const EdgeInsets.symmetric(vertical: 25, horizontal: 18),
          child: Column(
            children: [
              if (local.isLoading || online.isLoading)
                const CupertinoActivityIndicator()
              else if (query.isNotEmpty)
                Text('没有匹配的群聊', style: TextStyle(color: p.ink2))
              else ...[
                Text(
                  '邀请助手一起讨论',
                  style: TextStyle(
                    fontSize: 16,
                    fontWeight: FontWeight.w600,
                    color: p.ink,
                  ),
                ),
                const SizedBox(height: 12),
                IosPrimaryButton(label: '发起群聊', onPressed: _start),
              ],
            ],
          ),
        ),
      );
    }
    return Column(
      children: [
        if (shared.length + locals.length > 5 || _query.text.isNotEmpty)
          Padding(
            padding: const EdgeInsets.fromLTRB(13, 5, 13, 10),
            child: CupertinoSearchTextField(
              controller: _query,
              placeholder: '搜索群聊或成员',
              onChanged: (_) => setState(() {}),
            ),
          ),
        Expanded(
          child: ListView.builder(
            key: const PageStorageKey('room-index'),
            padding: const EdgeInsets.only(bottom: 20),
            keyboardDismissBehavior: ScrollViewKeyboardDismissBehavior.onDrag,
            itemCount: items.length,
            itemBuilder: (_, i) => items[i],
          ),
        ),
      ],
    );
  }
}
