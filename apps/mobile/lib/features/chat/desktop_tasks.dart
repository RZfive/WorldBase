import 'dart:async';

import 'package:flutter/cupertino.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../core/glass.dart';
import '../../core/ios_ui.dart';
import '../../core/online_groups.dart';
import 'room_chat.dart';
import 'room_join.dart';
import 'workbench_chrome.dart';

/// Both screens use the existing authenticated peer transport. Rust issues
/// the available actions with each snapshot and spends them on first use.
class DesktopTasksPage extends ConsumerStatefulWidget {
  const DesktopTasksPage({
    super.key,
    this.device,
    this.rooms = false,
    this.roomTicket,
  }) : assert(roomTicket == null || (rooms && device != null));
  final bool rooms;
  final String? roomTicket;
  final GroupJson? device;
  @override
  ConsumerState<DesktopTasksPage> createState() => _TasksState();
}

class _TasksState extends ConsumerState<DesktopTasksPage>
    with WidgetsBindingObserver {
  Timer? _timer, _expiry;
  final _pages = <int?>[null];
  GroupJson? _data;
  bool _reading = false, _changing = false, _foreground = true;
  String? _message;
  String _query = '';
  int _generation = 0;
  BuildContext? _reviewContext;

  void _closeReview() {
    final dialog = _reviewContext;
    if (dialog != null &&
        dialog.mounted &&
        ModalRoute.of(dialog)?.isCurrent == true) {
      Navigator.of(dialog).pop();
    }
    _reviewContext = null;
  }

  GroupJson? get device => widget.device;
  bool get _picker => device == null;
  bool get _current =>
      mounted && _foreground && ModalRoute.of(context)?.isCurrent == true;
  OnlineGroupsController get _service =>
      ref.read(onlineGroupsProvider.notifier);

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) unawaited(_refresh());
    });
  }

  @override
  void dispose() {
    _timer?.cancel();
    _expiry?.cancel();
    WidgetsBinding.instance.removeObserver(this);
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    _foreground = state == AppLifecycleState.resumed;
    if (!_foreground) {
      _closeReview();
      _timer?.cancel();
      _generation++;
      _expiry?.cancel();
      if (mounted) {
        setState(() {
          _data = null;
          _query = '';
          _reading = false;
          _message = null;
        });
      }
    } else if (_current) {
      unawaited(_refresh());
    }
  }

  void _schedule() {
    _timer?.cancel();
    if (_current && !_changing && (_picker || _data != null)) {
      _timer = Timer(Duration(seconds: _picker ? 5 : 8), _refresh);
    }
  }

  Future<GroupJson> _request(GroupJson request) async => groupMap(
    await _service.call('taskLink', [
      {
        'peerId': device!['peerId'],
        'safetyCode': device!['safetyCode'],
        'request': request,
      },
    ]),
  );

  void _expire() {
    if (!mounted) return;
    _closeReview();
    _generation++;
    _timer?.cancel();
    setState(() {
      _data = null;
      _reading = false;
      _query = '';
      _message = '电脑授权已到期，请重新授权。';
    });
  }

  Future<void> _refresh({String? notice}) async {
    if (!_current || _reading || _changing) return;
    final generation = ++_generation;
    _timer?.cancel();
    setState(() {
      _reading = true;
      _message = notice;
    });
    try {
      // First negotiate with the ordinary task list. Older desktops never
      // advertise the optional review scope and only receive 'list'.
      final team = !_picker && !widget.rooms && _data?['shareTeam'] == true;
      var data = _picker
          ? groupMap(await _service.call('taskDevices'))
          : await _request(
              widget.roomTicket != null
                  ? {
                      'op': 'room',
                      'ticket': widget.roomTicket,
                      'before': ?_pages.last,
                    }
                  : {
                      'op': widget.rooms
                          ? 'rooms'
                          : team
                          ? 'listWithTeam'
                          : 'list',
                    },
            );
      if (!mounted || generation != _generation) return;
      if (!_picker &&
          !widget.rooms &&
          !team &&
          data['shareTeam'] == true &&
          data['control'] == true) {
        data = await _request({'op': 'listWithTeam'});
        if (!mounted || generation != _generation) return;
      }
      _expiry?.cancel();
      if (!_picker && data['remainingSeconds'] is int) {
        final seconds = data['remainingSeconds'] as int;
        if (seconds <= 0) return _expire();
        _expiry = Timer(Duration(seconds: seconds), _expire);
      }
      setState(() => _data = data);
    } catch (error) {
      if (!mounted || generation != _generation) return;
      _expiry?.cancel();
      final why = error.toString().replaceFirst('Exception: ', '');
      setState(() {
        _data = null;
        _query = '';
        _message = _picker
            ? '无法读取设备，请检查中继连接。'
            : RegExp(r'^[\u4e00-\u9fff]').hasMatch(why)
            ? why
            : widget.rooms
            ? '未能读取群聊，请在电脑上核对共享授权。'
            : '未能读取任务，请在电脑上核对授权。';
      });
    } finally {
      if (mounted && generation == _generation) {
        setState(() => _reading = false);
        _schedule();
      }
    }
  }

  Future<void> _open(Widget screen) async {
    _timer?.cancel();
    if (!_picker) {
      // A nested page can revoke this same grant. Do not reveal cached titles
      // on the back gesture or accept a previous poll when coming back.
      _generation++;
      _expiry?.cancel();
      setState(() {
        _data = null;
        _message = null;
        _reading = false;
        _query = '';
      });
    }
    await Navigator.of(context).push(cupertinoRoute(screen));
    if (mounted) await _refresh();
  }

  Future<void> _confirmEnd() async {
    if (_changing || _reading) return;
    _timer?.cancel();
    final approved = await showCupertinoDialog<bool>(
      context: context,
      builder: (ctx) => CupertinoAlertDialog(
        title: const Text('结束电脑授权？'),
        content: const Text('电脑上的任务会继续运行。再次查看需要在电脑上重新授权。'),
        actions: [
          CupertinoDialogAction(
            onPressed: () => Navigator.pop(ctx),
            child: const Text('取消'),
          ),
          CupertinoDialogAction(
            isDestructiveAction: true,
            onPressed: () => Navigator.pop(ctx, true),
            child: const Text('结束授权'),
          ),
        ],
      ),
    );
    if (!mounted) return;
    if (approved != true || _data == null || !_foreground) {
      _schedule();
      return;
    }
    await _submit({'op': 'disconnect'});
  }

  Future<void> _submit(GroupJson request) async {
    if (_changing || !_foreground) return;
    _timer?.cancel();
    setState(() {
      _changing = true;
      _message = null;
    });
    try {
      await _request(request);
      if (!mounted || !_foreground) return;
      setState(() => _changing = false);
      if (request['op'] == 'disconnect') {
        Navigator.of(context).pop();
        return;
      }
      await _refresh(
        notice: switch (request['action']) {
          'approve' => '电脑已收到本次授权。',
          'deny' => '已拒绝本次发送。',
          _ => '电脑已接收操作。',
        },
      );
    } catch (_) {
      if (!mounted) return;
      // A lost receipt does not imply that the desktop did nothing.
      setState(() {
        _changing = false;
        _data = null;
        _query = '';
        _message = '未确认操作结果。请刷新或在电脑上核实，避免重复执行。';
      });
    } finally {
      if (mounted && _changing) setState(() => _changing = false);
    }
  }

  static const _actionNames = {
    'stop': '停止',
    'run': '立即运行',
    'pause': '暂停',
    'resume': '恢复',
    'start': '启动',
    'steer': '补充要求',
  };
  static const _statuses = {
    'running': '运行中',
    'queued': '排队中',
    'ready': '就绪',
    'paused': '已暂停',
    'failed': '失败',
    'completed': '已完成',
    'stopped': '已停止',
    'retrying': '重试中',
    'idle': '空闲',
    'waiting': '等待中',
    'starting': '启动中',
    'stopping': '正在停止',
  };
  static const _kinds = {
    'chat': ('对话', CupertinoIcons.chat_bubble),
    'group': ('群组任务', CupertinoIcons.person_2_fill),
    'schedule': ('定时任务', CupertinoIcons.calendar),
    'bot': ('Bot', CupertinoIcons.bolt),
    'team': ('蜂群授权', CupertinoIcons.shield_lefthalf_fill),
    'studio': ('绘图', CupertinoIcons.photo),
    'video': ('视频', CupertinoIcons.video_camera),
    'project': ('项目', CupertinoIcons.square_grid_2x2),
    'terminal': ('终端', CupertinoIcons.command),
  };

  Future<void> _review(GroupJson row) async {
    final snapshot = _data;
    final review = row['review'];
    final actions = row['actions'];
    if (!_current ||
        _changing ||
        _reading ||
        snapshot?['control'] != true ||
        snapshot?['shareTeam'] != true ||
        row['kind'] != 'team' ||
        row['status'] != 'waiting' ||
        row['ticket'] is! String ||
        review is! String ||
        review.trim().isEmpty ||
        actions is! List) {
      return;
    }
    FocusScope.of(context).unfocus();
    _timer?.cancel();
    final decision = await showCupertinoDialog<String>(
      context: context,
      builder: (ctx) {
        _reviewContext = ctx;
        return CupertinoAlertDialog(
          title: const Text('蜂群材料授权'),
          content: Padding(
            padding: const EdgeInsets.only(top: 8),
            child: Text(review, textAlign: TextAlign.left),
          ),
          actions: [
            CupertinoDialogAction(
              onPressed: () => Navigator.pop(ctx),
              child: const Text('稍后处理'),
            ),
            if (actions.contains('deny'))
              CupertinoDialogAction(
                onPressed: () => Navigator.pop(ctx, 'deny'),
                child: const Text('拒绝本次发送'),
              ),
            if (actions.contains('approve'))
              CupertinoDialogAction(
                isDestructiveAction: true,
                onPressed: () => Navigator.pop(ctx, 'approve'),
                child: const Text('仅允许本次发送'),
              ),
          ],
        );
      },
    );
    _reviewContext = null;
    if (!mounted) return;
    if (decision == null ||
        _data != snapshot ||
        !_foreground ||
        !actions.contains(decision)) {
      _schedule();
      return;
    }
    await _submit({
      'op': 'command',
      'ticket': row['ticket'],
      'action': decision,
    });
  }

  Future<void> _choose(GroupJson row, List<String> actions) async {
    if (_changing || _reading || actions.isEmpty) return;
    FocusScope.of(context).unfocus();
    _timer?.cancel();
    final snapshot = _data;
    final title = row['title'] as String;
    final action = await showCupertinoModalPopup<String>(
      context: context,
      builder: (ctx) => CupertinoActionSheet(
        title: Text(title),
        actions: [
          for (final a in actions)
            CupertinoActionSheetAction(
              isDestructiveAction: a == 'stop',
              onPressed: () => Navigator.pop(ctx, a),
              child: Text(_actionNames[a]!),
            ),
        ],
        cancelButton: CupertinoActionSheetAction(
          onPressed: () => Navigator.pop(ctx),
          child: const Text('取消'),
        ),
      ),
    );
    if (!mounted) return;
    if (action == null || _data != snapshot) {
      _schedule();
      return;
    }
    var text = '';
    final steer = action == 'steer';
    final accepted = await showCupertinoDialog<bool>(
      context: context,
      builder: (ctx) => StatefulBuilder(
        builder: (ctx, update) => CupertinoAlertDialog(
          title: Text(steer ? '补充要求' : '${_actionNames[action]}「$title」？'),
          content: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              if (steer) ...[
                Text(title, maxLines: 2, overflow: TextOverflow.ellipsis),
                const SizedBox(height: 9),
                CupertinoTextField(
                  placeholder: '追加到当前任务',
                  autofocus: true,
                  minLines: 2,
                  maxLines: 5,
                  maxLength: 2400,
                  onChanged: (s) => update(() => text = s.trim()),
                ),
                const SizedBox(height: 6),
              ],
              Text(switch (action) {
                'stop' => '只停止电脑上的这项任务，已经执行的操作会保留。',
                'pause' => '暂停这个 Bot 的执行和后续计划。',
                _ => '使用电脑当前的权限和模型，可能产生费用。',
              }),
            ],
          ),
          actions: [
            CupertinoDialogAction(
              onPressed: () => Navigator.pop(ctx),
              child: const Text('取消'),
            ),
            CupertinoDialogAction(
              onPressed: steer && text.isEmpty
                  ? null
                  : () => Navigator.pop(ctx, true),
              isDestructiveAction: action == 'stop',
              child: Text(steer ? '发送' : _actionNames[action]!),
            ),
          ],
        ),
      ),
    );
    if (!mounted) return;
    if (accepted != true || _data != snapshot || !_foreground) {
      _schedule();
      return;
    }
    await _submit({
      'op': 'command',
      'ticket': row['ticket'],
      'action': action,
      if (steer) 'text': text,
    });
  }

  Widget _note(String value, {bool accent = false}) {
    final p = DawnPalette.of(context);
    return Padding(
      padding: const EdgeInsets.fromLTRB(6, 8, 6, 10),
      child: Text(
        value,
        style: TextStyle(
          color: accent ? p.indigo : p.ink2,
          fontSize: 13.5,
          height: 1.5,
        ),
      ),
    );
  }

  Widget _devices(DawnPalette p) {
    final code = _data?['localCode'] as String?;
    final connected = _data?['connected'] == true;
    final devices = groupRows(_data?['devices']);
    return ListView(
      padding: const EdgeInsets.fromLTRB(16, 6, 16, 24),
      children: [
        const WorkbenchCaption('本机安全码'),
        WorkbenchPanel(
          child: Padding(
            padding: const EdgeInsets.all(16),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  code ?? '…',
                  style: TextStyle(
                    fontSize: 21,
                    letterSpacing: 1.3,
                    fontWeight: FontWeight.w600,
                    color: p.ink,
                  ),
                ),
                const SizedBox(height: 8),
                Text(
                  widget.rooms
                      ? '电脑上打开「在线群聊 → 发现世界」，选择「授权手机」。核对安全码后勾选「共享本机助手群聊」。'
                      : '在电脑的「在线群聊 → 发现世界」选择这台手机，点击「授权手机」并核对安全码。',
                  style: TextStyle(color: p.ink2, fontSize: 14, height: 1.55),
                ),
              ],
            ),
          ),
        ),
        const SizedBox(height: 12),
        WorkbenchPanel(
          child: IosRow(
            icon: CupertinoIcons.link,
            iconColor: connected ? iosGreen : iosIndigo,
            title: connected ? '已连接中继' : '连接中继',
            subtitle: '手机和电脑需要连接同一个中继',
            onTap: () => _open(const JoinRoomPage(relayOnly: true)),
          ),
        ),
        if (_message != null) _note(_message!, accent: true),
        const WorkbenchCaption('选择电脑'),
        if (devices.isEmpty)
          _note(connected ? '等待电脑上线，请在桌面端开启发现。' : '连接后可在这里查看可用电脑。')
        else
          WorkbenchPanel(
            child: Column(
              children: [
                for (final row in devices) ...[
                  if (row != devices.first) const WorkbenchDivider(inset: 58),
                  IosRow(
                    icon: CupertinoIcons.device_laptop,
                    iconColor: iosIndigo,
                    title: _deviceName(row),
                    subtitle: row['safetyCode'],
                    onTap: () => _open(
                      DesktopTasksPage(device: row, rooms: widget.rooms),
                    ),
                  ),
                ],
              ],
            ),
          ),
      ],
    );
  }

  String _deviceName(GroupJson row) =>
      [
        row['name'],
        row['hostname'],
      ].whereType<String>().where((s) => s.isNotEmpty).firstOrNull ??
      '电脑';

  Widget _devicePanel() {
    final control = !widget.rooms && _data?['control'] == true;
    final remaining = (_data?['remainingSeconds'] as num? ?? 0) / 60;
    return WorkbenchPanel(
      child: IosRow(
        icon: CupertinoIcons.device_laptop,
        iconColor: iosIndigo,
        title: _deviceName(device!),
        subtitle: _data == null
            ? device!['safetyCode']
            : '${control && _data?["shareTeam"] == true
                  ? "操作及蜂群确认"
                  : control
                  ? "允许操作"
                  : "仅查看"} · 剩余 ${remaining.ceil()} 分钟',
        trailing: _data == null
            ? null
            : CupertinoButton(
                padding: EdgeInsets.zero,
                onPressed: _changing || _reading ? null : _confirmEnd,
                child: const Text(
                  '结束授权',
                  style: TextStyle(color: iosRed, fontSize: 13),
                ),
              ),
      ),
    );
  }

  Widget _monitor(DawnPalette p) {
    final control = _data?['control'] == true;
    final rows = groupRows(_data?['tasks'])
        .where(
          (r) =>
              r['kind'] != 'team' ||
              (control &&
                  _data?['shareTeam'] == true &&
                  r['status'] == 'waiting' &&
                  r['review'] is String &&
                  (r['review'] as String).trim().isNotEmpty &&
                  r['ticket'] is String),
        )
        .toList();
    final selected = rows.where((r) {
      final haystack =
          "${r['title']} ${_kinds[r['kind']]?.$1} ${_statuses[r['status']]}";
      return haystack.toLowerCase().contains(_query);
    }).toList();
    return CustomScrollView(
      keyboardDismissBehavior: ScrollViewKeyboardDismissBehavior.onDrag,
      slivers: [
        SliverPadding(
          padding: const EdgeInsets.fromLTRB(16, 4, 16, 0),
          sliver: SliverList.list(
            children: [
              _devicePanel(),
              if (_message != null) _note(_message!, accent: true),
              if (_data == null && !_reading)
                CupertinoButton(onPressed: _refresh, child: const Text('重新读取')),
              if (_data != null) ...[
                const SizedBox(height: 12),
                CupertinoSearchTextField(
                  placeholder: '搜索任务、类型或状态',
                  onChanged: (q) =>
                      setState(() => _query = q.trim().toLowerCase()),
                ),
                WorkbenchCaption('${selected.length} 项任务'),
                if (_data?['truncated'] == true) _note('任务较多，已优先显示正在运行的项目。'),
                if (selected.isEmpty)
                  _note(rows.isEmpty ? '电脑上暂时没有任务。' : '没有匹配的任务。'),
              ],
            ],
          ),
        ),
        SliverPadding(
          padding: const EdgeInsets.fromLTRB(7, 0, 7, 22),
          sliver: SliverList.builder(
            itemCount: selected.length,
            itemBuilder: (_, i) {
              final row = selected[i];
              final kind = _kinds[row['kind']] ?? ('任务', CupertinoIcons.bolt);
              final team = row['kind'] == 'team';
              final actions = control && row['ticket'] != null
                  ? (row['actions'] as List? ?? const [])
                        .whereType<String>()
                        .where(
                          (a) => team
                              ? a == 'approve' || a == 'deny'
                              : _actionNames.containsKey(a),
                        )
                        .toList()
                  : <String>[];
              return Column(
                children: [
                  if (i != 0) const WorkbenchDivider(inset: 57),
                  IosRow(
                    icon: kind.$2,
                    iconColor: switch (row['status']) {
                      'running' || 'starting' => iosGreen,
                      'failed' => iosRed,
                      'queued' || 'retrying' || 'waiting' => iosOrange,
                      _ => iosIndigo,
                    },
                    title: row['title'],
                    subtitle: team
                        ? '蜂群授权 · 待你确认'
                        : '${kind.$1} · ${_statuses[row['status']] ?? '状态未知'}',
                    onTap: actions.isEmpty
                        ? null
                        : team
                        ? () => _review(row)
                        : () => _choose(row, actions),
                    trailing: actions.isEmpty
                        ? null
                        : Icon(
                            CupertinoIcons.ellipsis,
                            color: p.ink2,
                            size: 20,
                          ),
                  ),
                ],
              );
            },
          ),
        ),
      ],
    );
  }

  void _turnPage(int? before) {
    if (_reading || _data == null) return;
    setState(() {
      _data = null;
      if (before != null) {
        _pages.add(before);
      } else if (_pages.length > 1) {
        _pages.removeLast();
      }
    });
    unawaited(_refresh());
  }

  Widget _rooms(DawnPalette p) {
    final data = _data;
    if (data == null) {
      if (_reading) return const Center(child: CupertinoActivityIndicator());
      return Center(
        child: Padding(
          padding: const EdgeInsets.all(22),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              _note(_message ?? '请检查电脑端共享授权。'),
              CupertinoButton(onPressed: _refresh, child: const Text('重新读取')),
            ],
          ),
        ),
      );
    }
    if (widget.roomTicket != null) {
      final before = data['before'] as int?;
      return DesktopRoomHistory(
        key: ValueKey(_pages.last),
        page: data,
        older: _reading || before == null ? null : () => _turnPage(before),
        newer: _reading || _pages.length == 1 ? null : () => _turnPage(null),
        hasNewer: _pages.length > 1,
      );
    }
    final rooms = groupRows(data['rooms'])
        .where(
          (room) => (room['title'] as String).toLowerCase().contains(_query),
        )
        .toList();
    return CustomScrollView(
      keyboardDismissBehavior: ScrollViewKeyboardDismissBehavior.onDrag,
      slivers: [
        SliverPadding(
          padding: const EdgeInsets.fromLTRB(16, 4, 16, 2),
          sliver: SliverList.list(
            children: [
              _devicePanel(),
              const SizedBox(height: 12),
              CupertinoSearchTextField(
                placeholder: '搜索电脑群聊',
                onChanged: (q) =>
                    setState(() => _query = q.trim().toLowerCase()),
              ),
            ],
          ),
        ),
        SliverPadding(
          padding: const EdgeInsets.fromLTRB(10, 6, 10, 24),
          sliver: SliverList.builder(
            itemCount: rooms.length + 1,
            itemBuilder: (context, i) {
              if (i == rooms.length) {
                if (data['truncated'] == true) return _note('仅显示前 500 个群聊。');
                return _note(
                  rooms.isEmpty
                      ? (_query.isEmpty ? '电脑上还没有助手群聊。' : '没有匹配的群聊。')
                      : '要参与讨论，可通过邀请加入在线群聊。',
                );
              }
              final row = rooms[i];
              return IosRow(
                icon: CupertinoIcons.person_2,
                iconColor: row['running'] == true ? iosGreen : p.indigo,
                title: row['title'],
                subtitle:
                    '${row['count']} 位成员${row['running'] == true ? " · 正在讨论" : ""}',
                onTap: _reading
                    ? null
                    : () => _open(
                        DesktopTasksPage(
                          device: device,
                          rooms: true,
                          roomTicket: row['ticket'],
                        ),
                      ),
              );
            },
          ),
        ),
      ],
    );
  }

  @override
  Widget build(BuildContext context) {
    final p = DawnPalette.of(context);
    return PopScope(
      canPop: !_changing,
      child: WorkbenchPage(
        title: widget.rooms
            ? (_data?['title'] as String? ?? '电脑群聊')
            : _picker
            ? '电脑任务'
            : '任务监看',
        action: _reading || _changing
            ? const SizedBox(
                width: 44,
                height: 44,
                child: CupertinoActivityIndicator(),
              )
            : WorkbenchIcon(
                label: widget.rooms ? '刷新电脑群聊' : '刷新任务',
                icon: CupertinoIcons.arrow_clockwise,
                onTap: _refresh,
              ),
        child: !_picker && !_current && _data == null
            ? const SizedBox.shrink()
            : _picker
            ? _devices(p)
            : widget.rooms
            ? _rooms(p)
            : _monitor(p),
      ),
    );
  }
}
