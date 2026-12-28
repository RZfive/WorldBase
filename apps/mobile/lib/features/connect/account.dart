import 'dart:async';

import 'package:flutter/cupertino.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../core/connect.dart';
import '../../core/ios_ui.dart';
import '../../core/online_groups.dart';
import '../../core/workbench.dart';
import '../chat/room_chat.dart';
import 'controls.dart';
import 'models.dart';
import 'preferences.dart';
import 'vault.dart';

class ConnectAccountPage extends ConsumerStatefulWidget {
  const ConnectAccountPage(this.account, {this.initial, super.key});
  final ConnectAccount account;
  final GroupJson? initial;
  @override
  ConsumerState<ConnectAccountPage> createState() => _AccountState();
}

class _AccountState extends ConsumerState<ConnectAccountPage>
    with WidgetsBindingObserver {
  ConnectAccount get account => widget.account;
  late final _client = ref.read(connectClientProvider);
  late final StreamSubscription<GroupJson> _events;
  late GroupJson? _data = widget.initial;
  OnlineGroupIndex? _groups;
  final _drafts = <String, RoomDraft>{};
  GroupJson? _code;
  Timer? _updates, _expiry;
  String? _error, _notice;
  final _claim = TextEditingController();
  bool _busy = false, _foreground = true, _needDirectory = false;
  int _generation = 0;
  List<GroupJson> get _members => groupRows(_data?['members']);
  List<GroupJson> _roster(String groupId) =>
      _members.where((m) => m['groupId'] == groupId).toList();
  bool _hasGroup(String groupId) =>
      _roster(groupId).any((m) => m['peerId'] == account.deviceId);
  Future<GroupJson> _call(String op, [GroupJson values = const {}]) =>
      _client.call(op, account.input(values));
  Future<dynamic> _group(String action, List<dynamic> args) =>
      _client.group(account.spaceId, action, args);

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _events = _client.events
        .where((e) => e['spaceId'] == account.spaceId)
        .listen((e) {
          if (!mounted ||
              !_foreground ||
              ModalRoute.of(context)?.isCurrent != true) {
            return;
          }
          _needDirectory |= e['directory'] == true;
          _updates ??= Timer(const Duration(milliseconds: 250), () {
            _updates = null;
            final directory = _needDirectory;
            _needDirectory = false;
            if (mounted && !_busy) unawaited(_load(directory: directory));
          });
        });
    unawaited(_load(directory: _data == null));
  }

  @override
  void dispose() {
    _events.cancel();
    _updates?.cancel();
    _expiry?.cancel();
    _claim.dispose();
    WidgetsBinding.instance.removeObserver(this);
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    _foreground = state == AppLifecycleState.resumed;
    if (!_foreground) {
      _generation++;
      setState(() {
        _groups = null;
        _data = null;
      });
    } else if (ModalRoute.of(context)?.isCurrent == true) {
      unawaited(_load());
    }
  }

  Future<void> _load({bool directory = true}) async {
    if (!_foreground) return;
    final generation = ++_generation;
    bool current() => mounted && generation == _generation;
    try {
      if (directory || _data == null) {
        final result = await _client.directory(account);
        if (!current()) return;
        setState(() {
          _data = result;
          _error = null;
        });
      }
      if (_data?['connected'] != true) {
        setState(() => _groups = null);
        return;
      }
      final index = OnlineGroupIndex.fromJson(
        groupMap(await _group('state', [])),
      );
      if (!current()) return;
      setState(() => _groups = index);
    } catch (e) {
      if (current()) {
        setState(() {
          if (directory) _data = null;
          _groups = null;
          _error = connectError(e);
        });
      }
    }
  }

  Future<void> _run(
    Future<void> Function() action, {
    bool reload = true,
  }) async {
    if (_busy) return;
    setState(() {
      _busy = true;
      _notice = _error = null;
    });
    try {
      await action();
      if (reload && mounted) await _load();
    } catch (e) {
      if (mounted) setState(() => _error = connectError(e));
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  void _newLink(String purpose, {String? groupId, String? audience}) {
    unawaited(
      _run(() async {
        final result = await _call('link', {
          'purpose': purpose,
          'groupId': ?groupId,
          'audience': ?audience,
        });
        if (!mounted) return;
        _code = result;
        _expiry?.cancel();
        _expiry = Timer(
          DateTime.fromMillisecondsSinceEpoch(
            (result['expiresAt'] as int) * 1000,
          ).difference(DateTime.now()),
          () {
            if (mounted) setState(() => _code = null);
          },
        );
      }, reload: false),
    );
  }

  Future<void> _signOutWeb() async {
    final choice = await chooseConnectOption(
      context,
      '结束当前账号所有官网会话？已绑定的电脑和手机会保留登录。',
      {'yes': '退出所有网页'},
    );
    if (!mounted || choice != 'yes') return;
    await _run(() async {
      await _call('signOutWeb', {});
      _notice = '已结束所有官网登录。';
    });
  }

  Future<void> _decide(GroupJson request) async {
    final purpose = request['purpose'] as String;
    final group = _groups?.room(request['groupId'] ?? '');
    final details = [
      if (purpose == 'web')
        'worldbase.world · 登录用户中心'
      else
        '${request['name']} · ${request['kind'] == 'mobile' ? '手机' : '电脑'}',
      if (request['accountName'] != null)
        '${request['accountName']} · ${request['accountId']}',
      if (group != null) group.name,
      '安全码 ${request['safetyCode']}',
      if (purpose == 'web')
        '仅在你本人正在官网登录且安全码一致时确认。浏览器将获得一小时的账号管理权限，可管理账号设置和其他设备，任务控制需由目标电脑另行授权。'
      else if (purpose == 'device')
        '这会让该设备登录你的账号。请先核对两端安全码。'
      else
        '请确认账号和设备安全码一致。',
    ].join('\n');
    final decision = await chooseConnectOption(context, details, {
      'yes': '确认${linkPurposes[purpose]}',
      'no': '拒绝请求',
    });
    if (!mounted || decision == null) return;
    await _run(() async {
      final r = await _call('decide', {
        'linkId': request['id'],
        'safetyCode': request['safetyCode'],
        'approved': decision == 'yes',
        if (purpose == 'web') 'browser': true,
      });
      if (_code?['id'] == request['id']) _code = null;
      _notice = decision == 'no'
          ? '已拒绝申请。'
          : purpose == 'web'
          ? '已确认网页登录，请返回官网。'
          : purpose == 'device'
          ? '已批准，请在对方设备上完成登录。'
          : groupMap(r['delivery'])['invited'] == 1
          ? '已发送群邀请。'
          : '对方未收到邀请，请等设备上线后在群成员中重发。';
    });
  }

  Future<void> _submitCode() async {
    final code = parseConnectCode(_claim.text);
    if (code == null) {
      setState(() => _error = '请输入 20 位邀请码。');
      return;
    }
    await _run(() async {
      await _call('claim', {'code': code});
      _claim.clear();
      _notice = '已申请。请向邀请人核对手机安全码 ${account.safetyCode}，等待批准。';
    });
  }

  Future<void> _device(GroupJson peer) async {
    final own = peer['accountId'] == account.id;
    final action = await chooseConnectOption(
      context,
      '${peer['name']} · ${peer['safetyCode']}',
      {
        if (peer['grant'] != null || !own) 'unshare': '停止共享',
        if (own) 'revoke': '解绑设备',
      },
    );
    if (!mounted || action == null) return;
    final revoke = action == 'revoke';
    final approved = await connectConfirm(
      context,
      peer['name'],
      revoke ? '这台设备会退出账号，失去远程权限，并解散它创建的账号群。' : '将结束这台主机对本手机的授权，已接收的任务继续运行。',
      revoke ? '解绑' : '停止共享',
      destructive: true,
    );
    if (approved && mounted) {
      await _run(() async {
        await _call(action, {'peerId': peer['id']});
      });
    }
  }

  Future<void> _logout({bool local = false}) async {
    final approved = await connectConfirm(
      context,
      '退出 ${account.label}？',
      local
          ? '仅删除手机上此账号的凭证和群记录。服务器端的设备仍然绑定，请在其他已登录设备上解绑。'
          : '将解绑本手机、解散它创建的账号群，并删除本机此账号的群记录。若这是最后一台设备，请确认可用其他方式访问此账号。其他账号不受影响。',
      local ? '仅清理本机' : '退出账号',
      destructive: true,
    );
    if (!approved || !mounted) return;
    await _run(() async {
      await _call('logout', {'localOnly': local});
      if (mounted) {
        setState(() => _busy = false);
        Navigator.of(context).pop();
      }
    }, reload: false);
  }

  Future<void> _create() async {
    final name = await askConnectText(
      context,
      '新建账号群',
      hint: '群名称',
      submit: '创建',
    );
    if (mounted && name != null && name.isNotEmpty) {
      await _run(() async {
        await _group('create', [
          {'name': name},
        ]);
      });
    }
  }

  Future<void> _respond(GroupJson invitation) async {
    final option = await chooseConnectOption(
      context,
      '${invitation['groupName']}\n${invitation['fromName']} · ${invitation['fromSafetyCode'] ?? ''}',
      {'acceptInvitation': '加入群聊', 'declineInvitation': '拒绝邀请'},
    );
    if (option != null && mounted) {
      await _run(() async {
        await _group(option, [invitation['id']]);
      });
    }
  }

  Future<void> _openChat(OnlineGroup room) async {
    final draft = _drafts.putIfAbsent(room.id, RoomDraft.new);
    await Navigator.of(context).push(
      cupertinoRoute(
        ProviderScope(
          overrides: [
            onlineGroupsProvider.overrideWith(
              () => OnlineGroupsController(spaceId: account.spaceId),
            ),
          ],
          child: _AccountChat(account: account, room: room, draft: draft),
        ),
      ),
    );
    if (mounted) await _load();
  }

  Future<void> _manageGroup(OnlineGroup room) async {
    final roster = _roster(room.id);
    final owner = roster.any((m) => m['owner'] == account.deviceId);
    final sender = roster.firstWhere((r) => r['peerId'] == account.deviceId);
    final choices = <String, String>{
      if (owner) 'link': '邀请指定账号',
      for (final m in roster)
        if (m['peerId'] != sender['peerId'])
          m['peerId']:
              '${m['accountName']} · ${m['name']} · ${m['safetyCode']}',
      if (owner) 'delete': '解散群聊' else 'leave': '退出群聊',
    };
    final action = await chooseConnectOption(
      context,
      '${room.name} · ${roster.map((m) => m['accountId']).toSet().length} 个账号，${roster.length} 台设备',
      choices,
    );
    if (!mounted || action == null) return;
    if (action == 'link') {
      final id = await askConnectText(
        context,
        '邀请指定账号',
        hint: '对方的账号 ID',
        maxLength: 36,
        submit: '生成邀请码',
      );
      if (mounted && id != null && id.isNotEmpty) {
        _newLink('group', groupId: room.id, audience: id);
      }
      return;
    }
    if (action == 'delete' || action == 'leave') {
      final confirmed = await connectConfirm(
        context,
        '${choices[action]}？',
        room.name,
        choices[action]!,
        destructive: true,
      );
      if (confirmed && mounted) {
        await _run(() async {
          await _group(action, [room.id]);
          _drafts.remove(room.id);
        });
      }
      return;
    }
    if (!owner) return;
    final command = await chooseConnectOption(context, choices[action]!, {
      if (!room.members.any((m) => m['peerId'] == action)) 'invite': '重发邀请',
      'removeMember': '移除此设备',
    });
    if (command == null || !mounted) return;
    if (command == 'removeMember' &&
        !await connectConfirm(
          context,
          '移出此群？',
          choices[action]!,
          '移除',
          destructive: true,
        )) {
      return;
    }
    if (mounted) {
      await _run(() async {
        final result = await _call(command, {
          'peerId': action,
          'groupId': room.id,
        });
        if (command == 'invite') {
          _notice = result['invited'] == 1 ? '已重发群邀请。' : '尚未送达，请对方上线后再试。';
        }
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final data = _data;
    final devices = groupRows(data?['devices'])
        .where((d) => d['id'] != account.deviceId);
    final requests = groupRows(data?['requests']).where(unexpired);
    final rooms =
        _groups?.groups.where((r) => _hasGroup(r.id)) ?? const <OnlineGroup>[];
    return PopScope(
      canPop: !_busy,
      child: WorkbenchPage(
        title: account.label,
        action: _busy
            ? const CupertinoActivityIndicator()
            : WorkbenchIcon(
                label: '刷新账号',
                icon: CupertinoIcons.arrow_clockwise,
                onTap: _load,
              ),
        footer: connectFeedback(
          _error,
          _notice,
          () => setState(() => _error = _notice = null),
        ),
        child: ListView(
          key: PageStorageKey(account.spaceId),
          padding: const EdgeInsets.symmetric(vertical: 10),
          keyboardDismissBehavior: ScrollViewKeyboardDismissBehavior.onDrag,
          children: [
            IosSection(
              header: '账号与设备',
              children: [
                IosRow(
                  icon: CupertinoIcons.person_crop_circle,
                  iconColor: iosBlue,
                  title: account.name,
                  subtitle: '账号 ID · ${account.id}',
                  trailing: const Icon(CupertinoIcons.doc_on_doc, size: 18),
                  onTap: () async {
                    await Clipboard.setData(ClipboardData(text: account.id));
                    if (mounted) setState(() => _notice = '已复制账号 ID。');
                  },
                ),
                IosRow(
                  icon: CupertinoIcons.shield,
                  iconColor: iosTeal,
                  title: account.deviceName,
                  subtitle: '本机安全码 ${account.safetyCode}',
                  trailing: Text(data?['connected'] == true ? '在线' : '离线'),
                ),
                if ((data?['webSessions'] as int? ?? 0) > 0)
                  IosRow(
                    icon: CupertinoIcons.globe,
                    iconColor: iosBlue,
                    title: '退出所有网页',
                    subtitle: '当前账号有 ${data?['webSessions']} 个官网登录会话',
                    onTap: _busy ? null : _signOutWeb,
                  ),
              ],
            ),
            if (_code != null && unexpired(_code!)) ConnectCodeCard(_code!),
            if (requests.isNotEmpty)
              IosSection(
                header: '待确认的请求',
                children: [
                  for (final r in requests)
                    IosRow(
                      icon: CupertinoIcons.lock_shield,
                      iconColor: iosOrange,
                      title: '${linkPurposes[r['purpose']]} · ${r['name']}',
                      subtitle: '请核对 ${r['safetyCode']}',
                      onTap: _busy ? null : () => _decide(r),
                    ),
                ],
              ),
            if (data != null) ...[
              IosSection(
                header: '接受群聊或主机共享',
                children: [
                  ConnectField(
                    _claim,
                    '输入邀请码',
                    scan: true,
                    maxLength: 50,
                    enabled: !_busy,
                  ),
                  CupertinoButton(
                    onPressed: _busy ? null : _submitCode,
                    child: const Text('使用当前账号提交申请'),
                  ),
                ],
              ),
              IosSection(
                header: '账号群聊',
                footer: '群权限按设备生效。入群不会授予电脑操作或模型使用权限。',
                children: [
                  for (final i in _groups?.inbox ?? const <GroupJson>[])
                    if (i['direction'] == 'incoming' &&
                        i['type'] == 'invitation' &&
                        _hasGroup(i['groupId']))
                      IosRow(
                        icon: CupertinoIcons.envelope,
                        iconColor: iosOrange,
                        title: '邀请加入 ${i['groupName']}',
                        subtitle: i['fromName'],
                        onTap: _busy ? null : () => _respond(i),
                      ),
                  for (final room in rooms)
                    IosRow(
                      key: ValueKey((account.spaceId, room.id)),
                      icon: CupertinoIcons.person_2_fill,
                      iconColor: iosTeal,
                      title: room.name,
                      subtitle:
                          '${_roster(room.id).map((m) => m['accountId']).toSet().length} 个账号 · ${_roster(room.id).length} 台设备${_groups?.mentions.contains(room.id) == true ? ' · 有人提到你' : ''}',
                      onTap: _busy ? null : () => _openChat(room),
                      trailing: IosIconButton(
                        icon: CupertinoIcons.ellipsis_circle,
                        tooltip: '成员与邀请',
                        onPressed: _busy ? null : () => _manageGroup(room),
                      ),
                    ),
                  IosRow(
                    icon: CupertinoIcons.add_circled,
                    iconColor: iosIndigo,
                    title: '新建账号群',
                    subtitle: data['connected'] == true ? null : '通道连接后可用',
                    onTap: _busy || data['connected'] != true ? null : _create,
                  ),
                ],
              ),
              if (devices.isNotEmpty)
                IosSection(
                  header: '设备授权',
                  children: [
                    for (final d in devices)
                      IosRow(
                        icon: d['kind'] == 'mobile'
                            ? CupertinoIcons.device_phone_portrait
                            : CupertinoIcons.device_laptop,
                        iconColor: d['online'] == true
                            ? iosGreen
                            : CupertinoColors.systemGrey,
                        title: d['name'],
                        subtitle:
                            '${d['accountId'] == account.id ? '本人设备' : '共享主机'} · ${d['safetyCode']}',
                        trailing: const Icon(CupertinoIcons.ellipsis, size: 18),
                        onTap: _busy ? null : () => _device(d),
                      ),
                  ],
                ),
              IosSection(
                header: '账号数据',
                children: [
                  IosRow(
                    icon: CupertinoIcons.slider_horizontal_3,
                    iconColor: iosTeal,
                    title: '设置同步',
                    subtitle: '界面主题和聊天字号',
                    onTap: _busy
                        ? null
                        : () async {
                            await Navigator.of(context).push(
                              cupertinoRoute(ConnectPreferencesPage(account)),
                            );
                            if (mounted) await _load();
                          },
                  ),
                  IosRow(
                    icon: CupertinoIcons.lock_shield,
                    iconColor: iosIndigo,
                    title: '密钥同步',
                    subtitle: '加密备份或导入自己的 API Key',
                    onTap: _busy
                        ? null
                        : () async {
                            await Navigator.of(
                              context,
                            ).push(cupertinoRoute(ConnectVaultPage(account)));
                            if (mounted) await _load();
                          },
                  ),
                  if (connectPlansEnabled)
                    IosRow(
                      icon: CupertinoIcons.cloud,
                      iconColor: iosBlue,
                      title: '模型与订阅',
                      subtitle: '模型来源、Token 上限与主机范围',
                      onTap: _busy
                          ? null
                          : () async {
                              await Navigator.of(context).push(
                                cupertinoRoute(
                                  ConnectModelsPage(account, data),
                                ),
                              );
                              if (mounted) await _load();
                            },
                    ),
                ],
              ),
            ],
            CupertinoButton(
              onPressed: _busy ? null : () => _logout(),
              child: const Text('退出此账号', style: TextStyle(color: iosRed)),
            ),
            if (data == null && _error != null)
              CupertinoButton(
                onPressed: _busy ? null : () => _logout(local: true),
                child: const Text('仅清理本机'),
              ),
          ],
        ),
      ),
    );
  }
}

/// The page owns its scoped controller and drafts. Legacy group state, LAN
/// peer pickers and the other phone identities are never substituted here.
class _AccountChat extends ConsumerWidget {
  const _AccountChat({
    required this.account,
    required this.room,
    required this.draft,
  });
  final ConnectAccount account;
  final OnlineGroup room;
  final RoomDraft draft;
  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final value = ref.watch(onlineGroupsProvider);
    return IosScreen(
      child: Column(
        children: [
          ConnectText(account.label),
          Expanded(
            child: value.isLoading && !value.hasValue
                ? const Center(child: CupertinoActivityIndicator())
                : value.hasError || value.value?.room(room.id) == null
                ? Center(
                    child: CupertinoButton(
                      onPressed: () => Navigator.pop(context),
                      child: const Text('当前群聊不可用，返回账号'),
                    ),
                  )
                : RoomChat(
                    key: ValueKey((account.spaceId, room.id)),
                    room: (id: room.id, name: room.name, online: true),
                    draft: draft,
                    onBack: () => Navigator.pop(context),
                    split: false,
                    onChanged: (_) {},
                  ),
          ),
        ],
      ),
    );
  }
}
