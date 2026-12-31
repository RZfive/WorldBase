import 'dart:async';

import 'package:flutter/cupertino.dart';
import 'package:flutter/material.dart' show MaterialApp;
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:worldbase_mobile/core/connect.dart';
import 'package:worldbase_mobile/core/ios_ui.dart';
import 'package:worldbase_mobile/core/remote_receipts.dart';
import 'package:worldbase_mobile/features/chat/desktop_collaboration.dart';
import 'package:worldbase_mobile/features/chat/desktop_tasks.dart';
import 'package:worldbase_mobile/features/connect/controls.dart';
import 'package:worldbase_mobile/features/connect/dashboard.dart';
import 'package:worldbase_mobile/features/connect/models.dart';
import 'package:worldbase_mobile/features/connect/sign_in.dart';
import 'package:worldbase_mobile/features/connect/vault.dart';

final _expires = DateTime.now().millisecondsSinceEpoch ~/ 1000 + 3600;
GroupJson _resumedLogin() => {
  'pending': true,
  'browserLogin': true,
  'spaceId': 'pending-session',
  'expiresAt': _expires,
  'safetyCode': '1234 5678 9012',
};

GroupJson _entry(String name) => {
  'spaceId': 'space-$name',
  'account': {'id': 'account-$name', 'name': '同名账号'},
  'device': {'id': 'phone-$name', 'name': '手机', 'safetyCode': 'ABCD 1234 7890'},
};
GroupJson _host(String name, {bool shared = false}) => {
  'id': 'desktop-$name',
  'kind': 'desktop',
  'accountId': shared ? 'account-X' : 'account-$name',
  'name': '同名主机',
  'online': true,
  'safetyCode': 'ABCD 4321 6789',
  'relayRegion': 'apac',
  'grant': {
    'version': 'grant-$name',
    'host': 'desktop-$name',
    'phone': 'phone-$name',
    'expiresAt': _expires,
    'control': !shared,
  },
};
GroupJson _directory(String name) => {
  ..._entry(name),
  'connected': true,
  'devices': [_host(name, shared: name == 'B')],
  'grants': [_host(name)['grant']],
};

GroupJson _trust() => {
  'version': 'consent-A',
  'host': 'desktop-A',
  'phone': 'phone-A',
  'control': true,
  'shareTeam': false,
  'shareRooms': false,
  'project': null,
};
GroupJson _session() => {
  ..._trust(),
  'version': 'session-A',
  'trustVersion': 'consent-A',
  'expiresAt': DateTime.now().millisecondsSinceEpoch ~/ 1000 + 900,
};

ConnectTarget _targetA() =>
    ConnectTarget(ConnectAccount(_entry('A')), _host('A'));

class _UnavailableStorage extends RemoteReceipts {
  _UnavailableStorage() : super.memory();
  bool failBegin = false, failRead = false, failFinish = false;

  @override
  Future<bool> begin(ConnectTarget target, RemoteReceipt receipt) async {
    if (failBegin) throw StateError('disk full');
    return super.begin(target, receipt);
  }

  @override
  Future<List<RemoteReceipt>> read(ConnectTarget target, String kind) async {
    if (failRead) throw StateError('disk unavailable');
    return super.read(target, kind);
  }

  @override
  Future<void> finish(ConnectTarget target, String ticket) async {
    if (failFinish) throw StateError('storage interrupted');
    return super.finish(target, ticket);
  }
}

class _Fixture {
  RemoteReceipts receipts = RemoteReceipts.memory();
  final calls = <GroupJson>[];
  final code = 'WBPQ1-${'A' * 86}';
  final source = <String, dynamic>{
    'id': 'p',
    'name': '示例供应商',
    'activeModel': 'model',
    'baseUrl': 'https://demo.example.test/v1',
    'apiProtocol': 'openai-chat',
  };
  bool backed = false;
  Completer<GroupJson>? delayedUnlock;
  Completer<GroupJson>? delayedCommand;
  final changes = StreamController<GroupJson>.broadcast();
  bool revoked = false, offline = false, loseResponse = false;
  List<String> accounts = ['A', 'B'];
  final names = <String, String>{};
  String finishAccount = 'A';
  GroupJson? pending;
  bool waiting = false;
  String? finishError;
  int remainingSeconds = 300;
  String? deniedOp;
  List<String> actions = ['start'];
  bool otherPhone = false, rooms = false;
  bool trusted = false;
  GroupJson? session;
  Completer<GroupJson>? opening;
  String receipt = 'accepted';
  String? taskTicket;
  int staleReceipts = 0;
  bool directoryUnavailable = false;
  bool shareChats = false;
  GroupJson plan = {};
  Future<dynamic> send(GroupJson message) async {
    calls.add(message);
    final space = message['spaceId'];
    switch (message['op']) {
      case 'accounts':
        return {
          'accounts': accounts.map(_entry).toList(),
          'pending': ?pending,
          'origin': 'https://connect.worldbase.world',
        };
      case 'login':
        return pending = {
          ..._resumedLogin(),
          'loginUrl':
              'https://wrong.example.test/oauth/authorize?state=${'a' * 43}',
        };
      case 'cancel':
        pending = null;
        return {'ok': true};
      case 'finish':
        if (!waiting) pending = null;
        if (finishError != null) throw StateError(finishError!);
        if (waiting) return pending;
        final existing = accounts.contains(finishAccount);
        if (!existing) accounts = [...accounts, finishAccount];
        return {..._entry(finishAccount), if (existing) 'existing': true};
      case 'directory':
        if (directoryUnavailable) throw StateError('暂时离线');
        if (space == 'space-B' && offline) throw StateError('账号暂时离线');
        final result = _directory(space == 'space-A' ? 'A' : 'B');
        if (names.containsKey(space)) result['account']['name'] = names[space];
        final grant = result['devices'].first['grant'];
        if (otherPhone) grant['phone'] = 'other';
        if (rooms) grant['shareRooms'] = true;
        if (trusted && space == 'space-A') {
          result['devices'].first['trust'] = _trust();
          result['devices'].first['grant'] = session;
        }
        if (revoked) result['devices'] = [];
        return result;
      case 'renameAccount':
        if (message['previousName'] != (names[space] ?? '同名账号')) {
          throw StateError('用户名已变更，请刷新。');
        }
        names[space] = message['name'];
        return {
          'id': space == 'space-A' ? 'account-A' : 'account-B',
          'name': names[space],
          'dataRegion': 'apac',
        };
      case 'openTrustedSession':
        return session = await (opening?.future ?? Future.value(_session()));
      case 'unshare':
        trusted = false;
        session = null;
        return {'ok': true};
      case 'task':
        final request = groupMap(message['request']);
        if (request['op'] == 'disconnect') {
          session = null;
          return {'ok': true};
        }
        if (request['op'] == deniedOp) {
          throw Exception('授权已失效，请在目标电脑左下角点头像，进入「用户设置」重新授权。');
        }
        if (request['op'] == 'command' && delayedCommand != null) {
          return delayedCommand!.future;
        }
        if (request['op'] == 'command' && loseResponse) {
          throw StateError('连接中断');
        }
        if (request['op'] == 'command') return {'ok': true};
        if (request['op'] == 'receipt') {
          if (staleReceipts > 0) {
            staleReceipts--;
            throw StateError('授权已失效。');
          }
          return {'status': receipt};
        }
        return {
          'remainingSeconds': remainingSeconds,
          'control': space == 'space-A',
          if (shareChats) 'shareChats': true,
          'tasks': [
            {
              'title': '待运行的任务',
              'kind': 'bot',
              'status': 'ready',
              'actions': actions,
              'ticket': taskTicket ?? 't-$space',
            },
          ],
        };
      case 'vault':
        final state = {'revision': backed ? 1 : 0, 'enabled': backed};
        switch (message['action']) {
          case 'status':
            return state;
          case 'generate':
            return {'code': code};
          case 'sources':
            return {
              'sources': [source],
            };
          case 'put':
            backed = true;
            return {
              'enabled': true,
              'revision': 1,
              'entries': [source],
            };
          case 'unlock':
            if (delayedUnlock != null) return delayedUnlock!.future;
            return {
              ...state,
              'entries': [source],
            };
        }
        throw StateError('意外的备份请求。');
      case 'groups':
        return {};
      case 'models':
        return {
          'entitlements': {
            'label': '基础版',
            'deviceLimit': 8,
            'groupLimit': 10,
            'dailyTokens': 0,
            'cloud': false,
            ...plan,
          },
          'models': [],
          'profile': {
            'accountId': 'account-A',
            'revision': 5,
            'mode': 'local',
            'allowedHostIds': ['desktop-A', 'desktop-B'],
            'dailyTokens': 100,
            'perRunTokens': 10,
          },
        };
      case 'saveProfile':
        return {
          ...groupMap(message['profile']),
          'accountId': 'account-A',
          'revision': 6,
        };
      case 'releaseTask':
        return null;
      default:
        throw StateError('请求不在测试范围');
    }
  }

  Future<void> open(
    WidgetTester tester, {
    Widget? page,
    Size size = const Size(390, 844),
  }) async {
    await tester.binding.setSurfaceSize(size);
    addTearDown(() => tester.binding.setSurfaceSize(null));
    addTearDown(changes.close);
    await tester.pumpWidget(
      ProviderScope(
        overrides: [
          remoteReceiptsProvider.overrideWithValue(receipts),
          connectClientProvider.overrideWithValue(
            ConnectClient(send, changes.stream),
          ),
        ],
        child: MaterialApp(
          theme: buildIosTheme(),
          home: page ?? const ConnectDashboard(),
        ),
      ),
    );
    await tester.pumpAndSettle();
  }

  Future<void> press(WidgetTester tester, Finder target) async {
    await tester.ensureVisible(target);
    await tester.tap(target);
    await tester.pumpAndSettle();
  }

  Future<void> confirm(WidgetTester tester) async {
    await press(tester, find.text('同名主机 · ktop-A'));
    await press(tester, find.text('待运行的任务'));
    await press(tester, find.text('启动'));
    expect(find.text('启动「待运行的任务」？'), findsOneWidget);
    expect(find.textContaining('同名账号 · ount-A → 同名主机 · ktop-A'), findsWidgets);
    expect(find.textContaining('本账号的电脑执行'), findsWidgets);
  }

  Future<void> dispose(WidgetTester tester) async {
    await tester.pumpWidget(const SizedBox.shrink());
    await tester.pumpAndSettle();
  }
}

void main() {
  Widget collaboration() => DesktopCollaboration(
    visible: true,
    onCanPop: (_) {},
    onTakeLocal: (_) {},
  );

  test(
    'restore only requests accounts on the active embedded engine',
    () async {
      final calls = <GroupJson>[];
      final restore = Completer<GroupJson>();
      final client = ConnectClient((request) {
        calls.add(request);
        return restore.future;
      }, const Stream.empty());
      Future<void> connect(String host, int? embeddedPort) =>
          client.restoreEmbeddedAccounts(
            host: host,
            port: 1234,
            embeddedPort: embeddedPort,
          );
      await connect('127.0.0.1', null);
      await connect('127.0.0.1', 1235);
      await connect('external.example.test', 1234);
      expect(calls, isEmpty);
      final started = connect('127.0.0.1', 1234);
      expect(calls, [
        {'op': 'accounts'},
      ]);
      restore.completeError(StateError('暂时无法读取账号'));
      await started;
    },
  );

  test('region selection needs no extra permission or manual setup', () {
    String region(String? code, int hours) =>
        connectRegionFor(code, Duration(hours: hours));
    expect(region('US', -8), 'wnam');
    expect(region('CA', -4), 'enam');
    expect(region('BR', -3), 'sam');
    expect(region('DE', 2), 'weur');
    expect(region('FI', 3), 'eeur');
    expect(region('ZA', 2), 'afr');
    expect(region('AE', 4), 'me');
    expect(region('AU', 10), 'oc');
    expect(region('CN', 8), 'apac');
    expect(region('US', 8), 'apac');
    expect(region(null, 9), 'apac');
  });

  testWidgets(
    'dedicated sign-in offers browser confirmation without network choices',
    (tester) async {
      final f = _Fixture()..accounts = [];
      await f.open(
        tester,
        page: ConnectSignInPage(ConnectIndex(await f.send({'op': 'accounts'}))),
      );
      expect(find.textContaining('中继'), findsNothing);
      expect(find.textContaining('亚太'), findsNothing);
      expect(find.byType(CupertinoTextField), findsNothing);
      expect(find.textContaining('配对'), findsNothing);
      expect(find.textContaining('设备注册'), findsNothing);
      expect(f.calls.where((m) => m['op'] == 'login'), isEmpty);
      await f.press(tester, find.text('登录账号').last);
      final login = f.calls.singleWhere((m) => m['op'] == 'login');
      expect(
        login['region'],
        connectRegionFor(
          tester.platformDispatcher.locale.countryCode,
          DateTime.now().timeZoneOffset,
        ),
      );
      expect(login.keys, unorderedEquals(['name', 'region', 'op']));
      await f.dispose(tester);
    },
  );

  testWidgets('account keeps key sync and groups, cloud plans are opt in', (
    tester,
  ) async {
    final f = _Fixture()..accounts = ['A'];
    await f.open(tester, page: collaboration(), size: const Size(390, 1400));
    expect(find.textContaining('亚太'), findsNothing);
    expect(find.textContaining('中继'), findsNothing);
    expect(find.textContaining('订阅'), findsNothing);
    await f.press(tester, find.text('账号管理与群聊'));
    expect(find.text('密钥同步'), findsOneWidget);
    expect(find.text('设置同步'), findsOneWidget);
    expect(find.text('创建在线群'), findsOneWidget);
    expect(find.text('加入群聊'), findsOneWidget);
    expect(find.text('添加设备'), findsNothing);
    expect(find.textContaining('配对'), findsNothing);
    expect(find.text('接受主机共享'), findsOneWidget);
    expect(find.byIcon(CupertinoIcons.viewfinder), findsOneWidget);
    expect(
      find.text('模型与订阅'),
      connectPlansEnabled ? findsOneWidget : findsNothing,
    );
    expect(find.text('模型与额度'), findsNothing);
    expect(find.text('官网管理订阅'), findsNothing);
    expect(find.textContaining('Token 余额'), findsNothing);
    expect(f.calls.where((m) => m['op'] == 'models'), isEmpty);
    await f.dispose(tester);
  });

  testWidgets('rename updates only the selected account and its dashboard', (
    tester,
  ) async {
    final f = _Fixture();
    await f.open(tester, size: const Size(320, 568));
    await f.press(tester, find.text('账号管理与群聊').first);
    await f.press(tester, find.text('修改用户名'));
    final field = find.byWidgetPredicate(
      (w) => w is CupertinoTextField && w.placeholder == '用户名',
    );
    expect(tester.widget<CupertinoTextField>(field).controller!.text, '同名账号');
    for (final invalid in ['同名账号 ', '   ', '名字\u200b', '🐼' * 31]) {
      await tester.enterText(field, invalid);
      await tester.pump();
      final save = find.widgetWithText(CupertinoButton, '保存');
      expect(tester.widget<CupertinoButton>(save).onPressed, isNull);
    }
    await tester.enterText(field, '取消编辑');
    await tester.tap(find.text('取消'));
    await tester.pumpAndSettle();
    expect(f.calls.where((m) => m['op'] == 'renameAccount'), isEmpty);
    await tester.tap(find.text('修改用户名'));
    await tester.pumpAndSettle();
    await tester.enterText(field, '  摘星水獭  ');
    await tester.pump();
    await tester.tap(find.text('保存'));
    await tester.pumpAndSettle();
    expect(f.calls.singleWhere((m) => m['op'] == 'renameAccount'), {
      'op': 'renameAccount',
      'spaceId': 'space-A',
      'previousName': '同名账号',
      'name': '摘星水獭',
    });
    expect(find.text('用户名已更新。'), findsOneWidget);
    expect(find.text('摘星水獭 · ount-A'), findsOneWidget);
    expect(find.text('手机'), findsOneWidget);
    expect(find.text('account-A'), findsOneWidget);
    await f.press(tester, find.byIcon(CupertinoIcons.chevron_left));
    expect(find.text('摘星水獭 · ount-A'), findsNWidgets(2));
    expect(find.text('同名账号 · ount-B'), findsNWidgets(2));
    f.names['space-A'] = '远方的兔子';
    f.changes.add({'directory': true, 'spaceId': 'space-A'});
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 300));
    await tester.pumpAndSettle();
    expect(find.text('远方的兔子 · ount-A'), findsNWidgets(2));
    await f.dispose(tester);
  });

  testWidgets('rename conflict refreshes the account and never retries', (
    tester,
  ) async {
    final f = _Fixture()..accounts = ['A'];
    await f.open(tester);
    await f.press(tester, find.text('账号管理与群聊'));
    await f.press(tester, find.text('修改用户名'));
    await tester.enterText(find.byType(CupertinoTextField).first, '新名字');
    await tester.pump();
    f.names['space-A'] = '网页上的名字';
    await f.press(tester, find.text('保存'));
    expect(find.text('网页上的名字 · ount-A'), findsOneWidget);
    expect(find.text('用户名已变更，请刷新。'), findsOneWidget);
    expect(find.text('新名字'), findsOneWidget);
    expect(f.calls.where((m) => m['op'] == 'renameAccount'), hasLength(1));
    await f.press(tester, find.text('取消'));
    expect(find.text('网页上的名字'), findsOneWidget);
    await f.dispose(tester);
  });

  testWidgets(
    'collaboration starts login once, discovers the computer and waits for this phone’s grant',
    (tester) async {
      final f = _Fixture()
        ..accounts = []
        ..otherPhone = true
        ..rooms = true;
      await f.open(tester, page: collaboration(), size: const Size(320, 568));
      expect(find.text('账号与主机'), findsOneWidget);
      expect(find.text('连接项目'), findsOneWidget);
      expect(find.text('电脑任务'), findsOneWidget);
      expect(find.textContaining('登录'), findsNothing);
      expect(find.textContaining('中继'), findsNothing);
      expect(find.textContaining('配对'), findsNothing);
      expect(find.byIcon(CupertinoIcons.viewfinder), findsNothing);
      await f.press(tester, find.text('连接电脑'));
      expect(f.calls.where((m) => m['op'] == 'login'), hasLength(1));
      expect(find.text('无法打开受信任的登录页面。'), findsOneWidget);
      expect(find.text('1234 5678 9012'), findsOneWidget);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
      await tester.pump(const Duration(milliseconds: 300));
      await tester.pumpAndSettle();
      expect(f.calls.where((m) => m['op'] == 'finish'), hasLength(1));
      expect(find.text('待授权'), findsOneWidget);
      await f.press(tester, find.text('同名主机 · ktop-A'));
      expect(find.textContaining('左下角用户头像 → 用户设置'), findsOneWidget);
      expect(find.text('ABCD 1234 7890'), findsOneWidget);
      expect(f.calls.where((m) => m['op'] == 'task'), isEmpty);
      f.otherPhone = false;
      f.changes.add({'directory': true, 'spaceId': 'space-A'});
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 300));
      await tester.pumpAndSettle();
      expect(find.text('ABCD 1234 7890'), findsNothing);
      expect(find.text('可操作'), findsOneWidget);
      await f.press(tester, find.text('同名主机 · ktop-A'));
      expect(find.text('启动任务'), findsOneWidget);
      await f.press(tester, find.text('电脑群聊'));
      expect(f.calls.last['request']['op'], 'rooms');
      expect(f.calls.last['spaceId'], 'space-A');
      await f.dispose(tester);
    },
  );

  testWidgets(
    'adding another account starts browser login and selects newly discovered hosts',
    (tester) async {
      final f = _Fixture()..accounts = ['B'];
      await f.open(tester, size: const Size(320, 568));
      await f.press(tester, find.text('添加账号'));
      expect(find.byIcon(CupertinoIcons.viewfinder), findsNothing);
      expect(find.byType(CupertinoTextField), findsNothing);
      expect(find.textContaining('设备注册'), findsNothing);
      expect(find.text('登录账号'), findsNothing);
      expect(f.calls.last['op'], 'login');
      expect(find.text('1234 5678 9012'), findsOneWidget);
      await tester.pump(const Duration(seconds: 4));
      await tester.pumpAndSettle();
      expect(find.text('同名主机 · ktop-A'), findsOneWidget);
      expect(find.text('同名主机 · ktop-B'), findsNothing);
      await f.press(tester, find.text('全部'));
      expect(find.text('同名主机 · ktop-B'), findsOneWidget);
      expect(f.calls.where((m) => m['op'] == 'login'), hasLength(1));
      await f.dispose(tester);
    },
  );

  testWidgets(
    'returning account selects the existing space and refreshes its hosts',
    (tester) async {
      final f = _Fixture()..finishAccount = 'B';
      await f.open(tester);
      await f.press(
        tester,
        find.byKey(
          const ValueKey<(String, String?)>(('account-filter', 'space-A')),
        ),
      );
      expect(find.text('同名主机 · ktop-B'), findsNothing);
      await f.press(tester, find.text('添加账号'));
      await tester.pump(const Duration(seconds: 4));
      await tester.pumpAndSettle();
      expect(f.accounts, ['A', 'B']);
      expect(find.text('同名主机 · ktop-A'), findsNothing);
      expect(find.text('同名主机 · ktop-B'), findsOneWidget);
      expect(
        f.calls.where(
          (m) => m['op'] == 'directory' && m['spaceId'] == 'space-B',
        ),
        hasLength(2),
      );
      await f.dispose(tester);
    },
  );

  testWidgets(
    'restored browser login retries without a URL and can finish on another space',
    (tester) async {
      final f = _Fixture()
        ..accounts = ['A']
        ..pending = _resumedLogin()
        ..waiting = true
        ..finishAccount = 'B';
      await f.open(tester);
      await f.press(tester, find.text('继续连接'));
      await tester.pump(const Duration(milliseconds: 300));
      await tester.pumpAndSettle();
      expect(find.text('正在检查上次连接'), findsOneWidget);
      expect(find.text('打开浏览器'), findsNothing);
      expect(find.textContaining('配对'), findsNothing);
      expect(find.text('1234 5678 9012'), findsNothing);
      expect(find.text('取消本次连接'), findsOneWidget);
      expect(f.calls.where((m) => m['op'] == 'login'), isEmpty);
      expect(
        f.calls.singleWhere((m) => m['op'] == 'finish')['spaceId'],
        'pending-session',
      );
      f.finishError = '连接暂时中断';
      await f.press(tester, find.text('刷新确认状态'));
      expect(find.text('连接暂时中断'), findsOneWidget);
      expect(find.text('取消本次连接'), findsOneWidget);
      f.finishError = null;
      f.waiting = false;
      await f.press(tester, find.text('刷新确认状态'));
      expect(find.text('同名主机 · ktop-A'), findsNothing);
      expect(find.text('同名主机 · ktop-B'), findsOneWidget);
      await f.dispose(tester);
    },
  );

  for (final expired in [false, true]) {
    testWidgets('cancel a restored browser login (expired: $expired)', (
      tester,
    ) async {
      final f = _Fixture()
        ..accounts = []
        ..pending = {..._resumedLogin(), if (expired) 'expiresAt': 1}
        ..waiting = true;
      await f.open(tester);
      await f.press(tester, find.text('查看确认状态'));
      if (expired) {
        expect(find.text('连接已过期'), findsOneWidget);
        expect(find.text('刷新确认状态'), findsNothing);
        expect(f.calls.where((m) => m['op'] == 'finish'), isEmpty);
      }
      await f.press(tester, find.text('取消本次连接'));
      expect(
        f.calls.singleWhere((m) => m['op'] == 'cancel')['spaceId'],
        'pending-session',
      );
      expect(find.text('连接电脑'), findsOneWidget);
      final count = f.calls.length;
      await tester.pump(const Duration(seconds: 15));
      expect(f.calls, hasLength(count));
      await f.dispose(tester);
    });
  }

  testWidgets('revoked binding stops polling and explains how to reconnect', (
    tester,
  ) async {
    const why = '该账号在本机的授权已失效，请先从本机移除旧账号，再重新连接。';
    final f = _Fixture()
      ..accounts = ['A']
      ..finishError = why;
    await f.open(tester);
    await f.press(tester, find.text('添加账号'));
    await tester.pump(const Duration(seconds: 4));
    await tester.pumpAndSettle();
    expect(find.text(why), findsOneWidget);
    expect(find.text('取消本次连接'), findsNothing);
    expect(find.text('重新连接'), findsNothing);
    await tester.pump(const Duration(seconds: 25));
    expect(f.calls.where((m) => m['op'] == 'finish'), hasLength(1));
    await f.press(tester, find.text('返回主机列表'));
    expect(find.text('添加账号'), findsOneWidget);
    await f.dispose(tester);
  });

  testWidgets(
    'filters and switches between same-name hosts without sharing controls',
    (tester) async {
      final f = _Fixture();
      await f.open(tester, page: collaboration(), size: const Size(320, 568));
      await f.press(
        tester,
        find.byKey(
          const ValueKey<(String, String?)>(('account-filter', 'space-A')),
        ),
      );
      expect(find.text('同名主机 · ktop-B'), findsNothing);
      await f.press(tester, find.text('同名主机 · ktop-A'));
      expect(find.text('启动任务'), findsOneWidget);
      expect(find.text('电脑群聊'), findsNothing);
      await f.press(tester, find.text('切换电脑'));
      await f.press(
        tester,
        find.byKey(
          const ValueKey<(String, String?)>(('account-filter', 'space-B')),
        ),
      );
      expect(find.text('同名主机 · ktop-A'), findsNothing);
      await f.press(tester, find.text('同名主机 · ktop-B'));
      expect(find.text('启动任务'), findsNothing);
      expect(find.textContaining('仅查看'), findsOneWidget);
      expect(f.calls.where((m) => m['op'] == 'task').map((m) => m['spaceId']), [
        'space-A',
        'space-B',
      ]);
      expect(
        f.calls.where((m) => m['op'] == 'releaseTask').single['peerId'],
        'desktop-A',
      );
      await f.dispose(tester);
    },
  );

  testWidgets(
    'task shortcut keeps confirmation and a pending receipt can be checked without resending',
    (tester) async {
      final f = _Fixture()
        ..actions = ['stop', 'steer']
        ..loseResponse = true
        ..receipt = 'pending';
      await f.open(tester, size: const Size(320, 568));
      await f.press(tester, find.text('同名主机 · ktop-A'));
      await f.press(tester, find.text('补充指令'));
      expect(find.text('补充要求'), findsOneWidget);
      expect(f.calls.where((m) => m['request']?['op'] == 'command'), isEmpty);
      await tester.enterText(
        find.descendant(
          of: find.byType(CupertinoAlertDialog),
          matching: find.byType(CupertinoTextField),
        ),
        '保留原始文件',
      );
      await tester.pump();
      await f.press(tester, find.text('发送'));
      expect(find.textContaining('请勿重复执行'), findsOneWidget);
      f.receipt = 'accepted';
      await f.press(tester, find.text('查询回执'));
      expect(find.textContaining('已核对回执'), findsOneWidget);
      final command = f.calls.singleWhere(
        (m) => m['request']?['op'] == 'command',
      );
      expect(command['request']['text'], '保留原始文件');
      expect(command['request']['action'], 'steer');
      final receipts = f.calls.where((m) => m['request']?['op'] == 'receipt');
      expect(receipts, hasLength(2));
      for (final receipt in receipts) {
        expect(receipt['request']['ticket'], command['request']['ticket']);
        expect(receipt['peerId'], command['peerId']);
      }
      await f.dispose(tester);
    },
  );

  testWidgets(
    'pro keeps one-time balance separate from the daily ceiling and offers no trial',
    (tester) async {
      final f = _Fixture()
        ..plan = {
          'plan': 'pro',
          'tokenBalance': 1234567,
          'dailyTokens': 50000,
          'gatewayEnabled': false,
        };
      await f.open(
        tester,
        page: ConnectModelsPage(ConnectAccount(_entry('A')), _directory('A')),
        size: const Size(320, 568),
      );
      expect(find.text('专业版'), findsOneWidget);
      expect(find.textContaining('每日上限 50,000 Token'), findsOneWidget);
      expect(find.text('1,234,567 Token'), findsOneWidget);
      expect(find.textContaining('申请体验'), findsNothing);
      expect(find.textContaining('云端推理与扣费尚未开启'), findsOneWidget);
      await f.dispose(tester);
    },
  );

  test('scanner only accepts one-time codes and rejects URL payloads', () {
    expect(
      parseConnectCode(' abcD 1234-56ef 7890-0123 '),
      'ABCD-1234-56EF-7890-0123',
    );
    for (final value in [
      null,
      '1234',
      'https://example.test/ABCD123456EF78900123',
      'ABCD123456EF78900123extra',
    ]) {
      expect(parseConnectCode(value), isNull);
    }
  });
  test(
    'recovery seed QR and pairing codes are disjoint, URLs never accepted',
    () {
      final code = 'WBPQ1-${'A' * 86}';
      expect(parseRecoveryCode(' $code '), code);
      expect(parseConnectCode(code), isNull);
      for (final other in [
        '0123-4567-89AB-CDEF-0123',
        'https://example.test/$code',
        '${code}AA',
        code.toLowerCase(),
        'WBPQ1-${'B' * 86}',
      ]) {
        expect(parseRecoveryCode(other), isNull);
      }
    },
  );
  testWidgets(
    'vault upload requires consent, idle and app inactivity discard recovery state',
    (tester) async {
      final f = _Fixture();
      await f.open(
        tester,
        page: ConnectVaultPage(ConnectAccount(_entry('A'))),
        size: const Size(320, 560),
      );
      Future<void> press(String s) async {
        if (s != '示例供应商') return f.press(tester, find.text(s));
        // The spinner stays active while waiting for the user's consent.
        final row = find.text(s);
        await tester.ensureVisible(row);
        await tester.tap(row);
        await tester.pump();
        await tester.pump(const Duration(milliseconds: 450));
        expect(find.text('确认备份'), findsOneWidget);
      }

      await press('创建恢复码');
      expect(find.text(f.code), findsOneWidget);
      expect(f.calls.map((r) => r['action']), ['status', 'generate']);
      await press('显示恢复码二维码');
      await press('我已安全保存恢复码');
      expect(find.text(f.code), findsNothing);
      await press('示例供应商');
      await press('取消');
      expect(f.backed, false);
      await press('示例供应商');
      await press('确认备份');
      expect(f.backed, true);
      final put = f.calls.singleWhere((r) => r['action'] == 'put');
      expect(put['spaceId'], 'space-A');
      expect(put['expectedUrl'], f.source['baseUrl']);
      expect(put.containsKey('source'), false);
      expect(put.containsKey('apiKey'), false);
      await press('查看恢复码');
      expect(find.text(f.code), findsOneWidget);
      await tester.pump(const Duration(minutes: 5, seconds: 1));
      await tester.pumpAndSettle();
      expect(find.text(f.code), findsNothing);
      expect(find.text('解锁'), findsOneWidget);
      f.delayedUnlock = Completer<GroupJson>();
      await tester.enterText(find.byType(CupertinoTextField), f.code);
      await tester.ensureVisible(find.text('解锁'));
      await tester.tap(find.text('解锁'));
      await tester.pump();
      expect(f.calls.last['action'], 'unlock');
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
      f.delayedUnlock!.complete({
        'enabled': true,
        'revision': 1,
        'entries': [f.source],
      });
      await tester.pumpAndSettle();
      expect(find.text('导入本机'), findsNothing);
      expect(
        tester
            .widget<CupertinoTextField>(find.byType(CupertinoTextField))
            .controller!
            .text,
        isEmpty,
      );
      expect(tester.takeException(), isNull);
      await f.dispose(tester);
    },
  );

  test('a trusted session checks the exact pair, revision and scope', () async {
    final account = ConnectAccount(_entry('A'));
    final device = {..._host('A'), 'grant': null, 'trust': _trust()};
    expect(ConnectTarget.trusted(account, device), isTrue);
    expect(ConnectTarget.available(account, device), isFalse);
    expect(ConnectTarget.trusted(ConnectAccount(_entry('B')), device), isFalse);
    for (final patch in [
      {'accountId': 'account-B'},
      {'id': 'another'},
      {'kind': 'mobile'},
      {
        'trust': {..._trust(), 'phone': 'phone-B'},
      },
      {
        'trust': {..._trust(), 'project': 'a' * 64, 'shareTeam': true},
      },
    ]) {
      expect(ConnectTarget.trusted(account, {...device, ...patch}), isFalse);
    }
    for (final patch in [
      {'host': 'another'},
      {'phone': 'phone-B'},
      {'control': false},
      {'shareTeam': true},
      {'shareRooms': true},
      {'project': 'f' * 64},
      {'trustVersion': 'changed'},
      {'expiresAt': 0},
      {'expiresAt': _expires},
    ]) {
      final client = ConnectClient(
        (_) async => {..._session(), ...patch},
        const Stream.empty(),
      );
      await expectLater(
        client.openTrustedSession(account, device),
        throwsStateError,
      );
    }
    final grant = _session();
    final active = {...device, 'grant': grant};
    final target = ConnectTarget(account, active);
    expect(target.matches(active), isTrue);
    expect(target.matches({...active, 'trust': null}), isFalse);
    expect(target.matches({...active, 'safetyCode': 'changed'}), isFalse);
  });

  testWidgets(
    'trusted phones connect on tap and disconnect without forgetting',
    (tester) async {
      final f = _Fixture()
        ..trusted = true
        ..accounts = ['A'];
      await f.open(tester, size: const Size(320, 568));
      expect(find.textContaining('轻点连接'), findsOneWidget);
      expect(f.calls.where((c) => c['op'] == 'openTrustedSession'), isEmpty);
      await f.press(tester, find.text('同名主机 · ktop-A'));
      expect(f.calls.singleWhere((c) => c['op'] == 'openTrustedSession'), {
        'op': 'openTrustedSession',
        'spaceId': 'space-A',
        'peerId': 'desktop-A',
        'safetyCode': 'ABCD 4321 6789',
        'trustVersion': 'consent-A',
      });
      expect(
        f.calls.lastWhere((c) => c['op'] == 'task')['version'],
        'session-A',
      );
      await f.press(tester, find.text('结束连接'));
      expect(find.textContaining('仍信任本手机'), findsOneWidget);
      await f.press(tester, find.text('结束连接').last);
      expect(find.textContaining('轻点连接'), findsOneWidget);
      expect(f.calls.any((c) => c['op'] == 'unshare'), isFalse);
      await f.press(tester, find.text('账号管理与群聊'));
      await tester.scrollUntilVisible(
        find.text('同名主机'),
        160,
        scrollable: find
            .descendant(
              of: find.byType(ListView),
              matching: find.byType(Scrollable),
            )
            .first,
      );
      await tester.pumpAndSettle();
      await f.press(tester, find.text('同名主机'));
      await f.press(tester, find.text('取消信任'));
      await f.press(tester, find.text('取消信任').last);
      expect(f.calls.singleWhere((c) => c['op'] == 'unshare'), {
        'op': 'unshare',
        'spaceId': 'space-A',
        'peerId': 'desktop-A',
      });
      await f.dispose(tester);
    },
  );

  testWidgets('a delayed tap cannot open a different account or a hidden app', (
    tester,
  ) async {
    final f = _Fixture()
      ..trusted = true
      ..opening = Completer<GroupJson>();
    await f.open(tester);
    final host = find.text('同名主机 · ktop-A');
    await tester.tap(host);
    await tester.tap(host);
    await tester.pump();
    expect(f.calls.where((c) => c['op'] == 'openTrustedSession'), hasLength(1));
    await f.press(
      tester,
      find.byKey(
        const ValueKey<(String, String?)>(('account-filter', 'space-B')),
      ),
    );
    f.opening!.complete(_session());
    await tester.pumpAndSettle();
    expect(f.calls.where((c) => c['op'] == 'task'), isEmpty);
    await f.press(
      tester,
      find.byKey(
        const ValueKey<(String, String?)>(('account-filter', 'space-A')),
      ),
    );
    f.opening = Completer<GroupJson>();
    await tester.tap(host);
    await tester.pump();
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
    f.opening!.complete(_session());
    await tester.pumpAndSettle();
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
    await tester.pumpAndSettle();
    expect(f.calls.where((c) => c['op'] == 'task'), isEmpty);
    await f.dispose(tester);
  });

  test('unusable or swapped targets are rejected', () async {
    final account = ConnectAccount(_entry('A'));
    expect(() => ConnectTarget(account, _host('B')), throwsStateError);
    for (final patch in [
      {'online': false},
      {'kind': 'mobile'},
      {'id': 'other'},
    ]) {
      expect(
        () => ConnectTarget(account, {..._host('A'), ...patch}),
        throwsStateError,
      );
    }
    final client = ConnectClient(
      (_) async => _directory('B'),
      const Stream.empty(),
    );
    await expectLater(client.directory(account), throwsStateError);
  });
  testWidgets(
    'groups same-name devices by account, isolates failed reads and restores on event',
    (tester) async {
      final f = _Fixture()..offline = true;
      await f.open(tester, size: const Size(320, 568));
      expect(find.text('账号暂时离线'), findsOneWidget);
      expect(find.text('同名主机 · ktop-A'), findsOneWidget);
      expect(find.text('同名主机 · ktop-B'), findsNothing);
      f.offline = false;
      f.changes.add({'spaceId': 'space-B', 'directory': true});
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 300));
      await tester.pumpAndSettle();
      expect(find.text('同名主机 · ktop-B'), findsOneWidget);
      expect(find.textContaining('共享自 ount-X'), findsOneWidget);
      expect(
        f.calls.where(
          (m) => m['op'] == 'directory' && m['spaceId'] == 'space-A',
        ),
        hasLength(1),
      );
      await f.press(tester, find.text('同名主机 · ktop-B'));
      expect(f.calls.last['version'], 'grant-B');
      expect(find.textContaining('主机所有者 · ount-X'), findsWidgets);
      await f.dispose(tester);
    },
  );
  testWidgets(
    'cold start after dispatch reactivates the grant and checks only the stored ticket',
    (tester) async {
      final first = _Fixture()..delayedCommand = Completer<GroupJson>();
      await first.open(tester);
      await first.confirm(tester);
      await tester.tap(find.text('启动'));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 500));
      final queued = await first.receipts.read(_targetA(), 'task');
      expect(queued.single.ticket, 't-space-A');
      expect(
        first.calls.where((c) => c['request']?['op'] == 'command'),
        hasLength(1),
      );
      await first.dispose(tester);
      first.delayedCommand!.complete({'ok': true});
      await tester.pump();
      // Only the receipt ledger survives. A new directory issues a different
      // command ticket even though the saved host grant is still valid.
      final next = _Fixture()
        ..receipts = first.receipts
        ..taskTicket = 'replacement';
      await next.open(tester);
      await next.press(tester, find.text('同名主机 · ktop-A'));
      expect(
        next.calls.where((c) => c['op'] == 'task').map((c) => c['request']),
        [
          {'op': 'list'},
          {'op': 'receipt', 'ticket': 't-space-A'},
          {'op': 'list'},
        ],
      );
      expect(find.textContaining('已核对回执'), findsOneWidget);
      expect(await next.receipts.read(_targetA(), 'task'), isEmpty);
      await next.dispose(tester);
    },
  );
  testWidgets(
    'resuming shared chats does not resurrect a task that the nested monitor verified',
    (tester) async {
      final f = _Fixture()
        ..shareChats = true
        ..receipt = 'unknown';
      final target = _targetA();
      await f.receipts.begin(
        target,
        const RemoteReceipt(kind: 'task', ticket: 'old'),
      );
      await f.open(
        tester,
        page: DesktopTasksPage(
          target: target,
          conversationBuilder: (_, _) => const Text('共享对话'),
        ),
      );
      expect(find.text('共享对话'), findsOneWidget);
      await f.receipts.finish(target, 'old');
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
      await tester.pump();
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
      await tester.pumpAndSettle();
      expect(find.text('共享对话'), findsOneWidget);
      expect(
        f.calls.where((c) => c['op'] == 'task').map((c) => c['request']['op']),
        ['list', 'receipt', 'list'],
      );
      await f.dispose(tester);
    },
  );
  testWidgets(
    'manual refresh never unlocks an unknown command without explicit verification',
    (tester) async {
      final f = _Fixture()..receipt = 'unknown';
      await f.receipts.begin(
        _targetA(),
        const RemoteReceipt(kind: 'task', ticket: 'original'),
      );
      await f.open(tester);
      await f.press(tester, find.text('同名主机 · ktop-A'));
      expect(find.text('待运行的任务'), findsNothing);
      expect(find.text('重新读取'), findsNothing);
      await f.press(tester, find.bySemanticsLabel('刷新任务'));
      await f.press(tester, find.text('已在电脑上核实'));
      await f.press(tester, find.text('继续等回执'));
      expect(
        (await f.receipts.read(_targetA(), 'task')).single.ticket,
        'original',
      );
      expect(find.text('待运行的任务'), findsNothing);
      await f.press(tester, find.text('已在电脑上核实'));
      await f.press(tester, find.text('已核实，解除等待'));
      expect(await f.receipts.read(_targetA(), 'task'), isEmpty);
      expect(find.text('待运行的任务'), findsOneWidget);
      expect(f.calls.where((c) => c['request']?['op'] == 'command'), isEmpty);
      for (final call in f.calls.where(
        (c) => c['request']?['op'] == 'receipt',
      )) {
        expect(call['request']['ticket'], 'original');
      }
      await f.dispose(tester);
    },
  );
  testWidgets(
    'a trusted controller can be reactivated once for a lost response without replaying',
    (tester) async {
      final f = _Fixture()
        ..trusted = true
        ..session = _session()
        ..loseResponse = true
        ..staleReceipts = 1;
      await f.open(tester);
      await f.confirm(tester);
      await f.press(tester, find.text('启动'));
      expect(
        f.calls.where((c) => c['op'] == 'task').map((c) => c['request']['op']),
        ['list', 'command', 'receipt', 'list', 'receipt', 'list'],
      );
      expect(find.textContaining('已核对回执'), findsOneWidget);
      await f.dispose(tester);
    },
  );
  testWidgets(
    'a concurrent claim wins over fresh actions and a roster outage retains it',
    (tester) async {
      final f = _Fixture()..receipt = 'pending';
      await f.open(tester);
      await f.confirm(tester);
      await f.receipts.begin(
        _targetA(),
        const RemoteReceipt(kind: 'task', ticket: 'other'),
      );
      await f.press(tester, find.text('启动'));
      expect(f.calls.where((c) => c['request']?['op'] == 'command'), isEmpty);
      expect(find.textContaining('请勿重复执行'), findsOneWidget);
      expect(find.text('已在电脑上核实'), findsNothing);
      f.directoryUnavailable = true;
      f.changes.add({'spaceId': 'space-A', 'directory': true});
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 300));
      await tester.pumpAndSettle();
      expect(find.textContaining('设备离线'), findsOneWidget);
      expect(
        (await f.receipts.read(_targetA(), 'task')).single.ticket,
        'other',
      );
      await f.dispose(tester);
    },
  );
  testWidgets(
    'a failed local read or claim blocks sending and a failed cleanup keeps the ticket',
    (tester) async {
      final store = _UnavailableStorage()..failRead = true;
      final f = _Fixture()..receipts = store;
      await f.open(tester);
      await f.press(tester, find.text('同名主机 · ktop-A'));
      expect(find.textContaining('无法读取本机操作回执'), findsOneWidget);
      expect(find.text('待运行的任务'), findsNothing);
      store.failRead = false;
      store.failBegin = true;
      await f.press(tester, find.text('重新读取'));
      await f.press(tester, find.text('启动任务'));
      await f.press(tester, find.text('启动'));
      expect(find.textContaining('未发送操作'), findsOneWidget);
      expect(f.calls.where((c) => c['request']?['op'] == 'command'), isEmpty);
      store.failBegin = false;
      store.failFinish = true;
      await f.press(tester, find.text('重新读取'));
      await f.press(tester, find.text('启动任务'));
      await f.press(tester, find.text('启动'));
      expect((await store.read(_targetA(), 'task')).single.ticket, 't-space-A');
      expect(find.text('启动任务'), findsNothing);
      store.failFinish = false;
      await tester.pump(const Duration(seconds: 3));
      await tester.pumpAndSettle();
      expect(await store.read(_targetA(), 'task'), isEmpty);
      expect(find.textContaining('已核对回执'), findsOneWidget);
      expect(
        f.calls.where((c) => c['request']?['op'] == 'command'),
        hasLength(1),
      );
      await f.dispose(tester);
    },
  );
  testWidgets(
    'resuming during a command checks its receipt and drops late replies',
    (tester) async {
      final f = _Fixture()..delayedCommand = Completer<GroupJson>();
      await f.open(tester);
      await f.confirm(tester);
      await tester.tap(find.text('启动'));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 500));
      expect(f.calls.last['request']['op'], 'command');
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
      await tester.pump();
      expect(find.text('待运行的任务'), findsNothing);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
      await tester.pumpAndSettle();
      f.delayedCommand!.complete({'ok': true});
      await tester.pumpAndSettle();
      expect(find.textContaining('已核对回执'), findsOneWidget);
      expect(
        f.calls.where((m) => m['op'] == 'task').map((m) => m['request']['op']),
        ['list', 'command', 'receipt', 'list'],
      );
      await f.dispose(tester);
    },
  );

  testWidgets(
    'expired trusted sessions reopen on demand without new approval',
    (tester) async {
      final f = _Fixture()
        ..accounts = ['A']
        ..trusted = true
        ..session = _session()
        ..remainingSeconds = 0;
      await f.open(tester);
      await f.press(tester, find.text('同名主机 · ktop-A'));
      expect(find.textContaining('本次连接已结束'), findsOneWidget);
      expect(find.text('待运行的任务'), findsNothing);
      expect(f.calls.where((c) => c['op'] == 'openTrustedSession'), isEmpty);
      f.session = {..._session(), 'expiresAt': 0};
      f.remainingSeconds = 900;
      await f.press(tester, find.text('返回主机列表'));
      expect(find.textContaining('轻点连接'), findsOneWidget);
      await f.press(tester, find.text('同名主机 · ktop-A'));
      expect(
        f.calls.where((c) => c['op'] == 'openTrustedSession'),
        hasLength(1),
      );
      expect(find.text('待运行的任务'), findsOneWidget);
      await f.dispose(tester);
    },
  );

  testWidgets(
    'expired remote grant retires task controls and points to user settings',
    (tester) async {
      final f = _Fixture()..remainingSeconds = 0;
      await f.open(tester);
      await f.press(tester, find.text('同名主机 · ktop-A'));
      expect(find.textContaining('电脑授权已到期'), findsOneWidget);
      expect(find.textContaining('左下角用户头像 → 用户设置'), findsOneWidget);
      expect(find.text('重新读取'), findsNothing);
      expect(find.text('待运行的任务'), findsNothing);
      await f.press(tester, find.text('返回主机列表'));
      expect(find.text('同名主机 · ktop-A'), findsOneWidget);
      await f.dispose(tester);
    },
  );

  for (final op in ['list', 'command', 'receipt']) {
    testWidgets('authorization denied on $op retires the original grant', (
      tester,
    ) async {
      final f = _Fixture()
        ..deniedOp = op
        ..loseResponse = op == 'receipt';
      await f.open(tester);
      if (op == 'list') {
        await f.press(tester, find.text('同名主机 · ktop-A'));
      } else {
        await f.confirm(tester);
        await f.press(tester, find.text('启动'));
        expect(find.textContaining('请在电脑核实上次操作'), findsOneWidget);
        // The same grant may become verifiable again after a restart.
        expect(await f.receipts.read(_targetA(), 'task'), hasLength(1));
      }
      expect(find.textContaining('电脑授权已失效'), findsOneWidget);
      expect(find.textContaining('左下角用户头像 → 用户设置'), findsOneWidget);
      expect(find.text('重新读取'), findsNothing);
      expect(find.text('查询回执'), findsNothing);
      expect(find.text('待运行的任务'), findsNothing);
      await tester.pump(const Duration(seconds: 90));
      expect(f.calls.where((m) => m['request']?['op'] == op), hasLength(1));
      await f.dispose(tester);
    });
  }

  testWidgets(
    'a replacement grant for another phone closes the pending confirmation',
    (tester) async {
      final f = _Fixture();
      await f.open(tester);
      await f.confirm(tester);
      f.otherPhone = true;
      f.changes.add({'spaceId': 'space-A', 'directory': true});
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 300));
      await tester.pumpAndSettle();
      expect(find.byType(CupertinoAlertDialog), findsNothing);
      expect(find.text('待运行的任务'), findsNothing);
      expect(find.textContaining('左下角用户头像 → 用户设置'), findsOneWidget);
      expect(f.calls.where((m) => m['request']?['op'] == 'command'), isEmpty);
      await f.dispose(tester);
    },
  );

  testWidgets('revocation closes a pending command without submitting it', (
    tester,
  ) async {
    final f = _Fixture();
    await f.open(tester);
    await f.confirm(tester);
    f.revoked = true;
    f.changes.add({'spaceId': 'space-A', 'directory': true});
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 300));
    await tester.pumpAndSettle();
    expect(find.byType(CupertinoAlertDialog), findsNothing);
    expect(find.text('待运行的任务'), findsNothing);
    expect(find.textContaining('授权已变更'), findsOneWidget);
    expect(f.calls.where((m) => m['request']?['op'] == 'command'), isEmpty);
    expect(f.calls.any((m) => m['op'] == 'releaseTask'), isTrue);
    await f.dispose(tester);
  });
  testWidgets(
    'a lost command response checks the same ticket and never replays',
    (tester) async {
      final f = _Fixture()..loseResponse = true;
      await f.open(tester);
      await f.confirm(tester);
      await f.press(tester, find.text('启动'));
      final tasks = f.calls.where((m) => m['op'] == 'task').toList();
      expect(tasks.map((m) => m['request']['op']), [
        'list',
        'command',
        'receipt',
        'list',
      ]);
      expect(tasks[1]['request']['ticket'], tasks[2]['request']['ticket']);
      for (final message in tasks) {
        expect(message['peerId'], 'desktop-A');
        expect(message['spaceId'], 'space-A');
        expect(message['version'], 'grant-A');
      }
      expect(find.textContaining('已核对回执'), findsOneWidget);
      await f.dispose(tester);
    },
  );
  testWidgets('cloud settings only save the selected own host and revision', (
    tester,
  ) async {
    final f = _Fixture();
    final directory = _directory('A')
      ..['devices'] = [_host('A'), _host('B', shared: true)];
    await f.open(
      tester,
      page: ConnectModelsPage(ConnectAccount(_entry('A')), directory),
    );
    expect(find.byType(CupertinoSwitch), findsOneWidget);
    await f.press(tester, find.text('保存账号配置'));
    expect(f.calls.last, {
      'op': 'saveProfile',
      'spaceId': 'space-A',
      'profile': {
        'revision': 5,
        'mode': 'local',
        'modelId': null,
        'allowedHostIds': ['desktop-A'],
        'dailyTokens': 100,
        'perRunTokens': 10,
      },
    });
    await f.dispose(tester);
  });
}
