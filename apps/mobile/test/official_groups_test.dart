import 'dart:async';

import 'package:flutter/cupertino.dart';
import 'package:flutter/material.dart' show MaterialApp;
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:qr_flutter/qr_flutter.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:worldbase_mobile/core/connect.dart';
import 'package:worldbase_mobile/core/ios_ui.dart';
import 'package:worldbase_mobile/core/online_groups.dart';
import 'package:worldbase_mobile/core/providers.dart';
import 'package:worldbase_mobile/features/chat/group_page.dart';
import 'package:worldbase_mobile/features/connect/account.dart';
import 'package:worldbase_mobile/features/connect/controls.dart';
import 'package:worldbase_mobile/features/connect/official_groups.dart';

const _code = '0123-ABCD-EF01-2345-ABCD';
const _url = 'https://worldbase.world/account#group=$_code';
const _target = '00000000-0000-0000-0000-000000518709';
const _binding = {
  'spaceId': 'space-a',
  'account': {'id': 'owner', 'name': '工作室'},
  'device': {'id': 'phone', 'name': '手机', 'safetyCode': 'ABCD 1234 5678'},
};
const _other = {
  'spaceId': 'space-b',
  'account': {'id': 'other', 'name': '个人账号'},
  'device': {'id': 'other-phone', 'name': '手机', 'safetyCode': 'EF01 2345 6789'},
};

class _LocalGroups extends OnlineGroupsController {
  @override
  Future<OnlineGroupIndex> build() async => OnlineGroupIndex.fromJson({});
  @override
  Future<void> refresh() async {}
}

class _Groups {
  final changes = StreamController<GroupJson>.broadcast();
  final calls = <GroupJson>[];
  final links = <GroupJson>[];
  bool haveGroup = true, owner = true, approval = false, waiting = false;
  int used = 1;

  Future<dynamic> request(GroupJson req) async {
    calls.add(req);
    if (req['op'] == 'accounts') {
      return {
        'accounts': [_binding, _other],
        'origin': 'https://connect.worldbase.world',
      };
    }
    expect(req['spaceId'], 'space-a');
    if (req['op'] == 'directory') {
      return {
        ..._binding,
        'connected': true,
        'requests': [],
        'devices': [],
        'members': [],
        'groupQuota': {'used': used, 'limit': 3},
        'groupInvites': [...links],
        'groupWaitlist': [
          if (waiting)
            {
              'groupId': 'pending-group',
              'name': '等待群',
              'reason': 'device_capacity',
            },
        ],
        'officialGroups': [
          if (haveGroup)
            {
              'groupId': 'chat',
              'name': '设计评审',
              'ownerPeerId': 'different-machine',
              'ownerAccountId': owner ? 'owner' : 'guest',
              'role': owner ? 'owner' : 'member',
              'members': [
                {
                  'accountId': 'owner',
                  'accountName': '工作室',
                  'role': owner ? 'owner' : 'member',
                  'devices': [
                    {
                      'peerId': 'phone',
                      'name': '手机',
                      'safetyCode': 'ABCD 1234 5678',
                    },
                    {
                      'peerId': 'different-machine',
                      'name': '电脑',
                      'safetyCode': '1234 ABCD 5678',
                    },
                  ],
                },
                {
                  'accountId': 'guest',
                  'accountName': '离线成员',
                  'role': owner ? 'member' : 'owner',
                  'devices': [],
                },
              ],
            },
        ],
      };
    }
    if (req['op'] == 'groups') {
      if (req['action'] == 'create') {
        haveGroup = owner = true;
        used++;
        return {'id': 'chat', 'name': '设计评审'};
      }
      if (req['action'] == 'state') {
        return {
          'identity': {'instanceId': 'phone'},
          'relay': {'configured': true, 'connected': true},
          'groups': [
            if (haveGroup)
              {
                'id': 'chat',
                'name': '设计评审',
                'ownerPeerId': 'different-machine',
                'members': [],
                'messages': [],
              },
          ],
        };
      }
      return {};
    }
    if (req['op'] == 'link') {
      final entry = {
        ...req,
        'id': 'invite-123456',
        'used': 0,
        'pendingCount': 0,
        'expiresAt': DateTime.now().millisecondsSinceEpoch ~/ 1000 + 900,
      };
      links.add(entry);
      return {...entry, 'code': _code};
    }
    if (req['op'] == 'revokeGroupLink') {
      links.removeWhere((e) => e['id'] == req['linkId']);
      return {'ok': true};
    }
    if (req['op'] == 'claim') {
      if (!approval) {
        owner = false;
        haveGroup = true;
      }
      return {
        'pending': approval,
        'groupId': 'chat',
        'name': '设计评审',
        'purpose': 'group',
      };
    }
    if (req['op'] == 'removeMember') return {'ok': true};
    fail('Unexpected request ${req['op']}');
  }

  Future<void> open(WidgetTester tester, {bool picker = false}) async {
    await tester.binding.setSurfaceSize(const Size(360, 720));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    addTearDown(changes.close);
    await tester.pumpWidget(
      ProviderScope(
        overrides: [
          connectClientProvider.overrideWithValue(
            ConnectClient(request, changes.stream),
          ),
          onlineGroupsProvider.overrideWith(_LocalGroups.new),
          agentsProvider.overrideWithBuild((_, _) => []),
          agentGroupsProvider.overrideWithBuild((_, _) => []),
          providersProvider.overrideWithBuild((_, _) => {'providers': []}),
          conversationsProvider.overrideWithBuild((_, _) => []),
        ],
        child: MaterialApp(
          theme: buildIosTheme(),
          home: picker
              ? const GroupPage()
              : ConnectAccountPage(ConnectAccount(_binding), groupsOnly: true),
        ),
      ),
    );
    await tester.pumpAndSettle();
  }

  Future<void> tap(WidgetTester tester, String label) async {
    final found = find.text(label).last;
    await tester.ensureVisible(found);
    await tester.tap(found);
    await tester.pumpAndSettle();
  }

  Future<void> close(WidgetTester tester) async {
    expect(tester.takeException(), isNull);
    await tester.pumpWidget(const SizedBox.shrink());
    await tester.pumpAndSettle();
  }
}

void main() {
  setUp(() => SharedPreferences.setMockInitialValues({}));
  test('desktop QR payloads only populate an explicit official group join', () {
    expect(parseGroupInvite(_url), _code);
    expect(parseGroupInvite('0123 abcd-ef01-2345-abcd'), _code);
    expect(parseConnectCode(_url), isNull);
    for (final wrong in [
      _url.replaceFirst('https://', 'http://'),
      _url.replaceFirst('worldbase.world', 'worldbase.world.example'),
      _url.replaceFirst('#', '?'),
      '$_url&op=grant',
      'WBPQ1-${'A' * 86}',
      '0' * 130,
    ]) {
      expect(parseGroupInvite(wrong), isNull);
    }
  });

  testWidgets(
    'the group inbox keeps self-hosted access independent and asks which account',
    (tester) async {
      final groups = _Groups()
        ..used = 5
        ..waiting = true;
      await groups.open(tester, picker: true);
      expect(find.text('加入自建群聊'), findsOneWidget);
      expect(groups.calls, isEmpty);
      await groups.tap(tester, '官方在线群');
      expect(find.textContaining('个人账号'), findsOneWidget);
      await groups.tap(tester, '工作室 · owner');
      expect(find.textContaining('已创建 5 / 3'), findsOneWidget);
      expect(find.textContaining('原有群会保留'), findsOneWidget);
      expect(find.textContaining('本机等待空位'), findsOneWidget);
      expect(find.text('设计评审'), findsOneWidget);
      expect(find.textContaining('群主 · 2 个账号 · 2 台设备'), findsOneWidget);
      expect(find.text('账号与设备'), findsNothing);
      expect(find.text('退出此账号'), findsNothing);
      await groups.tap(tester, '创建在线群');
      expect(find.text('创建并邀请'), findsNothing);
      expect(groups.calls.any((c) => c['action'] == 'create'), isFalse);
      await groups.close(tester);
    },
  );

  testWidgets(
    'creation guides invitation without automatic issuance, locally generates QR and revokes',
    (tester) async {
      final groups = _Groups()
        ..used = 0
        ..haveGroup = false;
      await groups.open(tester);
      await groups.tap(tester, '创建在线群');
      await tester.enterText(find.byType(CupertinoTextField), '设计评审');
      await groups.tap(tester, '创建并邀请');
      expect(find.byType(OfficialGroupInvites), findsOneWidget);
      expect(find.textContaining('已创建群聊'), findsOneWidget);
      expect(groups.links, isEmpty);
      await groups.tap(tester, '生成邀请');
      expect(groups.links.single['seconds'], 86400);
      expect(groups.links.single['maxUses'], 10);
      expect(groups.links.single['approvalRequired'], false);
      expect(groups.links.single.containsKey('audience'), false);
      expect(
        tester.widget<QrImageView>(find.byType(QrImageView)).semanticsLabel,
        '群邀请二维码',
      );
      final link = find.byKey(const ValueKey('invite-123456'));
      await tester.scrollUntilVisible(
        link,
        150,
        scrollable: find
            .descendant(
              of: find.byType(ListView),
              matching: find.byType(Scrollable),
            )
            .first,
      );
      await tester.pumpAndSettle();
      await tester.ensureVisible(link);
      await tester.pumpAndSettle();
      await tester.tap(link);
      await tester.pumpAndSettle();
      expect(groups.links, isNotEmpty);
      await groups.tap(tester, '撤销');
      expect(groups.links, isEmpty);
      expect(find.byType(QrImageView), findsNothing);
      await groups.close(tester);
    },
  );

  testWidgets(
    'another device on the owner account can directly invite a specific account from chat',
    (tester) async {
      final groups = _Groups();
      await groups.open(tester);
      await groups.tap(tester, '设计评审');
      await groups.tap(tester, '邀请成员');
      await groups.tap(tester, '指定账号');
      await tester.enterText(find.byType(CupertinoTextField), _target);
      await groups.tap(tester, '生成邀请');
      expect(groups.links.single['audience'], _target);
      expect(groups.links.single['maxUses'], 1);
      expect(groups.links.single['approvalRequired'], isTrue);
      await groups.close(tester);
    },
  );

  for (final review in [true, false]) {
    testWidgets(
      'confirming a group link cannot claim host authority, review=$review',
      (tester) async {
        final groups = _Groups()
          ..haveGroup = false
          ..approval = review
          ..used = 3;
        await groups.open(tester);
        await groups.tap(tester, '加入群聊');
        expect(find.byIcon(CupertinoIcons.viewfinder), findsOneWidget);
        await tester.enterText(find.byType(CupertinoTextField), _url);
        await tester.pumpAndSettle();
        expect(groups.calls.any((op) => op['op'] == 'claim'), isFalse);
        await groups.tap(tester, '确认加入');
        expect(groups.calls.singleWhere((op) => op['op'] == 'claim'), {
          'spaceId': 'space-a',
          'op': 'claim',
          'purpose': 'group',
          'code': _code,
        });
        expect(
          groups.calls.any(
            (op) => ['grant', 'task', 'openTrustedSession'].contains(op['op']),
          ),
          isFalse,
        );
        if (review) {
          expect(find.textContaining('已提交申请'), findsOneWidget);
        } else {
          expect(find.text('设计评审'), findsOneWidget);
          expect(find.text('邀请成员'), findsNothing);
        }
        await groups.close(tester);
      },
    );
  }
}
