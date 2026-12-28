import 'dart:async';

import 'package:flutter/cupertino.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:url_launcher/url_launcher.dart';

import '../../core/connect.dart';
import '../../core/ios_ui.dart';
import '../../core/workbench.dart';
import 'controls.dart';

class ConnectSignInPage extends ConsumerStatefulWidget {
  const ConnectSignInPage(this.index, {this.startLogin = false, super.key});
  final ConnectIndex index;
  final bool startLogin;
  @override
  ConsumerState<ConnectSignInPage> createState() => _SignInState();
}

class _SignInState extends ConsumerState<ConnectSignInPage>
    with WidgetsBindingObserver {
  String? _notice;
  late GroupJson _pending = widget.index.pending;
  bool _busy = false;
  Timer? _expiry;
  Timer? _poll;
  int _delay = 3;
  bool _leaving = false;
  bool _foreground = true;
  bool _closed = false;
  bool get _resuming =>
      _pending['browserLogin'] == true && _pending['loginUrl'] == null;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _schedule();
    _schedulePoll(immediate: _resuming);
    if (widget.startLogin && _pending.isEmpty) {
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (mounted && !_leaving) unawaited(_submit('login'));
      });
    }
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    _foreground = state == AppLifecycleState.resumed;
    _schedulePoll(immediate: _foreground);
  }

  void _schedulePoll({bool immediate = false}) {
    _poll?.cancel();
    if (!mounted || _leaving || !_foreground || !unexpired(_pending)) {
      return;
    }
    _poll = Timer(
      immediate ? const Duration(milliseconds: 250) : Duration(seconds: _delay),
      () {
        if (!mounted || _leaving || !_foreground || !unexpired(_pending)) {
          return;
        }
        if (_busy || ModalRoute.of(context)?.isCurrent != true) {
          _schedulePoll();
          return;
        }
        if (_delay < 11) _delay += 2;
        unawaited(_submit('finish', automatic: true));
      },
    );
  }

  void _schedule() {
    _expiry?.cancel();
    if (_pending.isEmpty) return;
    _expiry = Timer(
      DateTime.fromMillisecondsSinceEpoch((_pending['expiresAt'] as int) * 1000)
          .difference(DateTime.now()),
      () {
        if (mounted) setState(() {});
      },
    );
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _poll?.cancel();
    _expiry?.cancel();
    super.dispose();
  }

  Future<void> _open() async {
    final url = Uri.tryParse(_pending['loginUrl'] ?? '');
    if (url == null ||
        url.scheme != 'https' ||
        url.origin != widget.index.origin.origin ||
        url.path != '/oauth/authorize' ||
        url.userInfo.isNotEmpty ||
        url.hasFragment ||
        !RegExp(r'^state=[\w-]{43}$').hasMatch(url.query) ||
        !await launchUrl(url, mode: LaunchMode.externalApplication)) {
      throw StateError('无法打开受信任的登录页面。');
    }
  }

  Future<void> _submit(String action, {bool automatic = false}) async {
    if (_busy || _leaving) return;
    _poll?.cancel();
    if (_pending.isEmpty) _delay = 3;
    final client = ref.read(connectClientProvider);
    setState(() {
      _busy = true;
      _notice = null;
    });
    try {
      if (action == 'open') {
        await _open();
        return;
      }
      final starting = _pending.isEmpty;
      final result = await client.call(action, {
        if (starting) ...{
          'name': '我的手机',
          'region': connectRegionFor(
            WidgetsBinding.instance.platformDispatcher.locale.countryCode,
            DateTime.now().timeZoneOffset,
          ),
        },
        if (!starting) 'spaceId': _pending['spaceId'],
      });
      if (!mounted) return;
      if (action == 'cancel') {
        _pending = {};
        _schedule();
        if (widget.startLogin) {
          _leaving = true;
          Navigator.of(context).pop(false);
        }
        return;
      }
      if (result['pending'] != true) {
        final spaceId = result['spaceId'];
        if (spaceId is! String || spaceId.isEmpty) {
          throw StateError('未能确认账号，请返回主机列表刷新。');
        }
        _leaving = true;
        Navigator.of(context).pop(spaceId);
        return;
      }
      setState(() {
        _pending = result;
        if (action == 'finish' && !automatic) _notice = '尚未收到确认，完成后将自动连接。';
      });
      _schedule();
      if (action == 'login' && !_resuming) await _open();
    } catch (e) {
      if (mounted && action == 'finish') {
        // Native code may have closed the attempt (e.g. a revoked binding).
        // Do not keep polling a discarded space or mask the original error.
        try {
          final index = await client.accounts();
          if (mounted && index.pending['spaceId'] != _pending['spaceId']) {
            _pending = {};
            _closed = true;
            _schedule();
          }
        } catch (_) {
          // Keep the pending attempt if its state cannot be verified.
        }
      }
      if (mounted && (_closed || !automatic || _delay >= 11)) {
        setState(() => _notice = connectError(e));
      }
    } finally {
      if (mounted && !_leaving) {
        setState(() => _busy = false);
        _schedulePoll();
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    final pending = _pending.isNotEmpty;
    final expired = pending && !unexpired(_pending);
    final browser = _pending['loginUrl'] is String;
    return PopScope(
      canPop: !_busy,
      child: WorkbenchPage(
        title: '连接账号',
        child: ListView(
          padding: const EdgeInsets.symmetric(vertical: 12),
          children: [
            if (_notice != null) ConnectText(_notice!, error: true),
            if (_closed)
              CupertinoButton(
                onPressed: () => Navigator.of(context).maybePop(),
                child: const Text('返回主机列表'),
              )
            else if (!pending) ...[
              const IosSection(
                children: [
                  IosRow(
                    icon: CupertinoIcons.globe,
                    iconColor: iosIndigo,
                    title: '在浏览器确认账号',
                    subtitle: '完成后返回 WorldBase，手机将自动连接并显示同一账号下的电脑。',
                  ),
                ],
              ),
              Padding(
                padding: const EdgeInsets.all(18),
                child: Center(
                  child: _busy || (widget.startLogin && _notice == null)
                      ? const CupertinoActivityIndicator()
                      : IosPrimaryButton(
                          label: widget.startLogin ? '重新连接' : '登录账号',
                          onPressed: () => _submit('login'),
                        ),
                ),
              ),
            ] else ...[
              IosSection(
                header: expired ? '连接已过期' : '等待确认',
                footer: expired
                    ? null
                    : _resuming
                    ? '如果还未确认，请取消后重新连接。'
                    : '请在 ${displayTime(_pending['expiresAt'])} 前核对安全码，仅确认本人发起的连接。返回后会自动完成。',
                children: [
                  IosRow(
                    icon: CupertinoIcons.shield,
                    iconColor: iosIndigo,
                    title: expired
                        ? '请取消本次连接后重试'
                        : _resuming
                        ? '正在检查上次连接'
                        : _pending['safetyCode'],
                    subtitle: expired
                        ? null
                        : _resuming
                        ? '已在浏览器确认的账号会自动连接。'
                        : '本机安全码',
                    trailing: _busy ? const CupertinoActivityIndicator() : null,
                  ),
                  if (browser && !expired)
                    IosRow(
                      icon: CupertinoIcons.globe,
                      iconColor: iosBlue,
                      title: '打开浏览器',
                      onTap: _busy ? null : () => _submit('open'),
                    ),
                ],
              ),
              if (!expired && (!browser || _notice != null))
                CupertinoButton(
                  onPressed: _busy ? null : () => _submit('finish'),
                  child: const Text('刷新确认状态'),
                ),
              CupertinoButton(
                onPressed: _busy ? null : () => _submit('cancel'),
                child: const Text('取消本次连接'),
              ),
            ],
          ],
        ),
      ),
    );
  }
}
