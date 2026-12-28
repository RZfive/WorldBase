import 'dart:async';

import 'package:flutter/cupertino.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:qr_flutter/qr_flutter.dart';

import '../../core/connect.dart';
import '../../core/ios_ui.dart';
import '../../core/providers.dart';
import '../../core/workbench.dart';
import 'controls.dart';

/// Recovery codes never enter app preferences, provider state, analytics or
/// routes. The native adapter, not this screen, handles provider credentials.
class ConnectVaultPage extends ConsumerStatefulWidget {
  const ConnectVaultPage(this.account, {super.key});
  final ConnectAccount account;
  @override
  ConsumerState<ConnectVaultPage> createState() => _VaultState();
}

class _VaultState extends ConsumerState<ConnectVaultPage>
    with WidgetsBindingObserver {
  static const _privacy = MethodChannel('worldbase/vault-privacy');
  final _input = TextEditingController();
  String _recovery = '', _pending = '';
  String? _error, _notice;
  int _generation = 0;
  Timer? _timer;
  bool _busy = false, _show = false, _qr = false;
  GroupJson? _state;
  List<GroupJson> _sources = [], _entries = [];
  bool get _enabled => _state?['enabled'] == true;
  bool get _open => _recovery.isNotEmpty;
  String get _displayed => _pending.isNotEmpty
      ? _pending
      : _show
      ? _recovery
      : '';
  int get _revision => _state?['revision'] as int? ?? 0;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    unawaited(_protect(true));
    _refresh();
  }

  Future<void> _protect(bool visible) async {
    try {
      await _privacy.invokeMethod<void>('visible', visible);
    } on MissingPluginException {
      /* Non-device Flutter tests. */
    } on PlatformException {
      if (visible && mounted) setState(() => _error = '无法启用系统屏幕保护，请勿共享屏幕。');
    }
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state != AppLifecycleState.resumed && mounted) setState(_forget);
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _generation++;
    _timer?.cancel();
    _recovery = _pending = '';
    _input.dispose();
    unawaited(_protect(false));
    super.dispose();
  }

  void _forget() {
    _generation++;
    _timer?.cancel();
    _recovery = _pending = '';
    _input.clear();
    _sources = [];
    _entries = [];
    _notice = _error = null;
    _show = _qr = false;
  }

  void _arm() {
    _timer?.cancel();
    _timer = Timer(const Duration(minutes: 5), () {
      if (mounted) setState(_forget);
    });
  }

  Future<GroupJson> _call(String action, [GroupJson params = const {}]) => ref
      .read(connectClientProvider)
      .call('vault', widget.account.input({'action': action, ...params}));

  Future<void> _run(
    Future<void> Function(bool Function() current) operation,
  ) async {
    if (_busy) return;
    final id = _generation;
    bool current() => mounted && id == _generation;
    setState(() {
      _busy = true;
      _error = _notice = null;
    });
    try {
      await operation(current);
      if (current() &&
          (_open || _pending.isNotEmpty || _input.text.isNotEmpty)) {
        _arm();
      }
    } catch (e) {
      if (current()) _error = connectError(e);
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  void _update(GroupJson value) {
    if (value['revision'] is! int || value['enabled'] is! bool) {
      throw StateError('请刷新云端备份状态。');
    }
    _state = {
      'revision': value['revision'],
      'enabled': value['enabled'],
      'updatedAt': value['updatedAt'],
    };
    _entries = groupRows(value['entries']);
  }

  void _refresh() {
    if (_busy) return;
    _forget();
    _state = null;
    unawaited(
      _run((current) async {
        final next = await _call('status');
        if (current()) _update(next);
      }),
    );
  }

  Future<void> _generate() => _run((current) async {
    final next = await _call('generate');
    if (!current()) return;
    _pending =
        parseRecoveryCode(next['code']) ?? (throw StateError('无法生成恢复码。'));
    _qr = false;
  });

  Future<void> _unlock() => _run((current) async {
    final code = parseRecoveryCode(
      _pending.isNotEmpty ? _pending : _input.text,
    );
    if (code == null) throw StateError('请核对 WBPQ1- 开头的完整恢复码。');
    final rotating = _enabled && _pending.isNotEmpty;
    if (rotating &&
        !await connectConfirm(
          context,
          '更换恢复码',
          '这会重新加密当前备份。其他设备下次同步需输入新恢复码。',
          '确认更换',
          destructive: true,
        )) {
      return;
    }
    if (!current()) return;
    final local = await _call('sources');
    if (!current()) return;
    if (_enabled) {
      final result = await _call(rotating ? 'rotate' : 'unlock', {
        'revision': _revision,
        'recovery': rotating ? _recovery : code,
        if (rotating) 'newRecovery': code,
      });
      if (!current()) return;
      _update(result);
    }
    _sources = groupRows(local['sources']);
    _recovery = code;
    _pending = '';
    _input.clear();
    _qr = _show = false;
    if (rotating) _notice = '恢复码已更换。';
  });

  Future<void> _copy() => _run((current) async {
    if (_displayed.isEmpty) return;
    try {
      await _privacy.invokeMethod<void>('copy', _displayed);
      if (current()) _notice = '已复制，请保存到密码管理器并及时清理剪贴板。';
    } on PlatformException {
      throw StateError('复制失败，请手动记录恢复码。');
    }
  });

  Future<void> _change(String action, GroupJson entry) => _run((current) async {
    final (title, detail, label) = switch (action) {
      'put' => ('备份到云端', '同名、同地址和协议的条目将更新。', '确认备份'),
      'import' => (
        '导入本机',
        '请核对地址。密钥会保存到本机模型设置，再次导入只更新密钥。退出账号后本机副本仍保留。',
        '确认导入',
      ),
      'remove' => ('移除云端条目', '仅删除备份中的条目。已导入的本机副本和原始 API Key 仍然有效。', '确认移除'),
      _ => throw StateError('操作无效。'),
    };
    if (!await connectConfirm(
      context,
      title,
      '${widget.account.label}\n${entry['name']}\n${entry['baseUrl']}\n\n$detail',
      label,
      destructive: action == 'remove',
    )) {
      return;
    }
    if (!current() || !_open) return;
    final result = await _call(action, {
      'revision': _revision,
      'recovery': _recovery,
      'expectedUrl': entry['baseUrl'],
      if (action == 'put') 'sourceId': entry['id'] else 'entryId': entry['id'],
    });
    if (!current()) return;
    if (action == 'import') {
      if (result['saved'] != true) throw StateError('导入失败，请重试。');
      await ref.read(providersProvider.notifier).refresh();
      if (current()) _notice = '已存入本机模型设置。';
    } else {
      _update(result);
      _notice = action == 'put' ? '已加密备份，可在其他设备解锁后导入。' : '已从云端移除。';
    }
  });

  Future<void> _clear() => _run((current) async {
    final id = widget.account.id;
    final suffix = id.substring(id.length - 8);
    final typed = await askConnectText(
      context,
      '输入账号 ID 后 8 位 $suffix 以确认',
      maxLength: 8,
      submit: '下一步',
    );
    if (!mounted || !current() || typed == null) return;
    if (typed != suffix) throw StateError('账号 ID 不匹配。');
    if (!await connectConfirm(
      context,
      '清空云端备份',
      '${widget.account.label}\n此操作无法撤销。本机副本不会被删除，撤销 Key 需前往供应商。',
      '确认清空',
      destructive: true,
    )) {
      return;
    }
    if (!current()) return;
    final result = await _call('clear', {
      'confirmation': typed,
      'revision': _revision,
    });
    if (!current()) return;
    _forget();
    _update(result);
    _notice = '云端备份已清空。';
  });

  Widget _action(String text, VoidCallback run, {bool danger = false}) =>
      CupertinoButton(
        onPressed: _busy ? null : run,
        child: Text(
          text,
          textAlign: TextAlign.center,
          style: danger ? const TextStyle(color: iosRed) : null,
        ),
      );

  Widget _recoveryCard() => IosSection(
    header: _pending.isNotEmpty && _enabled ? '新恢复码' : '恢复码',
    footer: '请保存到密码管理器，勿分享或截图。丢失恢复码后，客服无法找回云端内容。剪贴板可能被其他应用读取。',
    children: [
      Padding(
        padding: const EdgeInsets.all(16),
        child: Text(
          _displayed,
          key: const ValueKey('vault-code'),
          style: const TextStyle(
            fontFamily: 'monospace',
            fontSize: 15,
            height: 1.5,
          ),
        ),
      ),
      _action('复制恢复码', _copy),
      if (_qr) ...[
        Center(
          child: QrImageView(
            data: _displayed,
            size: 208,
            padding: const EdgeInsets.all(22),
            backgroundColor: CupertinoColors.white,
            semanticsLabel: '恢复码二维码',
          ),
        ),
        const ConnectText('仅供另一台已登录的手机在“密钥同步”中扫描。请注意周围环境。'),
      ] else
        _action(
          '显示恢复码二维码',
          () => setState(() {
            _qr = true;
            _arm();
          }),
        ),
      if (_pending.isNotEmpty) ...[
        _action('我已安全保存恢复码', _unlock),
        _action(
          '取消',
          () => setState(() {
            _pending = '';
            _qr = _show = false;
          }),
        ),
      ] else
        _action(
          '隐藏恢复码',
          () => setState(() {
            _show = _qr = false;
          }),
        ),
    ],
  );

  Widget _locked() => IosSection(
    header: '在本机解锁',
    footer: '只在本人设备输入。邀请码和账号密码不能解锁备份，官网不会索要恢复码。',
    children: [
      Padding(
        padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 10),
        child: CupertinoTextField(
          controller: _input,
          placeholder: 'WBPQ1- 开头的恢复码',
          obscureText: true,
          autocorrect: false,
          enableSuggestions: false,
          enableIMEPersonalizedLearning: false,
          smartDashesType: SmartDashesType.disabled,
          smartQuotesType: SmartQuotesType.disabled,
          maxLength: 96,
          enabled: !_busy,
          onChanged: (_) => _arm(),
          onSubmitted: (_) => _unlock(),
        ),
      ),
      _action('扫描恢复码', () async {
        final code = await scanRecoveryCode(context);
        if (!mounted || code == null) return;
        _input.text = code;
        _arm();
      }),
      _action('解锁', _unlock),
    ],
  );

  @override
  Widget build(BuildContext context) {
    final stamp = _state?['updatedAt'];
    return WorkbenchPage(
      title: '密钥同步',
      action: _busy
          ? const CupertinoActivityIndicator()
          : WorkbenchIcon(
              label: '刷新并锁定',
              icon: CupertinoIcons.arrow_clockwise,
              onTap: _refresh,
            ),
      footer: connectFeedback(
        _error,
        _notice,
        () => setState(() => _error = _notice = null),
      ),
      child: SingleChildScrollView(
        keyboardDismissBehavior: ScrollViewKeyboardDismissBehavior.onDrag,
        padding: const EdgeInsets.symmetric(vertical: 12),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            IosSection(
              header: widget.account.label,
              footer: '只同步你选择的 API Key、名称、地址、协议和当前模型。离开页面、切到后台或 5 分钟无操作后锁定。',
              children: [
                IosRow(
                  icon: CupertinoIcons.lock_shield,
                  iconColor: iosIndigo,
                  title: _state == null
                      ? '密钥备份'
                      : !_enabled
                      ? '还没有备份'
                      : '云端版本 $_revision',
                  subtitle:
                      'ML‑KEM‑1024 · AES‑256‑GCM${_enabled && stamp is int ? '\n${displayTime(stamp, date: true)}' : ''}',
                ),
                if (_open || _pending.isNotEmpty)
                  _action('立即锁定', () => setState(_forget)),
              ],
            ),
            if (_state != null)
              if (_displayed.isNotEmpty)
                _recoveryCard()
              else if (!_open) ...[
                if (_enabled) ...[
                  _locked(),
                  _action('清空云端备份', _clear, danger: true),
                ] else ...[
                  const ConnectText(
                    '先保存恢复码，再选择本机供应商备份。在其他设备登录同一账号后，使用恢复码解锁并手动导入。',
                  ),
                  _action('创建恢复码', _generate),
                ],
              ] else ...[
                IosSection(
                  header: '从本机备份',
                  footer: _enabled ? '轻点要备份的供应商，核对后加密上传。' : '首次上传后才会创建云端副本。',
                  children: [
                    if (_sources.isEmpty)
                      const ConnectText(
                        '请先在供应商设置中保存使用 HTTPS 的 API Key。暂不支持插件协议或含参数的地址。',
                      ),
                    for (final p in _sources)
                      IosRow(
                        icon: CupertinoIcons.cloud_upload,
                        iconColor: iosBlue,
                        title: p['name'],
                        subtitle: p['baseUrl'],
                        onTap: _busy ? null : () => _change('put', p),
                      ),
                  ],
                ),
                if (_enabled && _entries.isEmpty)
                  const ConnectText('云端暂时没有密钥。'),
                for (final entry in _entries)
                  IosSection(
                    header: '云端密钥',
                    children: [
                      IosRow(
                        icon: CupertinoIcons.lock,
                        iconColor: iosTeal,
                        title: entry['name'],
                        subtitle: entry['baseUrl'],
                      ),
                      Row(
                        children: [
                          Expanded(
                            child: _action(
                              '导入本机',
                              () => _change('import', entry),
                            ),
                          ),
                          Expanded(
                            child: _action(
                              '移除云端条目',
                              () => _change('remove', entry),
                              danger: true,
                            ),
                          ),
                        ],
                      ),
                    ],
                  ),
                IosSection(
                  header: '安全设置',
                  children: [
                    _action(
                      '查看恢复码',
                      () => setState(() {
                        _show = true;
                        _arm();
                      }),
                    ),
                    if (_enabled) _action('更换恢复码', _generate),
                  ],
                ),
              ],
          ],
        ),
      ),
    );
  }
}
