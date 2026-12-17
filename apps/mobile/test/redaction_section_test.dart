import 'dart:async';

import 'package:flutter/cupertino.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:worldbase_mobile/core/harness_client.dart';
import 'package:worldbase_mobile/features/settings/redaction_section.dart';

class _Settings implements HarnessClient {
  bool enabled = false;
  bool supported = true;
  bool rejectWrites = false;
  final writes = <bool>[];
  Completer<void>? pending;
  final reveals = <String>[];
  Completer<void>? revealing;
  int rows = 0;
  int lists = 0;

  @override
  Future<dynamic> getSetting(String key) async {
    expect(key, 'privacy.redactionEnabled');
    return {
      'key': key,
      'value': enabled,
      if (supported) 'fields': ['apiKey', 'email', 'phone'],
    };
  }

  @override
  Future<void> setSetting(String key, dynamic value) async {
    expect(key, 'privacy.redactionEnabled');
    writes.add(value as bool);
    await pending?.future;
    if (!rejectWrites) enabled = value;
  }

  @override
  Future<dynamic> call(String method, Map<String, dynamic> params) async {
    switch (method) {
      case 'privacy.redactions.list':
        expect(params, isEmpty);
        lists++;
        return {
          'items': List.generate(
            rows,
            (i) => {
              'id': 'item-$i',
              'preview': 'masked-$i',
              'replacement': '[WB_email_tag_$i]',
              'field': 'email',
              'source': i == 0 ? 'chat' : 'embedding',
              'updatedAt': '2026-12-17T09:40:00Z',
              'count': i + 1,
            },
          ),
        };
      case 'privacy.redactions.reveal':
        final id = params['id'] as String;
        reveals.add(id);
        await revealing?.future;
        return {'value': '$id@example.test'};
      case 'privacy.redactions.clear':
        expect(params, isEmpty);
        rows = 0;
        return {'ok': true};
      default:
        throw UnsupportedError(method);
    }
  }

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

void main() {
  final toggle = find.byType(CupertinoSwitch);

  Future<void> show(WidgetTester tester, _Settings client) async {
    await tester.pumpWidget(
      CupertinoApp(
        home: CupertinoPageScaffold(
          child: ListView(children: [RedactionSection(client: client)]),
        ),
      ),
    );
    await tester.pumpAndSettle();
  }

  testWidgets('shows only fields confirmed by the local engine', (
    tester,
  ) async {
    await tester.binding.setSurfaceSize(const Size(320, 568));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    final client = _Settings()..pending = Completer<void>();
    await show(tester, client);
    expect(tester.widget<CupertinoSwitch>(toggle).value, isFalse);
    expect(client.lists, 0);
    expect(find.text('脱敏字段'), findsNothing);
    await tester.tap(toggle);
    await tester.pump();
    expect(toggle, findsNothing);
    expect(find.text('脱敏字段'), findsNothing);
    client.pending!.complete();
    await tester.pumpAndSettle();
    expect(tester.widget<CupertinoSwitch>(toggle).value, isTrue);
    expect(find.text('API 密钥、邮箱、手机号（中国大陆）'), findsOneWidget);
    expect(find.text('暂无脱敏记录'), findsOneWidget);
    await tester.pumpWidget(const SizedBox.shrink());
    await show(tester, client);
    expect(tester.widget<CupertinoSwitch>(toggle).value, isTrue);
    await tester.tap(find.text('自动脱敏'));
    await tester.pumpAndSettle();
    expect(find.text('脱敏字段'), findsNothing);
    expect(find.text('最近脱敏'), findsNothing);
    expect(client.writes, [true, false]);
  });

  testWidgets('an unconfirmed save can be retried without a second write', (
    tester,
  ) async {
    final client = _Settings()..rejectWrites = true;
    await show(tester, client);
    await tester.tap(toggle);
    await tester.pumpAndSettle();
    expect(find.text('脱敏字段'), findsNothing);
    await tester.tap(find.text('未能确认设置，点按重试'));
    await tester.pumpAndSettle();
    expect(tester.widget<CupertinoSwitch>(toggle).value, isFalse);
    expect(client.writes, [true]);
  });

  testWidgets('a stored flag on an older engine cannot claim protection', (
    tester,
  ) async {
    final client = _Settings()
      ..enabled = true
      ..supported = false;
    await show(tester, client);
    expect(toggle, findsNothing);
    expect(find.text('脱敏字段'), findsNothing);
    expect(find.textContaining('当前引擎不支持'), findsOneWidget);
    expect(client.writes, isEmpty);
    expect(client.lists, 0);
  });

  testWidgets(
    'recent items reveal only one requested value until hidden, refreshed or cleared',
    (tester) async {
      await tester.binding.setSurfaceSize(const Size(320, 844));
      addTearDown(() => tester.binding.setSurfaceSize(null));
      final client = _Settings()
        ..enabled = true
        ..rows = 2;
      await show(tester, client);
      expect(find.text('masked-0'), findsOneWidget);
      expect(find.textContaining('向量嵌入 · 2 次请求'), findsOneWidget);
      expect(client.reveals, isEmpty);
      await tester.tap(find.text('masked-0'));
      await tester.pumpAndSettle();
      expect(client.reveals, ['item-0']);
      expect(find.text('item-0@example.test'), findsOneWidget);
      expect(find.text('[WB_email_tag_0]'), findsOneWidget);
      await tester.tap(find.text('隐藏原文'));
      await tester.pumpAndSettle();
      expect(find.textContaining('@example.test'), findsNothing);
      await tester.tap(find.text('masked-1'));
      await tester.pumpAndSettle();
      expect(find.text('item-1@example.test'), findsOneWidget);
      await tester.tap(find.text('刷新'));
      await tester.pumpAndSettle();
      expect(find.textContaining('@example.test'), findsNothing);
      expect(client.lists, 2);
      expect(client.reveals, ['item-0', 'item-1']);
      await tester.tap(find.text('清空'));
      await tester.pumpAndSettle();
      expect(client.rows, 0);
      expect(find.text('暂无脱敏记录'), findsOneWidget);
    },
  );

  testWidgets('backgrounding forgets visible values and ignores late reveals', (
    tester,
  ) async {
    final client = _Settings()
      ..enabled = true
      ..rows = 1;
    await show(tester, client);
    await tester.tap(find.text('masked-0'));
    await tester.pumpAndSettle();
    expect(find.text('item-0@example.test'), findsOneWidget);
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
    await tester.pump();
    expect(find.textContaining('@example.test'), findsNothing);
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
    client.revealing = Completer<void>();
    await tester.tap(find.text('masked-0'));
    await tester.pump();
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
    client.revealing!.complete();
    await tester.pumpAndSettle();
    expect(client.reveals, ['item-0', 'item-0']);
    expect(find.textContaining('@example.test'), findsNothing);
  });

  testWidgets('expanding 50 recent items never reveals their raw values', (
    tester,
  ) async {
    final client = _Settings()
      ..enabled = true
      ..rows = 50;
    await show(tester, client);
    expect(find.text('masked-49'), findsNothing);
    await tester.ensureVisible(find.text('查看全部 50 条'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('查看全部 50 条'));
    await tester.pumpAndSettle();
    await tester.ensureVisible(find.text('masked-49'));
    await tester.pumpAndSettle();
    expect(find.text('masked-49').hitTestable(), findsOneWidget);
    expect(client.reveals, isEmpty);
  });
}
