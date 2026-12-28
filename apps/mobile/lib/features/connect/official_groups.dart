import 'dart:async';

import 'package:flutter/cupertino.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:qr_flutter/qr_flutter.dart';

import '../../core/connect.dart';
import '../../core/ios_ui.dart';
import '../../core/workbench.dart';
import 'controls.dart';

/// Scanning fills a field. The selected account must still confirm joining.
class JoinOfficialGroup extends StatefulWidget {
  const JoinOfficialGroup(this.account, {super.key});
  final ConnectAccount account;
  @override
  State<JoinOfficialGroup> createState() => _JoinState();
}

class _JoinState extends State<JoinOfficialGroup> {
  final _input = TextEditingController();
  @override
  void dispose() {
    _input.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => WorkbenchPage(
    title: '加入群聊',
    close: true,
    child: ListView(
      padding: const EdgeInsets.symmetric(vertical: 10),
      children: [
        IosSection(
          header: '官方在线群 · ${widget.account.label}',
          footer: '请先确认邀请来源。入群只允许群内通信，不授予主机控制权。',
          children: [
            ConnectField(
              _input,
              '粘贴群邀请链接或邀请码',
              maxLength: 128,
              scan: true,
              groupInvite: true,
            ),
            ValueListenableBuilder(
              valueListenable: _input,
              builder: (context, value, _) {
                final code = parseGroupInvite(value.text);
                return Column(
                  children: [
                    if (value.text.isNotEmpty && code == null)
                      const ConnectText('请使用有效的 WorldBase 群邀请。', error: true),
                    CupertinoButton(
                      onPressed: code == null
                          ? null
                          : () => Navigator.pop(context, code),
                      child: const Text('确认加入'),
                    ),
                  ],
                );
              },
            ),
          ],
        ),
      ],
    ),
  );
}

class OfficialGroupInvites extends ConsumerStatefulWidget {
  const OfficialGroupInvites({
    required this.account,
    required this.groupId,
    required this.name,
    this.created = false,
    super.key,
  });
  final ConnectAccount account;
  final String groupId, name;
  final bool created;
  @override
  ConsumerState<OfficialGroupInvites> createState() => _InvitesState();
}

class _InvitesState extends ConsumerState<OfficialGroupInvites>
    with WidgetsBindingObserver {
  late final _client = ref.read(connectClientProvider);
  late final StreamSubscription<GroupJson> _events;
  final _target = TextEditingController();
  final _scroll = ScrollController();
  static const _durations = {
    900: '15 分钟',
    3600: '1 小时',
    86400: '24 小时',
    604800: '7 天',
  };
  int _seconds = 86400, _uses = 10, _version = 0;
  bool _directed = false, _review = false, _busy = false, _owner = false;
  bool _legacy = false, _foreground = true;
  List<GroupJson> _links = [];
  GroupJson? _issued;
  Timer? _expiry, _reload;
  String? _notice, _error;
  ConnectAccount get account => widget.account;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _events = _client.events
        .where(
          (event) =>
              event['spaceId'] == account.spaceId && event['directory'] == true,
        )
        .listen((_) {
          if (!_foreground || _busy) return;
          _reload?.cancel();
          _reload = Timer(const Duration(milliseconds: 300), _load);
        });
    unawaited(_load());
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _events.cancel();
    _reload?.cancel();
    _expiry?.cancel();
    _target.dispose();
    _scroll.dispose();
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    _foreground = state == AppLifecycleState.resumed;
    if (_foreground) {
      unawaited(_load());
    } else {
      _version++;
      _reload?.cancel();
      setState(() => _owner = false);
    }
  }

  void _expire() {
    _expiry?.cancel();
    _links.removeWhere((entry) => !unexpired(entry));
    if (_issued != null && !unexpired(_issued!)) _issued = null;
    final entries = [..._links, ?_issued];
    if (entries.isEmpty) return;
    final seconds = entries
        .map((e) => e['expiresAt'] as int)
        .reduce((a, b) => a < b ? a : b);
    _expiry = Timer(
      DateTime.fromMillisecondsSinceEpoch(seconds * 1000)
          .difference(DateTime.now()),
      () {
        if (mounted) setState(_expire);
      },
    );
  }

  Future<void> _load() async {
    if (!_foreground || !mounted) return;
    final version = ++_version;
    try {
      final data = await _client.directory(account);
      if (!mounted || version != _version) return;
      final legacy = data['officialGroups'] == null;
      final owner = legacy
          ? groupRows(data['members']).any(
              (e) =>
                  e['groupId'] == widget.groupId &&
                  e['owner'] == account.deviceId,
            )
          : groupRows(data['officialGroups']).any(
              (e) =>
                  e['groupId'] == widget.groupId &&
                  e['role'] == 'owner' &&
                  e['ownerAccountId'] == account.id,
            );
      setState(() {
        _owner = owner;
        if (!owner) {
          _issued = null;
          _links = [];
          _error = '当前账号没有该群的邀请权限。';
          return;
        }
        _error = null;
        _legacy = legacy;
        if (_legacy) {
          _directed = _review = true;
          _seconds = 900;
        }
        _links = groupRows(data['groupInvites'])
            .where((i) => i['groupId'] == widget.groupId && unexpired(i))
            .toList();
        if (_issued != null && !legacy) {
          final link = _links
              .where((e) => e['id'] == _issued!['id'])
              .firstOrNull;
          if (link == null ||
              (link['used'] as int) + (link['pendingCount'] as int? ?? 0) >=
                  link['maxUses']) {
            _issued = null;
          }
        }
        _expire();
      });
    } catch (error) {
      if (!mounted || version != _version) return;
      setState(() {
        _owner = false;
        _error = connectError(error);
      });
    }
  }

  Future<void> _run(Future<void> Function() work) async {
    if (_busy || !_owner) return;
    _version++;
    _reload?.cancel();
    setState(() {
      _busy = true;
      _notice = _error = null;
    });
    try {
      await work();
      if (mounted) await _load();
    } catch (error) {
      if (mounted) setState(() => _error = connectError(error));
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _issue() async {
    final audience = _target.text.trim().toLowerCase();
    if (_directed &&
        !RegExp(r'^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$')
            .hasMatch(audience)) {
      setState(() => _error = '请填写完整的对方账号 ID。');
      return;
    }
    await _run(() async {
      final entry = await _client.call(
        'link',
        account.input({
          'purpose': 'group',
          'groupId': widget.groupId,
          if (_directed) 'audience': audience,
          if (!_legacy) ...{
            'seconds': _seconds,
            'maxUses': _directed ? 1 : _uses,
            'approvalRequired': _review,
          },
        }),
      );
      if (!mounted) return;
      final code = parseConnectCode(entry['code'] as String?);
      if (code == null ||
          !unexpired(entry) ||
          entry['purpose'] != 'group' ||
          (!_legacy && entry['groupId'] != widget.groupId)) {
        throw StateError('生成邀请失败，请刷新后重试。');
      }
      setState(() {
        _issued = {
          ...entry,
          'url': '$officialGroupPrefix$code',
          if (_legacy) ...{'maxUses': 1, 'approvalRequired': true},
        };
        _expire();
      });
      if (_scroll.hasClients) _scroll.jumpTo(0);
    });
  }

  Future<void> _revoke(GroupJson entry) async {
    final confirmed = await connectConfirm(
      context,
      '撤销邀请？',
      '链接和二维码将立即失效，待审核的申请也会取消。已加入的成员不受影响。',
      '撤销',
      destructive: true,
    );
    if (!mounted || !confirmed) return;
    await _run(() async {
      await _client.call(
        'revokeGroupLink',
        account.input({'groupId': widget.groupId, 'linkId': entry['id']}),
      );
      if (!mounted) return;
      setState(() {
        if (_issued?['id'] == entry['id']) _issued = null;
        _links.removeWhere((i) => i['id'] == entry['id']);
        _notice = '邀请已撤销。';
      });
    });
  }

  Future<void> _choose(bool duration) async {
    final value = await chooseConnectOption(
      context,
      duration ? '有效期' : '人数上限',
      duration
          ? {
              for (final entry in _durations.entries)
                '${entry.key}': entry.value,
            }
          : {
              for (final n in [1, 5, 10, 24]) '$n': '$n 人',
            },
    );
    if (mounted && value != null) {
      setState(() {
        if (duration) {
          _seconds = int.parse(value);
        } else {
          _uses = int.parse(value);
        }
      });
    }
  }

  Future<void> _copy() async {
    final issued = _issued;
    if (issued == null || !_owner || !unexpired(issued)) return;
    try {
      await Clipboard.setData(ClipboardData(text: issued['url']));
      if (mounted) setState(() => _notice = '已复制邀请链接。');
    } catch (_) {
      if (mounted) setState(() => _error = '复制失败，请重试。');
    }
  }

  @override
  Widget build(BuildContext context) {
    final issued = _issued;
    return PopScope(
      canPop: !_busy,
      child: WorkbenchPage(
        title: '邀请成员',
        action: _busy
            ? const CupertinoActivityIndicator()
            : WorkbenchIcon(
                label: '刷新邀请',
                icon: CupertinoIcons.arrow_clockwise,
                onTap: _load,
              ),
        footer: connectFeedback(
          _error,
          _notice,
          () => setState(() => _error = _notice = null),
        ),
        child: ListView(
          controller: _scroll,
          padding: const EdgeInsets.symmetric(vertical: 10),
          keyboardDismissBehavior: ScrollViewKeyboardDismissBehavior.onDrag,
          children: [
            ConnectText(
              '${widget.created ? "已创建群聊 · " : ""}${widget.name} · ${account.label}',
            ),
            if (_owner) ...[
              if (issued != null && unexpired(issued))
                IosSection(
                  header:
                      '可邀请 ${issued['maxUses']} 人 · ${issued['approvalRequired'] == true ? "群主审核" : "直接加入"}',
                  footer: '请只分享给要邀请的人。离开此页后不会再次显示链接和二维码。',
                  children: [
                    Center(
                      child: QrImageView(
                        data: issued['url'],
                        size: 210,
                        padding: const EdgeInsets.all(22),
                        backgroundColor: CupertinoColors.white,
                        semanticsLabel: '群邀请二维码',
                      ),
                    ),
                    IosRow(
                      icon: CupertinoIcons.doc_on_doc,
                      iconColor: iosIndigo,
                      title: '复制邀请链接',
                      subtitle:
                          '${displayTime(issued['expiresAt'], date: true)} 前有效',
                      onTap: _busy ? null : _copy,
                    ),
                  ],
                ),
              IosSection(
                header: '邀请设置',
                footer: '入群仅允许群内通信，不会获得主机控制权。',
                children: [
                  if (!_legacy)
                    Padding(
                      padding: const EdgeInsets.all(12),
                      child: SizedBox(
                        width: double.infinity,
                        child: CupertinoSlidingSegmentedControl<bool>(
                          children: const {
                            false: Text('多人邀请'),
                            true: Text('指定账号'),
                          },
                          groupValue: _directed,
                          onValueChanged: (value) {
                            if (_busy || value == null || value == _directed) {
                              return;
                            }
                            setState(() {
                              _directed = _review = value;
                              _seconds = value ? 900 : 86400;
                            });
                          },
                        ),
                      ),
                    ),
                  if (_directed)
                    ConnectField(
                      _target,
                      '被邀请人的账号 ID',
                      enabled: !_busy,
                      maxLength: 36,
                    ),
                  if (!_legacy) ...[
                    IosRow(
                      icon: CupertinoIcons.clock,
                      iconColor: iosBlue,
                      title: '有效期',
                      subtitle: _durations[_seconds],
                      onTap: _busy ? null : () => _choose(true),
                    ),
                    if (!_directed)
                      IosRow(
                        icon: CupertinoIcons.person_2,
                        iconColor: iosIndigo,
                        title: '人数上限',
                        subtitle: '$_uses 人',
                        onTap: _busy ? null : () => _choose(false),
                      ),
                    IosRow(
                      icon: CupertinoIcons.lock_shield,
                      iconColor: iosTeal,
                      title: '群主审核',
                      subtitle: _review ? '请在邀请过期前处理申请' : '群主离线时也能直接加入',
                      trailing: CupertinoSwitch(
                        value: _review,
                        onChanged: _busy
                            ? null
                            : (value) => setState(() => _review = value),
                      ),
                    ),
                  ],
                  CupertinoButton(
                    onPressed: _busy ? null : _issue,
                    child: const Text('生成邀请'),
                  ),
                ],
              ),
              if (_links.isNotEmpty)
                IosSection(
                  header: '管理邀请 · 点按撤销',
                  children: [
                    for (final entry in _links)
                      IosRow(
                        key: ValueKey<String>(entry['id']),
                        icon: CupertinoIcons.minus_circle,
                        iconColor: iosRed,
                        title:
                            '${entry['audience'] == null ? "多人邀请" : "指定账号 · ${suffix(entry['audience'])}"} · ${suffix(entry['id'])}',
                        subtitle:
                            '已加入 ${entry['used']}/${entry['maxUses']} 人 · 待审核 ${entry['pendingCount'] ?? 0}\n${displayTime(entry['expiresAt'], date: true)} 前有效',
                        onTap: _busy ? null : () => _revoke(entry),
                      ),
                  ],
                ),
            ],
          ],
        ),
      ),
    );
  }
}
