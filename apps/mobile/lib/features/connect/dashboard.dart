import 'dart:async';

import 'package:flutter/cupertino.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../core/connect.dart';
import '../../core/glass.dart';
import '../../core/ios_ui.dart';
import '../../core/workbench.dart';
import '../chat/computer_workspace.dart';
import 'account.dart';
import 'sign_in.dart';

class ConnectDashboard extends ConsumerStatefulWidget {
  const ConnectDashboard({super.key})
    : inline = false,
      picking = false,
      onAccounts = null;
  const ConnectDashboard.inline({super.key, this.onAccounts})
    : inline = true,
      picking = false;
  const ConnectDashboard._picker()
    : inline = true,
      picking = true,
      onAccounts = null;
  final bool inline;
  final bool picking;
  final ValueChanged<bool>? onAccounts;
  @override
  ConsumerState<ConnectDashboard> createState() => ConnectDashboardState();
}

class ConnectDashboardState extends ConsumerState<ConnectDashboard>
    with WidgetsBindingObserver {
  late final _client = ref.read(connectClientProvider);
  final _directories = <String, GroupJson>{};
  final _errors = <String, String>{};
  final _versions = <String, int>{};
  final _timers = <String, Timer>{};
  final _changed = <String>{};
  late final StreamSubscription<GroupJson> _events;
  ConnectIndex? _index;
  String? _filter;
  (String, String)? _guidance;
  (String, String)? _opening;
  int _openAttempt = 0;
  int _loadGeneration = 0;
  String? _error;
  bool _reading = true, _foreground = true;
  Timer? _expiry;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _events = _client.events.where((e) => e['directory'] == true).listen((e) {
      if (!mounted || !_foreground) {
        return;
      }
      final account = _index?.accounts
          .where((a) => a.spaceId == e['spaceId'])
          .firstOrNull;
      if (account == null) return;
      if (ModalRoute.of(context)?.isCurrent != true) {
        _changed.add(account.spaceId);
        return;
      }
      _timers.remove(account.spaceId)?.cancel();
      _timers[account.spaceId] = Timer(
        const Duration(milliseconds: 260),
        () => _refresh(account),
      );
    });
    unawaited(_load());
  }

  @override
  void dispose() {
    _events.cancel();
    _expiry?.cancel();
    for (final timer in _timers.values) {
      timer.cancel();
    }
    WidgetsBinding.instance.removeObserver(this);
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    _foreground = state == AppLifecycleState.resumed;
    if (!_foreground) {
      _loadGeneration++;
      _versions.clear();
      setState(() {
        _opening = null;
        _directories.clear();
        _errors.clear();
        _reading = false;
      });
    } else if (ModalRoute.of(context)?.isCurrent == true) {
      unawaited(_load());
    }
  }

  Future<void> _load() async {
    final generation = ++_loadGeneration;
    _changed.clear();
    for (final timer in _timers.values) {
      timer.cancel();
    }
    _timers.clear();
    setState(() {
      _error = null;
      _opening = null;
      _reading = true;
    });
    try {
      final index = await _client.accounts();
      if (!mounted || generation != _loadGeneration) return;
      widget.onAccounts?.call(index.accounts.isNotEmpty);
      setState(() {
        if (index.accounts.length <= 1 ||
            !index.accounts.any((a) => a.spaceId == _filter)) {
          _filter = null;
        }
        _index = index;
        _directories.removeWhere(
          (id, data) => !index.accounts.any(
            (a) =>
                a.spaceId == id &&
                groupMap(data['account'])['id'] == a.id &&
                groupMap(data['device'])['id'] == a.deviceId,
          ),
        );
        _errors.clear();
      });
      await Future.wait(index.accounts.map(_refresh));
    } catch (e) {
      if (mounted && generation == _loadGeneration) {
        if (_index == null) widget.onAccounts?.call(false);
        setState(() {
          _error = connectError(e);
          _directories.clear();
        });
      }
    } finally {
      if (mounted && generation == _loadGeneration) {
        setState(() => _reading = false);
      }
    }
  }

  Future<void> _refresh(ConnectAccount account) async {
    if (!mounted || !_foreground) return;
    final id = account.spaceId;
    final version = _versions[id] = (_versions[id] ?? 0) + 1;
    final generation = _loadGeneration;
    bool current() =>
        mounted && generation == _loadGeneration && _versions[id] == version;
    try {
      final result = await _client.directory(account);
      if (!current()) return;
      setState(() {
        final accounts = _index!.accounts;
        final position = accounts.indexWhere((a) => a.spaceId == id);
        if (position >= 0) accounts[position] = ConnectAccount(result);
        _directories[id] = result;
        _errors.remove(id);
        if (_guidance?.$1 == id &&
            groupRows(result['devices']).any(
              (host) =>
                  host['id'] == _guidance?.$2 &&
                  (ConnectTarget.available(account, host) ||
                      (host['online'] == true &&
                          ConnectTarget.trusted(account, host))),
            )) {
          _guidance = null;
        }
      });
      _scheduleExpiry();
    } catch (e) {
      if (current()) {
        setState(() {
          _directories.remove(id);
          _errors[id] = connectError(e);
        });
      }
    }
  }

  void _scheduleExpiry() {
    _expiry?.cancel();
    final live = [
      for (final data in _directories.values)
        for (final device in groupRows(data['devices']))
          if (unexpired(groupMap(device['grant'])))
            device['grant']['expiresAt'] as int,
    ]..sort();
    if (live.isNotEmpty) {
      _expiry = Timer(
        DateTime.fromMillisecondsSinceEpoch(live.first * 1000 + 10)
            .difference(DateTime.now()),
        () {
          if (mounted) {
            setState(() {});
            _scheduleExpiry();
          }
        },
      );
    }
  }

  Future<void> _open(Widget next, {ConnectAccount? account}) async {
    _openAttempt++;
    if (_opening != null) setState(() => _opening = null);
    final result = await Navigator.of(context).push(cupertinoRoute(next));
    if (!mounted) return;
    if (next is ConnectSignInPage && result is String) {
      _filter = result;
      _guidance = null;
      _directories.remove(result);
    }
    if (!_foreground) return;
    if (account != null && _directories.containsKey(account.spaceId)) {
      _changed.add(account.spaceId);
      final toRead = _index!.accounts
          .where((a) => _changed.contains(a.spaceId))
          .toList();
      _changed.clear();
      await Future.wait(toRead.map(_refresh));
    } else {
      await _load();
    }
  }

  Future<ConnectTarget?> _chooseComputer(BuildContext context) {
    return showCupertinoModalPopup<ConnectTarget>(
      context: context,
      builder: (sheet) {
        final p = DawnPalette.of(sheet);
        return CupertinoPopupSurface(
          isSurfacePainted: false,
          child: ColoredBox(
            color: p.groupedBg,
            child: SafeArea(
              top: false,
              child: ConstrainedBox(
                constraints: BoxConstraints(
                  maxHeight: MediaQuery.sizeOf(sheet).height * .75,
                ),
                child: SingleChildScrollView(
                  child: Column(
                    children: [
                      Container(
                        margin: const EdgeInsets.symmetric(vertical: 10),
                        width: 36,
                        height: 4,
                        decoration: BoxDecoration(
                          color: p.ink3.withValues(alpha: .42),
                          borderRadius: BorderRadius.circular(10),
                        ),
                      ),
                      DefaultTextStyle(
                        style: CupertinoTheme.of(sheet).textTheme.textStyle
                            .copyWith(
                              decoration: TextDecoration.none,
                              color: p.ink,
                            ),
                        child: const ConnectDashboard._picker(),
                      ),
                      const SizedBox(height: 12),
                    ],
                  ),
                ),
              ),
            ),
          ),
        );
      },
    );
  }

  /// The collaboration + action can skip a picker for exactly one writable
  /// host. Never auto-select a different account when the user filtered it.
  bool openComposer() {
    final accounts = _index?.accounts ?? const <ConnectAccount>[];
    // While account restoration is pending the top + must not drop the
    // user into the separate self-hosted project connection flow.
    if (_index == null && _reading) {
      unawaited(_newOnComputer());
      return true;
    }
    if (accounts.isEmpty) return false;
    final hosts = [
      for (final account in accounts)
        if (_filter == null || account.spaceId == _filter)
          for (final row in groupRows(
            _directories[account.spaceId]?['devices'],
          ))
            if (row['kind'] == 'desktop') (account, row),
    ];
    if (hosts.length == 1 && !_reading) {
      unawaited(_host(hosts.single.$1, hosts.single.$2, startNew: true));
    } else {
      unawaited(_newOnComputer());
    }
    return true;
  }

  Future<void> _newOnComputer() async {
    final target = await _chooseComputer(context);
    if (mounted && _foreground && target != null) {
      await _workspace(target, true);
    }
  }

  Future<void> _workspace(ConnectTarget target, bool startNew) => _open(
    ComputerWorkspace(
      target: target,
      startNew: startNew,
      chooseComputer: _chooseComputer,
    ),
  );

  Future<void> _host(
    ConnectAccount account,
    GroupJson row, {
    bool startNew = false,
  }) async {
    if (_opening != null || !_foreground) return;
    final key = (account.spaceId, row['id'] as String);
    final current = _directories[account.spaceId];
    final available = ConnectTarget.available(account, row);
    if (current?['connected'] != true ||
        row['online'] != true ||
        (!available && !ConnectTarget.trusted(account, row))) {
      setState(() => _guidance = _guidance == key ? null : key);
      return;
    }
    final ConnectTarget target;
    if (available) {
      target = ConnectTarget(account, row);
    } else {
      final generation = _loadGeneration;
      final attempt = ++_openAttempt;
      bool active() =>
          mounted &&
          _foreground &&
          _loadGeneration == generation &&
          attempt == _openAttempt &&
          ModalRoute.of(context)?.isCurrent == true;
      setState(() {
        _opening = key;
        _errors.remove(account.spaceId);
      });
      try {
        target = await _client.openTrustedSession(account, row);
        if (!active()) return;
        // Directory updates can arrive while the lease request is in flight.
        final latest = _directories[account.spaceId];
        final host = groupRows(latest?['devices'])
            .where((d) => d['id'] == target.id)
            .firstOrNull;
        if (latest?['connected'] != true ||
            host == null ||
            host['online'] != true ||
            host['safetyCode'] != target.safetyCode ||
            !ConnectTarget.trusted(account, host) ||
            groupMap(host['trust'])['version'] != target.trustVersion ||
            (unexpired(groupMap(host['grant'])) && !target.matches(host))) {
          throw StateError('电脑状态已变化，请重新连接。');
        }
      } catch (error) {
        if (!active()) return;
        await _refresh(account);
        if (active()) {
          setState(() => _errors[account.spaceId] = connectError(error));
        }
        return;
      } finally {
        if (mounted && _opening == key && attempt == _openAttempt) {
          setState(() => _opening = null);
        }
      }
    }
    if (!mounted || !_foreground) return;
    if (widget.picking) {
      Navigator.of(context).pop(target);
    } else {
      await _workspace(target, startNew);
    }
  }

  Widget _guide(ConnectAccount account, GroupJson host, bool online) {
    final p = DawnPalette.of(context);
    return Padding(
      padding: const EdgeInsets.fromLTRB(14, 0, 14, 12),
      child: Container(
        padding: const EdgeInsets.fromLTRB(14, 12, 14, 2),
        decoration: BoxDecoration(
          color: p.indigo.withValues(alpha: .075),
          borderRadius: BorderRadius.circular(14),
        ),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(
              online
                  ? '在电脑上打开「$connectDesktopSettings」，找到「${account.deviceName}」。核对下方安全码后，可选择${host['accountId'] == account.id ? '「信任手机」或' : ''}「临时授权」。'
                  : '请在目标电脑上打开 WorldBase，进入「$connectDesktopSettings」检查账号与网络。电脑上线后会自动更新。',
              style: TextStyle(color: p.ink, fontSize: 13.5, height: 1.55),
            ),
            if (online) ...[
              const SizedBox(height: 8),
              Text(
                account.safetyCode,
                style: TextStyle(
                  color: p.indigo,
                  fontSize: 19,
                  fontWeight: FontWeight.w600,
                  letterSpacing: 1,
                ),
              ),
            ],
            CupertinoButton(
              padding: EdgeInsets.zero,
              onPressed: () => _refresh(account),
              child: Text(
                online ? '已授权，刷新状态' : '重新检查',
                style: const TextStyle(fontSize: 14),
              ),
            ),
          ],
        ),
      ),
    );
  }

  Widget _section(ConnectAccount account) {
    final data = _directories[account.spaceId];
    final hosts = groupRows(data?['devices'])
        .where((d) => d['kind'] == 'desktop')
        .toList();
    final requests = groupRows(data?['requests']).where(unexpired).length;
    final why = _errors[account.spaceId];
    final connected = data?['connected'] == true;
    return IosSection(
      key: ValueKey(account.spaceId),
      header: account.label,
      footer:
          why ??
          (data == null
              ? '正在读取主机…'
              : !connected
              ? '正在连接账号，恢复后将自动更新。'
              : hosts.isEmpty
              ? '在电脑「$connectDesktopSettings」连接同一账号，电脑就会显示在这里。也可在账号管理中接受共享邀请。'
              : null),
      children: [
        for (final host in hosts) _row(account, host, connected),
        if (!widget.picking)
          IosRow(
            icon: requests > 0
                ? CupertinoIcons.bell_fill
                : CupertinoIcons.person_crop_circle,
            iconColor: requests > 0 ? iosOrange : iosIndigo,
            title: '账号管理与群聊',
            subtitle: requests > 0 ? '$requests 个请求待确认' : '修改用户名、管理设备与同步设置',
            trailing: const Icon(CupertinoIcons.chevron_forward, size: 15),
            onTap: () => _open(ConnectAccountPage(account, initial: data)),
          ),
      ],
    );
  }

  Widget _row(ConnectAccount account, GroupJson host, bool connected) {
    final shared = host['accountId'] != account.id;
    final grant = groupMap(host['grant']);
    final online = connected && host['online'] == true;
    final usable = connected && ConnectTarget.available(account, host);
    final trusted = ConnectTarget.trusted(account, host);
    final ready = usable || (online && trusted);
    final scope = trusted ? groupMap(host['trust']) : grant;
    final status = !connected || _opening == (account.spaceId, host['id'])
        ? '连接中'
        : !online
        ? '离线'
        : !ready
        ? '待授权'
        : scope['control'] == true
        ? '可操作'
        : '仅查看';
    final owner = shared ? '共享自 ${suffix(host['accountId'])}' : '本人主机';
    final detail = [
      owner,
      if (trusted) '已信任',
      if ((ready || trusted) && scope['project'] != null) '单个项目',
      if (ready && widget.inline) '打开对话与任务',
      if (!widget.inline && trusted && online && !usable) '轻点连接',
      if (usable && !widget.inline)
        trusted
            ? '本次连接至 ${displayTime(grant['expiresAt'])}'
            : '${displayTime(grant['expiresAt'])} 到期',
      if (online && !ready) '点此查看授权步骤',
    ].join(' · ');
    final p = DawnPalette.of(context);
    final tone = !online
        ? p.ink2
        : !ready
        ? (p.isDark ? const Color(0xfff6ba66) : const Color(0xff96540b))
        : (p.isDark ? const Color(0xff68d5b0) : const Color(0xff13795e));
    final expanded = !ready && _guidance == (account.spaceId, host['id']);
    return Column(
      key: ValueKey((account.spaceId, host['id'])),
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        IosRow(
          icon: CupertinoIcons.device_laptop,
          iconColor: online ? iosBlue : p.ink2,
          title: '${host['name']} · ${suffix(host['id'])}',
          subtitle: detail,
          trailing: Row(
            mainAxisSize: MainAxisSize.min,
            children: [
              DecoratedBox(
                decoration: BoxDecoration(
                  color: tone.withValues(alpha: .095),
                  borderRadius: BorderRadius.circular(20),
                ),
                child: Padding(
                  padding: const EdgeInsets.symmetric(
                    horizontal: 8,
                    vertical: 4,
                  ),
                  child: Text(
                    status,
                    style: TextStyle(
                      fontSize: 12,
                      fontWeight: FontWeight.w600,
                      color: tone,
                    ),
                  ),
                ),
              ),
              const SizedBox(width: 4),
              Icon(
                ready
                    ? CupertinoIcons.chevron_right
                    : expanded
                    ? CupertinoIcons.chevron_up
                    : CupertinoIcons.chevron_down,
                size: 12,
                color: p.ink3,
              ),
            ],
          ),
          onTap: () => _host(account, host),
        ),
        if (expanded) _guide(account, host, online),
      ],
    );
  }

  Widget _filters(ConnectIndex index) {
    final p = DawnPalette.of(context);
    final choices = <String?, String>{
      null: '全部',
      for (final a in index.accounts) a.spaceId: a.label,
    };
    return SingleChildScrollView(
      scrollDirection: Axis.horizontal,
      padding: const EdgeInsets.symmetric(horizontal: 16),
      child: Row(
        children: [
          for (final entry in choices.entries)
            Padding(
              padding: const EdgeInsets.only(right: 8),
              child: WorkbenchButton(
                key: ValueKey(('account-filter', entry.key)),
                selected: entry.key == _filter,
                label: entry.value,
                onTap: () => setState(() {
                  if (_filter != entry.key) {
                    _openAttempt++;
                    _opening = null;
                  }
                  _filter = entry.key;
                  _guidance = null;
                }),
                child: Container(
                  constraints: const BoxConstraints(maxWidth: 210),
                  decoration: BoxDecoration(
                    color: entry.key == _filter ? p.indigo : p.glassFill1,
                    borderRadius: BorderRadius.circular(24),
                  ),
                  padding: const EdgeInsets.symmetric(
                    horizontal: 13,
                    vertical: 8,
                  ),
                  child: Text(
                    entry.value,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(
                      fontSize: 13,
                      fontWeight: FontWeight.w600,
                      color: entry.key == _filter
                          ? CupertinoColors.white
                          : p.ink,
                    ),
                  ),
                ),
              ),
            ),
        ],
      ),
    );
  }

  Widget _welcome(ConnectIndex index) {
    final p = DawnPalette.of(context);
    final pending = index.pending.isNotEmpty;
    return Padding(
      padding: const EdgeInsets.symmetric(horizontal: 16),
      child: WorkbenchPanel(
        child: Container(
          padding: const EdgeInsets.fromLTRB(18, 18, 18, 10),
          decoration: BoxDecoration(
            gradient: LinearGradient(
              begin: Alignment.topRight,
              end: Alignment.bottomLeft,
              colors: [
                p.indigo.withValues(alpha: .13),
                p.indigo.withValues(alpha: .01),
              ],
            ),
          ),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Row(
                children: [
                  Expanded(
                    child: Text(
                      pending ? '继续连接' : '从手机管理电脑',
                      style: TextStyle(
                        color: p.ink,
                        fontSize: 20,
                        fontWeight: FontWeight.w600,
                      ),
                    ),
                  ),
                  Icon(
                    CupertinoIcons.device_phone_portrait,
                    size: 20,
                    color: p.indigo,
                  ),
                  Icon(
                    CupertinoIcons.arrow_left_right,
                    size: 16,
                    color: p.indigo,
                  ),
                  Icon(CupertinoIcons.device_laptop, size: 28, color: p.indigo),
                ],
              ),
              const SizedBox(height: 8),
              Text(
                pending
                    ? '确认账号后，手机会自动连接。'
                    : '用同一账号连接电脑，查看历史对话、选择项目和模型，在手机上继续工作。',
                style: TextStyle(fontSize: 14, height: 1.5, color: p.ink2),
              ),
              const SizedBox(height: 12),
              IosPrimaryButton(
                label: pending ? '查看确认状态' : '连接电脑',
                onPressed: () =>
                    _open(ConnectSignInPage(index, startLogin: true)),
              ),
            ],
          ),
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final index = _index;
    final p = DawnPalette.of(context);
    final refresh = _reading
        ? const SizedBox.square(
            dimension: 44,
            child: CupertinoActivityIndicator(),
          )
        : WorkbenchIcon(
            label: '刷新主机',
            icon: CupertinoIcons.arrow_clockwise,
            onTap: _load,
          );
    final accounts = index?.accounts ?? const <ConnectAccount>[];
    final content = [
      if (widget.inline || accounts.isNotEmpty)
        Padding(
          padding: const EdgeInsets.fromLTRB(20, 0, 12, 4),
          child: Row(
            children: [
              Expanded(
                child: Text(
                  widget.picking
                      ? '切换电脑'
                      : widget.inline
                      ? '账号与主机'
                      : '我的电脑',
                  style: TextStyle(
                    fontSize: 18,
                    fontWeight: FontWeight.w600,
                    color: p.ink,
                  ),
                ),
              ),
              if (index != null && accounts.isNotEmpty && !widget.picking)
                CupertinoButton(
                  padding: const EdgeInsets.symmetric(horizontal: 8),
                  onPressed: () =>
                      _open(ConnectSignInPage(index, startLogin: true)),
                  child: Text(
                    index.pending.isEmpty ? '添加账号' : '继续连接',
                    style: const TextStyle(fontSize: 14),
                  ),
                ),
              if (widget.inline) refresh,
              if (widget.picking)
                WorkbenchIcon(
                  label: '关闭',
                  icon: CupertinoIcons.xmark,
                  onTap: () => Navigator.of(context).pop(),
                ),
            ],
          ),
        ),
      if (_error != null) ...[
        Padding(
          padding: const EdgeInsets.symmetric(horizontal: 20),
          child: Text(
            _error!,
            style: const TextStyle(color: iosRed, fontSize: 13),
          ),
        ),
        CupertinoButton(
          onPressed: _reading ? null : _load,
          child: const Text('重试'),
        ),
      ],
      if (index != null) ...[
        if (accounts.isEmpty) _welcome(index),
        if (accounts.length > 1) _filters(index),
        for (final account in accounts)
          if (_filter == null || account.spaceId == _filter) _section(account),
      ],
    ];
    if (widget.inline) {
      return Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: content,
      );
    }
    return WorkbenchPage(
      title: '账号与主机',
      action: refresh,
      child: ListView(
        padding: const EdgeInsets.symmetric(vertical: 8),
        children: content,
      ),
    );
  }
}
