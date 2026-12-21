/// Exercise the real workbench, loopback authentication and embedded Rust
/// service. An isolated store avoids reading an installed app's API keys.
library;

import 'dart:io';

import 'package:flutter/cupertino.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:integration_test/integration_test.dart';
import 'package:webview_flutter/webview_flutter.dart';

import 'package:worldbase_mobile/app/worldbase_app.dart';
import 'package:worldbase_mobile/core/glass.dart';
import 'package:worldbase_mobile/core/harness_ffi.dart';
import 'package:worldbase_mobile/core/providers.dart';
import 'package:worldbase_mobile/features/chat/desktop_collaboration.dart';
import 'package:worldbase_mobile/features/chat/workbench_chrome.dart';
import 'package:worldbase_mobile/main.dart' as app;

void main() {
  final binding = IntegrationTestWidgetsFlutterBinding.ensureInitialized();
  binding.framePolicy = LiveTestWidgetsFlutterBindingFramePolicy.fullyLive;

  testWidgets(
    'mobile workbench with the embedded Rust harness',
    (tester) async {
      final home = await Directory.systemTemp.createTemp('wb-gui-');
      final client = HarnessClient.instance;
      addTearDown(() async {
        client.dispose();
        HarnessFfi.stop();
        await Future<void>.delayed(const Duration(milliseconds: 240));
        await home.delete(recursive: true);
      });
      final port = HarnessFfi.start(dataDir: home.path);
      expect(port, isNotNull);
      expect(HarnessFfi.authToken, isNotEmpty);
      app.main();

      Future<void> waitFor(bool Function() check, String reason) async {
        for (int i = 0; i < 100; i++) {
          await tester.pump(const Duration(milliseconds: 110));
          if (check()) return;
        }
        fail('Timed out waiting for $reason');
      }

      Finder key(String name) => find.byKey(ValueKey(name));
      Finder bar(String label) => find.descendant(
        of: find.byType(WorkbenchBar),
        matching: find.text(label),
      );
      Future<void> tap(Finder target) async {
        await waitFor(() => target.evaluate().isNotEmpty, '$target');
        await tester.ensureVisible(target.first);
        await tester.pump(const Duration(milliseconds: 150));
        await tester.tap(target.first);
        await tester.pump(const Duration(milliseconds: 500));
      }

      Future<void> back() async {
        FocusManager.instance.primaryFocus?.unfocus();
        await tester.pump(const Duration(milliseconds: 200));
        await binding.handlePopRoute();
        await tester.pump(const Duration(milliseconds: 500));
      }

      await waitFor(
        () => client.state == HarnessState.connected,
        'the embedded client',
      );
      expect(HarnessFfi.port, port);
      final scope = ProviderScope.containerOf(
        tester.element(find.byType(WorldBaseApp)),
      );
      expect(key('local-input'), findsOneWidget);
      expect(key('desktop-input'), findsNothing);
      expect(find.text('帮我写一封得体的请假邮件'), findsNothing);
      expect(find.byIcon(CupertinoIcons.paperclip), findsOneWidget);
      await tap(key('chat-options'));
      await back();

      // Empty credentials use the harness mock. No external service is needed.
      await client.call('provider.save', {
        'provider': {
          'id': 'ui-fixture',
          'name': 'Test Model',
          'apiProtocol': 'openai',
          'apiKey': '',
          'baseUrl': 'http://127.0.0.1:1/v1',
          'activeModel': 'mock-1',
          'models': [
            {'id': 'mock-1'},
          ],
        },
      });
      await client.call('provider.setActive', {'id': 'ui-fixture'});
      await scope.read(providersProvider.notifier).refresh();
      const prompt = '我喜欢吃苹果。';
      await tester.enterText(key('local-input'), prompt);
      await tap(find.byType(DawnSendButton).hitTestable());
      await waitFor(
        () =>
            scope
                .read(chatProvider)
                .any((m) => m.role == 'assistant' && m.text.isNotEmpty) &&
            !scope.read(chatProvider.notifier).busy,
        'a local response',
      );
      final conversation = (await client.listConversations()).first;
      final messages = await client.listMessages(conversation.id);
      expect(
        messages.any((m) => m.role == 'user' && m.content == prompt),
        isTrue,
      );
      expect(messages.last.role, 'assistant');
      expect(messages.last.content, isNotEmpty);
      final memories =
          (await client.call('memory.list', {}))['entries'] as List;
      expect(memories.single['sourceText'], prompt);
      expect(memories.single['scopeId'], 'local-user');
      debugPrint('[gui] local round trip and native memory');

      // New conversations open in place, preserving separate local drafts.
      await tap(key('new-chat'));
      await tester.enterText(key('local-input'), '本机草稿');
      await tap(bar('协作'));
      await tap(key('new-chat'));
      expect(find.byType(CupertinoAlertDialog), findsNothing);
      await tester.enterText(key('desktop-input'), '协作草稿');
      await tap(bar('本机'));
      expect(find.text('本机草稿'), findsOneWidget);
      await tap(bar('协作'));
      expect(find.text('协作草稿'), findsOneWidget);
      await tap(find.byIcon(CupertinoIcons.chevron_left).hitTestable());
      await tap(find.text('电脑任务'));
      await waitFor(
        () => find
            .textContaining(RegExp(r'[0-9A-F]{4} [0-9A-F]{4} [0-9A-F]{4}'))
            .evaluate()
            .isNotEmpty,
        'a certificate safety code',
      );
      expect(find.text('连接中继'), findsOneWidget);
      await back();
      debugPrint('[gui] separate drafts and device identity');

      final names = ['产品测试', '工程测试'];
      for (final name in names) {
        await client.call('agent.save', {
          'agent': {'id': '', 'name': name, 'systemPrompt': '参与讨论'},
        });
      }
      final agents = await client.listAgents();
      final ids = [
        for (final name in names) agents.firstWhere((a) => a.name == name).id,
      ];
      final group = await client.saveAgentGroup(
        AgentGroupDefinition(
          id: '',
          name: '集成测试群聊',
          coordinatorAgentId: ids.first,
          memberAgentIds: ids,
        ),
      );
      await scope.read(agentsProvider.notifier).refresh();
      await scope.read(agentGroupsProvider.notifier).refresh();
      await tap(
        find.descendant(
          of: find.byType(DesktopCollaboration),
          matching: find.text('群聊'),
        ),
      );
      await tap(key('room-false-${group.id}'));
      final room = roomChatProvider(group.id);
      final input = key('room-input');
      await waitFor(() => input.evaluate().isNotEmpty, 'group composer');
      await tester.enterText(input, '请 @');
      await tap(find.text('@工程测试'));
      expect(
        tester.widget<CupertinoTextField>(input).controller!.text,
        '请 @工程测试 ',
      );
      await tester.enterText(input, '@工程测试 核对一下');
      await tap(find.byType(DawnSendButton).hitTestable());
      await waitFor(
        () =>
            scope.read(room).any((m) => m.isGroup && m.text.isNotEmpty) &&
            scope.read(activeRoomsProvider).isEmpty,
        'a native group response',
      );
      final groupMessages = scope.read(room).where((m) => m.isGroup).toList();
      expect(groupMessages, hasLength(1));
      expect(groupMessages.single.member, '工程测试');
      final session = scope.read(room.notifier).session!;
      final saved = await client.listMessages(
        session.conversationId,
        roomTranscript: true,
      );
      expect(saved.where((m) => m.role == 'assistant'), isNotEmpty);
      await back();
      await tap(key('room-false-${group.id}'));
      await waitFor(
        () => scope.read(room).any((m) => m.isGroup),
        'the restored group',
      );
      expect(find.text('黑板'), findsNothing);
      await back();
      await back();
      await tap(bar('本机'));
      expect(find.text('本机草稿'), findsOneWidget);
      await tap(find.byIcon(CupertinoIcons.chevron_left).hitTestable());
      expect(find.text(prompt), findsWidgets);
      debugPrint('[gui] @member and persisted group transcript');

      Future<void> sidebar(String title) async {
        if (key('wide-history').evaluate().isEmpty) {
          await tap(find.byIcon(CupertinoIcons.sidebar_left));
        }
        await tap(find.text(title));
      }

      await sidebar('工具库');
      await tap(find.text('绘图工作室'));
      await tap(find.text('编辑'));
      expect(find.text('选择参考图'), findsWidgets);
      await tap(find.text('图库'));
      expect(find.text('搜索提示词'), findsOneWidget);
      await back();
      debugPrint('[gui] Studio');

      await sidebar('我的');
      await tap(find.text('模型供应商'));
      await tap(find.text('添加供应商'));
      await tap(key('provider-protocol'));
      expect(find.text('OpenAI Responses'), findsOneWidget);
      await back();
      await back();
      await back();
      await tap(find.text('Agent 工作区'));
      await tap(find.text('记忆'));
      await tap(find.text('AI 整理'));
      expect(find.textContaining('个人记忆和置顶内容不会发送'), findsOneWidget);
      await tap(find.text('开始整理'));
      await waitFor(
        () => find.text('整理完成').evaluate().isNotEmpty,
        'native compaction',
      );
      await tap(find.text('好'));
      expect((await client.call('memory.list', {}))['entries'], memories);
      await back();
      await tap(find.text('技能'));
      expect(find.text('新建技能'), findsWidgets);
      await back();
      await tap(find.text('定时任务'));
      await tap(key('schedule-create'));
      expect(find.text('调度模式'), findsOneWidget);
      expect(find.text('创建').hitTestable(), findsOneWidget);
      await back();
      await back();
      await tap(find.text('用量统计'));
      expect(find.textContaining('tokens'), findsWidgets);
      await back();
      await back();
      await sidebar('工具库');
      expect(find.text('记账本'), findsNothing);
      expect(find.text('AA 分账'), findsNothing);
      expect(find.text('群聊'), findsNothing);
      await tester.enterText(key('tool-request'), '「旅途备忘」');
      await tap(key('generate-tool'));
      await tap(find.text('允许'));
      await tap(find.text('打开小工具'));
      await waitFor(
        () => find.byType(WebViewWidget).evaluate().isNotEmpty,
        'generated app',
      );
      expect(find.text('旅途备忘'), findsOneWidget);
      await back();
      await sidebar('工具库');
      await tap(find.text('旅途备忘'));
      await waitFor(
        () => find.byType(WebViewWidget).evaluate().isNotEmpty,
        'saved app',
      );
      await back();
      await back();
      expect(tester.takeException(), isNull);
      debugPrint(
        '[gui] provider protocols, memory, skills, schedules and usage',
      );
    },
    timeout: const Timeout(Duration(minutes: 4)),
  );
}
