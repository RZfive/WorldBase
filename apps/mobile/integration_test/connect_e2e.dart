/// Local device smoke test. Requires a debug Rust library explicitly built
/// against 127.0.0.1, plus the disposable Connect worker on the same port.
/// Refuse all other endpoints before creating any account.
library;

import 'dart:convert';
import 'dart:io';

import 'package:flutter/cupertino.dart';
import 'package:flutter/material.dart' show MaterialApp;
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:worldbase_mobile/core/connect.dart';
import 'package:worldbase_mobile/core/harness_client.dart';
import 'package:worldbase_mobile/core/harness_ffi.dart';
import 'package:worldbase_mobile/core/ios_ui.dart';
import 'package:worldbase_mobile/features/connect/dashboard.dart';
import 'package:worldbase_mobile/features/connect/vault.dart';

import 'connect_binding.dart';

void main() {
  prepareConnectDevice();
  testWidgets(
    'two mobile identities exchange a message and revoke one device',
    (tester) async {
      final home = await Directory.systemTemp.createTemp('connect-e2e-');
      final harness = HarnessClient.instance;
      final container = ProviderContainer();
      await tester.pumpWidget(const SizedBox.shrink());
      addTearDown(() async {
        container.dispose();
        harness.dispose();
        HarnessFfi.stop();
        await Future<void>.delayed(const Duration(milliseconds: 250));
        await home.delete(recursive: true);
      });
      final port = HarnessFfi.start(dataDir: home.path);
      expect(port, isNotNull);
      harness.configure(
        host: '127.0.0.1',
        port: port!,
        authToken: HarnessFfi.authToken!,
      );
      await harness.connect();
      final client = container.read(connectClientProvider);
      final index = await client.accounts();
      expect(index.origin.scheme, 'http');
      expect(index.origin.host, '127.0.0.1');
      expect(index.origin.port, 18791);
      expect(index.accounts, isEmpty);
      Future<ConnectAccount> login(String name, String region) async {
        final binding = await client.call('register', {
          'name': name,
          'region': region,
          'accountName': name,
        });
        final account = ConnectAccount(binding);
        for (var i = 0; i < 70; i++) {
          if ((await client.directory(account))['connected'] == true) {
            return account;
          }
          await tester.pump(const Duration(milliseconds: 100));
        }
        throw StateError('Mobile account did not connect');
      }

      final personal = await login('个人', 'apac');
      final team = await login('团队', 'weur');
      expect(personal.spaceId, isNot(team.spaceId));
      expect((await client.accounts()).accounts, hasLength(2));
      final group = groupMap(
        await client.group(personal.spaceId, 'create', [
          {'name': '跨区互联'},
        ]),
      );
      final id = group['id'];
      final link = await client.call(
        'link',
        personal.input({
          'purpose': 'group',
          'groupId': id,
          'audience': team.id,
        }),
      );
      await client.call('claim', team.input({'code': link['code']}));
      final approval = await client.call(
        'decide',
        personal.input({
          'linkId': link['id'],
          'approved': true,
          'safetyCode': team.safetyCode,
        }),
      );
      expect(approval['delivery']['invited'], 1);
      final invited = groupMap(await client.group(team.spaceId, 'state', []));
      final invitation = groupRows(invited['inbox'])
          .singleWhere((r) => r['groupId'] == id);
      await client.group(team.spaceId, 'acceptInvitation', [invitation['id']]);
      final sent = groupMap(
        await client.group(team.spaceId, 'sendMessage', [id, '手机端已接入']),
      );
      expect(sent['deliveryErrors'], isEmpty);
      final copy = groupMap(
        await client.group(personal.spaceId, 'getGroup', [id]),
      );
      expect(groupRows(copy['group']['messages']).last['content'], '手机端已接入');
      await tester.pumpWidget(
        UncontrolledProviderScope(
          container: container,
          child: MaterialApp(
            theme: buildIosTheme(),
            home: const ConnectDashboard(),
          ),
        ),
      );
      Future<void> see(Finder finder) async {
        for (var i = 0; i < 120; i++) {
          await tester.pump(const Duration(milliseconds: 80));
          if (finder.evaluate().isNotEmpty) return;
        }
        throw StateError('Not shown: $finder');
      }

      await see(find.text('账号管理与群聊'));
      expect(find.text('账号管理与群聊'), findsNWidgets(2));
      final section = find.byKey(ValueKey(team.spaceId));
      await tester.tap(
        find.descendant(of: section, matching: find.text('账号管理与群聊')),
      );
      await see(find.text('跨区互联'));
      // A real browser cookie is scoped to self-service. The phone approves
      // using the same UI and production native RPC as an end user.
      final web = HttpClient();
      addTearDown(() => web.close(force: true));
      final cookies = <String, Cookie>{};
      Future<GroupJson> post(String method, GroupJson data) async {
        final req = await web.postUrl(index.origin.resolve('/web/$method'));
        req.headers.contentType = ContentType.json;
        req.headers.set('Origin', 'http://127.0.0.1:18889');
        req.headers.set('X-WB-Web', '1');
        req.cookies.addAll(cookies.values);
        req.add(utf8.encode(jsonEncode(data)));
        final res = await req.close();
        expect(res.statusCode, 200, reason: method);
        for (final c in res.cookies) {
          expect(c.httpOnly, isTrue);
          if (c.value.isEmpty) {
            cookies.remove(c.name);
          } else {
            cookies[c.name] = Cookie(c.name, c.value);
          }
        }
        return groupMap(jsonDecode(await utf8.decodeStream(res)));
      }

      final pairing = await client.call(
        'link',
        team.input({'purpose': 'device'}),
      );
      final pending = await post('pair', {'code': pairing['code']});
      Future<void> press(Finder row) async {
        await see(row);
        await tester.ensureVisible(row);
        await tester.pump(const Duration(milliseconds: 500));
        await tester.tap(row);
        await tester.pump(const Duration(milliseconds: 500));
      }

      await press(find.text('官网登录 · WorldBase Web'));
      expect(
        find.textContaining(pending['safetyCode'] as String),
        findsWidgets,
      );
      await press(find.text('确认官网登录'));
      await see(find.text('已确认网页登录，请返回官网。'));
      expect(
        (await post('finish', {
          'safetyCode': pending['safetyCode'],
        }))['pending'],
        false,
      );
      final session = await post('session', {});
      expect(groupMap(session['account'])['id'], team.id);
      expect(groupRows(session['devices']), hasLength(1));
      // Drive the real local provider -> encrypted snapshot -> restore path.
      expect(groupMap(session['vault'])['enabled'], false);
      await harness.saveProvider(
        ProviderEntry(
          id: 'from-phone',
          name: '测试供应商',
          baseUrl: 'https://vault.example.test/v1',
          apiProtocol: 'openai-chat',
          apiKey: 'mock-device-key',
          activeModel: 'test-model',
        ),
      );
      Future<void> accountItem(String text, double offset) async {
        final row = find.text(text);
        for (var i = 0; i < 8 && row.evaluate().isEmpty; i++) {
          await tester.drag(
            find.byKey(PageStorageKey(team.spaceId)),
            Offset(0, offset),
          );
          await tester.pump(const Duration(milliseconds: 360));
        }
        await press(row);
      }

      await accountItem('密钥同步', -210);
      await press(find.text('创建恢复码'));
      final recovery = tester
          .widget<Text>(find.byKey(const ValueKey('vault-code')))
          .data!;
      expect(recovery.length, 92);
      await press(find.text('显示恢复码二维码'));
      await press(find.text('我已安全保存恢复码'));
      await press(find.text('测试供应商'));
      await press(find.text('确认备份'));
      await see(find.text('云端版本 1'));
      final backed = await post('session', {});
      expect(groupMap(backed['vault'])['enabled'], true);
      expect(backed.toString().contains('mock-device-key'), false);
      expect(backed.toString().contains(recovery), false);
      expect(backed.toString().contains('vault.example.test'), false);
      await press(find.text('立即锁定'));
      await harness.deleteProvider('from-phone');
      final input = find.descendant(
        of: find.byType(ConnectVaultPage),
        matching: find.byType(CupertinoTextField),
      );
      await see(input);
      await tester.ensureVisible(input);
      await tester.enterText(input, recovery);
      await tester.testTextInput.receiveAction(TextInputAction.done);
      await see(find.text('导入本机'));
      await press(find.text('导入本机'));
      await press(find.text('确认导入'));
      await see(find.text('已存入本机模型设置。'));
      final restored = groupRows((await harness.listProviders())['providers'])
          .single;
      expect(restored['apiKey'] == 'mock-device-key', true);
      expect(restored['baseUrl'], 'https://vault.example.test/v1');
      Navigator.of(tester.element(find.byType(ConnectVaultPage))).pop();
      await tester.pump(const Duration(milliseconds: 600));
      await tester.pump(const Duration(milliseconds: 600));

      await accountItem('退出所有网页', 210);
      await press(
        find.descendant(
          of: find.byType(CupertinoActionSheet),
          matching: find.text('退出所有网页'),
        ),
      );
      await see(find.text('已结束所有官网登录。'));
      expect((await post('session', {}))['signedIn'], false);
      await accountItem('跨区互联', -210);
      await see(find.textContaining('手机端已接入', findRichText: true));
      await client.call(
        'removeMember',
        personal.input({'groupId': id, 'peerId': team.deviceId}),
      );
      await see(find.text('当前群聊不可用，返回账号'));
      await tester.pumpWidget(const SizedBox.shrink());
      await tester.pump(const Duration(milliseconds: 250));
      await client.call('logout', team.input());
      expect((await client.accounts()).accounts.single.id, personal.id);
      await client.call('logout', personal.input());
      expect((await client.accounts()).accounts, isEmpty);

      expect(tester.takeException(), isNull);
    },
    timeout: const Timeout(Duration(minutes: 3)),
  );
}
