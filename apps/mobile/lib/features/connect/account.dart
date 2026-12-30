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
import 'official_groups.dart';
import 'preferences.dart';
import 'vault.dart';

class ConnectAccountPage extends ConsumerStatefulWidget {
  const ConnectAccountPage(
    this.account, {
    this.initial,
    this.groupsOnly = false,
    super.key,
  });
  final ConnectAccount account;
  final bool groupsOnly;
  final GroupJson? initial;
  @override
  ConsumerState<ConnectAccountPage> createState() => _AccountState();
}

class _AccountState extends ConsumerState<ConnectAccountPage>
    with WidgetsBindingObserver {
  late ConnectAccount account = widget.account;
  late final _client = ref.read(connectClientProvider);
  late final StreamSubscription<GroupJson> _events;
  late GroupJson? _data = widget.initial;
  OnlineGroupIndex? _groups;
  final _drafts = <String, RoomDraft>{};
  Timer? _updates;
  String? _error, _notice;
  String? _previousName;
  final _name = TextEditingController();
  final _claim = TextEditingController();
  bool _busy = false, _foreground = true, _needDirectory = false;
  int _generation = 0;
  List<GroupJson> get _members => groupRows(_data?['members']);
  List<GroupJson> _roster(String groupId) =>
      _members.where((m) => m['groupId'] == groupId).toList();
  GroupJson? _official(String groupId) =>
      groupRows(_data?['officialGroups'])
          .where((group) => group['groupId'] == groupId)
          .firstOrNull;
  bool _hasGroup(String groupId) => _data?['officialGroups'] != null
      ? _official(groupId) != null
      : _roster(groupId).any((m) => m['peerId'] == account.deviceId);
  bool _owns(String id) {
    if (_data?['officialGroups'] != null) {
      return _official(id)?['role'] == 'owner';
    }
    return _roster(id).any((m) => m['owner'] == account.deviceId);
  }

  GroupJson get _quota => groupMap(_data?['groupQuota']);
  bool get _full =>
      _quota['limit'] is int &&
      _quota['used'] is int &&
      _quota['used'] >= _quota['limit'];

  String _summary(String id) {
    final official = _official(id);
    final members = groupRows(official?['members']);
    final count = official == null
        ? _roster(id).map((m) => m['accountId']).toSet().length
        : members.length;
    final total = official == null
        ? _roster(id).length
        : members.fold<int>(0, (n, p) => n + groupRows(p['devices']).length);
    return '${_owns(id) ? "群主" : "成员"} · $count 个账号 · $total 台设备';
  }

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
    _name.dispose();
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
          account = ConnectAccount(result);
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

  Widget _username() {
    final previous = _previousName;
    if (previous == null) {
      return IosRow(
        icon: CupertinoIcons.person_crop_circle,
        iconColor: iosBlue,
        title: account.name,
        subtitle: '修改用户名',
        trailing: const Icon(CupertinoIcons.pencil, size: 20),
        onTap: _busy || _data == null
            ? null
            : () => setState(() {
                _previousName = _name.text = account.name;
                _error = _notice = null;
              }),
      );
    }
    final name = _name.text.trim();
    final issue = previous != account.name
        ? '用户名已在其他设备修改，请取消后重新编辑。'
        : name.isEmpty || name.length > 60
        ? '请输入 1 至 60 个字符。'
        : RegExp(r'[\p{Cc}\p{Cf}]', unicode: true).hasMatch(name)
        ? '用户名不能包含控制字符或格式字符。'
        : null;
    final data = _data;
    final save = _busy || data == null || issue != null || name == previous
        ? null
        : () => _rename(data, name, previous);
    return Padding(
      padding: const EdgeInsets.fromLTRB(14, 12, 14, 0),
      child: Column(
        children: [
          CupertinoTextField(
            controller: _name,
            placeholder: '用户名',
            autofocus: true,
            autocorrect: false,
            enabled: !_busy,
            clearButtonMode: OverlayVisibilityMode.editing,
            onChanged: (_) => setState(() => _error = null),
            onSubmitted: (_) => save?.call(),
          ),
          if (issue != null) ConnectText(issue, error: true),
          Row(
            mainAxisAlignment: MainAxisAlignment.end,
            children: [
              CupertinoButton(
                onPressed: _busy
                    ? null
                    : () => setState(() {
                        _previousName = _error = null;
                      }),
                child: const Text('取消'),
              ),
              CupertinoButton(onPressed: save, child: const Text('保存')),
            ],
          ),
        ],
      ),
    );
  }

  Future<void> _rename(GroupJson data, String name, String previous) =>
      _run(() async {
        try {
          final saved = await _call('renameAccount', {
            'name': name,
            'previousName': previous,
          });
          if (saved['id'] != account.id || saved['name'] != name) {
            throw StateError('无法确认用户名，请刷新账号。');
          }
          if (!mounted) return;
          setState(() {
            account = ConnectAccount({...data, 'account': saved});
            _previousName = null;
            _notice = '用户名已更新。';
          });
        } catch (_) {
          // A conflict or lost response should refresh the name without retrying the write.
          if (mounted) await _load();
          rethrow;
        }
      });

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
      if (purpose == 'group')
        '申请加入 ${group?.name ?? request['groupName'] ?? request['groupId']}',
      '安全码 ${request['safetyCode']}',
      if (purpose == 'web')
        '仅在你本人正在官网登录且安全码一致时确认。浏览器将获得一小时的账号管理权限，可管理账号设置和其他设备，任务控制需由目标电脑另行授权。'
      else if (purpose == 'device')
        '这会让该设备登录你的账号。请先核对两端安全码。'
      else if (purpose == 'group')
        '此账号的设备可在群内通信，不会获得主机控制权。'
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
      _notice = decision == 'no'
          ? '已拒绝申请。'
          : purpose == 'web'
          ? '已确认网页登录，请返回官网。'
          : purpose == 'device'
          ? '已批准，请在对方设备上完成登录。'
          : r['accountMembership'] == true
          ? '已同意该账号加入群聊。'
          : purpose == 'host'
          ? '已确认共享，操作权限需由目标电脑另行授权。'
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
      final result = await _call('claim', {'code': code});
      if (!mounted) return;
      _claim.clear();
      _notice = result['accountMembership'] == true
          ? '已加入群聊。'
          : '已申请。请向邀请人核对手机安全码 ${account.safetyCode}，等待批准。';
    });
  }

  Future<void> _device(GroupJson peer) async {
    final own = peer['accountId'] == account.id;
    final trusted = ConnectTarget.trusted(account, peer);
    final stop = trusted ? '取消信任' : '停止共享';
    final action = await chooseConnectOption(
      context,
      '${peer['name']} · ${peer['safetyCode']}',
      {
        if (trusted || peer['grant'] != null || !own) 'unshare': stop,
        if (own) 'revoke': '解绑设备',
      },
    );
    if (!mounted || action == null) return;
    final revoke = action == 'revoke';
    final approved = await connectConfirm(
      context,
      peer['name'],
      revoke
          ? '这台设备会退出账号并失去远程权限。在线群和角色仍保留在账号中，重新登录可恢复群关系。聊天记录需另行同步。'
          : trusted
          ? '这台电脑将不再信任本手机，当前连接也会结束。电脑上的任务继续运行。再次连接需在电脑上确认。'
          : '将结束这台主机对本手机的授权，已接收的任务继续运行。',
      revoke ? '解绑' : stop,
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
          ? '仅删除本机凭证和此账号的本地群记录。请在其他设备上解绑本机。在线群和角色仍保留在账号中，聊天记录需另行同步。'
          : '将解绑本手机并删除此账号的本地群记录。重新登录可恢复在线群关系和角色，聊天记录需另行同步。请确认仍可访问此账号。其他账号不受影响。',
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
    if (_full || _busy) return;
    final name = await askConnectText(
      context,
      '创建在线群',
      hint: '群名称',
      maxLength: 80,
      submit: '创建并邀请',
    );
    if (mounted && name != null && name.isNotEmpty) {
      String? id;
      await _run(() async {
        final result = groupMap(
          await _group('create', [
            {'name': name},
          ]),
        );
        id = result['id'] as String?;
        if (result['refreshRequired'] == true) _notice = '群聊已创建，刷新后即可邀请成员。';
      });
      if (mounted && id != null && _owns(id!)) {
        await _invite(id!, name, created: true);
      }
    }
  }

  Future<void> _invite(String id, String name, {bool created = false}) async {
    await Navigator.of(context).push(
      cupertinoRoute(
        OfficialGroupInvites(
          account: account,
          groupId: id,
          name: name,
          created: created,
        ),
      ),
    );
    if (mounted && ModalRoute.of(context)?.isCurrent == true) await _load();
  }

  Future<void> _join() async {
    final code = await Navigator.of(context).push<String>(
      CupertinoPageRoute(builder: (_) => JoinOfficialGroup(account)),
    );
    if (!mounted) return;
    if (code == null) {
      await _load();
      return;
    }
    String? id;
    await _run(() async {
      final result = await _call('claim', {'code': code, 'purpose': 'group'});
      if (result['pending'] == true) {
        _notice = '已提交申请。群主同意后，群聊会自动出现在列表中。';
      } else {
        id = result['groupId'] as String?;
        _notice = result['alreadyMember'] == true ? '你已在该群。' : '已加入群聊。';
      }
    });
    if (!mounted || id == null) return;
    final room = _groups?.room(id!);
    if (room != null && _hasGroup(room.id)) await _openChat(room);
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
          child: _AccountChat(
            account: account,
            room: room,
            draft: draft,
            onInvite: _owns(room.id) ? () => _invite(room.id, room.name) : null,
          ),
        ),
      ),
    );
    if (mounted) await _load();
  }

  Future<void> _manageGroup(OnlineGroup room) async {
    final roster = _roster(room.id);
    final owner = _owns(room.id);
    final official = _official(room.id);
    final members = groupRows(official?['members']);
    final choices = <String, String>{
      if (owner) 'link': '邀请成员',
      if (official != null)
        for (final m in members)
          'person:${m['accountId']}':
              '${m['accountName']} · ${suffix(m['accountId'])} · ${m['role'] == "owner" ? "群主" : "成员"} · ${groupRows(m['devices']).length} 台设备',
      if (official == null)
        for (final m in roster)
          if (m['peerId'] != account.deviceId)
            m['peerId']:
                '${m['accountName']} · ${m['name']} · ${m['safetyCode']}',
      if (owner) 'delete': '解散群聊' else 'leave': '退出群聊',
    };
    final action = await chooseConnectOption(
      context,
      '${room.name} · ${_summary(room.id)}',
      choices,
    );
    if (!mounted || action == null) return;
    if (action == 'link') {
      await _invite(room.id, room.name);
      return;
    }
    if (action.startsWith('person:')) {
      final id = action.substring('person:'.length);
      final person = members.firstWhere((m) => m['accountId'] == id);
      final devices = groupRows(person['devices']);
      final details = [
        choices[action]!,
        if (devices.isEmpty) '暂无已绑定设备',
        for (final d in devices) "${d['name']} · ${d['safetyCode']}",
      ].join('\n');
      final canRemove = owner && person['role'] == 'member' && id != account.id;
      final command = await chooseConnectOption(context, details, {
        if (canRemove) 'remove': '移除成员',
        'done': '完成',
      });
      if (!mounted || !canRemove || command != 'remove') return;
      final confirmed = await connectConfirm(
        context,
        '移除成员？',
        '${person['accountName']}（${suffix(id)}）的所有设备都将退出「${room.name}」。',
        '移除',
        destructive: true,
      );
      if (mounted && confirmed) {
        await _run(() async {
          await _call('removeMember', {'groupId': room.id, 'accountId': id});
        });
      }
      return;
    }
    if (action == 'delete' || action == 'leave') {
      final confirmed = await connectConfirm(
        context,
        '${choices[action]}？',
        action == 'delete'
            ? '解散「${room.name}」后，所有成员将失去访问权限。'
            : '当前账号的所有设备都将退出「${room.name}」。',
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
    if (!owner || official != null) return;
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
    final requests = groupRows(data?['requests']).where(
      (r) => unexpired(r) && (!widget.groupsOnly || r['purpose'] == 'group'),
    );
    final waiting = groupRows(data?['groupWaitlist']);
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
          key: PageStorageKey((account.spaceId, widget.groupsOnly)),
          padding: const EdgeInsets.symmetric(vertical: 10),
          keyboardDismissBehavior: ScrollViewKeyboardDismissBehavior.onDrag,
          children: [
            if (!widget.groupsOnly)
              IosSection(
                header: '账号与设备',
                children: [
                  _username(),
                  IosRow(
                    icon: CupertinoIcons.number,
                    iconColor: iosIndigo,
                    title: '账号 ID',
                    subtitle: account.id,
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
            if (requests.isNotEmpty)
              IosSection(
                header: '待确认的请求',
                children: [
                  for (final r in requests)
                    IosRow(
                      icon: CupertinoIcons.lock_shield,
                      iconColor: iosOrange,
                      title: r['purpose'] == 'group'
                          ? "${r['accountName']} 申请加入 ${r['groupName'] ?? r['groupId']}"
                          : '${linkPurposes[r['purpose']]} · ${r['name']}',
                      subtitle: '请核对 ${r['safetyCode']}',
                      onTap: _busy ? null : () => _decide(r),
                    ),
                ],
              ),
            if (data != null) ...[
              if (!widget.groupsOnly)
                IosSection(
                  header: '接受主机共享',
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
                header: _quota.isEmpty
                    ? '官方在线群'
                    : "官方在线群 · 已创建 ${_quota['used']} / ${_quota['limit']}",
                footer: '仅自己创建的在线群占名额，加入别人的群、局域网群和本地 AI 群均不计。换机可恢复群关系和角色，历史消息需从保留记录的设备同步。',
                children: [
                  IosRow(
                    icon: CupertinoIcons.add_circled,
                    iconColor: iosIndigo,
                    title: '创建在线群',
                    subtitle: _full
                        ? '已达建群上限。原有群会保留，仍可加入其他群。'
                        : data['connected'] == true
                        ? null
                        : '连接成功后可用',
                    onTap: _busy || _full || data['connected'] != true
                        ? null
                        : _create,
                  ),
                  IosRow(
                    icon: CupertinoIcons.qrcode_viewfinder,
                    iconColor: iosBlue,
                    title: '加入群聊',
                    subtitle: '粘贴链接或扫描群二维码',
                    onTap: _busy ? null : _join,
                  ),
                  for (final group in waiting)
                    IosRow(
                      icon: CupertinoIcons.clock,
                      iconColor: iosOrange,
                      title:
                          "${group['name'] == '' ? suffix(group['groupId']) : group['name']} · 本机等待空位",
                      subtitle: '该群已达到 512 台设备上限，可解绑旧设备。',
                    ),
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
                          '${_summary(room.id)}${_groups?.mentions.contains(room.id) == true ? ' · 有人提到你' : ''}',
                      onTap: _busy ? null : () => _openChat(room),
                      trailing: IosIconButton(
                        icon: CupertinoIcons.ellipsis_circle,
                        tooltip: '成员与邀请',
                        onPressed: _busy ? null : () => _manageGroup(room),
                      ),
                    ),
                ],
              ),
              if (!widget.groupsOnly && devices.isNotEmpty)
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
                            '${d['accountId'] == account.id ? '本人设备' : '共享主机'} · ${ConnectTarget.trusted(account, d) ? '已信任 · ' : ''}${d['safetyCode']}',
                        trailing: const Icon(CupertinoIcons.ellipsis, size: 18),
                        onTap: _busy ? null : () => _device(d),
                      ),
                  ],
                ),
              if (!widget.groupsOnly)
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
            if (!widget.groupsOnly)
              CupertinoButton(
                onPressed: _busy ? null : () => _logout(),
                child: const Text('退出此账号', style: TextStyle(color: iosRed)),
              ),
            if (!widget.groupsOnly && data == null && _error != null)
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
    this.onInvite,
  });
  final ConnectAccount account;
  final OnlineGroup room;
  final RoomDraft draft;
  final VoidCallback? onInvite;
  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final value = ref.watch(onlineGroupsProvider);
    return IosScreen(
      child: Column(
        children: [
          Row(
            children: [
              Expanded(child: ConnectText(account.label)),
              if (onInvite != null && value.value?.room(room.id) != null)
                CupertinoButton(onPressed: onInvite, child: const Text('邀请成员')),
            ],
          ),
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
