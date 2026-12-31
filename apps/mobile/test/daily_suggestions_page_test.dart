import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:worldbase_mobile/core/daily_suggestions_provider.dart';
import 'package:worldbase_mobile/core/ios_ui.dart';
import 'package:worldbase_mobile/core/providers.dart';
import 'package:worldbase_mobile/features/settings/daily_suggestions_page.dart';

class _Providers extends ProvidersNotifier {
  _Providers(this.configured);
  final bool configured;

  @override
  Future<Map<String, dynamic>> build() async => {
    'providers': [
      if (configured)
        {
          'id': 'p',
          'name': '私有服务',
          'models': [
            {'id': 'model'},
          ],
        },
    ],
  };
}

class _Offline implements DailySuggestionBackend {
  @override
  bool get isConnected => false;

  @override
  Future<bool> hasProvider(String? providerId) async => false;

  @override
  Future<DailySuggestionContext> collectContext(DailySuggestionContextScope scope) async =>
      const DailySuggestionContext();

  @override
  Future<String> complete(String prompt, {String? providerId, String? modelId}) async =>
      throw StateError('No model calls expected');
}

Future<ProviderContainer> _show(
  WidgetTester tester, {
  DailySuggestionPreferences? initial = const DailySuggestionPreferences(),
  List<DailySuggestionBatch> batches = const [],
  bool narrow = false,
  bool configured = true,
}) async {
  if (initial != null) {
    SharedPreferences.setMockInitialValues({
      'dailySuggestions:v1': jsonEncode({'preferences': initial, 'batches': batches}),
    });
  }
  await tester.binding.setSurfaceSize(narrow ? const Size(320, 568) : const Size(390, 844));
  addTearDown(() => tester.binding.setSurfaceSize(null));
  await tester.pumpWidget(
    ProviderScope(
      key: UniqueKey(),
      overrides: [
        providersProvider.overrideWith(() => _Providers(configured)),
        dailySuggestionDepsProvider.overrideWith(
          (_) => DailySuggestionDeps(backend: _Offline(), now: () => DateTime(2026, 9, 19, 10)),
        ),
      ],
      child: MaterialApp(
        theme: narrow ? buildDawnDarkTheme() : buildIosTheme(),
        builder: (context, child) => MediaQuery(
          data: MediaQuery.of(context).copyWith(textScaler: TextScaler.linear(narrow ? 1.5 : 1)),
          child: child!,
        ),
        home: const DailySuggestionsPage(),
      ),
    ),
  );
  await tester.pumpAndSettle();
  return ProviderScope.containerOf(tester.element(find.byType(DailySuggestionsPage)));
}

Future<void> _tap(WidgetTester tester, String label) async {
  await tester.pumpAndSettle();
  final target = find.text(label).last;
  await tester.ensureVisible(target);
  await tester.pumpAndSettle();
  await tester.tap(target);
  await tester.pumpAndSettle();
}

void main() {
  test('legacy first-open data keeps the original default without scheduling a time', () {
    for (final time in [null, '25:99']) {
      final trigger = DailySuggestionPreferences.fromJson({
        'trigger': {'kind': 'first-open', 'timeOfDay': ?time},
      }).trigger;
      expect(trigger.timeOfDay, '09:00');
      expect(trigger.toJson(), {'kind': 'first-open'});
    }
  });

  testWidgets('random-only settings show a live preview with no model or profile setup', (tester) async {
    final container = await _show(tester, configured: false);
    final before = container.read(dailySuggestionsProvider).randomKnowledge!;
    expect(find.text(before.title), findsOneWidget);
    expect(find.text('推荐类型'), findsNothing);
    expect(find.text('生成设置'), findsNothing);
    expect(find.byType(EditableText), findsNothing);

    await _tap(tester, '换一张 · 余 $knowledgeShuffleLimit 次');
    expect(find.text(before.title), findsNothing);
    expect(find.text(container.read(dailySuggestionsProvider).randomKnowledge!.title), findsOneWidget);
    await _tap(tester, '知识来源');
    await _tap(tester, '工作领域');
    expect(find.text('生成设置'), findsNothing);
    await _tap(tester, '随机');
    expect(find.text('至少保留一种知识来源'), findsOneWidget);
    await _tap(tester, '知识探索');
    expect(find.text('随机题库'), findsNothing);
    expect(find.text('知识来源'), findsNothing);
  });

  testWidgets(
    'saved model, time and selected types survive toggles, and cancelling a time keeps first-open',
    (tester) async {
      var container = await _show(
        tester,
        initial: const DailySuggestionPreferences(
          types: [SuggestionType.learnQuestion],
          trigger: DailySuggestionTrigger.time('17:35'),
          providerId: 'p',
          modelId: 'model',
          knowledge: KnowledgePreferences(enabled: false),
        ),
      );
      DailySuggestionPreferences prefs() => container.read(dailySuggestionsProvider).preferences;

      await _tap(tester, '个性化推荐');
      expect(find.text('私有服务 · model'), findsOneWidget);
      await _tap(tester, '推荐类型');
      await _tap(tester, '思考题');
      expect(find.text('至少保留一种推荐类型'), findsOneWidget);
      await _tap(tester, '新项目想法');
      await _tap(tester, '推荐类型');
      await _tap(tester, '5');
      await _tap(tester, '个性化推荐');
      expect(find.text('生成设置'), findsNothing);
      await _tap(tester, '个性化推荐');
      expect(prefs().types, [SuggestionType.newIdea, SuggestionType.learnQuestion]);
      expect(prefs().countPerType, 5);
      expect(find.text('私有服务 · model'), findsOneWidget);
      expect(find.text('每天 17:35'), findsOneWidget);

      await _tap(tester, '生成时间');
      await _tap(tester, '每天首次打开');
      await _tap(tester, '固定时间');
      expect(prefs().trigger.kind, DailySuggestionTriggerKind.firstOpen);
      await _tap(tester, '取消');
      expect(prefs().trigger.kind, DailySuggestionTriggerKind.firstOpen);
      container = await _show(tester, initial: null);
      expect(prefs().trigger.kind, DailySuggestionTriggerKind.firstOpen);
      expect(prefs().trigger.timeOfDay, '17:35');
      await _tap(tester, '生成时间');
      await _tap(tester, '固定时间');
      await _tap(tester, '完成');
      expect(prefs().trigger.kind, DailySuggestionTriggerKind.time);
      expect(prefs().trigger.timeOfDay, '17:35');
      final saved = (await SharedPreferences.getInstance()).getString('dailySuggestions:v1')!;
      expect(jsonDecode(saved)['preferences'], prefs().toJson());
    },
  );

  testWidgets('yesterday’s exhausted batch does not block today’s first generation', (tester) async {
    final container = await _show(
      tester,
      initial: const DailySuggestionPreferences(
        enabled: true,
        knowledge: KnowledgePreferences(enabled: false),
      ),
      batches: const [
        DailySuggestionBatch(
          date: '2026-09-18',
          generatedAt: '2026-09-18T14:00:00',
          status: 'ok',
          items: [],
          manualRefreshCount: dailySuggestionManualRefreshLimit,
        ),
      ],
    );
    expect(find.text('上次生成于 9/18 14:00'), findsOneWidget);
    expect(find.text('今日次数已用完'), findsNothing);
    await _tap(tester, '立即生成');
    final current = container.read(dailySuggestionsProvider).lastGeneration;
    expect(current?.date, '2026-09-19');
    expect(current?.manualRefreshRemaining, dailySuggestionManualRefreshLimit);
  });

  testWidgets('one model picker serves both groups and reverts to the app default', (tester) async {
    final container = await _show(
      tester,
      initial: const DailySuggestionPreferences(
        enabled: true,
        knowledge: KnowledgePreferences(sources: [KnowledgeSource.random, KnowledgeSource.crossDiscipline]),
      ),
    );
    DailySuggestionPreferences prefs() => container.read(dailySuggestionsProvider).preferences;
    await _tap(tester, '随机题库');
    expect(find.text('生成模型'), findsOneWidget);
    await _tap(tester, '生成模型');
    await _tap(tester, 'model');
    expect(prefs().modelId, 'model');
    await _tap(tester, '个性化推荐');
    expect(find.text('私有服务 · model'), findsOneWidget);
    await _tap(tester, '生成模型');
    await _tap(tester, '跟随默认设置');
    expect(prefs().providerId, isNull);
    expect(prefs().modelId, isNull);
    expect(prefs().knowledge.sources, [KnowledgeSource.random, KnowledgeSource.crossDiscipline]);
  });

  testWidgets('knowledge alone can configure sharing, preserves Chinese input and fits dark narrow layouts', (
    tester,
  ) async {
    final container = await _show(tester, narrow: true);
    DailySuggestionPreferences prefs() => container.read(dailySuggestionsProvider).preferences;
    await _tap(tester, '知识来源');
    await _tap(tester, '我想学的');
    expect(find.text('生成设置'), findsOneWidget);
    expect(find.text('请添加一个主题，以便生成「我想学的」卡片。'), findsOneWidget);
    final interest = find.byType(EditableText).first;
    await tester.ensureVisible(interest);
    await tester.showKeyboard(interest);
    tester.testTextInput.updateEditingValue(
      const TextEditingValue(text: 'tian', composing: TextRange(start: 0, end: 4)),
    );
    await tester.pump();
    await _tap(tester, '添加');
    expect(prefs().knowledge.interests, isEmpty);
    await tester.enterText(interest, '  天文学  ');
    await tester.testTextInput.receiveAction(TextInputAction.done);
    await tester.pumpAndSettle();
    expect(prefs().knowledge.interests, ['天文学']);
    await tester.enterText(interest, '这是一条非常长的知识探索话题用于测试窄屏显示换行');
    await _tap(tester, '添加');
    expect(prefs().knowledge.interests, hasLength(2));
    final profession = find.byType(EditableText).last;
    await tester.ensureVisible(profession);
    await tester.enterText(profession, '开发者');
    await _tap(tester, '共享信息');
    await _tap(tester, '会话标题');
    expect(prefs().context.conversationTitles, isFalse);
    expect(prefs().knowledge.profession, '开发者');
    await _tap(tester, '知识探索');
    expect(find.byType(EditableText), findsNothing);
    await _tap(tester, '知识探索');
    expect(find.text('天文学'), findsOneWidget);
    expect(find.text('开发者'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });
}
