import 'dart:async';
import 'dart:ui' show DisplayFeature, DisplayFeatureState, DisplayFeatureType;

import 'package:flutter/cupertino.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:worldbase_mobile/features/chat/workbench_chrome.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';

import 'package:worldbase_mobile/core/display_preferences.dart';
import 'package:worldbase_mobile/core/glass.dart';
import 'package:worldbase_mobile/core/ios_ui.dart';
import 'package:worldbase_mobile/core/markdown_renderer.dart';
import 'package:worldbase_mobile/core/providers.dart';
import 'package:worldbase_mobile/features/chat/chat_tab.dart';
import 'package:worldbase_mobile/features/chat/chat_composer.dart';
import 'package:worldbase_mobile/features/chat/chat_transcript.dart';

class _TestAgentsNotifier extends AgentsNotifier {
  _TestAgentsNotifier(this.agents);

  final List<AgentDefinition> agents;

  @override
  Future<List<AgentDefinition>> build() async => agents;
}

class _TestConversationsNotifier extends ConversationsNotifier {
  @override
  Future<List<ConversationMeta>> build() async => const [];
}

class _SteeringChat extends ChatController {
  final sent = <String>[];

  @override
  Future<bool> steer(String text) async {
    sent.add(text);
    return sent.length > 1;
  }
}

class _EmptyProviders extends ProvidersNotifier {
  @override
  Future<Map<String, dynamic>> build() async => {'providers': []};
}

class _LongHistory extends ConversationsNotifier {
  final items = List.generate(
    450,
    (i) => ConversationMeta(
      id: 'room-$i',
      title: '第 $i 段对话',
      updatedAt: DateTime.now()
          .subtract(Duration(minutes: i))
          .toIso8601String(),
    ),
  );

  @override
  Future<List<ConversationMeta>> build() async => items;

  @override
  Future<List<ConversationMeta>> search(String query, int offset) async =>
      query == '正文' ? [items.last] : [];
}

class _PagedHistory extends _LongHistory {
  Completer<void>? gate;
  final lookups = <List<String>>[];

  @override
  Future<List<ConversationMeta>> build() async => items.take(100).toList();

  @override
  Future<List<ConversationMeta>> lookup(List<String> ids) async {
    lookups.add(ids);
    await gate?.future;
    return items.where((c) => ids.contains(c.id)).toList();
  }
}

Widget _home({bool dark = false, bool paged = false}) => ProviderScope(
  retry: (_, _) => null,
  overrides: [
    providersProvider.overrideWith(_EmptyProviders.new),
    agentsProvider.overrideWith(() => _TestAgentsNotifier([])),
    conversationsProvider.overrideWith(
      paged ? _PagedHistory.new : _LongHistory.new,
    ),
  ],
  child: MaterialApp(
    theme: dark ? buildDawnDarkTheme() : buildIosTheme(),
    home: const ChatTab(),
  ),
);

void main() {
  setUp(() => SharedPreferences.setMockInitialValues({}));
  testWidgets(
    'chat font applies to plain and rich messages while keeping system scaling and composer size',
    (tester) async {
      tester.platformDispatcher.textScaleFactorTestValue = 1.25;
      addTearDown(tester.platformDispatcher.clearTextScaleFactorTestValue);
      await tester.pumpWidget(ChatFontSize(size: 22, child: _home()));
      final chat = ProviderScope.containerOf(
        tester.element(find.byType(ChatTab)),
        listen: false,
      ).read(chatProvider.notifier);
      chat.restoreConversationForTesting('a', [
        UiMessage(id: 'u', role: 'user', text: '请确认当前任务'),
        UiMessage(id: 'a', role: 'assistant', text: '**已确认**'),
      ], select: true);
      await tester.pumpAndSettle();
      final body = find.text('请确认当前任务');
      expect(tester.widget<Text>(body).style!.fontSize, 22);
      expect(
        tester
            .widget<MarkdownMessage>(find.byType(MarkdownMessage))
            .bodyFontSize,
        22,
      );
      expect(MediaQuery.textScalerOf(tester.element(body)).scale(22), 27.5);
      final inputs = tester.widgetList<CupertinoTextField>(
        find.descendant(
          of: find.byType(ChatComposer),
          matching: find.byType(CupertinoTextField),
        ),
      );
      expect(inputs, isNotEmpty);
      expect(
        inputs.map((input) => input.style?.fontSize),
        everyElement(isNot(22)),
      );
      await tester.pumpWidget(const SizedBox.shrink());
    },
  );
  testWidgets(
    'composer icons retain touch targets and actions in both themes',
    (tester) async {
      final input = TextEditingController();
      final focus = FocusNode();
      addTearDown(input.dispose);
      addTearDown(focus.dispose);
      final actions = <String>[];
      for (final dark in [false, true]) {
        input.clear();
        await tester.pumpWidget(
          ProviderScope(
            retry: (_, _) => null,
            overrides: [providersProvider.overrideWith(_EmptyProviders.new)],
            child: MaterialApp(
              theme: dark ? buildDawnDarkTheme() : buildIosTheme(),
              home: Scaffold(
                body: Center(
                  child: SizedBox(
                    width: 393,
                    child: ChatComposer(
                      controller: input,
                      focusNode: focus,
                      onAttach: () => actions.add('attach'),
                      onTools: () => actions.add('tools'),
                      onSend: () => actions.add('send'),
                    ),
                  ),
                ),
              ),
            ),
          ),
        );
        await tester.pumpAndSettle();
        final attach = find.byKey(const ValueKey('chat-attach'));
        final tools = find.byKey(const ValueKey('chat-tools'));
        final send = find.byType(DawnSendButton);
        final controls = [
          attach,
          tools,
          find.byKey(const ValueKey('chat-model-selector')),
          find.byKey(const ValueKey('chat-options')),
          send,
        ];
        final row = tester.getCenter(attach).dy;
        for (final control in controls) {
          expect(
            tester.getSize(control).shortestSide,
            greaterThanOrEqualTo(44),
          );
          expect(tester.getCenter(control).dy, closeTo(row, 1));
        }
        final palette = DawnPalette.of(tester.element(send));
        Icon arrow() =>
            tester.widget<Icon>(find.byIcon(CupertinoIcons.arrow_up));
        expect(arrow().color, palette.ink3);
        await tester.tap(send);
        await tester.tap(attach);
        await tester.tap(tools);
        await tester.enterText(find.byKey(const ValueKey('local-input')), '你好');
        await tester.pumpAndSettle();
        expect(arrow().color, isNot(palette.ink3));
        await tester.tap(send);
        expect(actions, ['attach', 'tools', 'send']);
        actions.clear();
        await tester.pumpWidget(const SizedBox.shrink());
      }
    },
  );

  testWidgets(
    'a running chat can send a correction and retain a failed draft',
    (tester) async {
      await tester.binding.setSurfaceSize(const Size(320, 680));
      addTearDown(() => tester.binding.setSurfaceSize(null));
      final chat = _SteeringChat();
      final container = ProviderContainer(
        retry: (_, _) => null,
        overrides: [chatProvider.overrideWith(() => chat)],
      );
      addTearDown(container.dispose);
      container.read(chatProvider.notifier);
      chat.restoreConversationForTesting('a', [
        UiMessage(id: 'pending', role: 'assistant', streaming: true),
      ], select: true);
      chat.startConversationRunForTesting('a', 'stream-a');
      await tester.pumpWidget(
        UncontrolledProviderScope(
          container: container,
          child: MaterialApp(theme: buildIosTheme(), home: const ChatTab()),
        ),
      );
      await tester.pump();
      expect(find.byIcon(CupertinoIcons.stop_fill), findsOneWidget);
      expect(find.text('补充信息或纠正方向…'), findsOneWidget);
      await tester.enterText(find.byType(CupertinoTextField), '改成中文');
      await tester.pump();
      await tester.tap(find.byType(DawnSendButton));
      await tester.pump();
      expect(find.text('改成中文'), findsOneWidget);
      expect(find.text('补充说明未发送，内容已保留。'), findsOneWidget);
      await tester.tap(find.byType(DawnSendButton));
      await tester.pump();
      expect(chat.sent, ['改成中文', '改成中文']);
      expect(find.text('改成中文'), findsNothing);
      expect(chat.activeStreamId, 'stream-a');
      expect(tester.takeException(), isNull);
      await tester.pumpWidget(const SizedBox.shrink());
    },
  );

  testWidgets('streamed text replaces thinking without a trailing cursor row', (
    tester,
  ) async {
    await tester.pumpWidget(_home());
    final chat = ProviderScope.containerOf(
      tester.element(find.byType(ChatTab)),
      listen: false,
    ).read(chatProvider.notifier);
    chat.restoreConversationForTesting('a', [
      UiMessage(id: 'pending', role: 'assistant', streaming: true),
    ], select: true);
    chat.startConversationRunForTesting('a', 'run');
    await tester.pump();
    expect(find.text('正在思考…'), findsOneWidget);

    chat.handleFrameForTesting(
      EventFrame(
        streamId: 'run',
        seq: 1,
        ts: '',
        kind: 'delta',
        data: {'text': '第一段'},
      ),
    );
    await tester.pump();
    expect(find.text('正在思考…'), findsNothing);
    final answer = find.byType(MarkdownMessage);
    expect(tester.widget<MarkdownMessage>(answer).data, '第一段');
    final content = find
        .ancestor(of: answer, matching: find.byType(Column))
        .first;
    expect(tester.getBottomLeft(content).dy, tester.getBottomLeft(answer).dy);
    await tester.pumpWidget(const SizedBox.shrink());
  });

  testWidgets('reasoning fallback is a notice for the matching run only', (
    tester,
  ) async {
    await tester.binding.setSurfaceSize(const Size(320, 680));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    await tester.pumpWidget(_home());
    final container = ProviderScope.containerOf(
      tester.element(find.byType(ChatTab)),
      listen: false,
    );
    final chat = container.read(chatProvider.notifier);
    final notice = find.textContaining('本轮已切换为普通推理');
    for (final id in ['a', 'b']) {
      chat.restoreConversationForTesting(id, [
        UiMessage(id: 'pending', role: 'assistant', streaming: true),
      ], select: id == 'a');
      chat.startConversationRunForTesting(id, 'run-$id');
    }
    await tester.pump();
    final fallback = EventFrame.fromJson({
      'streamId': 'run-b',
      'kind': 'reasoning_fallback',
    });
    chat.handleFrameForTesting(fallback);
    await tester.pump();
    expect(notice, findsNothing);

    chat.handleFrameForTesting(
      EventFrame.fromJson({'streamId': 'run-a', 'kind': 'reasoning_fallback'}),
    );
    await tester.pump();
    expect(notice.hitTestable(), findsOneWidget);
    expect(container.read(chatProvider).single.text, isEmpty);
    chat.handleFrameForTesting(
      EventFrame.fromJson({
        'streamId': 'run-a',
        'kind': 'delta',
        'text': '回答正文',
      }),
    );
    await tester.pump();
    expect(notice, findsOneWidget);
    chat.handleFrameForTesting(
      EventFrame.fromJson({'streamId': 'run-a', 'kind': 'done'}),
    );
    await tester.pump();
    expect(notice, findsNothing);
    expect(container.read(chatProvider).single.text, '回答正文');

    chat.selectConversationForTesting('b');
    await tester.pump();
    expect(notice, findsOneWidget);
    chat.handleFrameForTesting(
      EventFrame.fromJson({'streamId': 'run-b', 'kind': 'done'}),
    );
    chat.handleFrameForTesting(fallback);
    await tester.pump();
    expect(notice, findsNothing);
    await tester.pumpWidget(const SizedBox.shrink());
  });

  testWidgets(
    'review is opt-in and keeps the settings button usable on narrow screens',
    (tester) async {
      await tester.binding.setSurfaceSize(const Size(393, 740));
      addTearDown(() => tester.binding.setSurfaceSize(null));
      await tester.pumpWidget(_home());
      await tester.pumpAndSettle();
      final options = find.byKey(const ValueKey('chat-options'));
      final toggle = find.byKey(const ValueKey('chat-review-approvals'));
      final shield = find.descendant(
        of: options,
        matching: find.byIcon(CupertinoIcons.checkmark_shield),
      );
      await tester.tap(options);
      await tester.pumpAndSettle();
      expect(find.text('计划模式'), findsNothing);
      expect(find.textContaining('下轮发送时生效'), findsOneWidget);
      expect(tester.widget<CupertinoSwitch>(toggle).value, isFalse);
      await tester.tap(toggle);
      await tester.pumpAndSettle();
      await tester.tap(find.text('完成'));
      await tester.pumpAndSettle();
      expect(shield, findsOneWidget);
      expect(find.text('帮我审批'), findsOneWidget);
      await tester.binding.setSurfaceSize(const Size(320, 568));
      await tester.pumpAndSettle();
      expect(shield, findsOneWidget);
      expect(find.text('帮我审批'), findsNothing);
      expect(tester.getSize(options).shortestSide, greaterThanOrEqualTo(44));
      await tester.tap(options);
      await tester.pumpAndSettle();
      expect(tester.widget<CupertinoSwitch>(toggle).value, isTrue);
      await tester.tap(toggle);
      await tester.pumpAndSettle();
      await tester.tap(find.text('完成'));
      await tester.pumpAndSettle();
      expect(shield, findsNothing);
      expect(tester.takeException(), isNull);
      await tester.pumpWidget(const SizedBox.shrink());
    },
  );

  testWidgets('chat home stays clean and drawer fits a narrow screen', (
    tester,
  ) async {
    await tester.binding.setSurfaceSize(const Size(360, 740));
    addTearDown(() => tester.binding.setSurfaceSize(null));

    await tester.pumpWidget(
      ProviderScope(
        child: MaterialApp(theme: buildIosTheme(), home: const ChatTab()),
      ),
    );
    await tester.pump();

    expect(find.text('帮我写一封得体的请假邮件'), findsNothing);
    expect(find.text('看看今天的日程,留个喘息的空档'), findsNothing);
    expect(find.text('用大白话解释「量子纠缠」'), findsNothing);
    final attach = find.byKey(const ValueKey('chat-attach'));
    expect(tester.getSize(attach), const Size.square(44));
    expect(
      find.descendant(of: attach, matching: find.byIcon(CupertinoIcons.plus)),
      findsOneWidget,
    );
    expect(find.byIcon(CupertinoIcons.paperclip), findsNothing);
    expect(find.byIcon(CupertinoIcons.smiley), findsNothing);
    expect(find.byIcon(CupertinoIcons.sparkles), findsOneWidget);
    expect(find.byIcon(CupertinoIcons.arrow_up), findsOneWidget);
    expect(find.byKey(const ValueKey('chat-model-selector')), findsOneWidget);
    expect(find.text('本机'), findsOneWidget);
    expect(find.text('协作'), findsOneWidget);
    expect(find.text('今天想做点什么？'), findsOneWidget);
    expect(find.text('试试说「帮我做个旅行清单」'), findsOneWidget);
    final add = find.byKey(const ValueKey('new-chat'));
    expect(tester.getSize(add), const Size(44, 44));
    expect(
      tester.getSize(
        find.descendant(of: add, matching: find.byType(WorkbenchGlass)),
      ),
      const Size(34, 34),
    );

    await tester.tap(find.byIcon(CupertinoIcons.sidebar_left));
    await tester.pumpAndSettle();

    expect(find.text('搜索标题或消息'), findsOneWidget);
    expect(find.text('工具库'), findsOneWidget);
    expect(find.text('任务'), findsOneWidget);
    expect(find.text('我的'), findsOneWidget);
    expect(tester.takeException(), isNull);

    await tester.pumpWidget(const SizedBox.shrink());
  });

  testWidgets(
    'new opens a blank conversation, agent choice stays optional and scrollable',
    (tester) async {
      await tester.binding.setSurfaceSize(const Size(360, 640));
      addTearDown(() => tester.binding.setSurfaceSize(null));
      final agents = List.generate(
        30,
        (index) => AgentDefinition(
          id: 'agent-$index',
          name: 'Agent $index',
          description: '第 $index 个测试 Agent',
        ),
      );

      final container = ProviderContainer(
        retry: (_, _) => null,
        overrides: [
          agentsProvider.overrideWith(() => _TestAgentsNotifier(agents)),
          conversationsProvider.overrideWith(_TestConversationsNotifier.new),
        ],
      );
      addTearDown(container.dispose);
      await container.read(agentsProvider.future);
      await container.read(conversationsProvider.future);

      await tester.pumpWidget(
        UncontrolledProviderScope(
          container: container,
          child: MaterialApp(theme: buildIosTheme(), home: const ChatTab()),
        ),
      );
      await tester.pump();
      await tester.enterText(find.byKey(const ValueKey('local-input')), '原草稿');
      await tester.tap(find.byKey(const ValueKey('new-chat')));
      await tester.pumpAndSettle();
      expect(find.text('新对话'), findsOneWidget);
      expect(find.text('原草稿'), findsNothing);
      expect(find.byKey(const ValueKey('agent-picker-list')), findsNothing);
      await tester.tap(find.byKey(const ValueKey('chat-options')));
      await tester.pumpAndSettle();
      await tester.tap(find.text('对话助手'));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 500));

      final list = find.byKey(const ValueKey('agent-picker-list'));
      expect(find.text('选择对话助手'), findsOneWidget);
      expect(list, findsOneWidget);
      expect(tester.getBottomLeft(list).dy, lessThanOrEqualTo(640));

      final scrollable = find.descendant(
        of: list,
        matching: find.byType(Scrollable),
      );
      await tester.scrollUntilVisible(
        find.text('Agent 29'),
        240,
        scrollable: scrollable,
      );
      expect(find.text('Agent 29'), findsOneWidget);
      await tester.ensureVisible(find.text('Agent 29'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Agent 29'));
      await tester.pumpAndSettle();
      expect(container.read(selectedAgentProvider)?.id, 'agent-29');
      await tester.tap(find.text('完成'));
      await tester.pumpAndSettle();
      await tester.tap(find.byIcon(CupertinoIcons.chevron_left));
      await tester.pumpAndSettle();
      expect(find.text('原草稿'), findsOneWidget);
      expect(container.read(selectedAgentProvider), isNull);
      expect(tester.takeException(), isNull);

      await tester.pumpWidget(const SizedBox.shrink());
    },
  );

  testWidgets(
    'Duo closes, opens, rotates and enters split view without losing drafts',
    (tester) async {
      final view = tester.view;
      view.devicePixelRatio = 1;
      addTearDown(view.reset);
      Future<void> resize(
        Size size,
        FakeViewPadding padding, {
        double keyboard = 0,
        List<DisplayFeature> features = const [],
      }) async {
        view.physicalSize = size;
        view.padding = padding;
        view.viewPadding = padding;
        view.viewInsets = FakeViewPadding(bottom: keyboard);
        view.displayFeatures = features;
        await tester.pumpAndSettle();
        expect(tester.takeException(), isNull);
      }

      const local = ValueKey('local-input');
      const desktop = ValueKey('desktop-input');
      const history = ValueKey('wide-history');
      const newChat = ValueKey('new-chat');
      const pane = ValueKey('conversation-pane');
      const outer = Size(466, 678);
      const inner = Size(669, 951);
      const wide = Size(951, 669);
      await resize(outer, const FakeViewPadding(top: 54, bottom: 21));
      await tester.pumpWidget(_home());
      await tester.pumpAndSettle();
      expect(find.byKey(history), findsNothing);
      await tester.enterText(find.byKey(local), '本机保留这段话');
      await resize(
        inner,
        const FakeViewPadding(left: 64, right: 9, bottom: 21),
      );
      expect(find.byKey(history), findsOneWidget);
      expect(tester.getTopLeft(find.byKey(history)).dx, 64);
      expect(tester.getSize(find.byKey(pane)).width, greaterThanOrEqualTo(336));
      expect(
        tester.getBottomRight(find.byKey(newChat)).dx,
        lessThanOrEqualTo(660),
      );
      expect(find.text('本机保留这段话'), findsWidgets);
      await resize(
        wide,
        const FakeViewPadding(right: 54, bottom: 21),
        features: const [
          DisplayFeature(
            bounds: Rect.fromLTWH(462, 0, 9, 669),
            type: DisplayFeatureType.hinge,
            state: DisplayFeatureState.postureFlat,
          ),
        ],
      );
      expect(tester.getTopRight(find.byKey(history)).dx, 462);
      expect(tester.getTopLeft(find.byKey(pane)).dx, 471);
      await tester.tap(
        find.descendant(
          of: find.byType(WorkbenchBar),
          matching: find.text('协作'),
        ),
      );
      await tester.pumpAndSettle();
      expect(find.text('电脑任务'), findsOneWidget);
      expect(find.text('连接项目'), findsOneWidget);
      expect(
        tester.getTopLeft(find.text('电脑任务')).dy,
        lessThan(tester.getTopLeft(find.text('连接项目')).dy),
      );
      await tester.tap(find.byKey(newChat));
      await tester.pumpAndSettle();
      expect(find.byKey(desktop), findsOneWidget);
      expect(find.byType(CupertinoAlertDialog), findsNothing);
      await tester.enterText(find.byKey(desktop), '只发给电脑');
      await resize(
        const Size(335, 669),
        const FakeViewPadding(right: 18, bottom: 20),
      );
      expect(find.byKey(history), findsNothing);
      expect(find.text('只发给电脑'), findsOneWidget);
      await tester.tap(find.text('本机'));
      await tester.pumpAndSettle();
      expect(
        tester.widget<CupertinoTextField>(find.byKey(local)).controller!.text,
        '本机保留这段话',
      );
      await resize(
        const Size(844, 390),
        const FakeViewPadding(left: 59, right: 40),
        keyboard: 228,
      );
      expect(
        tester.getBottomRight(find.byKey(local)).dy,
        lessThanOrEqualTo(162),
      );
      expect(find.byKey(history), findsOneWidget);
      await resize(outer, const FakeViewPadding(top: 55, bottom: 20));
      await tester.tap(find.text('协作'));
      await tester.pumpAndSettle();
      expect(
        tester.widget<CupertinoTextField>(find.byKey(desktop)).controller!.text,
        '只发给电脑',
      );
      expect(
        tester.widget<DawnSendButton>(find.byType(DawnSendButton).last).onTap,
        isNull,
      );
      await tester.tap(find.byIcon(CupertinoIcons.chevron_left));
      await tester.pumpAndSettle();
      expect(find.text('只发给电脑'), findsOneWidget);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'drawer shows live status and reads only the visible conversation tail',
    (tester) async {
      await tester.binding.setSurfaceSize(const Size(320, 680));
      addTearDown(() => tester.binding.setSurfaceSize(null));
      await tester.pumpWidget(_home(dark: true));
      await tester.pumpAndSettle();
      final container = ProviderScope.containerOf(
        tester.element(find.byType(ChatTab)),
        listen: false,
      );
      final chat = container.read(chatProvider.notifier);
      final activities = container.read(
        conversationActivitiesProvider.notifier,
      );
      const id = 'room-0';
      chat.restoreConversationForTesting(id, [
        UiMessage(
          id: 'pending',
          role: 'assistant',
          streaming: true,
          text: '回复',
        ),
      ]);
      chat.startConversationRunForTesting(id, 'stream');
      activities.setTurn('room-1', ConversationActivity.approval);
      activities.setTurn('room-2', ConversationActivity.question);
      activities.setTurn('room-3', ConversationActivity.reviewing);
      activities.setTurn('room-4', ConversationActivity.failed);
      activities.setTurn('room-5', ConversationActivity.stopped);
      await tester.tap(find.byIcon(CupertinoIcons.sidebar_left));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 500));
      for (final (i, label) in [
        '生成中',
        '待审核',
        '待回答',
        'AI 审核中',
        '失败',
        '已停止',
      ].indexed) {
        final row = find.byKey(ValueKey('history-room-$i'));
        expect(
          find.descendant(of: row, matching: find.text(label)),
          findsOneWidget,
        );
        expect(tester.getSize(row).height, 44);
      }
      void finish(String stream) => chat.handleFrameForTesting(
        EventFrame(streamId: stream, seq: 1, ts: '', kind: 'done', data: {}),
      );
      finish('stream');
      await tester.pumpAndSettle();
      expect(find.text('已完成 · 未读'), findsOneWidget);
      await tester.tap(find.text('待处理 2'));
      await tester.pumpAndSettle();
      expect(find.text('待审核'), findsOneWidget);
      expect(find.text('待回答'), findsOneWidget);
      expect(find.text('第 0 段对话'), findsNothing);
      await tester.tap(find.text('进行中 1'));
      await tester.pumpAndSettle();
      expect(find.text('AI 审核中'), findsOneWidget);
      expect(find.text('待审核'), findsNothing);
      await tester.tap(find.text('未读 1'));
      await tester.pumpAndSettle();
      expect(find.text('第 0 段对话'), findsOneWidget);
      expect(find.text('AI 审核中'), findsNothing);
      await tester.tap(find.text('第 0 段对话'));
      await tester.pumpAndSettle();
      expect(container.read(conversationActivitiesProvider)[id], isNull);
      expect(
        container.read(conversationActivitiesProvider)['room-1'],
        ConversationActivity.approval,
      );

      // A full-width drawer hides the active transcript on a phone.
      await tester.tap(find.byIcon(CupertinoIcons.sidebar_left));
      await tester.pumpAndSettle();
      chat.startConversationRunForTesting(id, 'next');
      finish('next');
      await tester.pumpAndSettle();
      expect(find.text('已完成 · 未读'), findsOneWidget);
      await tester.tap(find.text('第 0 段对话'));
      await tester.pumpAndSettle();
      expect(container.read(conversationActivitiesProvider)[id], isNull);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
      chat.startConversationRunForTesting(id, 'away');
      finish('away');
      await tester.pumpAndSettle();
      expect(
        container.read(conversationActivitiesProvider)[id],
        ConversationActivity.unread,
      );
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
      await tester.pumpAndSettle();
      expect(container.read(conversationActivitiesProvider)[id], isNull);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets('unread lookup is retried when a pinned lookup is in flight', (
    tester,
  ) async {
    SharedPreferences.setMockInitialValues({
      'chat.pinned': ['room-448'],
    });
    await tester.binding.setSurfaceSize(const Size(360, 640));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    await tester.pumpWidget(_home(paged: true));
    await tester.pumpAndSettle();
    final scope = ProviderScope.containerOf(
      tester.element(find.byType(ChatTab)),
      listen: false,
    );
    final history = scope.read(conversationsProvider.notifier) as _PagedHistory;
    final gate = history.gate = Completer<void>();
    await tester.tap(find.byIcon(CupertinoIcons.sidebar_left));
    await tester.pumpAndSettle();
    expect(history.lookups.single, ['room-448']);
    scope
        .read(conversationActivitiesProvider.notifier)
        .setTurn('room-449', ConversationActivity.unread);
    gate.complete();
    await tester.pumpAndSettle();
    await tester.tap(find.text('未读 1'));
    await tester.pumpAndSettle();
    expect(find.text('第 449 段对话'), findsOneWidget);
    expect(history.lookups.last, ['room-449']);
  });

  testWidgets('unread filter resolves replies outside the first page', (
    tester,
  ) async {
    SharedPreferences.setMockInitialValues({
      'chat.unreadReplies': ['room-449'],
    });
    await tester.binding.setSurfaceSize(const Size(600, 620));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    await tester.pumpWidget(_home(paged: true));
    await tester.pumpAndSettle();
    await tester.tap(find.text('未读 1'));
    await tester.pumpAndSettle();
    expect(find.text('第 449 段对话'), findsOneWidget);
    expect(find.text('第 0 段对话'), findsNothing);
    await tester.tap(find.text('未读 1'));
    await tester.pumpAndSettle();
    expect(find.text('第 0 段对话'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets(
    'history builds compact rows lazily and finds saved message content',
    (tester) async {
      await tester.binding.setSurfaceSize(const Size(393, 852));
      addTearDown(() => tester.binding.setSurfaceSize(null));
      await tester.pumpWidget(_home());
      await tester.pumpAndSettle();
      await tester.tap(find.byIcon(CupertinoIcons.sidebar_left));
      await tester.pumpAndSettle();
      expect(find.text('第 0 段对话'), findsOneWidget);
      expect(find.text('第 449 段对话'), findsNothing);
      expect(
        tester.getSize(find.byKey(const ValueKey('history-room-0'))).height,
        44,
      );
      expect(
        tester.getBottomLeft(find.byKey(const ValueKey('history-room-10'))).dy,
        lessThan(852),
      );
      await tester.tap(find.byIcon(CupertinoIcons.ellipsis).first);
      await tester.pumpAndSettle();
      await tester.tap(find.text('置顶'));
      await tester.pumpAndSettle();
      expect(find.text('置顶'), findsOneWidget);
      await tester.enterText(find.byType(CupertinoSearchTextField), '正文');
      await tester.pump(const Duration(milliseconds: 250));
      await tester.pumpAndSettle();
      expect(find.text('第 449 段对话'), findsOneWidget);
      expect(find.text('第 0 段对话'), findsNothing);
      await tester.tap(find.byIcon(CupertinoIcons.ellipsis).first);
      await tester.pumpAndSettle();
      await tester.tap(find.text('归档'));
      await tester.pumpAndSettle();
      expect(find.text('第 449 段对话'), findsNothing);
      await tester.tap(find.text('已归档'));
      await tester.pumpAndSettle();
      expect(find.text('第 449 段对话'), findsOneWidget);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'small phone and compact keyboard leave send and controls reachable',
    (tester) async {
      final view = tester.view;
      view.devicePixelRatio = 1;
      view.physicalSize = const Size(320, 568);
      addTearDown(view.reset);
      tester.platformDispatcher.textScaleFactorTestValue = 1.45;
      addTearDown(tester.platformDispatcher.clearTextScaleFactorTestValue);
      await tester.pumpWidget(_home(dark: true));
      await tester.pumpAndSettle();
      await tester.enterText(
        find.byKey(const ValueKey('local-input')),
        '第一行\n第二行\n第三行\n第四行',
      );
      view.viewInsets = const FakeViewPadding(bottom: 330);
      await tester.pumpAndSettle();
      expect(
        tester.getBottomRight(find.byType(DawnSendButton)).dy,
        lessThanOrEqualTo(238),
      );
      expect(tester.takeException(), isNull);
      view.physicalSize = const Size(568, 320);
      view.viewInsets = const FakeViewPadding(bottom: 190);
      await tester.pumpAndSettle();
      expect(
        tester.getBottomRight(find.byType(DawnSendButton)).dy,
        lessThanOrEqualTo(130),
      );
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'provider setup opens from the empty composer on narrow screens',
    (tester) async {
      final view = tester.view;
      view.devicePixelRatio = 1;
      view.physicalSize = const Size(320, 568);
      addTearDown(view.reset);
      await tester.pumpWidget(_home());
      await tester.pumpAndSettle();
      await tester.enterText(find.byKey(const ValueKey('local-input')), '草稿');
      await tester.tap(find.byKey(const ValueKey('chat-model-selector')));
      await tester.pumpAndSettle();
      expect(find.text('接口类型'), findsOneWidget);
      expect(find.text('检测并保存'), findsOneWidget);
      final protocols = find.byKey(const ValueKey('provider-protocol'));
      expect(protocols, findsOneWidget);
      for (final item in const [
        'OpenAI Chat Completions',
        'OpenAI Responses',
        'Anthropic Messages',
      ]) {
        await tester.ensureVisible(protocols);
        await tester.tap(protocols);
        await tester.pumpAndSettle();
        await tester.tap(find.text(item).last);
        await tester.pumpAndSettle();
        expect(find.text(item), findsOneWidget);
        expect(find.text('保存'), findsOneWidget);
      }
      view.viewInsets = const FakeViewPadding(bottom: 270);
      await tester.pumpAndSettle();
      await tester.ensureVisible(find.text('保存'));
      await tester.pumpAndSettle();
      expect(tester.getBottomLeft(find.text('保存')).dy, lessThan(300));
      await tester.tap(find.text('保存'));
      await tester.pumpAndSettle();
      expect(find.text('请填写有效的 Base URL。'), findsOneWidget);
      view.viewInsets = FakeViewPadding.zero;
      await tester.binding.handlePopRoute();
      await tester.pumpAndSettle();
      expect(
        tester
            .widget<CupertinoTextField>(
              find.byKey(const ValueKey('local-input')),
            )
            .controller!
            .text,
        '草稿',
      );
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'pinned and archived conversations outside the current page are reachable',
    (tester) async {
      SharedPreferences.setMockInitialValues({
        'chat.pinned': <String>['room-449'],
        'chat.archived': <String>['room-419'],
      });
      await tester.binding.setSurfaceSize(const Size(669, 951));
      addTearDown(() => tester.binding.setSurfaceSize(null));
      await tester.pumpWidget(_home(paged: true));
      await tester.pumpAndSettle();
      expect(find.text('第 449 段对话').hitTestable(), findsOneWidget);
      expect(find.text('第 419 段对话'), findsNothing);
      await tester.tap(find.text('已归档').last);
      await tester.pumpAndSettle();
      expect(find.text('第 419 段对话').hitTestable(), findsOneWidget);
      expect(find.text('第 449 段对话'), findsNothing);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'first send preserves the draft across setup, new and folding with the drawer open',
    (tester) async {
      final view = tester.view;
      view.devicePixelRatio = 1;
      view.physicalSize = const Size(393, 852);
      addTearDown(view.reset);
      await tester.pumpWidget(_home());
      await tester.pumpAndSettle();
      final input = find.byKey(const ValueKey('local-input'));
      await tester.enterText(input, '写一份摘要');
      await tester.pump();
      await tester.tap(find.byType(DawnSendButton));
      await tester.pumpAndSettle();
      expect(find.text('接口类型'), findsOneWidget);
      await tester.binding.handlePopRoute();
      await tester.pumpAndSettle();
      for (var i = 0; i < 2; i++) {
        await tester.tap(find.byKey(const ValueKey('new-chat')));
        await tester.pumpAndSettle();
      }
      await tester.tap(find.byIcon(CupertinoIcons.chevron_left));
      await tester.pumpAndSettle();
      expect(
        tester.widget<CupertinoTextField>(input).controller!.text,
        '写一份摘要',
      );
      await tester.tap(find.byIcon(CupertinoIcons.sidebar_left));
      await tester.pumpAndSettle();
      expect(find.text('搜索标题或消息'), findsOneWidget);
      view.physicalSize = const Size(669, 951);
      await tester.pumpAndSettle();
      expect(find.byKey(const ValueKey('wide-history')), findsOneWidget);
      view.physicalSize = const Size(466, 678);
      await tester.pumpAndSettle();
      expect(
        tester.widget<CupertinoTextField>(input).controller!.text,
        '写一份摘要',
      );
      expect(input.hitTestable(), findsOneWidget);
      expect(tester.takeException(), isNull);
    },
  );

  test('provider protocol aliases stay compatible with Harness', () {
    for (final value in [
      'response',
      'responses',
      'openai_responses',
      'openai-responses',
    ]) {
      expect(
        ProviderEntry.fromJson({'id': 'model', 'apiProtocol': value})
            .toJson()['apiProtocol'],
        'openai-responses',
      );
    }
    expect(providerProtocol('openai'), 'openai-chat');
    expect(providerProtocol('anthropic'), 'anthropic');
    expect(providerProtocol(null), '');
  });

  testWidgets('stream follows only when the reader is near the end', (
    tester,
  ) async {
    await tester.binding.setSurfaceSize(const Size(393, 720));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    final position = ReadingPosition();
    Future<void> append(int length) async {
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: ChatTranscript(
              position: position,
              itemCount: length,
              lastUserMessage: 'first',
              itemBuilder: (_, index) =>
                  SizedBox(height: 60, child: Text('第 $index 段')),
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();
    }

    await append(60);
    expect(find.text('第 59 段').hitTestable(), findsOneWidget);
    await tester.drag(find.byType(ListView), const Offset(0, 620));
    await tester.pumpAndSettle();
    final bookmark = position.offset;
    expect(bookmark, isNotNull);
    await append(74);
    expect(position.offset, bookmark);
    expect(find.text('第 73 段').hitTestable(), findsNothing);
    await tester.tap(find.byKey(const ValueKey('jump-to-latest')));
    await tester.pumpAndSettle();
    expect(position.offset, isNull);
    expect(find.text('第 73 段').hitTestable(), findsOneWidget);
    await append(82);
    expect(find.text('第 81 段').hitTestable(), findsOneWidget);
  });
}
