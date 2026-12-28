import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:file_picker/file_picker.dart';
import 'package:flutter/cupertino.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../core/display_preferences.dart';
import '../../core/glass.dart';
import '../../core/ios_ui.dart';
import '../../core/markdown_renderer.dart';
import '../../core/online_groups.dart';
import '../../core/providers.dart';
import '../../core/workbench.dart';
import 'chat_transcript.dart';
import 'composer_actions.dart';
import 'room_setup.dart';
import 'workbench_tools.dart';

class RoomDraft {
  String text = '';
  final position = ReadingPosition();
  String? replyTo;
  String? replyLabel;
  GroupJson? file;
  int fileSize = 0;
  bool submitting = false;
  String? failure;
}

class RoomChat extends ConsumerStatefulWidget {
  const RoomChat({
    super.key,
    this.archivedId,
    required this.room,
    required this.onBack,
    required this.onChanged,
    required this.split,
    required this.draft,
  });
  final ChatRoom room;
  final String? archivedId;
  final RoomDraft draft;
  final VoidCallback onBack;
  final ValueChanged<ChatRoom> onChanged;
  final bool split;
  @override
  ConsumerState<RoomChat> createState() => _RoomChatState();
}

class _RoomChatState extends ConsumerState<RoomChat>
    with WidgetsBindingObserver {
  late final _input = TextEditingController(text: widget.draft.text);
  final _focus = FocusNode();
  bool _loading = true;
  bool _syncing = false;
  String? _loadError;
  String? _syncError;
  int? _mentionStart;
  String _query = '';
  OnlineGroupsController? _online;
  String? _lastRead;
  bool _foreground = true;

  ChatRoom get room => widget.room;
  RoomDraft get draft => widget.draft;
  GroupChatController get _local =>
      ref.read(roomChatProvider(room.id).notifier);

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _input.addListener(_edited);
    if (room.online) _online = ref.read(onlineGroupsProvider.notifier);
    Future.microtask(_open);
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    _foreground = state == AppLifecycleState.resumed;
    if (!room.online) return;
    _view(_foreground ? room.id : null);
    if (_foreground) unawaited(_catchUp());
  }

  Future<void> _view(String? groupId) async {
    try {
      await _online?.call('setViewedGroup', [groupId]);
    } catch (_) {}
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    if (room.online) unawaited(_view(null));
    _input.removeListener(_edited);
    _input.dispose();
    _focus.dispose();
    super.dispose();
  }

  Future<void> _open() async {
    if (!mounted) return;
    if (room.online) {
      unawaited(_view(room.id));
      setState(() => _loading = false);
      if (ref.read(onlineGroupsProvider).value?.connected == true) {
        await _catchUp();
      }
      return;
    }
    setState(() {
      _loading = true;
      _loadError = null;
    });
    try {
      final history = widget.archivedId;
      if (history != null) {
        await _local.loadRoomHistory(history);
        return;
      }
      await _local.openRoom(room.id);
      if (mounted) {
        unawaited(ref.read(conversationsProvider.notifier).refresh());
      }
    } catch (_) {
      if (mounted) _loadError = '无法打开群聊，请检查群成员和本机服务。';
    } finally {
      if (mounted) setState(() => _loading = false);
    }
  }

  // Connect already follows presence and reconciles missed messages in
  // Rust. Opening or foregrounding a chat should only read its local copy.
  // Keep the explicit sync button for an immediate full member refresh.
  Future<void> _catchUp() =>
      _online?.spaceId != null ? _online!.refresh() : _sync();

  Future<void> _sync() async {
    if (!mounted || _syncing || _online == null) return;
    setState(() {
      _syncing = true;
      _syncError = null;
    });
    try {
      await _online!.change('sync', [room.id]);
    } catch (_) {
      if (mounted) _syncError = '未能同步，当前显示上次的记录。';
    } finally {
      if (mounted) setState(() => _syncing = false);
    }
  }

  void _edited() {
    draft.text = _input.text;
    final cursor = _input.selection.isValid
        ? _input.selection.extentOffset
        : _input.text.length;
    final prefix = _input.text.substring(
      0,
      cursor.clamp(0, _input.text.length),
    );
    // Autocomplete only. The actual recipients are resolved by Rust.
    final found = RegExp(r'[@＠]([^\s@＠]*)$').firstMatch(prefix);
    final start = found?.start;
    final query = found?.group(1)?.toLowerCase() ?? '';
    if (start != _mentionStart || query != _query || draft.failure != null) {
      setState(() {
        _mentionStart = start;
        _query = query;
        draft.failure = null;
      });
    }
  }

  void _insert(String value, {bool mention = false}) {
    final selection = _input.selection;
    final end = selection.isValid ? selection.end : _input.text.length;
    final start = mention && _mentionStart != null
        ? _mentionStart!
        : selection.isValid
        ? selection.start
        : end;
    _input.value = TextEditingValue(
      text: _input.text.replaceRange(start, end, value),
      selection: TextSelection.collapsed(offset: start + value.length),
    );
    _focus.requestFocus();
  }

  Future<void> _chooseEmoji() async {
    final before = _input.value;
    final wasFocused = _focus.hasFocus;
    _focus.unfocus();
    final emoji = await showWorkbenchForm<String>(
      context: context,
      builder: (ctx) => WorkbenchSheet(
        title: '常用表情',
        shrink: true,
        child: SingleChildScrollView(
          padding: const EdgeInsets.fromLTRB(12, 0, 12, 16),
          child: Wrap(
            alignment: WrapAlignment.center,
            children: [
              for (final symbol
                  in '😊😂🥰👍❤️🎉👏🙌🙏🤝👌💪🤔😅🥹😭😮😎✅💡✨🔥🚀🌹'
                      .characters)
                CupertinoButton(
                  padding: EdgeInsets.zero,
                  minimumSize: const Size.square(48),
                  onPressed: () => Navigator.pop(ctx, symbol),
                  child: Text(
                    symbol,
                    style: const TextStyle(fontSize: 26),
                    semanticsLabel: '插入 $symbol',
                  ),
                ),
            ],
          ),
        ),
      ),
    );
    if (!mounted) return;
    // Losing focus to the sheet can clear a selection on mobile.
    if (_input.text == before.text && before.selection.isValid) {
      _input.selection = before.selection;
    }
    if (emoji != null) {
      _insert(emoji);
    } else if (wasFocused) {
      _focus.requestFocus();
    }
  }

  Future<void> _send() async {
    final d = draft;
    final original = _input.text;
    final text = original.trim();
    if (d.submitting ||
        _loading ||
        !_input.value.composing.isCollapsed ||
        (text.isEmpty && d.file == null)) {
      return;
    }
    setState(() {
      d.submitting = true;
      d.failure = null;
    });
    final file = d.file;
    final replyTo = d.replyTo;
    try {
      bool failedDelivery = false;
      if (room.online) {
        final result = groupMap(
          await _online!.change('sendMessage', [
            room.id,
            text,
            [?file],
            {'replyTo': ?replyTo},
          ]),
        );
        failedDelivery =
            (result['deliveryErrors'] as List?)?.isNotEmpty == true;
      } else if (_local.busy) {
        await _local.inject(text);
      } else if (!await _local.send(text)) {
        d.failure = '暂时未能发送，草稿已保留。';
        return;
      }
      if (d.text == original) {
        d.text = '';
        if (mounted) _input.clear();
      }
      if (d.file == file) d.file = null;
      if (d.replyTo == replyTo) {
        d.replyTo = null;
        d.replyLabel = null;
      }
      if (failedDelivery) d.failure = '消息已保存在本机，部分成员尚未收到。';
    } catch (_) {
      d.failure = room.online ? '未确认送达，草稿已保留。请先同步再重试。' : '未能发送，请检查助手配置。';
    } finally {
      d.submitting = false;
      if (mounted) setState(() {});
    }
  }

  Future<void> _attach() async {
    if (draft.submitting) return;
    try {
      final picked = await FilePicker.platform.pickFiles(allowMultiple: false);
      if (!mounted || picked == null) return;
      final file = picked.files.single;
      const maxRoomFileBytes = 6 * 1024 * 1024;
      if (file.size > maxRoomFileBytes) {
        setState(() => draft.failure = '单个群附件不能超过 6 MB。');
        return;
      }
      final bytes =
          file.bytes ??
          (file.path == null ? null : await File(file.path!).readAsBytes());
      if (bytes == null || bytes.isEmpty || bytes.length > maxRoomFileBytes) {
        throw const FormatException();
      }
      if (!mounted) return;
      setState(() {
        draft.failure = null;
        draft.fileSize = bytes.length;
        draft.file = {
          'name': file.name,
          'dataBase64': base64Encode(bytes),
          'mimeType': isChatImageAttachment(file.name)
              ? chatImageMimeType(file.name)
              : 'application/octet-stream',
        };
      });
    } catch (_) {
      if (mounted) setState(() => draft.failure = '无法添加文件。');
    }
  }

  Future<void> _readAttachment(GroupJson attachment) async {
    final name = attachment['name'] as String? ?? '文件';
    try {
      final reply = groupMap(
        await _online!.call('readAttachment', [room.id, attachment['id']]),
      );
      final data = base64Decode(reply['dataBase64']);
      if (!mounted) return;
      if (isChatImageAttachment(name)) {
        Navigator.of(context).push(
          cupertinoRoute(
            WorkbenchPage(
              title: name,
              child: InteractiveViewer(
                child: Center(
                  child: Image.memory(
                    data,
                    errorBuilder: (_, _, _) => const Text('无法预览图片'),
                  ),
                ),
              ),
            ),
          ),
        );
      } else {
        final text = utf8.decode(data);
        if (text.contains('\u0000')) throw const FormatException();
        _read(
          name,
          text,
          source: !RegExp(
            r'\.(md|markdown)$',
            caseSensitive: false,
          ).hasMatch(name),
        );
      }
    } catch (_) {
      if (mounted) {
        setState(
          () => draft.failure = _online?.spaceId != null
              ? '无法预览附件。请确认格式受支持且发送设备在线。'
              : '暂时不能预览该附件。',
        );
      }
    }
  }

  void _read(String title, String text, {bool source = false}) {
    _focus.unfocus();
    Navigator.of(context).push(
      cupertinoRoute(
        WorkbenchReader(
          title: title,
          markdown: text,
          onInsert: _insert,
          startInSource: source,
          allowNetworkImages: false,
        ),
      ),
    );
  }

  Future<void> _react(_Line m, String emoji) async {
    try {
      await _online!.change('setMessageReaction', [
        room.id,
        m.id,
        emoji,
        !m.myReactions.contains(emoji),
      ]);
    } catch (_) {
      if (mounted) setState(() => draft.failure = '暂时未能同步表情。');
    }
  }

  void _showActions(_Line m) {
    _focus.unfocus();
    final emoji = room.online
        ? ref.read(onlineGroupsProvider).value?.reactionEmoji
        : null;
    showCupertinoModalPopup<void>(
      context: context,
      builder: (ctx) => CupertinoActionSheet(
        message: emoji == null || emoji.isEmpty
            ? null
            : Wrap(
                alignment: WrapAlignment.center,
                children: [
                  for (final e in emoji)
                    CupertinoButton(
                      padding: EdgeInsets.zero,
                      onPressed: () {
                        Navigator.pop(ctx);
                        unawaited(_react(m, e));
                      },
                      child: Container(
                        padding: const EdgeInsets.all(7),
                        decoration: BoxDecoration(
                          shape: BoxShape.circle,
                          color: m.myReactions.contains(e)
                              ? iosIndigo.withValues(alpha: .17)
                              : null,
                        ),
                        child: Text(e, style: const TextStyle(fontSize: 21)),
                      ),
                    ),
                ],
              ),
        actions: [
          if (widget.archivedId == null)
            CupertinoActionSheetAction(
              onPressed: () {
                Navigator.pop(ctx);
                if (!room.online) {
                  _insert('> ${m.body.replaceAll('\n', '\n> ')}\n\n');
                } else {
                  setState(() {
                    draft.replyTo = m.id;
                    draft.replyLabel = '${m.author}  ${m.body}';
                  });
                  _focus.requestFocus();
                }
              },
              child: const Text('回复'),
            ),
          if (m.body.isNotEmpty) ...[
            CupertinoActionSheetAction(
              onPressed: () {
                Navigator.pop(ctx);
                Clipboard.setData(ClipboardData(text: m.body));
              },
              child: const Text('复制'),
            ),
            CupertinoActionSheetAction(
              onPressed: () {
                Navigator.pop(ctx);
                _read(m.author, m.body);
              },
              child: const Text('阅读与源码'),
            ),
          ],
          if (widget.archivedId == null && !m.mine && m.author.isNotEmpty)
            CupertinoActionSheetAction(
              onPressed: () {
                Navigator.pop(ctx);
                _insert('@${m.author} ');
              },
              child: const Text('提及成员'),
            ),
        ],
        cancelButton: CupertinoActionSheetAction(
          onPressed: () => Navigator.pop(ctx),
          child: const Text('取消'),
        ),
      ),
    );
  }

  Future<void> _members(List<GroupJson> roster, OnlineGroup? shared) async {
    _focus.unfocus();
    final local = ref
        .read(agentGroupsProvider)
        .value
        ?.where((g) => g.id == room.id)
        .firstOrNull;
    final online = ref.read(onlineGroupsProvider).value;
    final candidates =
        online?.peers
            .where(
              (peer) =>
                  peer['link'] == 'secure' &&
                  !roster.any((m) => m['peerId'] == peer['instanceId']),
            )
            .toList() ??
        const <GroupJson>[];
    final result = await showWorkbenchForm<String>(
      context: context,
      builder: (ctx) {
        final p = DawnPalette.of(ctx);
        return WorkbenchSheet(
          title: '群成员 · ${roster.length}',
          shrink: true,
          child: SingleChildScrollView(
            padding: const EdgeInsets.fromLTRB(14, 0, 14, 16),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                if (shared?.description.isNotEmpty == true)
                  Padding(
                    padding: const EdgeInsets.fromLTRB(5, 5, 4, 12),
                    child: Text(
                      shared!.description,
                      style: TextStyle(
                        color: p.ink2,
                        height: 1.45,
                        fontSize: 14,
                      ),
                    ),
                  ),
                WorkbenchPanel(
                  child: Column(
                    children: [
                      for (final (i, m) in roster.indexed) ...[
                        if (i > 0) const WorkbenchDivider(inset: 55),
                        IosRow(
                          icon: m['kind'] == 'agent'
                              ? CupertinoIcons.sparkles
                              : CupertinoIcons.person,
                          iconColor: m['kind'] == 'agent' ? iosIndigo : iosTeal,
                          title: OnlineGroup.displayName(m),
                          subtitle: room.online
                              ? (m['kind'] == 'agent'
                                    ? '${m['peerName']} · 助手'
                                    : m['peerId'] == online?.selfId
                                    ? '我'
                                    : m['accessRole'] == 'owner'
                                    ? '群主'
                                    : '成员')
                              : m['agentId'] == local?.coordinatorAgentId
                              ? '主助手'
                              : '助手',
                          trailing: Icon(
                            CupertinoIcons.at,
                            size: 17,
                            color: p.indigo,
                          ),
                          onTap: () => Navigator.pop(
                            ctx,
                            '@${OnlineGroup.displayName(m)} ',
                          ),
                        ),
                      ],
                    ],
                  ),
                ),
                if (!room.online && local != null)
                  CupertinoButton(
                    onPressed: _local.busy
                        ? null
                        : () => Navigator.pop(ctx, 'edit'),
                    child: const Text('管理群成员'),
                  ),
                if (_online?.spaceId == null &&
                    shared?.canInvite == true &&
                    candidates.isNotEmpty) ...[
                  const WorkbenchCaption('邀请在线成员'),
                  WorkbenchPanel(
                    child: Column(
                      children: [
                        for (final peer in candidates)
                          IosRow(
                            icon: CupertinoIcons.person_badge_plus,
                            iconColor: iosTeal,
                            title: peer['displayName'] ?? '在线成员',
                            subtitle: peer['safetyCode'],
                            onTap: () => Navigator.pop(
                              ctx,
                              'invite:${peer['instanceId']}',
                            ),
                          ),
                      ],
                    ),
                  ),
                ],
              ],
            ),
          ),
        );
      },
    );
    if (result == null || !mounted) return;
    if (result == 'edit' && local != null) {
      final edited = await Navigator.of(context).push<ChatRoom>(
        CupertinoPageRoute(builder: (_) => RoomSetupPage(existing: local)),
      );
      if (mounted && edited != null) {
        widget.onChanged(edited);
        await _open();
      }
    } else if (result.startsWith('invite:')) {
      final peer = candidates
          .where((c) => c['instanceId'] == result.substring(7))
          .firstOrNull;
      if (peer == null) return;
      final confirm = await showCupertinoDialog<bool>(
        context: context,
        builder: (ctx) => CupertinoAlertDialog(
          title: Text('邀请 ${peer['displayName']} 加入群聊？'),
          content: Text(
            '请先核对设备身份。加入后，对方可以看到这个群的消息。${peer['safetyCode'] == null ? '' : '\n安全码 ${peer['safetyCode']}'}',
          ),
          actions: [
            CupertinoDialogAction(
              onPressed: () => Navigator.pop(ctx),
              child: const Text('取消'),
            ),
            CupertinoDialogAction(
              onPressed: () => Navigator.pop(ctx, true),
              child: const Text('邀请'),
            ),
          ],
        ),
      );
      if (confirm != true || !mounted) return;
      try {
        await _online!.change('invite', [
          room.id,
          [result.substring(7)],
        ]);
      } catch (_) {
        if (mounted) setState(() => draft.failure = '邀请未送达，请检查连接。');
      }
    } else {
      _insert(result);
    }
  }

  @override
  Widget build(BuildContext context) {
    final p = DawnPalette.of(context);
    final indexed = room.online ? ref.watch(onlineGroupsProvider).value : null;
    final shared = indexed?.room(room.id);
    final localMessages = room.online
        ? const <UiMessage>[]
        : ref.watch(roomChatProvider(room.id));
    final busy =
        !room.online &&
        ref
            .watch(activeRoomsProvider)
            .values
            .any((g) => g.logicalGroupId == room.id);
    final roster = room.online
        ? shared?.members ?? const <GroupJson>[]
        : [
            for (final m
                in _local.session?.normalizedMembers ?? const <GroupJson>[])
              {
                'kind': 'agent',
                'agentName': m['name'],
                'agentId': m['agentId'],
              },
          ];
    final lines = shared != null
        ? _lines(shared, indexed!.selfId)
        : localMessages.map(_Line.local).toList(growable: false);
    final localId = room.online
        ? null
        : widget.archivedId ?? _local.session?.conversationId;
    final failure =
        _loadError ??
        (room.online && shared == null && !_loading ? '当前群聊已不可用。' : null);
    final disconnected = room.online && indexed?.connected != true;
    final title = shared?.name ?? room.name;
    final status = widget.archivedId != null
        ? '历史群聊 · 只读'
        : busy
        ? '正在回复…'
        : room.online
        ? (disconnected ? '离线 · 本机记录' : '在线群聊 · ${roster.length} 位成员')
        : '${roster.length} 位助手';
    final error = draft.failure ?? _syncError;
    final names = roster
        .where((m) => m['kind'] == 'agent' || m['peerId'] != indexed?.selfId)
        .map(OnlineGroup.displayName)
        .toList();
    final choices = [
      if (!room.online || roster.any((m) => m['kind'] == 'agent')) '全员',
      if (room.online) '所有人',
      ...names,
    ].where((name) => name.toLowerCase().contains(_query)).toSet().toList();

    return LayoutBuilder(
      builder: (context, box) {
        final short = box.maxHeight < 210;
        final tight = box.maxHeight < 155;
        return Column(
          children: [
            if (!tight)
              Padding(
                padding: const EdgeInsets.fromLTRB(6, 3, 6, 5),
                child: Row(
                  children: [
                    if (!widget.split)
                      WorkbenchIcon(
                        label: '返回',
                        icon: CupertinoIcons.chevron_left,
                        onTap: widget.onBack,
                      ),
                    const SizedBox(width: 6),
                    Expanded(
                      child: GestureDetector(
                        onTap: widget.archivedId != null
                            ? null
                            : () => _members(roster, shared),
                        behavior: HitTestBehavior.opaque,
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            Text(
                              title,
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: TextStyle(
                                color: p.ink,
                                fontWeight: FontWeight.w600,
                                fontSize: 16.5,
                              ),
                            ),
                            if (!short)
                              Text(
                                status,
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                                style: TextStyle(color: p.ink2, fontSize: 12.5),
                              ),
                          ],
                        ),
                      ),
                    ),
                    if (room.online)
                      WorkbenchButton(
                        label: '同步群聊',
                        onTap: _syncing ? null : _sync,
                        child: _syncing
                            ? const CupertinoActivityIndicator(radius: 7)
                            : Icon(
                                CupertinoIcons.arrow_clockwise,
                                size: 17,
                                color: p.ink2,
                              ),
                      ),
                    if (busy)
                      WorkbenchButton(
                        label: '停止本轮',
                        onTap: () async {
                          try {
                            await _local.stop();
                          } catch (_) {
                            if (mounted) {
                              setState(() => draft.failure = '暂时无法停止本轮。');
                            }
                          }
                        },
                        child: const Icon(
                          CupertinoIcons.stop_fill,
                          size: 16,
                          color: iosRed,
                        ),
                      ),
                    if (widget.archivedId == null)
                      WorkbenchIcon(
                        label: '群成员',
                        icon: CupertinoIcons.person_2,
                        onTap: () => _members(roster, shared),
                      ),
                  ],
                ),
              ),
            Expanded(
              child: _loading
                  ? const Center(child: CupertinoActivityIndicator())
                  : failure != null
                  ? Center(
                      child: SingleChildScrollView(
                        child: CupertinoButton(
                          onPressed: room.online ? _sync : _open,
                          child: Text(failure, textAlign: TextAlign.center),
                        ),
                      ),
                    )
                  : lines.isEmpty
                  ? Center(
                      child: Text(
                        widget.archivedId == null
                            ? '发条消息，或用 @ 提及成员'
                            : '没有可显示的历史消息',
                        style: TextStyle(fontSize: 14, color: p.ink2),
                      ),
                    )
                  : ChatTranscript(
                      position: draft.position,
                      itemCount: lines.length,
                      onReachedEnd: () {
                        if (shared != null) {
                          _markRead(shared);
                        } else if (localId != null) {
                          ref
                              .read(conversationActivitiesProvider.notifier)
                              .markRead(localId);
                        }
                      },
                      lastUserMessage: lines.reversed
                          .where((m) => m.mine)
                          .firstOrNull
                          ?.id,
                      itemBuilder: (_, i) {
                        final m = lines[i];
                        return _RoomBubble(
                          key: ValueKey(m.id),
                          message: m,
                          onActions: () => _showActions(m),
                          onMention: widget.archivedId == null
                              ? () => _insert('@${m.author} ')
                              : null,
                          onFile: _readAttachment,
                        );
                      },
                    ),
            ),
            if (error != null && !short)
              Padding(
                padding: const EdgeInsets.symmetric(
                  horizontal: 16,
                  vertical: 3,
                ),
                child: Text(
                  error,
                  style: const TextStyle(fontSize: 13, color: iosRed),
                  maxLines: 2,
                  overflow: TextOverflow.ellipsis,
                ),
              ),
            if (!short && _mentionStart != null && choices.isNotEmpty)
              SizedBox(
                height: 44,
                child: ListView.builder(
                  padding: const EdgeInsets.symmetric(horizontal: 10),
                  scrollDirection: Axis.horizontal,
                  itemCount: choices.length,
                  itemBuilder: (_, i) => CupertinoButton(
                    padding: const EdgeInsets.symmetric(horizontal: 10),
                    onPressed: () => _insert('@${choices[i]} ', mention: true),
                    child: Text(
                      '@${choices[i]}',
                      style: TextStyle(fontSize: 14.5, color: p.indigo),
                    ),
                  ),
                ),
              ),
            if (widget.archivedId == null &&
                failure == null &&
                !_loading &&
                box.maxHeight > 0)
              ConstrainedBox(
                constraints: BoxConstraints(
                  maxHeight: box.maxHeight * (short ? .62 : .52),
                ),
                child: SingleChildScrollView(
                  reverse: true,
                  child: Padding(
                    padding: const EdgeInsets.fromLTRB(12, 5, 12, 8),
                    child: WorkbenchGlass(
                      radius: 26,
                      child: Padding(
                        padding: const EdgeInsets.all(5),
                        child: Column(
                          mainAxisSize: MainAxisSize.min,
                          children: [
                            if (draft.replyLabel != null)
                              _pill(draft.replyLabel!, () {
                                setState(() {
                                  draft.replyTo = null;
                                  draft.replyLabel = null;
                                });
                              }),
                            if (draft.file != null)
                              _pill(
                                draft.file!['name'],
                                () => setState(() => draft.file = null),
                              ),
                            if (_online?.spaceId != null &&
                                draft.file != null &&
                                draft.fileSize > 64 * 1024)
                              const Padding(
                                padding: EdgeInsets.symmetric(
                                  horizontal: 12,
                                  vertical: 4,
                                ),
                                child: Text(
                                  '成员首次下载附件时，请保持本机在线。',
                                  style: TextStyle(fontSize: 13),
                                ),
                              ),
                            Row(
                              crossAxisAlignment: CrossAxisAlignment.end,
                              children: [
                                if (room.online)
                                  ComposerAttachmentButton(
                                    key: const ValueKey('room-attach'),
                                    onTap: draft.submitting ? null : _attach,
                                  ),
                                WorkbenchButton(
                                  label: '插入表情',
                                  onTap: draft.submitting ? null : _chooseEmoji,
                                  child: Icon(
                                    CupertinoIcons.smiley,
                                    size: 19,
                                    color: p.ink2,
                                  ),
                                ),
                                WorkbenchButton(
                                  label: '提及成员',
                                  onTap: () => _insert('@'),
                                  child: Icon(
                                    CupertinoIcons.at,
                                    size: 19,
                                    color: p.ink2,
                                  ),
                                ),
                                Expanded(
                                  child: CupertinoTextField(
                                    key: const ValueKey('room-input'),
                                    controller: _input,
                                    focusNode: _focus,
                                    placeholder: busy ? '补充说明…' : '发消息…',
                                    placeholderStyle: TextStyle(
                                      color: p.ink2,
                                      fontSize: 16,
                                    ),
                                    decoration: null,
                                    minLines: 1,
                                    maxLines: short ? 1 : 4,
                                    padding: const EdgeInsets.symmetric(
                                      vertical: 12,
                                      horizontal: 4,
                                    ),
                                    style: TextStyle(
                                      color: p.ink,
                                      fontSize: 16,
                                      height: 1.35,
                                    ),
                                  ),
                                ),
                                if (draft.submitting)
                                  const SizedBox.square(
                                    dimension: 44,
                                    child: Center(
                                      child: CupertinoActivityIndicator(
                                        radius: 8,
                                      ),
                                    ),
                                  )
                                else
                                  ValueListenableBuilder(
                                    valueListenable: _input,
                                    builder: (_, v, _) => Semantics(
                                      label: '发送群消息',
                                      child: DawnSendButton(
                                        onTap:
                                            v.text.trim().isEmpty &&
                                                draft.file == null
                                            ? null
                                            : _send,
                                      ),
                                    ),
                                  ),
                              ],
                            ),
                          ],
                        ),
                      ),
                    ),
                  ),
                ),
              ),
          ],
        );
      },
    );
  }

  Widget _pill(String text, VoidCallback remove) => Row(
    children: [
      const SizedBox(width: 12),
      Expanded(
        child: Text(
          text,
          maxLines: 1,
          overflow: TextOverflow.ellipsis,
          style: TextStyle(color: DawnPalette.of(context).ink2, fontSize: 13),
        ),
      ),
      WorkbenchButton(
        label: '移除',
        onTap: remove,
        child: const Icon(CupertinoIcons.xmark, size: 13),
      ),
    ],
  );

  void _markRead(OnlineGroup room) {
    if (!_foreground ||
        room.messages.isEmpty ||
        draft.position.offset != null) {
      return;
    }
    final latest = room.messages.last['id'] as String?;
    if (_lastRead == latest) return;
    _lastRead = latest;
    // The transcript invokes this after layout, while the tail is visible.
    unawaited(
      Future<void>(() async {
        if (!mounted ||
            !_foreground ||
            draft.position.offset != null ||
            ModalRoute.of(context)?.isCurrent != true) {
          _lastRead = null;
          return;
        }
        try {
          await _online?.call('markMessagesRead', [
            room.id,
            [for (final m in room.messages) m['id']],
          ]);
        } catch (_) {
          _lastRead = null;
        }
      }),
    );
  }
}

class _Line {
  const _Line({
    required this.id,
    required this.body,
    required this.author,
    this.agent = false,
    this.mine = false,
    this.error = false,
    this.streaming = false,
    this.system = false,
    this.quote,
    this.time,
    this.status,
    this.files = const [],
    this.reactions = const {},
    this.myReactions = const {},
    this.delegated = const [],
  });
  factory _Line.local(UiMessage m) => _Line(
    id: m.id,
    body: m.text,
    author: m.member ?? (m.role == 'user' ? '我' : '助手'),
    agent: m.role != 'user',
    mine: m.role == 'user',
    error: m.isError,
    streaming: m.streaming,
  );
  final String id, body, author;
  final bool agent, mine, error, streaming, system;
  final String? quote, time, status;
  final List<GroupJson> files;
  final Map<String, int> reactions;
  final Set<String> myReactions;
  final List<String> delegated;
}

String? _time(Object? stamp) {
  if (stamp is! String) return null;
  final date = DateTime.tryParse(stamp)?.toLocal();
  if (date == null) return null;
  final now = DateTime.now();
  final clock =
      '${date.hour.toString().padLeft(2, '0')}:${date.minute.toString().padLeft(2, '0')}';
  return (date.day == now.day &&
          date.month == now.month &&
          date.year == now.year)
      ? clock
      : '${date.month}/${date.day} $clock';
}

String? _receipt(GroupJson m) {
  final statuses = groupRows(m['receipts'])
      .map((entry) => entry['status'])
      .toList();
  if (statuses.isEmpty) return null;
  if (statuses.contains('failed')) return '送达失败';
  final read = statuses.where((v) => v == 'read').length;
  if (read > 0) return read == statuses.length ? '已读' : '$read 人已读';
  if (statuses.contains('pending')) return '待送达';
  return '已送达';
}

List<_Line> _lines(OnlineGroup shared, String selfId) {
  final byId = {for (final m in shared.messages) m['id']: m};
  final rows = <_Line>[];
  final statuses = <String, List<String>>{};
  for (final d in shared.delegations) {
    final source = d['sourceMessageId'] as String?;
    if (source == null) continue;
    final status = switch (d['status']) {
      'pending_owner_approval' => '等待所属设备批准',
      'approved' || 'queued' => '已排队',
      'running' => '正在处理',
      'rejected' => '未获批准',
      'failed' => '执行失败',
      _ => null,
    };
    if (status != null) {
      (statuses[source] ??= []).add('${d['toAgentName'] ?? '助手'} · $status');
    }
  }
  for (final m in shared.messages) {
    final mine = m['kind'] == 'human' && m['senderPeerId'] == selfId;
    final original = byId[m['replyTo']];
    final reactions = <String, int>{};
    final own = <String>{};
    for (final r in groupRows(m['reactions'])) {
      final emoji = r['emoji'] as String?;
      if (emoji != null && r['active'] == true) {
        reactions[emoji] = (reactions[emoji] ?? 0) + 1;
        if (r['peerId'] == selfId) own.add(emoji);
      }
    }
    rows.add(
      _Line(
        id: m['id'],
        body: m['content'] ?? '',
        author: m['senderName'] ?? '成员',
        agent: m['kind'] == 'agent',
        mine: mine,
        system: m['kind'] == 'system',
        quote: original == null
            ? null
            : '${original['senderName']}  ${original['content'] == '' ? '[附件]' : original['content']}',
        time: _time(m['createdAt']),
        status: mine ? _receipt(m) : null,
        reactions: reactions,
        myReactions: own,
        files: groupRows(m['attachments']),
        delegated: statuses[m['id']] ?? const [],
      ),
    );
  }
  return rows;
}

/// Desktop room sharing deliberately has no input or message action sheet.
/// Use the same message and Markdown renderer as local and online rooms.
class DesktopRoomHistory extends StatelessWidget {
  const DesktopRoomHistory({
    super.key,
    required this.page,
    this.older,
    this.newer,
    required this.hasNewer,
  });

  final GroupJson page;
  final VoidCallback? older, newer;
  final bool hasNewer;

  @override
  Widget build(BuildContext context) {
    final p = DawnPalette.of(context);
    final members = (page['members'] as List? ?? const []).whereType<String>();
    final lines = groupRows(page['messages']);
    return Column(
      children: [
        Padding(
          padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 6),
          child: Row(
            children: [
              Icon(CupertinoIcons.device_laptop, size: 15, color: p.ink2),
              const SizedBox(width: 6),
              Text('仅查看', style: TextStyle(fontSize: 13, color: p.ink2)),
              if (page['running'] == true) ...[
                const SizedBox(width: 8),
                const CupertinoActivityIndicator(radius: 6),
              ],
              const SizedBox(width: 11),
              Expanded(
                child: SingleChildScrollView(
                  scrollDirection: Axis.horizontal,
                  child: Text(
                    members.join(' · '),
                    style: TextStyle(fontSize: 13, color: p.ink2),
                  ),
                ),
              ),
            ],
          ),
        ),
        Expanded(
          child: lines.isEmpty
              ? Center(
                  child: Text('本页没有文字消息', style: TextStyle(color: p.ink2)),
                )
              : ListView.builder(
                  reverse: true,
                  padding: const EdgeInsets.symmetric(vertical: 8),
                  itemCount: lines.length,
                  itemBuilder: (context, index) {
                    final row = lines[lines.length - 1 - index];
                    final member = row['member'] as String?;
                    return _RoomBubble(
                      message: _Line(
                        id: index.toString(),
                        body: row['text'] as String? ?? '',
                        author: member ?? '我',
                        mine: member == null,
                        agent: member != null,
                        time: _time(row['time']),
                        status: row['truncated'] == true ? '长消息已截断' : null,
                      ),
                      onActions: null,
                      onMention: null,
                      onFile: (_) {},
                    );
                  },
                ),
        ),
        if (page['before'] != null || hasNewer)
          Row(
            children: [
              Expanded(
                child: CupertinoButton(
                  onPressed: older,
                  child: const Text('更早的消息', style: TextStyle(fontSize: 14)),
                ),
              ),
              Expanded(
                child: CupertinoButton(
                  onPressed: newer,
                  child: const Text('较新消息', style: TextStyle(fontSize: 14)),
                ),
              ),
            ],
          ),
      ],
    );
  }
}

class _RoomBubble extends StatelessWidget {
  const _RoomBubble({
    super.key,
    required this.message,
    required this.onActions,
    required this.onMention,
    required this.onFile,
  });
  final _Line message;
  final VoidCallback? onActions;
  final VoidCallback? onMention;
  final ValueChanged<GroupJson> onFile;

  @override
  Widget build(BuildContext context) {
    final p = DawnPalette.of(context);
    final m = message;
    final caption = TextStyle(fontSize: 12.5, color: p.ink2, height: 1.25);
    if (m.system) {
      return Padding(
        padding: const EdgeInsets.symmetric(vertical: 9, horizontal: 24),
        child: Text(m.body, style: caption, textAlign: TextAlign.center),
      );
    }
    final details = [?m.time, ?m.status].join(' · ');
    return Padding(
      padding: EdgeInsets.fromLTRB(m.mine ? 49 : 10, 7, m.mine ? 14 : 24, 9),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        mainAxisAlignment: m.mine
            ? MainAxisAlignment.end
            : MainAxisAlignment.start,
        children: [
          if (!m.mine)
            Semantics(
              button: onMention != null,
              label: onMention == null ? m.author : '提及 ${m.author}',
              child: GestureDetector(
                onTap: onMention,
                behavior: HitTestBehavior.opaque,
                child: SizedBox.square(
                  dimension: 44,
                  child: Align(
                    alignment: Alignment.topCenter,
                    child: RoomAvatar(m.author, agent: m.agent, size: 32),
                  ),
                ),
              ),
            ),
          Flexible(
            child: Column(
              crossAxisAlignment: m.mine
                  ? CrossAxisAlignment.end
                  : CrossAxisAlignment.start,
              children: [
                if (!m.mine)
                  Padding(
                    padding: const EdgeInsets.fromLTRB(2, 0, 0, 5),
                    child: Row(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        Flexible(
                          child: Text(
                            m.author,
                            style: caption.copyWith(
                              fontWeight: FontWeight.w600,
                              color: p.ink,
                            ),
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                          ),
                        ),
                        if (m.agent)
                          Padding(
                            padding: const EdgeInsets.only(left: 5),
                            child: Icon(
                              CupertinoIcons.sparkles,
                              color: p.indigo,
                              size: 12,
                            ),
                          ),
                        if (m.time != null)
                          Padding(
                            padding: const EdgeInsets.only(left: 8),
                            child: Text(m.time!, style: caption),
                          ),
                      ],
                    ),
                  ),
                GestureDetector(
                  onLongPress: onActions,
                  behavior: HitTestBehavior.opaque,
                  child: Container(
                    padding: const EdgeInsets.symmetric(
                      vertical: 10,
                      horizontal: 13,
                    ),
                    decoration: BoxDecoration(
                      color: m.mine
                          ? (p.isDark
                                ? const Color(0xff303e67)
                                : const Color(0xffe0e9ff))
                          : (p.isDark
                                ? const Color(0xe62a2b31)
                                : const Color(0xfaffffff)),
                      borderRadius: BorderRadius.circular(18).copyWith(
                        topLeft: m.mine ? null : const Radius.circular(5),
                        topRight: m.mine ? const Radius.circular(5) : null,
                      ),
                      border: Border.all(
                        width: .6,
                        color: (m.error ? iosRed : p.ink).withValues(
                          alpha: m.error ? .4 : .075,
                        ),
                      ),
                    ),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        if (m.quote != null)
                          Container(
                            margin: const EdgeInsets.only(bottom: 7),
                            padding: const EdgeInsets.only(left: 8),
                            decoration: BoxDecoration(
                              border: Border(
                                left: BorderSide(color: p.indigo, width: 2),
                              ),
                            ),
                            child: Text(
                              m.quote!,
                              maxLines: 2,
                              overflow: TextOverflow.ellipsis,
                              style: caption,
                            ),
                          ),
                        if (m.body.isNotEmpty)
                          m.mine || m.error
                              ? Text(
                                  m.body,
                                  style: TextStyle(
                                    color: m.error ? iosRed : p.ink,
                                    fontSize: ChatFontSize.of(context),
                                    height: 1.38,
                                  ),
                                )
                              : MarkdownMessage(
                                  data: m.body,
                                  bodyFontSize: ChatFontSize.of(context),
                                  isUser: false,
                                  isStreaming: m.streaming,
                                  allowNetworkImages: false,
                                ),
                        if (m.streaming && m.body.isEmpty)
                          Row(
                            mainAxisSize: MainAxisSize.min,
                            children: [
                              const CupertinoActivityIndicator(radius: 7),
                              const SizedBox(width: 7),
                              Text('正在回复…', style: caption),
                            ],
                          ),
                        for (final file in m.files)
                          CupertinoButton(
                            padding: EdgeInsets.zero,
                            onPressed: () => onFile(file),
                            child: Row(
                              mainAxisSize: MainAxisSize.min,
                              children: [
                                Icon(
                                  CupertinoIcons.doc,
                                  size: 18,
                                  color: p.indigo,
                                ),
                                const SizedBox(width: 5),
                                Flexible(
                                  child: Text(
                                    file['name'] ?? '附件',
                                    maxLines: 2,
                                    overflow: TextOverflow.ellipsis,
                                    style: TextStyle(
                                      fontSize: 14,
                                      color: p.indigo,
                                    ),
                                  ),
                                ),
                              ],
                            ),
                          ),
                      ],
                    ),
                  ),
                ),
                if (m.reactions.isNotEmpty)
                  Padding(
                    padding: const EdgeInsets.only(top: 4),
                    child: Wrap(
                      spacing: 8,
                      children: [
                        for (final e in m.reactions.entries)
                          Text('${e.key} ${e.value}', style: caption),
                      ],
                    ),
                  ),
                for (final status in m.delegated)
                  Padding(
                    padding: const EdgeInsets.only(top: 6, right: 2),
                    child: Text(
                      status,
                      style: caption.copyWith(color: p.indigo),
                    ),
                  ),
                if (m.mine && details.isNotEmpty)
                  Padding(
                    padding: const EdgeInsets.only(top: 4, right: 2),
                    child: Text(details, style: caption),
                  ),
              ],
            ),
          ),
        ],
      ),
    );
  }
}
