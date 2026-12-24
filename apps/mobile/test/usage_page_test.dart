import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:worldbase_mobile/core/harness_client.dart';
import 'package:worldbase_mobile/core/ios_ui.dart';
import 'package:worldbase_mobile/features/settings/usage_page.dart';

class _Client implements HarnessClient {
  final calls = <int>[];
  final pending = Completer<UsageSummary>();
  bool fail = false;

  @override
  Future<UsageSummary> usageSummary({int days = 30}) async {
    calls.add(days);
    if (fail) throw StateError('private');
    if (days == 7) return pending.future;
    if (days == 1) return UsageSummary.fromJson({});
    return _summary();
  }

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

UsageSummary _summary() {
  final now = DateTime.now();
  String day(int offset) => DateTime(
    now.year,
    now.month,
    now.day - offset,
  ).toIso8601String().split('T').first;
  const tracked = {
    'inputTokens': 200,
    'outputTokens': 15,
    'cacheReadTokens': 160,
    'cacheTrackedInputTokens': 200,
  };
  const old = {'inputTokens': 100, 'outputTokens': 10};
  return UsageSummary.fromJson({
    ...tracked,
    'totalInputTokens': 300,
    'totalOutputTokens': 25,
    'daily': [
      {'day': day(29), ...old},
      {'day': day(0), ...tracked},
    ],
    'byModel': [
      {'model': 'legacy', ...old},
      {
        'model': 'opencode/long-model-name-that-wraps-at-narrow-width',
        ...tracked,
      },
    ],
  });
}

void main() {
  Future<void> show(
    WidgetTester tester,
    _Client client, {
    bool narrow = false,
  }) async {
    await tester.binding.setSurfaceSize(
      narrow ? const Size(320, 568) : const Size(420, 900),
    );
    addTearDown(() => tester.binding.setSurfaceSize(null));
    await tester.pumpWidget(
      MaterialApp(
        theme: narrow ? buildDawnDarkTheme() : buildIosTheme(),
        builder: (context, child) => MediaQuery(
          data: MediaQuery.of(context)
              .copyWith(textScaler: TextScaler.linear(narrow ? 1.4 : 1)),
          child: child!,
        ),
        home: UsagePage(client: client),
      ),
    );
    await tester.pumpAndSettle();
  }

  testWidgets(
    'shows tracked cache coverage, zero-priced tokens and empty calendar days',
    (tester) async {
      final client = _Client();
      await show(tester, client);
      expect(client.calls, [30]);
      expect(find.text('80.0%'), findsOneWidget);
      expect(find.text('缓存读取 160 / 200 输入 Token'), findsOneWidget);
      expect(find.text('命中 —'), findsOneWidget);
      expect(find.text('215 Token'), findsOneWidget);
      expect(find.text('325'), findsOneWidget);
      expect(
        tester.getTopLeft(find.textContaining('opencode/')).dy,
        lessThan(tester.getTopLeft(find.text('legacy')).dy),
      );
      final squares = find.bySemanticsLabel(RegExp('，.* Token，命中率 '));
      expect(squares, findsNWidgets(30));
      await tester.tap(squares.first);
      await tester.pump();
      expect(find.text('110 Token'), findsOneWidget);
      await tester.tap(squares.at(15));
      await tester.pump();
      expect(find.text('0 Token'), findsOneWidget);
      expect(find.text('缓存命中率 —'), findsOneWidget);
    },
  );

  testWidgets(
    '90-day heatmap keeps square cells and maps taps to calendar days',
    (tester) async {
      final client = _Client();
      await show(tester, client, narrow: true);
      await tester.tap(find.text('90 天'));
      await tester.pumpAndSettle();
      expect(client.calls, [30, 90]);
      final cells = find.bySemanticsLabel(RegExp('，.* Token，命中率 '));
      expect(cells, findsNWidgets(90));
      final old = find.bySemanticsLabel(RegExp('，110 Token，命中率 —'));
      await tester.ensureVisible(old);
      await tester.pumpAndSettle();
      final size = tester.getSize(old);
      expect(size.height, size.width);
      await tester.tap(old);
      await tester.pump();
      expect(find.text('110 Token'), findsOneWidget);
      expect(find.text('缓存命中率 —'), findsOneWidget);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'period changes discard late results, old responses leave rate unavailable',
    (tester) async {
      final client = _Client();
      await show(tester, client);
      await tester.tap(find.text('7 天'));
      await tester.pump();
      await tester.tap(find.text('今天'));
      await tester.pumpAndSettle();
      expect(client.calls, [30, 7, 1]);
      client.pending.complete(UsageSummary.fromJson({'totalInputTokens': 900}));
      await tester.pumpAndSettle();
      expect(find.text('这段时间暂无用量记录'), findsOneWidget);
      await tester.tap(find.text('7 天'));
      await tester.pumpAndSettle();
      expect(find.text('900'), findsNWidgets(2)); // Total and input are equal.
      expect(find.text('—'), findsOneWidget);
      expect(find.text('0.0%'), findsNothing);
    },
  );

  testWidgets('does not round a nonzero cache read down to a miss', (
    tester,
  ) async {
    final client = _Client();
    client.pending.complete(
      UsageSummary.fromJson({
        'totalInputTokens': 100000,
        'cacheTrackedInputTokens': 100000,
        'cacheReadTokens': 1,
      }),
    );
    await show(tester, client);
    await tester.tap(find.text('7 天'));
    await tester.pumpAndSettle();
    expect(find.text('<0.1%'), findsOneWidget);
  });

  testWidgets(
    'retry and refresh fit a narrow dark screen at larger text size',
    (tester) async {
      final client = _Client()..fail = true;
      await show(tester, client, narrow: true);
      expect(find.textContaining('private'), findsNothing);
      client.fail = false;
      await tester.tap(find.text('无法读取用量，点按重试'));
      await tester.pumpAndSettle();
      await tester.drag(find.byType(ListView), const Offset(0, -580));
      await tester.pumpAndSettle();
      expect(find.text('legacy'), findsOneWidget);
      await tester.tap(find.bySemanticsLabel('刷新'));
      await tester.pumpAndSettle();
      expect(client.calls, [30, 30, 30]);
      expect(tester.takeException(), isNull);
    },
  );
}
