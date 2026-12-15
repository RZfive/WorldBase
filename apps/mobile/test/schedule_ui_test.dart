import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:worldbase_mobile/features/settings/settings_tab.dart';

void main() {
  testWidgets('schedule editor exposes structured cadence and task policies', (
    tester,
  ) async {
    await tester.binding.setSurfaceSize(const Size(390, 844));
    addTearDown(() => tester.binding.setSurfaceSize(null));

    await tester.pumpWidget(
      const ProviderScope(child: MaterialApp(home: SchedulesPage())),
    );
    await tester.pump();
    expect(find.byKey(const ValueKey('schedule-create')), findsOneWidget);

    await tester.tap(find.byKey(const ValueKey('schedule-create')));
    await tester.pumpAndSettle();

    expect(find.text('新建定时任务'), findsOneWidget);
    expect(find.text('调度模式'), findsOneWidget);
    expect(find.text('cron'), findsOneWidget);
    expect(find.text('一次'), findsOneWidget);
    expect(find.text('间隔'), findsOneWidget);
    expect(find.text('每日'), findsOneWidget);
    expect(find.text('每周'), findsOneWidget);
    expect(find.text('日期'), findsOneWidget);
    expect(find.text('启用任务'), findsOneWidget);
    expect(find.text('技能（可选）'), findsOneWidget);
    expect(find.text('MCP 服务（可选）'), findsOneWidget);
    expect(find.text('最大重试次数'), findsOneWidget);
    expect(find.text('重试间隔（分钟）'), findsOneWidget);
    await tester.tap(find.text('每日'));
    await tester.pumpAndSettle();
    expect(find.textContaining('每日时间'), findsOneWidget);
    tester.view.devicePixelRatio = 1;
    tester.view.viewInsets = const FakeViewPadding(bottom: 310);
    addTearDown(tester.view.reset);
    await tester.pumpAndSettle();
    expect(find.text('创建').hitTestable(), findsOneWidget);
    await tester.tap(find.text('创建'));
    await tester.pumpAndSettle();
    expect(find.text('名称和任务内容不能为空'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });
}
