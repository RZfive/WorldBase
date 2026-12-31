import 'package:flutter/cupertino.dart';
import 'package:flutter/material.dart' show MaterialApp, Scaffold;
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'package:worldbase_mobile/app/host_bridge_ui.dart';
import 'package:worldbase_mobile/core/ios_ui.dart';
import 'package:worldbase_mobile/core/daily_suggestions_provider.dart';
import 'package:worldbase_mobile/core/markdown_renderer.dart';
import 'package:worldbase_mobile/features/chat/group_page.dart';
import 'package:worldbase_mobile/features/chat/desktop_tasks.dart';
import 'package:worldbase_mobile/core/online_groups.dart';
import 'package:worldbase_mobile/core/glass.dart';
import 'package:worldbase_mobile/features/chat/room_setup.dart';
import 'package:worldbase_mobile/features/chat/room_join.dart';
import 'package:worldbase_mobile/core/providers.dart';
import 'package:worldbase_mobile/features/chat/legacy_tool_records.dart';
import 'package:worldbase_mobile/features/chat/chat_tab.dart';
import 'package:worldbase_mobile/features/chat/task_execution.dart';
import 'package:worldbase_mobile/features/chat/workbench_tools.dart';
import 'package:worldbase_mobile/features/common/model_picker.dart';
import 'package:worldbase_mobile/features/settings/settings_tab.dart';
import 'package:worldbase_mobile/features/studio/studio_tab.dart';

class _Online extends OnlineGroupsController {
  bool control = true, denied = false, lost = false;
  int extras = 0;
  int roomTime = 1700;
  final calls = <({String action, List<dynamic> args})>[];
  @override
  Future<OnlineGroupIndex> build() async => OnlineGroupIndex.fromJson({
    'identity': {'instanceId': 'self', 'displayName': '小王'},
    'reactionEmoji': ['👍', '❤️', '🎉'],
    'relay': {
      'connected': true,
      'configured': true,
      'url': 'wss://example.test',
    },
    'groups': [
      {
        'id': 'abc',
        'name': '移动端发布群',
        'accessRole': 'member',
        'members': [
          {
            'kind': 'agent',
            'agentName': '评审',
            'peerId': 'desktop',
            'peerName': 'Mac',
          },
          {
            'kind': 'agent',
            'agentName': '设计',
            'peerId': 'desktop',
            'peerName': 'Mac',
          },
          {'kind': 'human', 'peerName': '小王', 'peerId': 'self'},
        ],
        'delegations': [
          {
            'sourceMessageId': '1',
            'toAgentName': '评审',
            'status': 'pending_owner_approval',
          },
        ],
        'messages': [
          {
            'id': '1',
            'kind': 'human',
            'senderName': '小王',
            'senderPeerId': 'self',
            'content': '@设计 @评审 这版可以发布了吗？',
            'receipts': [
              {'peerId': 'desktop', 'status': 'read'},
            ],
          },
          {
            'id': '2',
            'kind': 'agent',
            'senderName': '设计',
            'senderPeerId': 'desktop',
            'content': '导航和输入框已经按真机尺寸调整。建议把 **群聊** 放到协作页顶部。',
            'replyTo': '1',
          },
          {
            'id': '3',
            'kind': 'agent',
            'senderName': '评审',
            'senderPeerId': 'desktop',
            'content': '我再确认两项。\n\n- [x] 小屏输入与键盘避让\n- [ ] 宽屏切换保留草稿',
          },
        ],
      },
    ],
  });
  @override
  Future<void> refresh() async {}
  @override
  Future<dynamic> call(String action, [List<dynamic> args = const []]) async {
    calls.add((action: action, args: args));
    if (action == 'taskDevices') {
      return {
        'localCode': 'A391 58BC DE02',
        'connected': true,
        'devices': [
          {
            'peerId': 'desktop',
            'name': '工作室 Mac',
            'hostname': 'MacBook',
            'safetyCode': '3738 9293 A415',
          },
        ],
      };
    }
    if (action == 'taskLink') {
      final request = args.first['request'] as GroupJson;
      if (denied) throw Exception('请在电脑上重新授权。');
      if (request['op'] == 'command' && lost) throw Exception('未收到回执');
      if (request['op'] == 'rooms') {
        return {
          'remainingSeconds': 1725,
          'rooms': [
            {
              'ticket': 'read-ticket',
              'title': '产品评审组',
              'running': false,
              'count': 2,
            },
            {'ticket': 'second', 'title': '旅行规划', 'running': false, 'count': 3},
          ],
        };
      }
      if (request['op'] == 'room') {
        return {
          'remainingSeconds': roomTime,
          'title': '产品评审组',
          'members': ['设计', '工程'],
          'running': false,
          if (request['before'] == null) 'before': 23,
          'messages': request['before'] != null
              ? [
                  {'member': null, 'text': '上周的讨论'},
                ]
              : [
                  {'member': null, 'text': '@设计 展开时能保留正在写的内容吗？'},
                  {'member': '设计', 'text': '可以。展开后左侧是**会话列表**，右边保留当前对话。'},
                  {'member': '工程', 'text': '草稿会跟着会话走，输入到一半也可以切换。'},
                ],
        };
      }
      if (request['op'] != 'list') return {'ok': true};
      return {
        'control': control,
        'remainingSeconds': 2735,
        'tasks': [
          {
            'kind': 'chat',
            'title': '检查发布说明',
            'status': 'running',
            'ticket': 'one',
            'actions': ['steer', 'stop'],
          },
          {
            'kind': 'project',
            'title': '团队主页',
            'status': 'running',
            'ticket': 'two',
            'actions': ['stop'],
          },
          {'kind': 'video', 'title': '春日短片', 'status': 'queued'},
          {
            'kind': 'bot',
            'title': '用户反馈整理',
            'status': 'ready',
            'ticket': 'three',
            'actions': ['pause', 'run'],
          },
          {
            'kind': 'schedule',
            'title': '周五例会纪要',
            'status': 'completed',
            'ticket': 'four',
            'actions': ['run'],
          },
          for (var i = 0; i < extras; i++)
            {'kind': 'studio', 'title': '图集 $i', 'status': 'queued'},
        ],
      };
    }
    if (action == 'previewInvite') {
      return {
        'groupId': 'xyz',
        'name': '受邀加入的群',
        'server': 'https://example.test',
      };
    }
    if (action == 'sendMessage') return {'deliveryErrors': []};
    return {};
  }
}

class _Groups extends AgentGroupsNotifier {
  @override
  Future<List<AgentGroupDefinition>> build() async => [
    AgentGroupDefinition(
      id: 'g',
      name: '本机测试群',
      coordinatorAgentId: 'a',
      memberAgentIds: ['a', 'b'],
      nativeRoomId: 'room-g',
    ),
  ];
  @override
  Future<void> refresh() async {}
}

class _Room extends GroupChatController {
  @override
  Future<void> openRoom(String groupId) async {}
}

class _Conversations extends ConversationsNotifier {
  @override
  Future<List<ConversationMeta>> build() async => [];

  @override
  Future<void> refresh() async {}
}

class _Agents extends AgentsNotifier {
  @override
  Future<List<AgentDefinition>> build() async => [
    AgentDefinition(id: 'a', name: '策划'),
    AgentDefinition(id: 'b', name: '研发'),
  ];
  @override
  Future<void> refresh() async {}
}

class _Ideas extends DailySuggestionsNotifier {
  static const random = WorkSuggestion(
    id: 'random',
    layer: 'knowledge',
    type: 'knowledge',
    source: 'static',
    title: '为什么冰会浮起来？',
    description: '水结冰后体积发生了怎样的变化？',
    knowledge: KnowledgeMeta(
      source: KnowledgeSource.random,
      discipline: 'physics',
    ),
    prompt: '请解释浮冰的原理',
  );

  @override
  DailySuggestionState build() => const DailySuggestionState(
    loaded: true,
    preferences: DailySuggestionPreferences(enabled: true),
    daily: [
      WorkSuggestion(
        id: 'item',
        layer: 'daily',
        type: 'learn-question',
        source: 'llm',
        title: '整理本周',
        description: '复盘这一周的工作，找到下周的重点。',
        prompt: '帮我整理本周',
      ),
    ],
    knowledgeShuffleRemaining: 1,
    knowledge: [random],
    explore: [
      WorkSuggestion(
        id: 'app',
        layer: 'explore',
        type: 'weekly-theme',
        source: 'static',
        featureTag: 'light-app',
        title: '做一个属于自己的轻应用',
        description: '一句话生成可运行的小工具。',
        prompt: '帮我创建轻应用',
      ),
    ],
  );

  @override
  Future<void> shuffleKnowledge() async {
    state = state.copyWith(
      knowledgeShuffleRemaining: 0,
      knowledge: const [
        WorkSuggestion(
          id: 'other',
          layer: 'knowledge',
          type: 'knowledge',
          source: 'static',
          title: '为什么天空是蓝色的？',
          knowledge: KnowledgeMeta(
            source: KnowledgeSource.random,
            discipline: 'physics',
          ),
          prompt: '请解释瑞利散射',
        ),
      ],
    );
  }

  @override
  Future<void> generateNow() async {
    state = state.copyWith(
      lastGeneration: DailySuggestionGenerationState(
        date: formatLocalDate(DateTime.now()),
        at: DateTime.now().toIso8601String(),
        status: 'ok',
        manualRefreshCount: dailySuggestionManualRefreshLimit,
      ),
    );
  }

  @override
  Future<void> dismiss(WorkSuggestion suggestion) async {
    state = state.copyWith(
      knowledge: state.knowledge
          .where((item) => item.id != suggestion.id)
          .toList(),
    );
  }
}

class _Queue extends StudioQueueController {
  @override
  StudioQueueState build() => StudioQueueState(
    initialized: true,
    tasks: [
      for (final status in ['success', 'error', 'queued'])
        StudioTask(
          id: status,
          status: status,
          createdAt: 1,
          request: const {'n': 2},
          label: '$status · 测试绘图',
          error: status == 'error' ? '服务不可用' : null,
        ),
    ],
  );
}

class _Models extends ProvidersNotifier {
  @override
  Future<Map<String, dynamic>> build() async => _config();
}

Map<String, dynamic> _config() => {
  'activeProviderId': 'one',
  'providers': [
    ProviderEntry(
      id: 'one',
      name: '测试服务',
      apiProtocol: 'openai-responses',
      activeModel: 'm-0',
      models: [
        for (var i = 0; i < 20; i++)
          ModelInfo(id: 'm-$i', imageGeneration: i == 7, imageEditing: i == 8),
      ],
    ).toJson(),
  ],
};

class _WorkspaceChat extends ChatController {
  @override
  List<UiMessage> build() => [UiMessage(id: 'u', role: 'user', text: '检查交互')];

  void publish(UiMessage message) => state = [state.first, message];
}

class _ToolChat extends _WorkspaceChat {
  final requests = <String>[];

  @override
  Future<bool> send(
    String text, {
    List<ChatAttachment> attachments = const [],
    bool Function(ConversationMeta conversation)? onCreated,
  }) async {
    expect(attachments, isEmpty);
    requests.add(text);
    return false; // A failed request remains editable in the new chat.
  }
}

Widget _app(
  Widget home, {
  double scale = 1,
  bool dark = false,
  _WorkspaceChat? chat,
  List<LightApp> tools = const [],
}) => ProviderScope(
  retry: (_, _) => null,
  overrides: [
    if (chat != null) chatProvider.overrideWith(() => chat),
    lightAppsProvider.overrideWith((_) => tools),
    studioQueueProvider.overrideWith(_Queue.new),
    onlineGroupsProvider.overrideWith(_Online.new),
    agentGroupsProvider.overrideWith(_Groups.new),
    roomChatProvider('g').overrideWith(_Room.new),
    conversationsProvider.overrideWith(_Conversations.new),
    agentsProvider.overrideWith(_Agents.new),
    dailySuggestionsProvider.overrideWith(_Ideas.new),
    providersProvider.overrideWith(_Models.new),
  ],
  child: MaterialApp(
    theme: dark ? buildDawnDarkTheme() : buildIosTheme(),
    home: home,
    builder: (ctx, child) => MediaQuery(
      data: MediaQuery.of(ctx).copyWith(textScaler: TextScaler.linear(scale)),
      child: child!,
    ),
  ),
);

void _phone(WidgetTester tester, [Size size = const Size(320, 568)]) {
  tester.view.devicePixelRatio = 1;
  tester.view.physicalSize = size;
  addTearDown(tester.view.reset);
}

void main() {
  setUp(() => SharedPreferences.setMockInitialValues({}));

  testWidgets(
    'editing a provider keeps protocol, model details and credentials isolated across resize',
    (tester) async {
      _phone(tester);
      final existing = ProviderEntry.fromJson(
        (_config()['providers'] as List).first,
      );
      existing
        ..apiKey = 'test-key'
        ..baseUrl = 'https://example.invalid/v1';
      await tester.pumpWidget(
        _app(
          Scaffold(
            body: Builder(
              builder: (ctx) => CupertinoButton(
                onPressed: () => showProviderEditor(ctx, existing: existing),
                child: const Text('open'),
              ),
            ),
          ),
        ),
      );
      await tester.tap(find.text('open'));
      await tester.pumpAndSettle();
      expect(find.text('OpenAI Responses'), findsOneWidget);
      final key = find.byKey(const ValueKey('provider-key'));
      expect(tester.widget<CupertinoTextField>(key).obscureText, isTrue);
      await tester.tap(find.bySemanticsLabel('显示密钥'));
      await tester.pumpAndSettle();
      expect(tester.widget<CupertinoTextField>(key).obscureText, isFalse);
      await tester.enterText(
        find.byKey(const ValueKey('provider-url')),
        'https://other.invalid/v1',
      );
      tester.view.physicalSize = const Size(951, 669);
      await tester.pumpAndSettle();
      expect(
        tester.widget<CupertinoTextField>(key).controller!.text,
        'test-key',
      );
      await tester.tap(find.text('保存'));
      await tester.pumpAndSettle();
      expect(find.text('继续使用已有密钥？'), findsOneWidget);
      await tester.tap(find.text('取消'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('m-0'));
      await tester.pumpAndSettle();
      await tester.tap(find.byType(CupertinoSwitch).first);
      await tester.pumpAndSettle();
      await tester.enterText(find.byType(CupertinoTextField).first, 'm-1');
      await tester.tap(find.text('完成'));
      await tester.pumpAndSettle();
      expect(find.text('这个模型已添加。'), findsOneWidget);
      await tester.binding.handlePopRoute();
      await tester.pumpAndSettle();
      await tester.binding.handlePopRoute();
      await tester.pumpAndSettle();
      expect(existing.models.first.imageGeneration, isFalse);
      expect(existing.models.first.id, 'm-0');
      expect(existing.baseUrl, 'https://example.invalid/v1');
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'model search, protocol groups and editing-only capability filters',
    (tester) async {
      _phone(tester);
      String? choice;
      await tester.pumpWidget(
        _app(
          Scaffold(
            body: Builder(
              builder: (ctx) => CupertinoButton(
                onPressed: () => showModelPickerSheet(
                  ctx,
                  cachedConfig: _config(),
                  imageOnly: true,
                  imageMode: 'edit',
                  onSelected: (id, model, _) => choice = model,
                ),
                child: const Text('open'),
              ),
            ),
          ),
        ),
      );
      await tester.tap(find.text('open'));
      await tester.pumpAndSettle();
      expect(find.textContaining('OpenAI Responses'), findsOneWidget);
      expect(find.text('m-7'), findsNothing);
      await tester.enterText(find.byType(CupertinoSearchTextField), 'm-8');
      await tester.pumpAndSettle();
      await tester.tap(find.text('m-8').last);
      await tester.pumpAndSettle();
      expect(choice, 'm-8');
      expect(tester.takeException(), isNull);
    },
  );

  test(
    'legacy tools keep only existing records available for copying',
    () async {
      const ledger = '{"limit":"12.50","rows":[{"title":"车费","cents":305}]}';
      SharedPreferences.setMockInitialValues({
        'workbench.tool.checklist.v1': '{"rows":[{"title":"带水","done":true}]}',
        'workbench.tool.ledger.v1': ledger,
        'workbench.tool.split.v1': '{"amount":"10.00","limit":"3","rows":[]}',
      });
      final container = ProviderContainer.test();
      final records = await container.read(legacyToolRecordsProvider.future);
      expect(records, contains('- [x] 带水'));
      expect(records, contains('预算（元） 12.50'));
      expect(records, contains('车费 · ¥3.05'));
      expect(records, contains('参与人数 3'));
      expect(records, contains('总金额（元） 10.00'));
      final prefs = await SharedPreferences.getInstance();
      expect(prefs.getString('workbench.tool.ledger.v1'), ledger);
    },
  );

  testWidgets(
    'tools create a separate AI request and preserve the original draft',
    (tester) async {
      _phone(tester);
      final chat = _ToolChat();
      await tester.pumpWidget(_app(const ChatTab(), chat: chat));
      await tester.pumpAndSettle();
      final input = find.byKey(const ValueKey('local-input'));
      await tester.enterText(input, '暂时不发送的草稿');
      await tester.tap(find.byKey(const ValueKey('chat-tools')));
      await tester.pumpAndSettle();
      for (final title in ['清单', '记账本', 'AA 分账', '群聊', '旧版小工具记录', '我的小工具']) {
        expect(find.text(title), findsNothing);
      }
      final generate = find.byKey(const ValueKey('generate-tool'));
      expect(tester.widget<CupertinoButton>(generate).onPressed, isNull);
      await tester.enterText(
        find.byKey(const ValueKey('tool-request')),
        '  按人数估算食材用量  ',
      );
      await tester.pumpAndSettle();
      expect(chat.requests, isEmpty);
      await tester.tap(generate);
      await tester.pumpAndSettle();
      expect(chat.requests, hasLength(1));
      expect(chat.requests.single, startsWith('按人数估算食材用量\n'));
      expect(chat.requests.single, contains('轻应用'));
      expect(chat.requests.single, isNot(contains('草稿')));
      expect(
        tester.widget<CupertinoTextField>(input).controller!.text,
        chat.requests.single,
      );
      await tester.tap(find.byIcon(CupertinoIcons.chevron_left).hitTestable());
      await tester.pumpAndSettle();
      expect(
        tester.widget<CupertinoTextField>(input).controller!.text,
        '暂时不发送的草稿',
      );
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets('an assistant reply is editable before creating a tool', (
    tester,
  ) async {
    _phone(tester);
    final chat = _ToolChat();
    await tester.pumpWidget(_app(const ChatTab(), chat: chat));
    await tester.pumpAndSettle();
    final container = ProviderScope.containerOf(
      tester.element(find.byType(ChatTab)),
    );
    container
        .read(currentConversationProvider.notifier)
        .set(ConversationMeta(id: 'c', title: '开会', updatedAt: ''));
    chat.publish(UiMessage(id: 'a', role: 'assistant', text: '- [ ] 核对报价'));
    await tester.pumpAndSettle();
    expect(find.text('导入清单'), findsNothing);
    await tester.tap(find.bySemanticsLabel('消息操作'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('做成小工具'));
    await tester.pumpAndSettle();
    final input = find.byKey(const ValueKey('tool-request'));
    expect(
      tester.widget<CupertinoTextField>(input).controller!.text,
      '- [ ] 核对报价',
    );
    expect(chat.requests, isEmpty);
    await tester.enterText(input, '做一个报价器');
    await tester.pumpAndSettle();
    await tester.tap(find.text('发送给 AI'));
    await tester.pumpAndSettle();
    expect(chat.requests.single, startsWith('做一个报价器'));
    expect(chat.requests.single, isNot(contains('核对报价')));
    expect(tester.takeException(), isNull);
  });

  testWidgets(
    'tool library separates generated apps and links, supports search at large type',
    (tester) async {
      _phone(tester);
      SharedPreferences.setMockInitialValues({
        'webapps': '[{"name":"出行网站","url":"https://example.com"}]',
      });
      await tester.pumpWidget(
        _app(
          WorkbenchTools(onStudio: () {}, onInsert: (_) {}, onGenerate: (_) {}),
          tools: [
            for (var i = 0; i < 6; i++)
              LightApp(id: 't$i', name: '行程助手$i', createdAt: ''),
          ],
          scale: 2,
          dark: true,
        ),
      );
      await tester.pumpAndSettle();
      await tester.drag(
        find.byType(CustomScrollView).first,
        const Offset(0, -215),
      );
      await tester.pumpAndSettle();
      expect(find.text('我的小工具'), findsOneWidget);
      expect(find.text('行程助手0'), findsOneWidget);
      final search = find.byType(CupertinoSearchTextField);
      await tester.enterText(search, '网站');
      await tester.pumpAndSettle();
      expect(find.text('行程助手0'), findsNothing);
      expect(find.text('网页快捷方式'), findsOneWidget);
      expect(find.text('出行网站'), findsOneWidget);
      await tester.enterText(search, '找不到');
      await tester.pumpAndSettle();
      expect(find.text('没有匹配的结果'), findsOneWidget);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'successful tool receipts open the exact app, failed ones have no shortcut',
    (tester) async {
      _phone(tester);
      LightApp? opened;
      Widget page({bool failed = false, String? text}) => _app(
        Scaffold(
          body: TaskExecution(
            message: UiMessage(
              id: 'r',
              role: 'tool',
              toolName: 'create_lightweight_app',
              toolPhase: ToolPhase.completed,
              isError: failed,
              text: text ?? '{"app":{"id":"abc","name":"咖啡用水量"}}',
            ),
            onOpenApp: (app) => opened = app,
            onRead: (_, _) {},
          ),
        ),
      );
      await tester.pumpWidget(page());
      expect(find.text('咖啡用水量'), findsOneWidget);
      await tester.tap(find.text('打开小工具'));
      expect(opened?.id, 'abc');
      await tester.pumpWidget(page(failed: true));
      expect(find.text('打开小工具'), findsNothing);
      expect(find.text('打开工具库'), findsNothing);
      await tester.pumpWidget(page(text: '已创建'));
      await tester.tap(find.text('打开工具库'));
      expect(opened, isNull);
    },
  );

  for (final scale in [1.0, 2.0]) {
    testWidgets('subagents stay in their workspace at ${scale}x', (
      tester,
    ) async {
      _phone(tester);
      final chat = _WorkspaceChat();
      await tester.pumpWidget(
        _app(const ChatTab(), scale: scale, dark: scale > 1, chat: chat),
      );
      await tester.pumpAndSettle();
      expect(find.text('1/2'), findsNothing);
      await tester.enterText(find.byKey(const ValueKey('local-input')), '原草稿');
      final batch = SubagentBatch();
      batch.update({
        'taskId': 'a',
        'index': 0,
        'description': '收集资料',
        'status': 'completed',
        'result': '整理结果',
      }, 1);
      batch.update({
        'taskId': 'b',
        'index': 1,
        'description': '核对页面的键盘导航',
        'status': 'reviewing',
      }, 2);
      final message = UiMessage(
        id: 'batch',
        role: 'tool',
        toolName: 'spawn_subagents',
        toolCallId: 'call',
        toolPhase: ToolPhase.running,
        subagents: batch,
        toolArguments: '{"prompt":"private instructions"}',
      );
      chat.publish(message);
      await tester.pumpAndSettle();
      expect(find.byType(TaskExecution), findsNothing);
      expect(find.text('收集资料'), findsNothing);
      expect(find.text('主智能体审核中'), findsNothing);
      expect(find.bySemanticsLabel(RegExp('共 2 项，已完成 1 项')), findsOneWidget);
      await tester.tap(find.text('1/2'));
      await tester.pumpAndSettle();
      expect(find.text('进行中 · 1'), findsOneWidget);
      expect(find.text('已结束 · 1'), findsOneWidget);
      expect(find.text('主智能体审核中'), findsOneWidget);
      expect(
        find.bySemanticsLabel(RegExp('主智能体审核中，来自 WorldBase')),
        findsOneWidget,
      );
      expect(find.textContaining('private instructions'), findsNothing);
      expect(find.text('授权'), findsNothing);
      batch.update({
        'taskId': 'b',
        'index': 1,
        'description': '核对页面的键盘导航',
        'status': 'handoff',
      }, 3);
      message.toolPhase = ToolPhase.completed;
      chat.publish(message);
      await tester.pumpAndSettle();
      expect(find.text('已交回主智能体'), findsOneWidget);
      expect(
        find.bySemanticsLabel(RegExp('已交回主智能体，交回 WorldBase')),
        findsOneWidget,
      );
      expect(find.text('已结束 · 2'), findsOneWidget);
      await tester.tap(find.text('收集资料'));
      await tester.pumpAndSettle();
      expect(find.byType(WorkbenchReader), findsOneWidget);
      await tester.tap(find.text('引用并追问'));
      await tester.pumpAndSettle();
      expect(find.text('收集资料'), findsNothing);
      expect(find.byType(TaskExecution), findsNothing);
      final input = tester.widget<CupertinoTextField>(
        find.byKey(const ValueKey('local-input')),
      );
      expect(input.controller!.text, contains('原草稿\n> 整理结果'));
      expect(tester.takeException(), isNull);
    });
  }

  testWidgets(
    'task card exposes both arguments and untruncated output on demand',
    (tester) async {
      _phone(tester);
      String? opened;
      final content = '长文本' * 350 + '最后的回执';
      await tester.pumpWidget(
        _app(
          Scaffold(
            body: SingleChildScrollView(
              child: TaskExecution(
                message: UiMessage(
                  id: 'a',
                  role: 'tool',
                  toolName: 'read_file',
                  toolPhase: ToolPhase.completed,
                  toolArguments: '{"path":"今日.md"}',
                  text: content,
                ),
                onOpenApp: (_) {},
                onRead: (data, raw) => opened = data,
              ),
            ),
          ),
        ),
      );
      expect(find.text('已完成'), findsOneWidget);
      expect(find.text('执行结果'), findsNothing);
      await tester.tap(find.text('读取文件'));
      await tester.pumpAndSettle();
      expect(find.text('调用参数'), findsOneWidget);
      await tester.ensureVisible(find.bySemanticsLabel('查看完整执行结果'));
      await tester.tap(find.bySemanticsLabel('查看完整执行结果'));
      expect(opened, content);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets('long scheduled reports keep the last paragraph and Markdown', (
    tester,
  ) async {
    _phone(tester);
    await tester.pumpWidget(
      _app(
        Scaffold(
          body: ScheduleReport(
            title: '月报',
            trigger: '手动运行',
            failed: false,
            body: '## 月报\n\n${'内容' * 520}\n\n末尾确认',
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();
    expect(find.text('末尾确认'), findsOneWidget);
    await tester.ensureVisible(find.text('末尾确认'));
    await tester.pumpAndSettle();
    expect(tester.takeException(), isNull);
  });

  testWidgets(
    'studio opens directly on queue, shows failures, then edits on a wide display',
    (tester) async {
      _phone(tester);
      await tester.pumpWidget(
        _app(const StudioTab(showQueue: true), scale: 1.25),
      );
      await tester.pumpAndSettle();
      expect(find.text('服务不可用'), findsOneWidget);
      await tester.tap(find.text('error · 测试绘图'));
      await tester.pumpAndSettle();
      expect(find.text('失败原因'), findsOneWidget);
      expect(find.text('重试任务'), findsOneWidget);
      await tester.binding.handlePopRoute();
      await tester.pumpAndSettle();
      await tester.tap(find.text('生成').first);
      await tester.pumpAndSettle();
      await tester.enterText(find.byType(CupertinoTextField).first, '保留提示词');
      tester.view.physicalSize = const Size(951, 669);
      tester.view.viewInsets = const FakeViewPadding(bottom: 260);
      tester.view.padding = const FakeViewPadding(left: 60);
      await tester.pumpAndSettle();
      expect(find.text('保留提示词'), findsOneWidget);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'paired desktop tasks honor view-only access, filter lazily and drop results on pause or revoke',
    (tester) async {
      _phone(tester);
      await tester.pumpWidget(_app(const DesktopTasksPage(), scale: 1.3));
      await tester.pumpAndSettle();
      final controller =
          ProviderScope.containerOf(
                tester.element(find.byType(DesktopTasksPage)),
              ).read(onlineGroupsProvider.notifier)
              as _Online;
      controller.control = false;
      controller.extras = 800;
      expect(find.text('A391 58BC DE02'), findsOneWidget);
      final mac = find.text('工作室 Mac');
      await tester.ensureVisible(mac);
      await tester.tap(mac);
      await tester.pumpAndSettle();
      expect(find.textContaining('仅查看'), findsOneWidget);
      expect(find.text('805 项任务'), findsOneWidget);
      expect(
        find.descendant(of: find.byType(IosRow), matching: find.text('图集 799')),
        findsNothing,
      );
      await tester.tap(find.text('检查发布说明'));
      await tester.pumpAndSettle();
      expect(find.text('补充要求'), findsNothing);
      await tester.enterText(find.byType(CupertinoSearchTextField), '图集 799');
      await tester.pumpAndSettle();
      expect(
        find.descendant(of: find.byType(IosRow), matching: find.text('图集 799')),
        findsOneWidget,
      );
      tester.view.physicalSize = const Size(951, 669);
      await tester.pumpAndSettle();
      expect(
        find.descendant(of: find.byType(IosRow), matching: find.text('图集 799')),
        findsOneWidget,
      );
      final reads = controller.calls.length;
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
      await tester.pumpAndSettle();
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.paused);
      await tester.pump(const Duration(seconds: 10));
      expect(controller.calls.length, reads);
      expect(
        find.descendant(of: find.byType(IosRow), matching: find.text('图集 799')),
        findsNothing,
      );
      controller.denied = true;
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
      await tester.pumpAndSettle();
      expect(find.text('请在电脑上重新授权。'), findsOneWidget);
      expect(find.text('805 项任务'), findsNothing);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'desktop group viewer uses read-only tickets and native history cursors',
    (tester) async {
      _phone(tester, const Size(393, 852));
      await tester.pumpWidget(_app(const DesktopTasksPage(rooms: true)));
      await tester.pumpAndSettle();
      final controller =
          ProviderScope.containerOf(
                tester.element(find.byType(DesktopTasksPage)),
              ).read(onlineGroupsProvider.notifier)
              as _Online;
      expect(find.textContaining('共享本机助手群聊'), findsOneWidget);
      await tester.tap(find.text('工作室 Mac'));
      await tester.pumpAndSettle();
      expect(find.text('产品评审组'), findsOneWidget);
      await tester.enterText(find.byType(CupertinoSearchTextField), '产品');
      await tester.pumpAndSettle();
      expect(find.text('旅行规划'), findsNothing);
      tester.view.physicalSize = const Size(852, 393);
      tester.view.viewInsets = const FakeViewPadding(bottom: 250);
      await tester.pumpAndSettle();
      expect(tester.takeException(), isNull);
      tester.view.physicalSize = const Size(393, 852);
      tester.view.viewInsets = const FakeViewPadding();
      await tester.pumpAndSettle();
      await tester.tap(find.text('产品评审组'));
      await tester.pumpAndSettle();
      expect(find.text('设计 · 工程'), findsOneWidget);
      expect(find.byType(MarkdownMessage), findsWidgets);
      expect(find.byType(CupertinoTextField), findsNothing);
      expect(find.byType(DawnSendButton), findsNothing);
      expect((controller.calls.last.args.first as Map)['request'], {
        'op': 'room',
        'ticket': 'read-ticket',
      });
      await tester.tap(find.text('更早的消息'));
      await tester.pumpAndSettle();
      expect(find.text('上周的讨论'), findsOneWidget);
      expect(controller.calls.last.args.first['request']['before'], 23);
      tester.view.physicalSize = const Size(951, 669);
      await tester.pumpAndSettle();
      expect(find.text('上周的讨论'), findsOneWidget);
      controller.roomTime = 3;
      await tester.tap(find.text('较新消息'));
      await tester.pumpAndSettle();
      expect(find.text('上周的讨论'), findsNothing);
      expect(find.textContaining('@设计 展开时'), findsOneWidget);
      await tester.pump(const Duration(seconds: 4));
      await tester.pumpAndSettle();
      expect(find.textContaining('@设计 展开时'), findsNothing);
      expect(find.text('产品评审组'), findsNothing);
      expect(find.textContaining('授权已到期'), findsOneWidget);
      controller.denied = true;
      await tester.binding.handlePopRoute();
      await tester.pumpAndSettle();
      expect(find.text('旅行规划'), findsNothing);
      expect(find.text('请在电脑上重新授权。'), findsOneWidget);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'returning from the background checks authorization before showing a room',
    (tester) async {
      _phone(tester, const Size(375, 667));
      await tester.pumpWidget(
        _app(
          const DesktopTasksPage(
            rooms: true,
            roomTicket: 'read-ticket',
            device: {'peerId': 'desktop', 'safetyCode': 'code'},
          ),
        ),
      );
      await tester.pumpAndSettle();
      final controller =
          ProviderScope.containerOf(
                tester.element(find.byType(DesktopTasksPage)),
              ).read(onlineGroupsProvider.notifier)
              as _Online;
      expect(find.text('设计 · 工程'), findsOneWidget);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
      await tester.pumpAndSettle();
      expect(find.text('设计 · 工程'), findsNothing);
      controller.denied = true;
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
      await tester.pumpAndSettle();
      expect(find.text('请在电脑上重新授权。'), findsOneWidget);
      expect(find.text('设计 · 工程'), findsNothing);
      expect(find.textContaining('@设计 展开时'), findsNothing);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'remote steering uses a ticket only after confirmation and never retries a lost receipt',
    (tester) async {
      _phone(tester, const Size(390, 844));
      await tester.pumpWidget(_app(const DesktopTasksPage()));
      await tester.pumpAndSettle();
      final controller =
          ProviderScope.containerOf(
                tester.element(find.byType(DesktopTasksPage)),
              ).read(onlineGroupsProvider.notifier)
              as _Online;
      await tester.tap(find.text('工作室 Mac'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('检查发布说明'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('补充要求'));
      await tester.pumpAndSettle();
      tester.view.viewInsets = const FakeViewPadding(bottom: 310);
      await tester.enterText(
        find.descendant(
          of: find.byType(CupertinoAlertDialog),
          matching: find.byType(CupertinoTextField),
        ),
        '  补充一段结论  ',
      );
      await tester.pumpAndSettle();
      expect(controller.calls.where((c) => c.action == 'taskLink').length, 1);
      controller.lost = true;
      await tester.tap(find.text('发送'));
      tester.view.resetViewInsets();
      await tester.pumpAndSettle();
      await tester.pump(const Duration(seconds: 20));
      final writes = controller.calls.where(
        (c) =>
            c.action == 'taskLink' &&
            c.args.first['request']['op'] == 'command',
      );
      expect(writes.single.args.first, {
        'peerId': 'desktop',
        'safetyCode': '3738 9293 A415',
        'request': {
          'op': 'command',
          'ticket': 'one',
          'action': 'steer',
          'text': '补充一段结论',
        },
      });
      expect(find.textContaining('未确认操作结果'), findsOneWidget);
      expect(find.text('检查发布说明'), findsNothing);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'relay form for device sharing opens separately without group invitation fields',
    (tester) async {
      _phone(tester);
      await tester.pumpWidget(_app(const DesktopTasksPage()));
      await tester.pumpAndSettle();
      await tester.tap(find.text('已连接中继'));
      await tester.pumpAndSettle();
      expect(find.text('本机显示名称'), findsOneWidget);
      expect(find.text('邀请链接'), findsNothing);
      expect(find.text('可加入的群聊'), findsNothing);
      expect(tester.takeException(), isNull);
    },
  );
  testWidgets(
    'desktop groups and local rooms share one compact inbox with real mentions',
    (tester) async {
      _phone(tester, const Size(390, 844));
      await tester.pumpWidget(_app(const GroupPage()));
      await tester.pumpAndSettle();
      final controller =
          ProviderScope.containerOf(
                tester.element(find.byType(GroupPage)),
              ).read(onlineGroupsProvider.notifier)
              as _Online;
      expect(find.text('本机测试群'), findsOneWidget);
      await tester.tap(find.byKey(const ValueKey('room-true-abc')));
      await tester.pumpAndSettle();
      expect(find.text('设计'), findsOneWidget);
      expect(find.text('评审'), findsOneWidget);
      expect(find.text('已读'), findsOneWidget);
      expect(find.text('评审 · 等待所属设备批准'), findsOneWidget);
      await tester.longPress(find.text('@设计 @评审 这版可以发布了吗？'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('👍'));
      await tester.pumpAndSettle();
      expect(
        controller.calls
            .where((c) => c.action == 'setMessageReaction')
            .single
            .args,
        ['abc', '1', '👍', true],
      );
      expect(find.byType(MarkdownMessage), findsNWidgets(2));
      expect(
        controller.calls.map((c) => c.action),
        containsAll(['sync', 'markMessagesRead']),
      );
      final input = find.byKey(const ValueKey('room-input'));
      await tester.enterText(input, '请看 @');
      await tester.pumpAndSettle();
      expect(find.text('@小王'), findsNothing);
      await tester.tap(find.text('@评审'));
      await tester.pumpAndSettle();
      expect(
        tester.widget<CupertinoTextField>(input).controller!.text,
        '请看 @评审 ',
      );
      tester.view.physicalSize = const Size(669, 951);
      tester.view.viewInsets = const FakeViewPadding(bottom: 320);
      await tester.pumpAndSettle();
      expect(find.text('本机测试群'), findsOneWidget);
      expect(
        tester.widget<CupertinoTextField>(input).controller!.text,
        '请看 @评审 ',
      );
      await tester.tap(find.byType(DawnSendButton));
      await tester.pumpAndSettle();
      final sent = controller.calls
          .where((c) => c.action == 'sendMessage')
          .single;
      expect(sent.args, ['abc', '请看 @评审', [], {}]);
      expect(
        tester.widget<CupertinoTextField>(input).controller!.text,
        isEmpty,
      );
      expect(tester.takeException(), isNull);
      await tester.pumpWidget(const SizedBox.shrink());
    },
  );

  for (final online in [true, false]) {
    testWidgets(
      '${online ? 'online' : 'local'} room emoji selection preserves the draft, caret and keyboard on a small screen',
      (tester) async {
        _phone(tester);
        await tester.pumpWidget(
          _app(const GroupPage(), scale: 1.5, dark: true),
        );
        await tester.pumpAndSettle();
        await tester.tap(
          find.byKey(ValueKey(online ? 'room-true-abc' : 'room-false-g')),
        );
        await tester.pumpAndSettle();
        final input = find.byKey(const ValueKey('room-input'));
        final emoji = find.byIcon(CupertinoIcons.smiley);
        final mention = find.byIcon(CupertinoIcons.at);
        final attach = find.byKey(const ValueKey('room-attach'));
        expect(attach, online ? findsOneWidget : findsNothing);
        if (online) {
          expect(tester.getSize(attach), const Size.square(44));
          expect(
            find.descendant(
              of: attach,
              matching: find.byIcon(CupertinoIcons.plus),
            ),
            findsOneWidget,
          );
        }
        expect(tester.widget<Icon>(emoji).size, 19);
        expect(
          tester.widget<Icon>(mention).color,
          tester.widget<Icon>(emoji).color,
        );
        await tester.enterText(input, 'A待换B');
        final editor = tester.widget<CupertinoTextField>(input);
        final controller = editor.controller!;
        controller.selection = const TextSelection(
          baseOffset: 1,
          extentOffset: 3,
        );
        tester.view.viewInsets = const FakeViewPadding(bottom: 280);
        await tester.pumpAndSettle();
        await tester.tap(emoji);
        await tester.pumpAndSettle();
        expect(find.text('常用表情'), findsOneWidget);
        expect(tester.getBottomLeft(find.text('😊')).dy, lessThan(568 - 280));
        await tester.tap(find.text('😊'));
        await tester.pumpAndSettle();
        expect(controller.text, 'A😊B');
        expect(controller.selection, const TextSelection.collapsed(offset: 3));
        expect(editor.focusNode!.hasFocus, isTrue);
        await tester.tap(emoji);
        await tester.pumpAndSettle();
        await tester.tap(find.byIcon(CupertinoIcons.xmark));
        await tester.pumpAndSettle();
        expect(controller.text, 'A😊B');
        expect(controller.selection, const TextSelection.collapsed(offset: 3));
        expect(editor.focusNode!.hasFocus, isTrue);
        await tester.tap(mention);
        await tester.pumpAndSettle();
        expect(controller.text, 'A😊@B');
        expect(tester.takeException(), isNull);
        await tester.pumpWidget(const SizedBox.shrink());
      },
    );
  }

  testWidgets('a new local room uses a member picker and a primary assistant', (
    tester,
  ) async {
    _phone(tester);
    await tester.pumpWidget(_app(const GroupPage(), scale: 1.25, dark: true));
    await tester.pumpAndSettle();
    await tester.tap(find.byIcon(CupertinoIcons.plus).first);
    await tester.pumpAndSettle();
    expect(find.byType(RoomSetupPage), findsOneWidget);
    for (final id in ['a', 'b']) {
      final item = find.byKey(ValueKey('member-$id'));
      await tester.ensureVisible(item);
      await tester.tap(item);
      await tester.pumpAndSettle();
    }
    expect(find.text('主助手'), findsOneWidget);
    expect(find.text('开始群聊'), findsOneWidget);
    expect(find.textContaining('黑板'), findsNothing);
    expect(find.textContaining('辩论'), findsNothing);
    expect(tester.takeException(), isNull);
    await tester.pumpWidget(const SizedBox.shrink());
  });

  testWidgets('entering a desktop invitation only previews until confirmed', (
    tester,
  ) async {
    _phone(tester);
    await tester.pumpWidget(_app(const GroupPage()));
    await tester.pumpAndSettle();
    final controller =
        ProviderScope.containerOf(
              tester.element(find.byType(GroupPage)),
            ).read(onlineGroupsProvider.notifier)
            as _Online;
    expect(find.text('官方在线群'), findsOneWidget);
    await tester.tap(find.text('加入自建群聊'));
    await tester.pumpAndSettle();
    expect(find.byType(JoinRoomPage), findsOneWidget);
    await tester.enterText(
      find.byType(CupertinoTextField).first,
      'https://worldbase.world/account#group=0123-ABCD-EF01-2345-ABCD',
    );
    await tester.tap(find.text('预览邀请'));
    await tester.pumpAndSettle();
    expect(find.textContaining('这是官方在线群邀请'), findsOneWidget);
    expect(
      controller.calls.map((c) => c.action),
      isNot(contains('previewInvite')),
    );
    await tester.enterText(
      find.byType(CupertinoTextField).first,
      'https://example.test/invite/${'a' * 43}',
    );
    await tester.tap(find.text('预览邀请'));
    await tester.pumpAndSettle();
    expect(find.text('受邀加入的群'), findsOneWidget);
    expect(find.text('确认加入'), findsOneWidget);
    expect(controller.calls.map((c) => c.action), contains('previewInvite'));
    expect(
      controller.calls.map((c) => c.action),
      isNot(contains('joinInvite')),
    );
    expect(tester.takeException(), isNull);
    await tester.pumpWidget(const SizedBox.shrink());
  });

  testWidgets(
    'a recommendation in tools fills a draft only after explicit selection',
    (tester) async {
      _phone(tester, const Size(393, 852));
      String? inserted;
      await tester.pumpWidget(
        _app(
          Scaffold(
            body: Builder(
              builder: (ctx) => CupertinoButton(
                onPressed: () => Navigator.of(ctx).push(
                  cupertinoRoute(
                    WorkbenchTools(
                      onInsert: (prompt) => inserted = prompt,
                      onGenerate: (_) {},
                      onStudio: () {},
                    ),
                  ),
                ),
                child: const Text('工具库'),
              ),
            ),
          ),
        ),
      );
      await tester.tap(find.text('工具库'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('每日推荐'));
      await tester.pumpAndSettle();
      expect(inserted, isNull);
      await tester.tap(find.text('整理本周'));
      await tester.pumpAndSettle();
      expect(inserted, '帮我整理本周');
      expect(find.text('工具库'), findsOneWidget);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'recommendation filters and tools never pick a draft at 2x type',
    (tester) async {
      _phone(tester);
      await tester.pumpWidget(
        _app(
          WorkbenchTools(
            onInsert: (_) => fail('card tools must not select a draft'),
            onGenerate: (_) => fail('card tools must not start a chat'),
            onStudio: () {},
          ),
          dark: true,
          scale: 2,
        ),
      );
      Future<void> tapVisible(Finder finder) async {
        if (finder.hitTestable().evaluate().isEmpty) {
          await tester.ensureVisible(finder);
          await tester.pumpAndSettle();
        }
        await tester.tap(finder);
        await tester.pumpAndSettle();
      }

      await tapVisible(find.text('每日推荐'));
      expect(find.text('3 张 · 轻点卡片填入草稿'), findsOneWidget);
      expect(find.text('思考题 · AI'), findsOneWidget);
      await tapVisible(find.text('换一批'));
      expect(find.text('换一批'), findsNothing);
      expect(find.textContaining('今天的生成次数已用完'), findsOneWidget);
      await tapVisible(find.text('知识探索'));
      expect(find.text(_Ideas.random.title), findsOneWidget);
      expect(find.text('整理本周'), findsNothing);
      expect(find.text('今天还可换 1 次'), findsOneWidget);

      await tapVisible(find.text('换一张'));
      expect(find.text(_Ideas.random.title), findsNothing);
      expect(find.text('今日换卡次数已用完'), findsOneWidget);
      expect(find.text('换一张'), findsNothing);
      await tapVisible(find.bySemanticsLabel('不感兴趣，为什么天空是蓝色的？'));
      expect(find.text('知识探索'), findsNothing);
      expect(find.text('2 张 · 轻点卡片填入草稿'), findsOneWidget);

      await tapVisible(find.text('能力探索'));
      expect(find.text('做一个属于自己的轻应用'), findsOneWidget);
      expect(find.text('整理本周'), findsNothing);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'larger text and a keyboard on narrow and wide settings, provider and reader',
    (tester) async {
      _phone(tester);
      await tester.pumpWidget(
        _app(const SettingsTab(), scale: 1.6, dark: true),
      );
      await tester.pumpAndSettle();
      await tester.tap(find.text('模型供应商'));
      await tester.pumpAndSettle();
      await tester.ensureVisible(find.text('添加供应商'));
      await tester.tap(find.text('添加供应商'));
      await tester.pumpAndSettle();
      expect(find.text('检测并保存'), findsOneWidget);
      await tester.enterText(
        find.byKey(const ValueKey('provider-url')),
        'https://example.invalid/v1',
      );
      tester.view.viewInsets = const FakeViewPadding(bottom: 264);
      await tester.pumpAndSettle();
      expect(tester.getBottomLeft(find.text('检测并保存')).dy, lessThan(304));
      tester.view.physicalSize = const Size(951, 669);
      await tester.pumpAndSettle();
      expect(find.text('https://example.invalid/v1'), findsOneWidget);
      tester.view.viewInsets = FakeViewPadding.zero;
      await tester.pumpWidget(const SizedBox());
      await tester.pumpWidget(
        _app(
          WorkbenchReader(
            title: '阅读',
            markdown: '## 内容\n\n正文',
            onInsert: (_) {},
          ),
          scale: 1.5,
        ),
      );
      await tester.pumpAndSettle();
      await tester.tap(find.text('源码'));
      await tester.pumpAndSettle();
      expect(find.textContaining('## 内容'), findsOneWidget);
      expect(tester.takeException(), isNull);
    },
  );
}
