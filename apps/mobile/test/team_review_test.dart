import 'package:flutter/cupertino.dart';
import 'package:flutter/material.dart' show MaterialApp;
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:worldbase_mobile/core/ios_ui.dart';
import 'package:worldbase_mobile/core/online_groups.dart';
import 'package:worldbase_mobile/features/chat/desktop_tasks.dart';

class _Phone extends OnlineGroupsController {
  final commands = <Map>[];
  bool offered = true;
  bool share = true;
  bool fail = false;
  int negotiated = 0;
  int expires = 60;

  @override
  Future<OnlineGroupIndex> build() async => OnlineGroupIndex.fromJson({});

  @override
  Future<void> refresh() async {}

  @override
  Future<dynamic> call(String action, [List<dynamic> args = const []]) async {
    expect(action, 'taskLink');
    final request = args.single['request'] as Map;
    if (request['op'] == 'command') {
      commands.add(request);
      if (fail) throw Exception('No receipt');
      offered = false;
      return {'ok': true};
    }
    if (request['op'] == 'listWithTeam') {
      expect(request['teamTurnConsent'], isTrue);
      negotiated++;
    } else {
      expect(request, {'op': 'list'});
    }
    return {
      'control': true,
      'shareTeam': share,
      'remainingSeconds': expires,
      'tasks': [
        if (offered)
          {
            'kind': 'team',
            'title': '允许 AI 在本轮使用 Codex 吗？',
            'status': 'waiting',
            'ticket': 'single-use',
            'actions': ['deny', 'approve'],
            'review': '当前派工示例\n只读检查\nexample.md · 64 B\n核对重启后仅投递一次',
          },
      ],
    };
  }
}

Future<void> _mount(WidgetTester tester, _Phone host) async {
  await tester.binding.setSurfaceSize(const Size(320, 568));
  addTearDown(() => tester.binding.setSurfaceSize(null));
  await tester.pumpWidget(
    ProviderScope(
      overrides: [onlineGroupsProvider.overrideWith(() => host)],
      child: MaterialApp(
        theme: buildIosTheme(),
        home: const DesktopTasksPage(device: {'peerId': 'mac', 'name': 'Mac'}),
      ),
    ),
  );
  await tester.pumpAndSettle();
}

Future<void> _open(WidgetTester tester) async {
  await tester.tap(find.text('允许 AI 在本轮使用 Codex 吗？'));
  await tester.pumpAndSettle();
  expect(find.text('蜂群派工授权'), findsOneWidget);
  expect(find.textContaining('一次确认覆盖本轮派工和返工，下轮不沿用'), findsOneWidget);
  expect(find.textContaining('采用草稿或追问原会话需另行确认'), findsOneWidget);
  expect(find.textContaining('example.md'), findsOneWidget);
}

void main() {
  testWidgets('task control alone cannot open a team consent', (tester) async {
    final host = _Phone()..share = false;
    await _mount(tester, host);
    expect(host.negotiated, 0);
    expect(find.textContaining('蜂群派工授权'), findsNothing);
    expect(find.textContaining('Codex'), findsNothing);
    await tester.pumpWidget(const SizedBox.shrink());
  });

  for (final action in ['deny', 'approve']) {
    testWidgets('a complete grant enables a single explicit $action', (
      tester,
    ) async {
      final host = _Phone();
      await _mount(tester, host);
      expect(host.negotiated, 1);
      await _open(tester);
      await tester.tap(find.text('稍后处理'));
      await tester.pumpAndSettle();
      expect(host.commands, isEmpty);
      await _open(tester);
      await tester.tap(find.text(action == 'approve' ? '允许本轮派工' : '拒绝本轮派工'));
      await tester.pumpAndSettle();
      expect(host.commands, [
        {'op': 'command', 'action': action, 'ticket': 'single-use'},
      ]);
      expect(host.negotiated, 2, reason: 'refresh keeps turn consent enabled');
      expect(
        find.text(action == 'approve' ? '已允许本轮派工和返工。' : '已拒绝本轮派工。'),
        findsOneWidget,
      );
      expect(find.textContaining('Codex'), findsNothing);
      await tester.pumpWidget(const SizedBox.shrink());
    });
  }

  testWidgets('a lost receipt is not retried', (tester) async {
    final host = _Phone()..fail = true;
    await _mount(tester, host);
    await _open(tester);
    await tester.tap(find.text('允许本轮派工'));
    await tester.pumpAndSettle();
    await tester.pump(const Duration(seconds: 10));
    expect(host.commands, hasLength(1));
    expect(find.textContaining('未确认操作结果'), findsOneWidget);
    await tester.pumpWidget(const SizedBox.shrink());
  });

  testWidgets('backgrounding closes consent and discards its contents', (
    tester,
  ) async {
    final host = _Phone();
    await _mount(tester, host);
    await _open(tester);
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
    await tester.pumpAndSettle();
    expect(find.textContaining('example.md'), findsNothing);
    expect(host.commands, isEmpty);
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
    await tester.pumpAndSettle();
    await tester.pumpWidget(const SizedBox.shrink());
  });

  testWidgets('expiry closes the outstanding decision', (tester) async {
    final host = _Phone()..expires = 3;
    await _mount(tester, host);
    await _open(tester);
    await tester.pump(const Duration(seconds: 4));
    await tester.pumpAndSettle();
    expect(find.textContaining('example.md'), findsNothing);
    expect(find.textContaining('电脑授权已到期'), findsOneWidget);
    expect(host.commands, isEmpty);
    await tester.pumpWidget(const SizedBox.shrink());
  });
}
