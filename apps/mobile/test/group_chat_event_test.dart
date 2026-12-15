import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';

import 'package:worldbase_mobile/core/providers.dart';

EventFrame _frame(int seq, String kind, Map<String, dynamic> data) {
  return EventFrame(
    streamId: 'group-test',
    seq: seq,
    ts: '2026-09-01T00:00:00Z',
    kind: kind,
    data: {'kind': kind, ...data},
  );
}

void main() {
  test('group_message becomes a visible member message', () {
    final container = ProviderContainer();
    addTearDown(container.dispose);
    final controller = container.read(groupChatProvider.notifier);

    controller.handleFrameForTesting(
      _frame(1, 'group_message', {'member': '工程测试', 'content': '建议先补齐事件渲染。'}),
    );

    final message = container.read(groupChatProvider).single;
    expect(message.role, 'group');
    expect(message.member, '工程测试');
    expect(message.text, '建议先补齐事件渲染。');
  });

  test('a native peer exchange appears once under each sender', () {
    final container = ProviderContainer();
    addTearDown(container.dispose);
    final controller = container.read(groupChatProvider.notifier);
    for (final status in ['pending', 'completed', 'completed']) {
      controller.handleFrameForTesting(
        _frame(2, 'group_peer_message', {
          'message': {
            'id': 'exchange1',
            'fromAgentName': '策划',
            'toAgentName': '研发',
            'request': '可以开工吗？',
            'status': status,
            'response': status == 'completed' ? '**可以**' : '',
          },
        }),
      );
    }
    final messages = container.read(groupChatProvider);
    expect(messages.map((m) => m.member), ['策划', '研发']);
    expect(messages.map((m) => m.text), ['@研发 可以开工吗？', '**可以**']);
  });

  test('notice is retained for errors but is not rendered as a reply', () {
    final container = ProviderContainer();
    addTearDown(container.dispose);
    final controller = container.read(groupChatProvider.notifier);

    controller.handleFrameForTesting(_frame(3, 'notice', {'text': '内部任务黑板进度'}));

    expect(container.read(groupChatProvider), isEmpty);
  });

  test('reset does not turn a group stream into a terminal state', () {
    final container = ProviderContainer();
    addTearDown(container.dispose);
    final controller = container.read(groupChatProvider.notifier);

    controller.handleFrameForTesting(_frame(1, 'reset', {}));
    expect(controller.busy, isFalse);
    expect(container.read(groupChatProvider), isEmpty);
  });

  test('group_direct_reply unwraps the nested reply payload', () {
    final container = ProviderContainer();
    addTearDown(container.dispose);
    final controller = container.read(groupChatProvider.notifier);

    controller.handleFrameForTesting(
      _frame(2, 'group_direct_reply', {
        'reply': {
          'id': 'reply-1',
          'agentName': '产品测试',
          'content': '这是直接回复用户的结论。',
        },
      }),
    );

    final message = container.read(groupChatProvider).single;
    expect(message.role, 'group');
    expect(message.member, '产品测试');
    expect(message.text, '这是直接回复用户的结论。');
  });

  test('group_error terminal event exposes the preceding notice', () {
    final container = ProviderContainer();
    addTearDown(container.dispose);
    final controller = container.read(groupChatProvider.notifier);

    controller.handleFrameForTesting(
      _frame(3, 'notice', {
        'text': 'Native group failed: provider unavailable',
      }),
    );
    controller.handleFrameForTesting(
      _frame(4, 'done', {'stopReason': 'group_error'}),
    );

    final message = container.read(groupChatProvider).single;
    expect(message.isError, isTrue);
    expect(message.text, contains('provider unavailable'));
    expect(controller.busy, isFalse);
  });

  test('persisted member replies restore into one group message list', () {
    final container = ProviderContainer();
    addTearDown(container.dispose);
    final controller = container.read(groupChatProvider.notifier);

    controller.restoreHistoryForTesting([
      ChatMessage(id: 1, role: 'user', content: '一起评审这个方案'),
      ChatMessage(id: 2, role: 'assistant', member: '产品', content: '先明确用户目标。'),
      ChatMessage(id: 3, role: 'assistant', member: '工程', content: '再检查实现风险。'),
    ]);

    final messages = container.read(groupChatProvider);
    expect(messages, hasLength(3));
    expect(messages.map((message) => message.role), ['user', 'group', 'group']);
    expect(messages[1].member, '产品');
    expect(messages[2].member, '工程');
  });

  test(
    'persisted user text is never treated as an internal board directive',
    () {
      final container = ProviderContainer();
      addTearDown(container.dispose);
      final controller = container.read(groupChatProvider.notifier);

      controller.restoreHistoryForTesting([
        ChatMessage(id: 1, role: 'user', content: '[board] 是什么？'),
      ]);

      final message = container.read(groupChatProvider).single;
      expect(message.role, 'user');
      expect(message.text, '[board] 是什么？');
    },
  );
}
