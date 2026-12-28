import 'dart:async';

import 'package:flutter/cupertino.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../core/glass.dart';
import '../../core/ios_ui.dart';
import '../../core/online_groups.dart';
import '../../core/workbench.dart';
import '../connect/controls.dart';
import 'room_setup.dart';

/// Same two entry points as the desktop: a hosted invitation or the user's
/// existing relay. Only Rust handles the device key and redeemed credential.
class JoinRoomPage extends ConsumerStatefulWidget {
  const JoinRoomPage({super.key, this.relayOnly = false});
  final bool relayOnly;
  @override
  ConsumerState<JoinRoomPage> createState() => _JoinRoomState();
}

class _JoinRoomState extends ConsumerState<JoinRoomPage> {
  final _link = TextEditingController();
  final _server = TextEditingController();
  final _token = TextEditingController();
  late final _nickname = TextEditingController(
    text: ref.read(onlineGroupsProvider).value?.nickname,
  );
  late bool _relay = widget.relayOnly;
  bool _busy = false;
  GroupJson? _preview;
  String? _error;
  String? _notice;
  OnlineGroupsController get _groups => ref.read(onlineGroupsProvider.notifier);

  @override
  void dispose() {
    for (final c in [_nickname, _link, _server, _token]) {
      c.dispose();
    }
    super.dispose();
  }

  Future<void> _run(Future<void> Function() action) async {
    if (_busy) return;
    FocusScope.of(context).unfocus();
    setState(() {
      _busy = true;
      _error = null;
      _notice = null;
    });
    try {
      await action();
    } catch (_) {
      if (mounted) {
        setState(
          () => _error = _relay
              ? '连接失败，请检查自建服务器地址和凭证。'
              : '未能完成操作，请检查邀请有效期、连接和群聊权限。',
        );
      }
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _saveName() async {
    final name = _nickname.text.trim();
    if (name.isNotEmpty &&
        name != ref.read(onlineGroupsProvider).value?.nickname) {
      await _groups.change('saveIdentity', [name]);
    }
  }

  void _joined(Object? raw) {
    final result = groupMap(raw);
    final group = groupMap(result['group'] ?? result);
    if (group['id'] is String && group['name'] is String) {
      Navigator.pop(context, (
        id: group['id'] as String,
        name: group['name'] as String,
        online: true,
      ));
    } else {
      setState(() {
        _notice = '申请已提交，管理员通过后会出现在群聊列表中。';
        _preview = null;
        _link.clear();
      });
    }
  }

  Future<bool> _confirmSwitch(String host) async {
    final prior = ref.read(onlineGroupsProvider).value?.relay['url'] as String?;
    if (prior == null ||
        prior.isEmpty ||
        Uri.tryParse(prior)?.authority == host) {
      return true;
    }
    return await showCupertinoDialog<bool>(
          context: context,
          builder: (ctx) => CupertinoAlertDialog(
            title: const Text('切换自建服务器？'),
            content: Text('连接到 $host 后，原服务器上的群聊将暂停同步。已有记录会保留在手机上。'),
            actions: [
              CupertinoDialogAction(
                onPressed: () => Navigator.pop(ctx),
                child: const Text('取消'),
              ),
              CupertinoDialogAction(
                onPressed: () => Navigator.pop(ctx, true),
                child: const Text('切换'),
              ),
            ],
          ),
        ) ??
        false;
  }

  Future<void> _disconnect() => _run(() async {
    final confirmed = await showCupertinoDialog<bool>(
      context: context,
      builder: (ctx) => CupertinoAlertDialog(
        title: const Text('断开群聊同步？'),
        content: const Text('清除手机保存的自建服务器凭证，保留本机记录。重新连接需要设备凭证或有效邀请。'),
        actions: [
          CupertinoDialogAction(
            onPressed: () => Navigator.pop(ctx),
            child: const Text('取消'),
          ),
          CupertinoDialogAction(
            isDestructiveAction: true,
            onPressed: () => Navigator.pop(ctx, true),
            child: const Text('断开'),
          ),
        ],
      ),
    );
    if (!mounted || confirmed != true) return;
    await _groups.change('disconnectRelay');
    if (!mounted) return;
    _token.clear();
    _server.clear();
    setState(() => _notice = '已断开群聊同步。');
  });

  Future<void> _submit() => _run(() async {
    if (_relay) {
      final url = _server.text.trim();
      if (!url.startsWith('wss://') || _token.text.trim().isEmpty) {
        setState(() => _error = '请输入 wss:// 自建服务器地址和设备凭证。');
        return;
      }
      if (!await _confirmSwitch(Uri.tryParse(url)?.authority ?? '新服务器') ||
          !mounted) {
        return;
      }
      await _saveName();
      if (!mounted) return;
      final service = _groups;
      await service.change('connectRelay', [url, _token.text.trim()]);
      if (!mounted) return;
      _token.clear();
      for (
        int i = 0;
        i < 10 &&
            mounted &&
            ref.read(onlineGroupsProvider).value?.connected != true;
        i++
      ) {
        await Future<void>.delayed(const Duration(milliseconds: 450));
        if (mounted) await service.refresh();
      }
      if (mounted &&
          widget.relayOnly &&
          ref.read(onlineGroupsProvider).value?.connected == true) {
        Navigator.pop(context);
        return;
      }
      if (mounted) {
        setState(
          () =>
              _notice = ref.read(onlineGroupsProvider).value?.connected == true
              ? '已连接。可在下方加入公开群聊，也可以接受桌面端邀请。'
              : '连接配置已保存，正在等待服务器响应。',
        );
      }
      return;
    }
    final link = _link.text.trim();
    final invite = _preview;
    if (invite == null) {
      if (link.startsWith(officialGroupPrefix)) {
        setState(() => _error = '这是官方在线群邀请，请返回「官方在线群」并选择「加入群聊」。');
        return;
      }
      if (!link.startsWith('https://')) {
        setState(() => _error = '请粘贴完整的 HTTPS 群聊邀请链接。');
        return;
      }
      final data = groupMap(await _groups.call('previewInvite', [link]));
      if (!mounted || link != _link.text.trim()) return;
      if (data['groupId'] is! String ||
          data['name'] is! String ||
          data['server'] is! String) {
        setState(() => _error = '邀请信息不完整，请重新获取链接。');
        return;
      }
      setState(() => _preview = data);
    } else {
      final host = Uri.tryParse(invite['server'])?.authority;
      if (host == null ||
          host.isEmpty ||
          !await _confirmSwitch(host) ||
          !mounted) {
        return;
      }
      await _saveName();
      if (!mounted) return;
      final result = await _groups.change('joinInvite', [
        link,
        invite['groupId'],
      ]);
      if (mounted) _joined(result);
    }
  });

  Widget _field(
    TextEditingController controller,
    String placeholder, {
    bool secret = false,
    bool url = false,
    ValueChanged<String>? onChanged,
  }) {
    final p = DawnPalette.of(context);
    return CupertinoTextField(
      controller: controller,
      obscureText: secret,
      autocorrect: false,
      enableSuggestions: false,
      keyboardType: url ? TextInputType.url : TextInputType.text,
      placeholder: placeholder,
      padding: const EdgeInsets.all(15),
      style: TextStyle(color: p.ink, fontSize: 15),
      placeholderStyle: TextStyle(color: p.ink2, fontSize: 15),
      decoration: null,
      onChanged: onChanged,
    );
  }

  @override
  Widget build(BuildContext context) {
    final p = DawnPalette.of(context);
    final data = ref.watch(onlineGroupsProvider).value;
    final known = {
      for (final g in data?.groups ?? const <OnlineGroup>[]) g.id,
      for (final item in data?.inbox ?? const <GroupJson>[]) item['groupId'],
    };
    final choices = <String, ({GroupJson peer, GroupJson group})>{};
    for (final peer in data?.peers ?? const <GroupJson>[]) {
      if (peer['link'] != 'secure') continue;
      for (final room in groupRows(peer['groups'])) {
        if (room['id'] is String &&
            !known.contains(room['id']) &&
            room['joinPolicy'] != 'invite-only') {
          choices[room['id']] = (peer: peer, group: room);
        }
      }
    }
    final invite = _preview;
    return PopScope(
      canPop: !_busy,
      child: WorkbenchPage(
        title: widget.relayOnly ? '连接自建服务器' : '加入自建群聊',
        close: true,
        footer: WorkbenchSubmit(
          title: _relay
              ? '连接自建服务器'
              : invite == null
              ? '预览邀请'
              : '确认加入',
          onTap: _submit,
          error: _error,
          busy: _busy,
        ),
        child: AbsorbPointer(
          absorbing: _busy,
          child: ListView(
            padding: const EdgeInsets.fromLTRB(16, 9, 16, 18),
            children: [
              if (!widget.relayOnly)
                CupertinoSlidingSegmentedControl<bool>(
                  groupValue: _relay,
                  children: const {false: Text('邀请链接'), true: Text('自建服务器')},
                  onValueChanged: (v) => setState(() {
                    _relay = v ?? false;
                    _notice = null;
                    _error = null;
                  }),
                ),
              const SizedBox(height: 14),
              if (!_relay) ...[
                const WorkbenchCaption('群聊邀请'),
                WorkbenchPanel(
                  child: _field(
                    _link,
                    'https://…/invite/…',
                    url: true,
                    onChanged: (_) => setState(() {
                      _preview = null;
                      _error = null;
                      _notice = null;
                    }),
                  ),
                ),
                if (invite != null) ...[
                  const SizedBox(height: 12),
                  WorkbenchPanel(
                    child: Padding(
                      padding: const EdgeInsets.all(15),
                      child: Row(
                        children: [
                          RoomAvatar(invite['name'], group: true, size: 40),
                          const SizedBox(width: 12),
                          Expanded(
                            child: Column(
                              crossAxisAlignment: CrossAxisAlignment.start,
                              children: [
                                Text(
                                  invite['name'],
                                  style: TextStyle(
                                    color: p.ink,
                                    fontSize: 16,
                                    fontWeight: FontWeight.w600,
                                  ),
                                ),
                                const SizedBox(height: 3),
                                Text(
                                  invite['server'],
                                  style: TextStyle(color: p.ink2, fontSize: 13),
                                ),
                                if ((invite['description'] ?? '')
                                    .toString()
                                    .isNotEmpty)
                                  Text(
                                    invite['description'].toString(),
                                    style: TextStyle(
                                      color: p.ink2,
                                      fontSize: 14,
                                      height: 1.5,
                                    ),
                                  ),
                              ],
                            ),
                          ),
                        ],
                      ),
                    ),
                  ),
                ],
              ] else ...[
                const WorkbenchCaption('与桌面端连接同一台自建服务器'),
                WorkbenchPanel(
                  child: Column(
                    children: [
                      _field(_server, 'wss://…', url: true),
                      const WorkbenchDivider(),
                      _field(_token, '此设备的接入凭证', secret: true),
                    ],
                  ),
                ),
              ],
              const SizedBox(height: 10),
              WorkbenchCaption(widget.relayOnly ? '本机显示名称' : '我的群聊昵称'),
              WorkbenchPanel(child: _field(_nickname, '输入昵称')),
              Padding(
                padding: const EdgeInsets.fromLTRB(6, 10, 4, 0),
                child: Text(
                  _notice ??
                      (widget.relayOnly
                          ? '使用电脑连接的服务器地址和接入凭证。任务授权需在电脑上单独开启。'
                          : _relay
                          ? '无需账号。可手动填写局域网内可访问的 wss:// 自建地址和设备凭证。手机不会自动发现局域网设备。'
                          : '无需账号。只使用受信任的自建群邀请。加入后会同步成员和群消息。'),
                  style: TextStyle(
                    color: _notice == null ? p.ink2 : p.indigo,
                    fontSize: 13,
                    height: 1.5,
                  ),
                ),
              ),
              if (data?.configured == true) ...[
                const SizedBox(height: 12),
                if (_relay)
                  WorkbenchPanel(
                    child: IosRow(
                      icon: CupertinoIcons.link,
                      iconColor: iosIndigo,
                      title:
                          Uri.tryParse(data!.relay['url'] ?? '')?.host ??
                          '自建服务器',
                      subtitle: data.connected ? '正在同步群聊' : '已保存连接',
                      trailing: CupertinoButton(
                        padding: EdgeInsets.zero,
                        onPressed: _disconnect,
                        child: const Text(
                          '断开',
                          style: TextStyle(color: iosRed, fontSize: 14),
                        ),
                      ),
                    ),
                  ),
                if (!widget.relayOnly)
                  WorkbenchCaption(
                    data!.connected ? '可加入的群聊' : '等待服务器连接',
                    action: WorkbenchButton(
                      label: '刷新',
                      onTap: _groups.refresh,
                      child: Icon(
                        CupertinoIcons.arrow_clockwise,
                        size: 17,
                        color: p.indigo,
                      ),
                    ),
                  ),
                if (!widget.relayOnly && choices.isEmpty)
                  Text(
                    data!.connected ? '暂无可加入的公开群聊。' : '请检查服务器和设备凭证。',
                    style: TextStyle(color: p.ink2, fontSize: 14),
                  ),
                if (!widget.relayOnly)
                  for (final row in choices.values)
                    CupertinoButton(
                      padding: const EdgeInsets.symmetric(vertical: 7),
                      onPressed: () => _run(() async {
                        await _saveName();
                        if (!mounted) return;
                        final result = await _groups.change('requestJoin', [
                          row.peer['instanceId'],
                          row.group['id'],
                        ]);
                        if (mounted) _joined(result);
                      }),
                      child: Row(
                        children: [
                          RoomAvatar(row.group['name'], group: true),
                          const SizedBox(width: 9),
                          Expanded(
                            child: Text(
                              row.group['name'],
                              style: TextStyle(fontSize: 15, color: p.ink),
                            ),
                          ),
                          Text(
                            row.group['joinPolicy'] == 'open' ? '加入' : '申请加入',
                            style: TextStyle(fontSize: 14, color: p.indigo),
                          ),
                        ],
                      ),
                    ),
              ],
            ],
          ),
        ),
      ),
    );
  }
}
