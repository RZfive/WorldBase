import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:worldbase_mobile/core/providers.dart';

EventFrame _frame(
  String streamId,
  int seq,
  String kind,
  Map<String, dynamic> data,
) {
  return EventFrame(
    streamId: streamId,
    seq: seq,
    ts: '2026-09-03T00:00:00Z',
    kind: kind,
    data: data,
  );
}

void main() {
  test('empty replies and queued images are not completed replies', () {
    final container = ProviderContainer();
    addTearDown(container.dispose);
    final chat = container.read(chatProvider.notifier);
    for (final id in ['empty', 'queued', 'waiting']) {
      chat.restoreConversationForTesting(id, [
        UiMessage(id: 'old', role: 'assistant', text: '上一轮的回答'),
        UiMessage(id: 'user', role: 'user', text: '下一轮'),
        if (id != 'empty')
          UiMessage(id: 'image', role: 'tool', imageStatus: id, text: '图片排队中'),
        UiMessage(
          id: 'pending',
          role: 'assistant',
          text: '  ',
          streaming: true,
        ),
      ]);
      chat.startConversationRunForTesting(id, id);
      chat.handleFrameForTesting(_frame(id, 1, 'done', {}));
    }
    expect(container.read(conversationActivitiesProvider), {
      'empty': ConversationActivity.failed,
      'queued': ConversationActivity.generating,
      'waiting': ConversationActivity.generating,
    });
  });

  test(
    'only unseen completed replies survive restart and late storage loads',
    () async {
      SharedPreferences.setMockInitialValues({
        'chat.unreadReplies': ['older', 'seen', 'gone', 'active'],
      });
      final container = ProviderContainer();
      addTearDown(container.dispose);
      final activities = container.read(
        conversationActivitiesProvider.notifier,
      );
      activities.markRead('seen');
      activities.setTurn('gone', null);
      activities.setTurn('active', ConversationActivity.approval);
      activities.setTurn('new', ConversationActivity.unread);
      await Future<void>.delayed(Duration.zero);
      expect(container.read(conversationActivitiesProvider), {
        'older': ConversationActivity.unread,
        'active': ConversationActivity.approval,
        'new': ConversationActivity.unread,
      });
      final restarted = ProviderContainer();
      addTearDown(restarted.dispose);
      final restored = restarted.read(conversationActivitiesProvider.notifier);
      await Future<void>.delayed(Duration.zero);
      expect(restarted.read(conversationActivitiesProvider), {
        'older': ConversationActivity.unread,
        'new': ConversationActivity.unread,
      });
      restored.markRead('new');
      final prefs = await SharedPreferences.getInstance();
      expect(prefs.getStringList('chat.unreadReplies'), ['older']);
      SharedPreferences.setMockInitialValues({});
    },
  );

  test('history prioritizes live approvals, questions and automatic review by conversation', () {
    final container = ProviderContainer();
    addTearDown(container.dispose);
    final chat = container.read(chatProvider.notifier);
    final activities = container.read(conversationActivitiesProvider.notifier);
    ConversationActivity? activity(String id) =>
        container.read(conversationActivitiesProvider)[id];
    var seq = 0;
    void emit(String stream, String kind, Map<String, dynamic> data) =>
        chat.handleFrameForTesting(_frame(stream, seq++, kind, data));
    for (final id in ['a', 'b']) {
      chat.restoreConversationForTesting(id, [
        UiMessage(id: 'pending', role: 'assistant', streaming: true),
      ]);
      chat.startConversationRunForTesting(id, 'run-$id');
    }
    const question = {'requestId': 'ask', 'requestKind': 'ask_user'};
    emit('run-a', 'permission_request', {
      'managed': true,
      'requestId': 'review',
      'reviewStatus': 'reviewing',
    });
    expect(activity('a'), ConversationActivity.reviewing);
    emit('run-a', 'host_request', question);
    expect(activity('a'), ConversationActivity.question);
    emit('run-b', 'host_request', question);
    for (var i = 0; i < 2; i++) {
      emit('run-a', 'permission_request', {
        'managed': true,
        'requestId': 'review',
        'reviewStatus': 'manual',
      });
    }
    activities.markRead('a');
    expect(activity('a'), ConversationActivity.approval);
    emit('run-a', 'permission_resolved', {'requestId': 'review'});
    expect(activity('a'), ConversationActivity.question);
    activities.resolve('run-a', 'ask');
    expect(activity('a'), ConversationActivity.generating);
    expect(activity('b'), ConversationActivity.question);
    emit('run-a', 'error', {'message': 'connection lost'});
    emit('run-b', 'done', {'stopReason': 'aborted'});
    activities.resolve('run-b', 'ask');
    activities.markRead('a');
    expect(activity('a'), ConversationActivity.failed);
    expect(activity('b'), ConversationActivity.stopped);
    chat.startConversationRunForTesting('a', 'retry');
    emit('run-a', 'host_request', question);
    expect(activity('a'), ConversationActivity.generating);
    chat.forgetConversation('a');
    chat.forgetConversation('b');
    expect(container.read(conversationActivitiesProvider), isEmpty);
  });

  test('subtasks follow their own call, ignore stale frames and settle on disconnect', () {
    final container = ProviderContainer();
    addTearDown(container.dispose);
    final chat = container.read(chatProvider.notifier);
    chat.restoreConversationForTesting('a', [
      UiMessage(id: 'pending', role: 'assistant', streaming: true),
    ], select: true);
    chat.startConversationRunForTesting('a', 's');
    void emit(int i, String kind, Map<String, dynamic> data) =>
        chat.handleFrameForTesting(_frame('s', i, kind, data));
    for (final (index, call) in ['a', 'b'].indexed) {
      emit(index, 'tool_call', {'callId': call, 'name': 'spawn_subagents'});
    }
    void update(
      int seq,
      String id,
      String status, {
      String? parent,
      String call = 'a',
    }) {
      emit(seq, 'subagent_update', {
        'callId': call,
        'task': {
          'taskId': id,
          'index': 0,
          'description': id,
          'status': status,
          'parentTaskId': parent,
          'result': '结果',
        },
      });
    }

    List<SubagentTask> tasks(int index) =>
        container.read(chatProvider)[index].subagents!.ordered;
    update(2, 'inner', 'running', parent: 'main');
    update(4, 'main', 'reviewing');
    update(3, 'main', 'queued');
    expect(tasks(0).map((t) => t.id), ['main', 'inner']);
    expect(tasks(0).first.status, SubagentStatus.reviewing);
    update(5, 'other', 'running', call: 'b');
    update(6, 'main', 'handoff');
    update(7, 'main', 'running');
    update(8, 'inner', 'running', parent: 'main');
    emit(9, 'tool_result', {
      'callId': 'a',
      'name': 'spawn_subagents',
      'content': '{"results":[{"description":"main","status":"handoff"}]}',
    });
    update(10, 'late', 'running');
    expect(tasks(0).map((t) => t.status), [
      SubagentStatus.handoff,
      SubagentStatus.cancelled,
    ]);
    expect(tasks(0).first.output, '结果');
    expect(tasks(1).single.status, SubagentStatus.running);
    emit(11, 'done', {});
    expect(tasks(1).single.status, SubagentStatus.cancelled);
  });

  test('older tool receipts restore public results without live snapshots', () {
    final batch = SubagentBatch()
      ..finish(
        '{"results":[{"description":"甲","status":"completed","result":"已校对"},'
        '{"description":"乙","status":"failed","error":"缺少文件"}]}',
      );
    expect(batch.ordered.map((t) => t.output), ['已校对', '缺少文件']);
    expect(batch.ordered.last.status, SubagentStatus.failed);
    expect(batch.update({'index': 'bad'}, 4), isFalse);
  });

  test(
    'tool receipts update in call order, preserve the full output and stop on disconnect',
    () {
      final container = ProviderContainer();
      addTearDown(container.dispose);
      final chat = container.read(chatProvider.notifier);
      chat.restoreConversationForTesting('a', [
        UiMessage(
          id: 'pending',
          role: 'assistant',
          streaming: true,
          text: '正在核对。',
        ),
      ], select: true);
      chat.startConversationRunForTesting('a', 's');
      void emit(int i, String kind, Map<String, dynamic> data) =>
          chat.handleFrameForTesting(_frame('s', i, kind, data));
      for (var i = 0; i < 3; i++) {
        emit(i + 1, 'tool_call', {
          'callId': 'c$i',
          'name': 'read_file',
          'args': {'path': '$i.md'},
        });
      }
      expect(container.read(chatProvider).first.text, '正在核对。');
      expect(
        container
            .read(chatProvider)
            .where((m) => m.toolPhase == ToolPhase.running),
        hasLength(3),
      );
      final full = 'A' * 502 + '结尾';
      emit(4, 'tool_result', {
        'call_id': 'c1',
        'name': 'read_file',
        'content': full,
      });
      emit(5, 'tool_result', {
        'callId': 'c0',
        'name': 'read_file',
        'content': '权限不足',
        'isError': true,
      });
      emit(6, 'done', {});
      final receipts = container
          .read(chatProvider)
          .where((m) => m.isTool)
          .toList();
      expect(receipts, hasLength(3));
      expect(receipts[0].text, '权限不足');
      expect(receipts[0].toolArguments, contains('0.md'));
      expect(receipts[0].isError, isTrue);
      expect(receipts[1].text, full);
      expect(receipts[1].toolPhase, ToolPhase.completed);
      expect(receipts[2].toolPhase, ToolPhase.interrupted);
    },
  );

  test('steering splits the response and keeps the same background run', () {
    final container = ProviderContainer();
    addTearDown(container.dispose);
    final controller = container.read(chatProvider.notifier);
    controller.restoreConversationForTesting('a', [
      UiMessage(id: 'pending', role: 'assistant', streaming: true),
    ], select: true);
    controller.restoreConversationForTesting('b', [
      UiMessage(id: 'b', role: 'user', text: '另一会话'),
    ]);
    controller.startConversationRunForTesting('a', 'run');
    expect(controller.activeStreamId, 'run');
    controller.handleFrameForTesting(
      _frame('run', 1, 'assistant_message', {'content': 'Original'}),
    );
    controller.selectConversationForTesting('b');
    expect(controller.activeStreamId, isNull);
    controller.handleFrameForTesting(
      _frame('run', 2, 'steered', {'content': '改成中文'}),
    );
    controller.handleFrameForTesting(
      _frame('run', 3, 'steered', {'content': '只写一段'}),
    );
    expect(container.read(chatProvider).single.text, '另一会话');
    controller.selectConversationForTesting('a');
    expect(controller.activeStreamId, 'run');
    controller.handleFrameForTesting(_frame('run', 4, 'reset', {}));
    controller.handleFrameForTesting(
      _frame('run', 5, 'delta', {'text': '新答案'}),
    );
    controller.handleFrameForTesting(_frame('run', 6, 'done', {}));
    controller.handleFrameForTesting(
      _frame('run', 7, 'steered', {'content': '忽略'}),
    );
    final messages = container.read(chatProvider);
    expect(messages.map((m) => m.text), ['Original', '改成中文', '只写一段', '新答案']);
    expect(messages.map((m) => m.role), [
      'assistant',
      'user',
      'user',
      'assistant',
    ]);
    expect(messages.any((m) => m.streaming), isFalse);
    expect(controller.activeStreamId, isNull);
  });

  test('background conversation keeps streaming while another is visible', () {
    final container = ProviderContainer();
    addTearDown(container.dispose);
    final controller = container.read(chatProvider.notifier);

    controller.restoreConversationForTesting('conversation-a', [
      UiMessage(id: 'user-a', role: 'user', text: 'A'),
      UiMessage(id: 'pending', role: 'assistant', streaming: true),
    ], select: true);
    controller.restoreConversationForTesting('conversation-b', [
      UiMessage(id: 'user-b', role: 'user', text: 'B'),
    ]);
    controller.startConversationRunForTesting('conversation-a', 'stream-a');

    controller.handleFrameForTesting(
      _frame('stream-a', 1, 'delta', {'text': '第一段'}),
    );
    controller.selectConversationForTesting('conversation-b');
    controller.handleFrameForTesting(
      _frame('stream-a', 2, 'delta', {'text': '第二段'}),
    );

    expect(container.read(chatProvider).single.text, 'B');
    expect(controller.isConversationRunning('conversation-a'), isTrue);
    expect(controller.isConversationRunning('conversation-b'), isFalse);

    controller.handleFrameForTesting(_frame('stream-a', 3, 'done', {}));
    expect(controller.isConversationRunning('conversation-a'), isFalse);
    expect(container.read(chatProvider).single.text, 'B');
    expect(container.read(conversationActivitiesProvider), {
      'conversation-a': ConversationActivity.unread,
    });

    controller.selectConversationForTesting('conversation-a');
    final reply = container.read(chatProvider).last;
    expect(reply.text, '第一段第二段');
    expect(reply.streaming, isFalse);
  });

  test('assistant image parts survive the live event and terminal frame', () {
    final container = ProviderContainer();
    addTearDown(container.dispose);
    final controller = container.read(chatProvider.notifier);

    controller.restoreConversationForTesting('conversation-a', [
      UiMessage(id: 'pending', role: 'assistant', streaming: true),
    ], select: true);
    controller.startConversationRunForTesting('conversation-a', 'stream-a');

    controller.handleFrameForTesting(
      _frame('stream-a', 1, 'assistant_message', {
        'content': '生成完成',
        'parts': [
          {'type': 'text', 'text': '生成完成'},
          {
            'type': 'image_url',
            'image_url': {'url': 'data:image/png;base64,aGVsbG8='},
          },
        ],
      }),
    );
    controller.handleFrameForTesting(_frame('stream-a', 2, 'done', {}));

    final reply = container.read(chatProvider).single;
    expect(reply.text, '生成完成');
    expect(reply.streaming, isFalse);
    expect(reply.attachments, hasLength(1));
    expect(reply.attachments.single.dataUrl, 'data:image/png;base64,aGVsbG8=');
  });

  test('reset clears failed partial text before the next retry delta', () {
    final container = ProviderContainer();
    addTearDown(container.dispose);
    final controller = container.read(chatProvider.notifier);

    controller.restoreConversationForTesting('conversation-a', [
      UiMessage(id: 'pending', role: 'assistant', streaming: true),
    ], select: true);
    controller.startConversationRunForTesting('conversation-a', 'stream-a');

    controller.handleFrameForTesting(
      _frame('stream-a', 1, 'delta', {'text': 'partial'}),
    );
    controller.handleFrameForTesting(_frame('stream-a', 2, 'reset', {}));
    expect(controller.isConversationRunning('conversation-a'), isTrue);
    expect(container.read(chatProvider).single.text, isEmpty);

    controller.handleFrameForTesting(
      _frame('stream-a', 3, 'delta', {'text': ' retry'}),
    );
    expect(container.read(chatProvider).single.text, ' retry');

    controller.handleFrameForTesting(_frame('stream-a', 4, 'done', {}));
    expect(controller.isConversationRunning('conversation-a'), isFalse);
    expect(container.read(chatProvider).single.streaming, isFalse);
  });

  test('reset restores the latest assistant checkpoint after a tool turn', () {
    final container = ProviderContainer();
    addTearDown(container.dispose);
    final controller = container.read(chatProvider.notifier);

    controller.restoreConversationForTesting('conversation-a', [
      UiMessage(id: 'pending', role: 'assistant', streaming: true),
    ], select: true);
    controller.startConversationRunForTesting('conversation-a', 'stream-a');
    controller.handleFrameForTesting(
      _frame('stream-a', 1, 'assistant_message', {'content': '先读取文件'}),
    );
    controller.handleFrameForTesting(
      _frame('stream-a', 2, 'tool_call', {
        'name': 'read_file',
        'args': {'path': 'notes.txt'},
      }),
    );
    controller.handleFrameForTesting(_frame('stream-a', 3, 'reset', {}));
    controller.handleFrameForTesting(
      _frame('stream-a', 4, 'delta', {'text': '，然后总结'}),
    );

    final messages = container.read(chatProvider);
    expect(
      messages.where((message) => message.streaming).single.text,
      '先读取文件，然后总结',
    );
  });

  test('new conversation does not clear cached conversations', () {
    final container = ProviderContainer();
    addTearDown(container.dispose);
    final controller = container.read(chatProvider.notifier);

    controller.restoreConversationForTesting('conversation-a', [
      UiMessage(id: 'saved', role: 'assistant', text: '保留内容'),
    ], select: true);

    controller.startNewConversation();
    expect(container.read(chatProvider), isEmpty);

    controller.selectConversationForTesting('conversation-a');
    expect(container.read(chatProvider).single.text, '保留内容');
  });

  test('image event updates its owning conversation after switching away', () {
    final container = ProviderContainer();
    addTearDown(container.dispose);
    final controller = container.read(chatProvider.notifier);

    controller.restoreConversationForTesting('conversation-a', [
      UiMessage(
        id: 'image-message',
        role: 'tool',
        toolName: 'generate_image',
        text: '正在生成图片',
        imageStatus: 'waiting',
        imageExpected: 1,
      ),
    ], select: true);
    controller.restoreConversationForTesting('conversation-b', [
      UiMessage(id: 'user-b', role: 'user', text: '当前会话'),
    ]);
    controller.bindImageStreamForTesting(
      'image-stream',
      'conversation-a',
      'image-message',
    );
    controller.selectConversationForTesting('conversation-b');

    controller.handleImageFrameForTesting(
      _frame('image-stream', 1, 'image_ready', {
        'entry': {
          'id': 'image-1',
          'prompt': '测试图片',
          'file': 'image-1.png',
          'createdAt': '2026-09-03T00:00:00Z',
        },
      }),
    );

    expect(container.read(chatProvider).single.text, '当前会话');
    controller.selectConversationForTesting('conversation-a');
    final imageMessage = container.read(chatProvider).single;
    expect(imageMessage.imageStatus, 'done');
    expect(imageMessage.imageEntries.single.id, 'image-1');
  });

  test('studio queue result is written back to its owning conversation', () {
    final container = ProviderContainer();
    addTearDown(container.dispose);
    final controller = container.read(chatProvider.notifier);
    final entry = ImageEntry(
      id: 'queued-image',
      prompt: '后台生成',
      file: 'queued-image.png',
      createdAt: '2026-09-03T00:00:00Z',
    );

    controller.restoreConversationForTesting('conversation-a', [
      UiMessage(
        id: 'queue-message',
        role: 'tool',
        imageStatus: 'waiting',
        imageExpected: 1,
      ),
    ]);
    controller.restoreConversationForTesting('conversation-b', [
      UiMessage(id: 'visible', role: 'user', text: '仍显示 B'),
    ], select: true);

    controller.trackStudioQueueTask(
      'studio-task',
      'conversation-a',
      'queue-message',
    );
    expect(
      container.read(conversationActivitiesProvider)['conversation-a'],
      ConversationActivity.generating,
    );
    controller.appendStudioQueueImage('conversation-a', 'queue-message', entry);
    controller.finishStudioQueueTask(
      'studio-task',
      'conversation-a',
      'queue-message',
    );

    expect(container.read(chatProvider).single.text, '仍显示 B');
    expect(
      container.read(conversationActivitiesProvider)['conversation-a'],
      ConversationActivity.unread,
    );
    controller.selectConversationForTesting('conversation-a');
    final message = container.read(chatProvider).single;
    expect(message.imageStatus, 'done');
    expect(message.imageEntries.single.id, 'queued-image');
  });

  test(
    'deleting a running conversation aborts before remote deletion',
    () async {
      final container = ProviderContainer();
      addTearDown(container.dispose);
      final controller = container.read(chatProvider.notifier);
      final calls = <String>[];

      controller.restoreConversationForTesting('conversation-a', [
        UiMessage(id: 'pending', role: 'assistant', streaming: true),
      ], select: true);
      controller.startConversationRunForTesting('conversation-a', 'stream-a');

      await controller.deleteConversationForTesting(
        'conversation-a',
        abortRemote: (streamId, conversationId) async {
          calls.add('abort:$streamId:$conversationId');
        },
        deleteRemote: (conversationId) async {
          calls.add('delete:$conversationId');
        },
      );

      expect(calls, ['abort:stream-a:conversation-a', 'delete:conversation-a']);
      expect(controller.isConversationRunning('conversation-a'), isFalse);
      expect(controller.hasConversationForTesting('conversation-a'), isFalse);
      expect(container.read(chatProvider), isEmpty);
    },
  );

  test('late frames cannot recreate a deleted background conversation', () {
    final container = ProviderContainer();
    addTearDown(container.dispose);
    final controller = container.read(chatProvider.notifier);

    controller.restoreConversationForTesting('conversation-a', [
      UiMessage(id: 'pending', role: 'assistant', streaming: true),
    ]);
    controller.restoreConversationForTesting('conversation-b', [
      UiMessage(id: 'visible', role: 'user', text: '仍显示 B'),
    ], select: true);
    controller.startConversationRunForTesting('conversation-a', 'stream-a');
    controller.forgetConversation('conversation-a');

    controller.handleFrameForTesting(
      _frame('stream-a', 1, 'delta', {'text': '不应写回'}),
    );
    controller.handleFrameForTesting(_frame('stream-a', 2, 'done', {}));

    expect(controller.hasConversationForTesting('conversation-a'), isFalse);
    expect(container.read(chatProvider).single.text, '仍显示 B');
  });

  test('unbound image frames never attach to the visible conversation', () {
    final container = ProviderContainer();
    addTearDown(container.dispose);
    final controller = container.read(chatProvider.notifier);

    controller.restoreConversationForTesting('conversation-a', [
      UiMessage(
        id: 'waiting-image',
        role: 'tool',
        text: '正在生成图片',
        imageStatus: 'waiting',
        imageExpected: 1,
        imagePrompts: const ['相同提示词'],
      ),
    ], select: true);

    controller.handleImageFrameForTesting(
      _frame('unknown-image-stream', 1, 'image_ready', {
        'entry': {
          'id': 'image-unbound',
          'prompt': '相同提示词',
          'file': 'image-unbound.png',
          'createdAt': '2026-09-03T00:00:00Z',
        },
      }),
    );

    final message = container.read(chatProvider).single;
    expect(message.imageStatus, 'waiting');
    expect(message.imageEntries, isEmpty);
  });
}
