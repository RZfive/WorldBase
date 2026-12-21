import 'package:flutter/cupertino.dart';
import 'package:flutter/material.dart' show MaterialApp;
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'package:worldbase_mobile/core/ios_ui.dart';
import 'package:worldbase_mobile/core/online_groups.dart';
import 'package:worldbase_mobile/core/providers.dart';
import 'package:worldbase_mobile/features/chat/chat_tab.dart';
import 'package:worldbase_mobile/features/chat/desktop_tasks.dart';
import 'package:worldbase_mobile/features/chat/group_page.dart';
import 'package:worldbase_mobile/features/chat/workbench_tools.dart';

class _Chats extends ChatController {
  @override
  Set<String> get runningConversationIds => {'local', 'group-inflight'};

  @override
  UiMessage? latestExecution(String conversationId) => UiMessage(
    id: conversationId,
    role: 'tool',
    toolName: 'read_file',
    toolPhase: ToolPhase.completed,
  );
}

class _Desktop extends OnlineGroupsController {
  @override
  Future<OnlineGroupIndex> build() async => OnlineGroupIndex.fromJson({});

  @override
  Future<void> refresh() async {}

  @override
  Future<dynamic> call(String action, [List<dynamic> args = const []]) async {
    if (action == 'taskDevices') return {'localCode': 'A391 58BC DE02'};
    expect(action, 'taskLink');
    expect(args.single['request'], {'op': 'list'});
    return {
      'shareRooms': true,
      'control': true,
      'remainingSeconds': 60,
      'tasks': [
        {
          'kind': 'group',
          'title': '检查发布',
          'status': 'running',
          'actions': ['stop'],
          'ticket': 'task-ticket',
        },
      ],
    };
  }
}

void main() {
  setUp(() => SharedPreferences.setMockInitialValues({}));

  testWidgets('history opens the group inbox and the desktop viewer', (
    tester,
  ) async {
    await tester.binding.setSurfaceSize(const Size(320, 568));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    await tester.pumpWidget(
      ProviderScope(
        overrides: [
          onlineGroupsProvider.overrideWith(_Desktop.new),
          agentsProvider.overrideWithBuild((_, _) => []),
          agentGroupsProvider.overrideWithBuild((_, _) => []),
          providersProvider.overrideWithBuild((_, _) => {'providers': []}),
          conversationsProvider.overrideWithBuild(
            (_, _) => [
              ConversationMeta(id: 'group-one', title: '历史群聊', updatedAt: ''),
            ],
          ),
        ],
        child: MaterialApp(theme: buildIosTheme(), home: const ChatTab()),
      ),
    );
    await tester.pumpAndSettle();
    await tester.tap(find.byIcon(CupertinoIcons.sidebar_left));
    await tester.pumpAndSettle();
    expect(find.text('历史群聊'), findsOneWidget);
    expect(find.text('任务'), findsOneWidget);
    await tester.tap(find.text('群聊'));
    await tester.pumpAndSettle();
    expect(find.byType(GroupPage), findsOneWidget);
    await tester.tap(find.text('电脑群聊'));
    await tester.pumpAndSettle();
    expect(find.textContaining('共享本机助手群聊'), findsOneWidget);
    expect(find.text('电脑任务'), findsNothing);
    await tester.pumpWidget(const SizedBox.shrink());
  });

  testWidgets('local tasks exclude active rooms and saved group executions', (
    tester,
  ) async {
    await tester.pumpWidget(
      ProviderScope(
        overrides: [
          chatProvider.overrideWith(_Chats.new),
          activeRoomsProvider.overrideWithBuild(
            (_, _) => {
              'g': GroupSession.fromJson({'id': 'g', 'topic': '讨论中'}),
            },
          ),
          studioQueueProvider.overrideWithBuild(
            (_, _) => const StudioQueueState(),
          ),
          conversationsProvider.overrideWithBuild(
            (_, _) => [
              for (final id in [
                'local',
                'past',
                'group-inflight',
                'group-done',
              ])
                ConversationMeta(id: id, title: id, updatedAt: ''),
            ],
          ),
        ],
        child: MaterialApp(
          theme: buildIosTheme(),
          home: WorkbenchTasks(onConversation: (_) {}, onStudio: () {}),
        ),
      ),
    );
    await tester.pump();
    expect(find.text('进行中 · 1'), findsOneWidget);
    expect(find.text('local'), findsOneWidget);
    expect(find.text('past'), findsOneWidget);
    expect(find.text('定时任务'), findsOneWidget);
    expect(find.text('绘图队列'), findsOneWidget);
    expect(find.text('群聊'), findsNothing);
    expect(find.text('讨论中'), findsNothing);
    expect(find.textContaining('group-'), findsNothing);
  });

  testWidgets('desktop tasks retain live controls without a group browser', (
    tester,
  ) async {
    await tester.pumpWidget(
      ProviderScope(
        overrides: [onlineGroupsProvider.overrideWith(_Desktop.new)],
        child: MaterialApp(
          theme: buildIosTheme(),
          home: const DesktopTasksPage(
            device: {'peerId': 'mac', 'name': 'Mac'},
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();
    expect(find.text('电脑群聊'), findsNothing);
    expect(find.text('群组任务 · 运行中'), findsOneWidget);
    await tester.tap(find.text('检查发布'));
    await tester.pumpAndSettle();
    expect(find.text('停止'), findsOneWidget);
    await tester.pumpWidget(const SizedBox.shrink());
  });
}
