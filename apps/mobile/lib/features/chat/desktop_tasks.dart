import 'dart:async';

import 'package:flutter/cupertino.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../core/glass.dart';
import '../../core/connect.dart';
import '../../core/ios_ui.dart';
import '../../core/online_groups.dart';
import '../../core/remote_receipts.dart';
import 'room_chat.dart';
import 'room_join.dart';
import 'workbench_chrome.dart';

/// Both screens use the existing authenticated peer transport. Rust issues
/// the available actions with each snapshot and spends them on first use.
class DesktopTasksPage extends ConsumerStatefulWidget {
  const DesktopTasksPage({
    super.key,
    this.device,
    this.target,
    this.rooms = false,
    this.roomTicket,
    this.conversationBuilder,
    this.onSwitchHost,
  }) : assert(device == null || target == null),
       assert(
         roomTicket == null || (rooms && (device != null || target != null)),
       );
  final ConnectTarget? target;
  final bool rooms;
  final String? roomTicket;
  final GroupJson? device;
  final Widget Function(bool control, VoidCallback expire)? conversationBuilder;
  final VoidCallback? onSwitchHost;
  @override
  ConsumerState<DesktopTasksPage> createState() => _TasksState();
}

class _TasksState extends ConsumerState<DesktopTasksPage>
    with WidgetsBindingObserver {
  Timer? _timer, _expiry;
  Timer? _rosterTimer;
  ConnectClient? _client;
  RemoteReceipts? _receipts;
  StreamSubscription<GroupJson>? _roster;
  int _check = 0;
  final _pages = <int?>[null];
  GroupJson? _data;
  bool _reading = false, _changing = false, _foreground = true;
  String? _message;
  String? _pendingTicket;
  bool _serverPending = false;
  int _receiptChecks = 0;
  static const _receiptDelays = [2, 5, 15, 30];
  bool _retired = false;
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

  GroupJson? get device => widget.target?.device ?? widget.device;
  String get _contextLabel =>
      widget.target == null ? '' : '${widget.target!.label}\n';
  bool get _picker => device == null;
  bool get _showChats =>
      widget.conversationBuilder != null &&
      widget.target != null &&
      !widget.rooms &&
      !_retired &&
      _data?['shareChats'] == true;
  bool get _control =>
      !widget.rooms &&
      _data?['control'] == true &&
      (widget.target?.control ?? true);
  bool get _team =>
      _control &&
      _data?['shareTeam'] == true &&
      (widget.target?.shareTeam ?? true);
  Duration? get _remaining => widget.target == null
      ? null
      : DateTime.fromMillisecondsSinceEpoch(widget.target!.expiresAt * 1000)
            .difference(DateTime.now());
  bool get _current =>
      mounted && _foreground && ModalRoute.of(context)?.isCurrent == true;
  OnlineGroupsController get _service =>
      ref.read(onlineGroupsProvider.notifier);

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    final target = widget.target;
    if (target != null) {
      final client = ref.read(connectClientProvider);
      _client = client;
      if (target.control && !widget.rooms) {
        _receipts = ref.read(remoteReceiptsProvider);
      }
      _roster = client.events
          .where(
            (e) =>
                e['spaceId'] == target.account.spaceId &&
                e['directory'] == true,
          )
          .listen((_) {
            _rosterTimer?.cancel();
            _rosterTimer = Timer(
              const Duration(milliseconds: 220),
              () => _verifyTarget(target),
            );
          });
    }
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) unawaited(_refresh());
    });
  }

  @override
  void dispose() {
    _check++;
    _rosterTimer?.cancel();
    _roster?.cancel();
    _release();
    _timer?.cancel();
    _expiry?.cancel();
    WidgetsBinding.instance.removeObserver(this);
    super.dispose();
  }

  void _release() {
    if (widget.target case final target?) unawaited(_client!.release(target));
  }

  Future<void> _verifyTarget(ConnectTarget target) async {
    final stamp = ++_check;
    if (!_foreground || !mounted || _retired) return;
    var revoked = false;
    try {
      final data = await _client!.directory(target.account);
      final device = groupRows(data['devices'])
          .where((d) => d['id'] == target.id)
          .firstOrNull;
      if (data['connected'] == true &&
          device != null &&
          target.matches(device)) {
        return;
      }
      // Disappearing from a roster or being offline does not prove that
      // this exact phone's lease was revoked.
      final version = groupMap(device?['grant'])['version'];
      revoked =
          data['connected'] == true &&
          device?['online'] == true &&
          (version is String && version != target.version ||
              device?['safetyCode'] is String &&
                  device?['safetyCode'] != target.safetyCode);
    } catch (_) {
      // Fail closed on a directory change that cannot be verified.
    }
    if (mounted && stamp == _check) {
      _expire('设备离线或授权已变更。', revoked);
    }
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    _foreground = state == AppLifecycleState.resumed;
    if (!_foreground) {
      _check++;
      _release();
      _closeReview();
      _timer?.cancel();
      _generation++;
      _expiry?.cancel();
      if (mounted) {
        setState(() {
          _data = null;
          _query = '';
          _reading = false;
          _changing = false;
          if (!_retired) _message = null;
        });
      }
    } else if (_current && !_retired) {
      unawaited(_pendingTicket != null ? _checkReceipt() : _refresh());
    }
  }

  void _schedule() {
    _timer?.cancel();
    if (_showChats) return;
    if (_pendingTicket != null) {
      if (_current &&
          !_changing &&
          !_reading &&
          _receiptChecks < _receiptDelays.length) {
        _timer = Timer(
          Duration(seconds: _receiptDelays[_receiptChecks++]),
          _checkReceipt,
        );
      }
      return;
    }
    if (_current && !_changing && (_picker || _data != null)) {
      final active = groupRows(_data?['tasks']).any(
        (r) => const {
          'running',
          'queued',
          'starting',
          'waiting',
          'retrying',
        }.contains(r['status']),
      );
      final seconds = widget.target != null
          ? (active ? 15 : 60)
          : (_picker ? 5 : 8);
      _timer = Timer(Duration(seconds: seconds), _refresh);
    }
  }

  Future<GroupJson> _request(GroupJson request) async => widget.target != null
      ? _client!.task(widget.target!, request)
      : groupMap(
          await _service.call('taskLink', [
            {
              'peerId': device!['peerId'],
              'safetyCode': device!['safetyCode'],
              'request': request,
            },
          ]),
        );

  bool _grantDenied(Object error) =>
      widget.target != null && connectError(error).startsWith('授权已失效');

  Future<void> _forgetGrant() async {
    try {
      await _receipts?.revoke(widget.target!);
    } catch (_) {
      // A failed cleanup must not keep the expired controls visible. The
      // ledger is bound to the old grant and prunes it at expiry as well.
    }
  }

  void _expire([String reason = '电脑授权已到期。', bool revoked = false]) {
    if (!mounted || _retired) return;
    // An unavailable online authorization check also returns a denial.
    // Close the panel either way. Only a confirmed change or expiry may
    // discard unresolved receipts for a still-identifiable grant.
    if (_receipts != null && (revoked || _remaining!.isNegative)) {
      unawaited(_forgetGrant());
    }
    _release();
    _closeReview();
    _generation++;
    _timer?.cancel();
    _expiry?.cancel();
    setState(() {
      _data = null;
      _reading = false;
      _changing = false;
      _retired = widget.target != null;
      final unconfirmed = _pendingTicket != null;
      _pendingTicket = null;
      _query = '';
      final retry = widget.target?.isTrusted == true
          ? '请返回主机列表重新连接。如果已取消信任，请在电脑上重新确认。'
          : '请在电脑「$connectDesktopSettings」重新授权这部手机，再从主机列表打开电脑。';
      if (widget.target?.isTrusted == true && reason == '电脑授权已到期。') {
        reason = '本次连接已结束。';
      }
      _message = widget.target == null
          ? '$reason请重新授权。'
          : '$reason\n$retry'
                '${unconfirmed ? '\n请在电脑核实上次操作，避免重复执行。' : ''}';
    });
  }

  bool _watchExpiry(GroupJson data) {
    _expiry?.cancel();
    if (_picker) return true;
    var limit = _remaining;
    if (data['remainingSeconds'] case final int seconds) {
      final lease = Duration(seconds: seconds);
      if (limit == null || limit > lease) limit = lease;
    }
    if (limit == null) return true;
    if (limit <= Duration.zero) {
      _expire();
      return false;
    }
    _expiry = Timer(limit, _expire);
    return true;
  }

  Future<void> _refresh({String? notice}) async {
    if (!_current || _reading || _changing || _retired) return;
    if (_remaining?.isNegative == true) return _expire();
    if (_pendingTicket != null) return _checkReceipt();
    final generation = ++_generation;
    _timer?.cancel();
    setState(() {
      _reading = true;
      _message = notice;
    });
    try {
      // Before exposing fresh action tickets, recover a previous command
      // from this phone and this exact grant. A failed read is not an empty
      // ledger. Only Connect grants support durable task receipts.
      if (_data == null && _receipts != null) {
        final List<RemoteReceipt> pending;
        try {
          pending = await _receipts!.read(widget.target!, 'task');
        } catch (_) {
          if (mounted && generation == _generation) {
            setState(() => _message = '无法读取本机操作回执。请检查存储后重新读取。');
          }
          return;
        }
        if (!mounted || generation != _generation) return;
        if (pending.isNotEmpty) {
          _pendingTicket = pending.single.ticket;
          _receiptChecks = 0;
          _reading = false;
          await _checkReceipt(activate: true);
          return;
        }
      }
      // First negotiate with the ordinary task list. Older desktops never
      // advertise the optional review scope and only receive 'list'.
      final team = !_picker && _team;
      // The phone can disclose a whole turn's scope before the user decides.
      const teamQuery = {'op': 'listWithTeam', 'teamTurnConsent': true};
      var data = _picker
          ? groupMap(await _service.call('taskDevices'))
          : await _request(
              widget.roomTicket != null
                  ? {
                      'op': 'room',
                      'ticket': widget.roomTicket,
                      'before': ?_pages.last,
                    }
                  : team
                  ? teamQuery
                  : {'op': widget.rooms ? 'rooms' : 'list'},
            );
      if (!mounted || generation != _generation) return;
      if (!_picker &&
          !widget.rooms &&
          !team &&
          !(widget.conversationBuilder != null && data['shareChats'] == true) &&
          (widget.target?.shareTeam ?? true) &&
          (widget.target?.control ?? true) &&
          data['shareTeam'] == true &&
          data['control'] == true) {
        data = await _request(teamQuery);
        if (!mounted || generation != _generation) return;
      }
      if (!_watchExpiry(data)) return;
      setState(() => _data = data);
    } catch (error) {
      if (!mounted || generation != _generation) return;
      if (_grantDenied(error)) return _expire('电脑授权已失效。');
      _expiry?.cancel();
      final why = error.toString().replaceFirst('Exception: ', '');
      setState(() {
        _data = null;
        _query = '';
        final reason = _picker
            ? '无法读取设备，请检查中继连接。'
            : RegExp(r'^[\u4e00-\u9fff]').hasMatch(why)
            ? why
            : widget.rooms
            ? '未能读取群聊，请在电脑上核对共享授权。'
            : '未能读取任务，请在电脑上核对授权。';
        _message = notice == null ? reason : '$notice\n$reason';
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
    final trusted = widget.target?.isTrusted == true;
    _timer?.cancel();
    final approved = await showCupertinoDialog<bool>(
      context: context,
      builder: (ctx) {
        _reviewContext = ctx;
        return CupertinoAlertDialog(
          title: Text(trusted ? '结束本次连接？' : '结束电脑授权？'),
          content: Text(
            trusted
                ? '$_contextLabel电脑上的任务会继续运行。这台电脑仍信任本手机，可从主机列表重新连接。'
                : '$_contextLabel电脑上的任务会继续运行。再次查看需要在电脑${widget.target == null ? '上' : '「$connectDesktopSettings」'}重新授权。',
          ),
          actions: [
            CupertinoDialogAction(
              onPressed: () => Navigator.pop(ctx),
              child: const Text('取消'),
            ),
            CupertinoDialogAction(
              isDestructiveAction: true,
              onPressed: () => Navigator.pop(ctx, true),
              child: Text(trusted ? '结束连接' : '结束授权'),
            ),
          ],
        );
      },
    );
    _reviewContext = null;
    if (!mounted) return;
    if (approved != true || _data == null || !_foreground) {
      _schedule();
      return;
    }
    await _submit({'op': 'disconnect'});
  }

  Future<void> _submit(GroupJson request) async {
    if (_changing ||
        _reading ||
        !_foreground ||
        _retired ||
        _pendingTicket != null) {
      return;
    }
    if (_remaining?.isNegative == true) return _expire();
    if (request['op'] == 'command' && !_control) return;
    final store = _receipts;
    final ticket = store != null && request['op'] == 'command'
        ? request['ticket'] as String
        : null;
    final generation = _generation;
    bool active() => mounted && _foreground && generation == _generation;
    _timer?.cancel();
    setState(() {
      _changing = true;
      _message = null;
    });
    if (ticket != null) {
      final target = widget.target!;
      try {
        final claimed = await store!.begin(
          target,
          RemoteReceipt(kind: 'task', ticket: ticket),
        );
        if (!active()) {
          // The page went away during storage. No command was dispatched.
          if (claimed) await store.finish(target, ticket);
          return;
        }
        if (!claimed) {
          // Another view claimed the slot while the dialog was open.
          _data = null;
          _changing = false;
          await _refresh();
          return;
        }
        _pendingTicket = ticket;
        _receiptChecks = 0;
        _serverPending = false;
      } catch (error) {
        if (!active()) return;
        if (_grantDenied(error)) return _expire();
        setState(() {
          _changing = false;
          _data = null;
          _message = '无法保存本机操作回执，未发送操作。请检查存储后重新读取。';
        });
        return;
      }
    }
    try {
      final result = await _request(request);
      if (!active()) return;
      if (ticket != null) {
        if (result['ok'] != true) {
          _changing = false;
          await _checkReceipt();
          return;
        }
        await store!.finish(widget.target!, ticket);
        if (!active()) return;
      }
      setState(() {
        _pendingTicket = null;
        _changing = false;
      });
      if (request['op'] == 'disconnect') {
        if (store != null) unawaited(_forgetGrant());
        if (mounted) Navigator.of(context).pop();
        return;
      }
      await _refresh(
        notice: switch (request['action']) {
          'approve' => '已允许本轮派工和返工。',
          'deny' => '已拒绝本轮派工。',
          _ => '电脑已接收操作。',
        },
      );
    } catch (error) {
      if (!active()) return;
      if (_grantDenied(error) &&
          !(widget.target?.isTrusted == true && _pendingTicket != null)) {
        return _expire('电脑授权已失效。');
      }
      if (_pendingTicket != null) {
        _changing = false;
        await _checkReceipt();
        return;
      }
      setState(() {
        _changing = false;
        _data = null;
        _query = '';
        _message = '未确认操作结果。请刷新或在电脑上核实，避免重复执行。';
      });
    }
  }

  // Keep only the original ticket. A lost response is never a reason to
  // replay a command, including after a foreground transition.
  Future<void> _checkReceipt({bool activate = false}) async {
    final ticket = _pendingTicket;
    if (!_current || ticket == null || _retired || _reading || _changing) {
      return;
    }
    if (_remaining?.isNegative == true) return _expire();
    final generation = ++_generation;
    bool active() => mounted && _foreground && generation == _generation;
    _timer?.cancel();
    setState(() {
      _reading = true;
      _message = '正在核对操作回执…';
      _data = null;
      _query = '';
    });
    String? status;
    GroupJson? snapshot;
    try {
      // A restarted desktop may no longer have a live controller. Only a
      // directory read can reactivate a trusted session. Never send a new
      // command, or substitute a ticket from this read for the saved one.
      final query = {'op': 'receipt', 'ticket': ticket};
      if (!activate) {
        try {
          status = (await _request(query))['status'] as String?;
        } catch (error) {
          if (!_grantDenied(error) || widget.target?.isTrusted != true) rethrow;
          activate = true;
        }
      }
      if (!active()) return;
      if (activate) {
        snapshot = await _request({'op': 'list'});
        if (!active()) return;
        if (snapshot['control'] != true) return _expire('电脑授权已失效。');
        if (!_watchExpiry(snapshot)) return;
        status = (await _request(query))['status'] as String?;
      }
      if (!active()) return;
      if (status == 'accepted' || status == 'rejected') {
        await _receipts!.finish(widget.target!, ticket);
      }
    } catch (error) {
      if (!active()) return;
      if (_grantDenied(error)) {
        return _expire('电脑授权已失效。');
      }
      // The same ticket may still be checked when the connection recovers.
      status = null;
    }
    if (!active()) return;
    setState(() {
      _reading = false;
      _serverPending = status == 'pending';
      if (status == 'accepted' || status == 'rejected') _pendingTicket = null;
      // An uncertain task should not block access to the separate chat page.
      // Opening its task monitor re-checks the same stored ticket.
      if (widget.conversationBuilder != null &&
          snapshot?['shareChats'] == true) {
        _data = snapshot;
        // The nested monitor may resolve this ticket while the chat is
        // visible. On resume the parent must read the current ledger again.
        _pendingTicket = null;
      }
      _message = switch (status) {
        'rejected' => '电脑已拒绝此次操作，请刷新任务状态。',
        'pending' => '电脑已收到请求，结果待确认。请勿重复执行。',
        _ => '未确认操作结果。请查询回执或在电脑上核实，避免重复执行。',
      };
    });
    if (status == 'accepted') {
      await _refresh(notice: '已核对回执，电脑已接收操作。');
    } else {
      _schedule();
    }
  }

  Future<void> _confirmReceipt() async {
    final ticket = _pendingTicket;
    if (!_current || ticket == null || _reading || _changing || _retired) {
      return;
    }
    _timer?.cancel();
    final generation = _generation;
    final verified = await showCupertinoDialog<bool>(
      context: context,
      builder: (ctx) {
        _reviewContext = ctx;
        return CupertinoAlertDialog(
          title: const Text('已在电脑上核实了吗？'),
          content: Text('$_contextLabel请先检查电脑上的任务记录。确认后只解除本次待核对状态，不会重新发送操作。'),
          actions: [
            CupertinoDialogAction(
              isDefaultAction: true,
              onPressed: () => Navigator.pop(ctx),
              child: const Text('继续等回执'),
            ),
            CupertinoDialogAction(
              onPressed: () => Navigator.pop(ctx, true),
              child: const Text('已核实，解除等待'),
            ),
          ],
        );
      },
    );
    _reviewContext = null;
    if (!mounted || generation != _generation || _pendingTicket != ticket) {
      return;
    }
    if (verified != true) return _schedule();
    setState(() => _reading = true);
    try {
      await _receipts!.finish(widget.target!, ticket);
    } catch (_) {
      if (mounted && generation == _generation) {
        setState(() {
          _reading = false;
          _message = '无法更新本机操作回执，请检查存储后重试。';
        });
      }
      return;
    }
    if (!mounted || generation != _generation) return;
    _pendingTicket = null;
    _reading = false;
    await _refresh(notice: '已解除等待，没有重新发送操作。');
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
    'team': ('蜂群派工授权', CupertinoIcons.shield_lefthalf_fill),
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
        !_team ||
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
          title: const Text('蜂群派工授权'),
          content: Padding(
            padding: const EdgeInsets.only(top: 8),
            child: Text(
              '$_contextLabel一次确认覆盖本轮派工和返工，下轮不沿用。'
              '采用草稿或追问原会话需另行确认。\n\n$review',
              textAlign: TextAlign.left,
            ),
          ),
          actions: [
            CupertinoDialogAction(
              onPressed: () => Navigator.pop(ctx),
              child: const Text('稍后处理'),
            ),
            if (actions.contains('deny'))
              CupertinoDialogAction(
                onPressed: () => Navigator.pop(ctx, 'deny'),
                child: const Text('拒绝本轮派工'),
              ),
            if (actions.contains('approve'))
              CupertinoDialogAction(
                isDestructiveAction: true,
                onPressed: () => Navigator.pop(ctx, 'approve'),
                child: const Text('允许本轮派工'),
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

  Future<void> _choose(
    GroupJson row,
    List<String> actions, {
    String? shortcut,
  }) async {
    if (!_current || !_control || _changing || _reading || actions.isEmpty) {
      return;
    }
    FocusScope.of(context).unfocus();
    _timer?.cancel();
    final snapshot = _data;
    final title = row['title'] as String;
    final action =
        shortcut ??
        await showCupertinoModalPopup<String>(
          context: context,
          builder: (ctx) {
            _reviewContext = ctx;
            return CupertinoActionSheet(
              title: Text('$_contextLabel$title'),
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
            );
          },
        );
    _reviewContext = null;
    if (!mounted) return;
    if (action == null || !actions.contains(action) || _data != snapshot) {
      _schedule();
      return;
    }
    var text = '';
    final steer = action == 'steer';
    final accepted = await showCupertinoDialog<bool>(
      context: context,
      builder: (ctx) {
        _reviewContext = ctx;
        return StatefulBuilder(
          builder: (ctx, update) => CupertinoAlertDialog(
            title: Text(steer ? '补充要求' : '${_actionNames[action]}「$title」？'),
            content: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                if (widget.target != null) ...[
                  Text(widget.target!.label),
                  Text(widget.target!.modelSource),
                  const SizedBox(height: 9),
                ],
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
        );
      },
    );
    _reviewContext = null;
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
    final target = widget.target;
    final remaining = (_data?['remainingSeconds'] as num? ?? 0) / 60;
    final deviceRow = IosRow(
      icon: CupertinoIcons.device_laptop,
      iconColor: iosIndigo,
      title: widget.target?.label ?? _deviceName(device!),
      subtitle: _data == null
          ? device!['safetyCode']
          : '${_team
                ? "操作及蜂群确认"
                : _control
                ? "允许操作"
                : "仅查看"} · 剩余 ${remaining.ceil()} 分钟',
      trailing: _data == null
          ? null
          : CupertinoButton(
              padding: EdgeInsets.zero,
              onPressed: _changing || _reading ? null : _confirmEnd,
              child: Text(
                widget.target?.isTrusted == true ? '结束连接' : '结束授权',
                style: const TextStyle(color: iosRed, fontSize: 13),
              ),
            ),
    );
    if (target == null || widget.rooms) return WorkbenchPanel(child: deviceRow);
    return WorkbenchPanel(
      child: Column(
        children: [
          deviceRow,
          const WorkbenchDivider(),
          Row(
            children: [
              Expanded(
                child: CupertinoButton(
                  padding: EdgeInsets.zero,
                  onPressed: _changing
                      ? null
                      : !_retired && widget.onSwitchHost != null
                      ? widget.onSwitchHost
                      : () => Navigator.of(context).maybePop(),
                  child: Text(
                    _retired ? '返回主机列表' : '切换电脑',
                    style: const TextStyle(fontSize: 14),
                  ),
                ),
              ),
              if (target.shareRooms && !_retired)
                Expanded(
                  child: CupertinoButton(
                    padding: EdgeInsets.zero,
                    onPressed: _changing || _reading
                        ? null
                        : () => _open(
                            DesktopTasksPage(target: target, rooms: true),
                          ),
                    child: const Text('电脑群聊', style: TextStyle(fontSize: 14)),
                  ),
                ),
            ],
          ),
        ],
      ),
    );
  }

  Widget _monitor(DawnPalette p) {
    final rows = groupRows(_data?['tasks'])
        .where(
          (r) =>
              r['kind'] != 'team' ||
              (_team &&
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
              if (widget.conversationBuilder != null &&
                  !_retired &&
                  _data != null)
                _note(
                  _data!.containsKey('shareChats')
                      ? '当前只共享了任务。要查看对话，请在电脑的「用户设置 → 设备与授权」勾选「共享对话」，再确认手机权限。'
                      : '这台电脑暂不支持对话同步。请更新电脑端，在「用户设置 → 设备与授权」开启「共享对话」。',
                ),
              if (widget.target case final target? when !_retired)
                _note(target.modelSource),
              if (_message != null) _note(_message!, accent: true),
              if (_pendingTicket != null && !_reading && !_changing) ...[
                CupertinoButton(
                  onPressed: _checkReceipt,
                  child: const Text('查询回执'),
                ),
                if (!_serverPending || _receiptChecks >= _receiptDelays.length)
                  CupertinoButton(
                    onPressed: _confirmReceipt,
                    child: const Text('已在电脑上核实'),
                  ),
              ] else if (_data == null && !_reading && !_retired)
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
              final actions = _control && row['ticket'] is String
                  ? (row['actions'] as List? ?? const [])
                        .whereType<String>()
                        .where(
                          (a) => team
                              ? a == 'approve' || a == 'deny'
                              : _actionNames.containsKey(a),
                        )
                        .toList()
                  : <String>[];
              final shortcut = widget.target == null || team
                  ? null
                  : actions.contains('steer')
                  ? 'steer'
                  : actions.length == 1
                  ? actions.single
                  : null;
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
                        ? '${kind.$1} · 待你确认'
                        : '${kind.$1} · ${_statuses[row['status']] ?? '状态未知'}',
                    onTap: actions.isEmpty
                        ? null
                        : team
                        ? () => _review(row)
                        : () => _choose(row, actions),
                    trailing: actions.isEmpty
                        ? null
                        : shortcut != null
                        ? CupertinoButton(
                            padding: const EdgeInsets.symmetric(horizontal: 5),
                            onPressed: _changing || _reading
                                ? null
                                : () =>
                                      _choose(row, actions, shortcut: shortcut),
                            child: Text(
                              shortcut == 'steer'
                                  ? '补充指令'
                                  : '${_actionNames[shortcut]}任务',
                              style: TextStyle(
                                color: shortcut == 'stop' ? iosRed : p.indigo,
                                fontSize: 13.5,
                                fontWeight: FontWeight.w600,
                              ),
                            ),
                          )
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
              if (!_retired)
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
                          device: widget.device,
                          target: widget.target,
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
    if (_showChats) {
      return widget.conversationBuilder!(_control, () => _expire('电脑授权已失效。'));
    }
    return PopScope(
      canPop: !_changing,
      child: WorkbenchPage(
        title: widget.rooms
            ? (_data?['title'] as String? ?? '电脑群聊')
            : _picker
            ? '电脑任务'
            : '任务监看',
        action: _retired
            ? null
            : _reading || _changing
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
