import 'dart:async';
import 'dart:convert';

import 'package:flutter/cupertino.dart';
import 'package:flutter/material.dart' show Theme;
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:worldbase_mobile/app/worldbase_app.dart';
import 'package:worldbase_mobile/core/connect.dart';
import 'package:worldbase_mobile/core/display_preferences.dart';
import 'package:worldbase_mobile/features/connect/preferences.dart';

ConnectAccount _account(String id) => ConnectAccount({
  'spaceId': 'space-$id',
  'account': {'id': 'account-$id', 'name': '同名账号'},
  'device': {'id': 'phone-$id', 'name': '手机', 'safetyCode': 'AA BB'},
});

GroupJson _settings(int revision, String theme, int size) => {
  'revision': revision,
  'theme': theme,
  'chatFontSize': size,
  'updatedAt': revision == 0 ? null : 1700000000,
};

class _Fixture {
  final calls = <GroupJson>[];
  GroupJson current = _settings(0, 'system', 16);
  Completer<GroupJson>? firstRead;
  bool conflict = false;

  Future<dynamic> _send(GroupJson request) async {
    calls.add(request);
    if (request['op'] == 'preferences') {
      if (firstRead != null && request['spaceId'] == 'space-A') {
        return firstRead!.future;
      }
      return current;
    }
    if (request['op'] == 'savePreferences') {
      if (conflict) {
        current = _settings(3, 'dark', 24);
        throw StateError('设置已变更');
      }
      final patch = groupMap(request['preferences']);
      return current = _settings(
        patch['revision'] + 1,
        patch['theme'],
        patch['chatFontSize'],
      );
    }
    throw StateError('unexpected operation');
  }

  Future<void> open(WidgetTester tester, Widget page) async {
    await tester.binding.setSurfaceSize(const Size(320, 580));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    await tester.pumpWidget(
      ProviderScope(
        overrides: [
          connectClientProvider.overrideWithValue(
            ConnectClient(_send, const Stream.empty()),
          ),
        ],
        child: WorldBaseAppearance(home: page),
      ),
    );
    await tester.pumpAndSettle();
  }

  Future<void> press(WidgetTester tester, String label) async {
    final target = find.text(label);
    await tester.ensureVisible(target);
    await tester.tap(target);
    await tester.pumpAndSettle();
  }

  void expectDisplay(WidgetTester tester, Brightness theme, double fontSize) {
    final context = tester.element(find.byType(ConnectPreferencesPage));
    expect(Theme.of(context).brightness, theme);
    expect(ChatFontSize.of(context), fontSize);
  }
}

void main() {
  setUp(() => SharedPreferences.setMockInitialValues({}));

  testWidgets(
    'theme and chat size preview locally until saved, then survive reload',
    (tester) async {
      final f = _Fixture();
      await f.open(tester, const ConnectPreferencesPage.local());
      await f.press(tester, '深色');
      await tester.tap(find.byIcon(CupertinoIcons.plus));
      await tester.pumpAndSettle();
      f.expectDisplay(tester, Brightness.light, 16);
      expect(tester.widget<Text>(find.text('聊天消息预览')).style!.fontSize, 17);
      await f.press(tester, '保存到本机');
      f.expectDisplay(tester, Brightness.dark, 17);
      final prefs = await SharedPreferences.getInstance();
      expect(jsonDecode(prefs.getString(prefs.getKeys().single)!), {
        'theme': 'dark',
        'chatFontSize': 17,
      });
      final container = ProviderScope.containerOf(
        tester.element(find.byType(ConnectPreferencesPage)),
        listen: false,
      );
      container.invalidate(displayPreferencesProvider);
      await tester.pumpAndSettle();
      f.expectDisplay(tester, Brightness.dark, 17);
      expect(f.calls, isEmpty);
    },
  );

  testWidgets(
    'initial upload requires consent and sends just two fields and the current revision',
    (tester) async {
      final f = _Fixture();
      await f.open(tester, ConnectPreferencesPage(_account('A')));
      expect(find.text('账号尚未保存设置'), findsOneWidget);
      expect(find.text('应用账号设置'), findsNothing);
      await f.press(tester, '上传本机设置');
      expect(find.textContaining('同名账号 · ount-A'), findsWidgets);
      await f.press(tester, '取消');
      expect(f.calls, [
        {'op': 'preferences', 'spaceId': 'space-A'},
      ]);
      await f.press(tester, '上传本机设置');
      await f.press(tester, '确认上传');
      expect(f.calls.last, {
        'op': 'savePreferences',
        'spaceId': 'space-A',
        'preferences': {'revision': 0, 'theme': 'system', 'chatFontSize': 16},
      });
      expect(find.textContaining('更新于 '), findsOneWidget);
      expect(find.textContaining('已上传到'), findsOneWidget);
    },
  );

  testWidgets(
    'conflict refreshes once, account settings only apply after confirmation',
    (tester) async {
      final f = _Fixture()
        ..current = _settings(2, 'light', 20)
        ..conflict = true;
      await f.open(tester, ConnectPreferencesPage(_account('A')));
      expect(find.text('浅色 · 字号 20'), findsOneWidget);
      f.expectDisplay(tester, Brightness.light, 16);
      await f.press(tester, '上传本机设置');
      await f.press(tester, '确认上传');
      expect(f.calls[1]['preferences']['revision'], 2);
      expect(find.textContaining('已刷新账号设置'), findsOneWidget);
      expect(find.text('深色 · 字号 24'), findsOneWidget);
      await f.press(tester, '应用账号设置');
      await f.press(tester, '取消');
      f.expectDisplay(tester, Brightness.light, 16);
      await f.press(tester, '应用账号设置');
      await f.press(tester, '应用到本机');
      f.expectDisplay(tester, Brightness.dark, 24);
      expect(f.calls.map((r) => r['op']), [
        'preferences',
        'savePreferences',
        'preferences',
      ]);
      final prefs = await SharedPreferences.getInstance();
      expect(jsonDecode(prefs.getString(prefs.getKeys().single)!), {
        'theme': 'dark',
        'chatFontSize': 24,
      });
    },
  );

  testWidgets(
    'late reads from a same-name account cannot populate another account',
    (tester) async {
      final f = _Fixture()
        ..current = _settings(5, 'light', 13)
        ..firstRead = Completer<GroupJson>();
      final selected = ValueNotifier(_account('B'));
      addTearDown(selected.dispose);
      await f.open(
        tester,
        ValueListenableBuilder(
          valueListenable: selected,
          builder: (context, account, _) => ConnectPreferencesPage(account),
        ),
      );
      selected.value = _account('A');
      await tester.pump();
      expect(find.text('浅色 · 字号 13'), findsNothing);
      selected.value = _account('B');
      await tester.pumpAndSettle();
      f.firstRead!.complete(_settings(99, 'dark', 19));
      await tester.pumpAndSettle();
      expect(find.text('深色 · 字号 19'), findsNothing);
      expect(find.text('浅色 · 字号 13'), findsOneWidget);
      await f.press(tester, '上传本机设置');
      await f.press(tester, '确认上传');
      expect(f.calls.last['spaceId'], 'space-B');
      expect(f.calls.last['preferences']['revision'], 5);
    },
  );

  testWidgets('invalid cloud settings cannot be applied or overwritten', (
    tester,
  ) async {
    final f = _Fixture()..current = _settings(2, 'dark', 25);
    await f.open(tester, ConnectPreferencesPage(_account('A')));
    expect(find.text('应用账号设置'), findsNothing);
    await f.press(tester, '上传本机设置');
    expect(find.text('确认上传'), findsNothing);
    expect(f.calls, hasLength(1));
  });
}
