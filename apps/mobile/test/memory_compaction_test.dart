import 'package:flutter_test/flutter_test.dart';
import 'package:worldbase_mobile/core/harness_client.dart';
import 'package:worldbase_mobile/core/memory_compaction.dart';

void main() {
  test(
    'local memory includes only the original user text and delegates scopes',
    () {
      final params = buildChatSendParams(
        conversationId: 'c',
        text: '帮我摘要\n\n文件里有私人信息',
        localMemoryText: '帮我摘要',
        memoryScopes: const [
          {'scopeType': 'project', 'scopeId': 'stale'},
        ],
      );
      expect(params['localMemoryText'], '帮我摘要');
      expect(params.containsKey('memoryScopes'), isFalse);
      final oneShot = buildChatSendParams(conversationId: 'c', text: 'other');
      expect(oneShot.containsKey('localMemoryText'), isFalse);
      expect(oneShot['memoryScopes'], isEmpty);
    },
  );

  test('user input may be empty for an image-only turn', () {
    final params = buildChatSendParams(
      conversationId: 'c',
      text: 'quoted text',
      localMemoryText: '',
    );
    expect(params['localMemoryText'], '');
  });

  const result = {
    'deleted': 2,
    'removedUseless': 1,
    'merged': 1,
    'retained': 5,
  };
  Map<String, dynamic> status(String phase) => {
    'id': 'first',
    'stage': phase,
    'status': phase == 'done' ? 'completed' : 'running',
    'completedChunks': 1,
    'totalChunks': 3,
    if (phase == 'done') 'result': result,
  };

  test(
    'observes native scan, planning, apply and result without extra polling',
    () async {
      final phases = ['scanning', 'planning', 'applying', 'done'];
      final states = await observeMemoryCompaction(
        'first',
        read: () async => status(phases.removeAt(0)),
        isVisible: () => true,
        interval: Duration.zero,
      ).toList();
      expect(states.map((e) => e.label), [
        '正在扫描记忆…',
        '正在整理第 2 / 3 批',
        '正在保存整理结果…',
        '整理完成',
      ]);
      expect(states.last.result, result);
      expect(phases, isEmpty);
    },
  );

  test(
    'closing the view stops polling without another native request',
    () async {
      var visible = true;
      var reads = 0;
      final states = await observeMemoryCompaction(
        'first',
        read: () async {
          reads++;
          visible = false;
          return status('planning');
        },
        isVisible: () => visible,
        interval: Duration.zero,
      ).toList();
      expect(states, isEmpty);
      expect(reads, 1);
    },
  );

  test(
    'a resumed view accepts a result already available on the first read',
    () async {
      final update = await observeMemoryCompaction(
        'first',
        read: () async => status('done'),
        isVisible: () => true,
        interval: Duration.zero,
      ).single;
      expect(update.result, result);
    },
  );

  test('a different task cannot provide the result', () {
    expect(
      () => MemoryCompactionProgress.fromStatus('second', status('done')),
      throwsA(isA<CompactionFailure>()),
    );
  });

  test('a missing result is never presented as a successful no-op', () {
    expect(
      () => MemoryCompactionProgress.fromStatus(
        'first',
        status('done')..remove('result'),
      ),
      throwsA(isA<CompactionFailure>()),
    );
  });

  test('an idle harness after restart ends polling', () async {
    await expectLater(
      observeMemoryCompaction(
        'first',
        read: () async => {'id': 'first', 'status': 'idle'},
        isVisible: () => true,
        interval: Duration.zero,
      ),
      emitsError(isA<CompactionFailure>()),
    );
  });

  test(
    'raw provider errors are not shown in the UI and never restart a task',
    () async {
      var reads = 0;
      final stream = observeMemoryCompaction(
        'first',
        read: () async {
          reads++;
          return {
            'id': 'first',
            'status': 'failed',
            'error': 'private details',
          };
        },
        isVisible: () => true,
        interval: Duration.zero,
      );
      await expectLater(
        stream,
        emitsError(
          isA<CompactionFailure>().having(
            (e) => e.message,
            'message',
            isNot(contains('private details')),
          ),
        ),
      );
      expect(reads, 1);
    },
  );
}
