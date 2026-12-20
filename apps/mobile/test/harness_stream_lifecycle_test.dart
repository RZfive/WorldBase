import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:worldbase_mobile/core/harness_client.dart';

class _Harness {
  final client = HarnessClient.instance;
  late final HttpServer server;
  late WebSocket socket;
  final resumes = <String, int>{};
  final replayed = Completer<void>();
  int groupRound = 0;

  Future<void> connect() async {
    server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    server.listen((request) async {
      socket = await WebSocketTransformer.upgrade(request);
      socket.listen((raw) {
        final message = jsonDecode(raw as String) as Map;
        final params = message['params'] as Map;
        final id = message['id'];
        Map result = {};
        String? error;
        switch (message['method']) {
          case 'chat.send':
            final streamId = params['conversationId'] as String;
            result = {'streamId': streamId};
            if (streamId == 'burst') {
              for (var i = 0; i < 400; i++) {
                emit(streamId, i, 'delta');
              }
              emit(streamId, 400, 'done');
            } else if (streamId == 'failed') {
              emit(streamId, 0, 'error');
              emit(streamId, 1, 'done');
            } else if (streamId.startsWith('delayed-')) {
              emit(streamId, 0, 'done');
            } else if (streamId == 'large') {
              for (var i = 0; i < 5; i++) {
                socket.add(
                  jsonEncode({
                    'method': 'event',
                    'params': {
                      ...frame(streamId, i, 'delta'),
                      'text': 'a' * 60000,
                    },
                  }),
                );
              }
              emit(streamId, 5, 'done');
            }
          case 'studio.generate':
            result = {'streamId': 'studio'};
            emit('studio', 0, 'image_ready');
            emit('studio', 1, 'done');
          case 'group.message':
            final seq = groupRound++ == 1 ? 2 : 0;
            emit('room', seq, 'group_message');
            emit('room', seq + 1, 'done');
          case 'schedule.run':
            result = {'streamId': 'schedule-trigger'};
          case 'chat.resume':
            final streamId = params['streamId'] as String;
            resumes[streamId] = params['afterSeq'] as int;
            if (streamId == 'expired') {
              error = 'stream not found or expired';
            } else {
              result = {
                'events': [
                  frame(streamId, 1, 'delta'),
                  frame(streamId, 2, 'delta'),
                  frame(streamId, 3, 'done'),
                ],
              };
            }
            if (resumes.containsKey('other') && !replayed.isCompleted) {
              replayed.complete();
            }
        }
        socket.add(
          jsonEncode({
            'jsonrpc': '2.0',
            'id': id,
            if (error == null)
              'result': result
            else
              'error': {'message': error},
          }),
        );
      });
    });
    client.configure(host: '127.0.0.1', port: server.port, authToken: 'test');
    await client.connect();
    addTearDown(() async {
      client.dispose();
      await socket.close();
      await server.close(force: true);
    });
  }

  Map<String, dynamic> frame(String streamId, int seq, String kind) => {
    'streamId': streamId,
    'seq': seq,
    'kind': kind,
  };

  void emit(String streamId, int seq, String kind) {
    socket.add(
      jsonEncode({
        'jsonrpc': '2.0',
        'method': 'event',
        'params': frame(streamId, seq, kind),
      }),
    );
  }
}

void main() {
  test(
    'fast chat, image and reused room streams replay once and close',
    () async {
      final harness = _Harness();
      await harness.connect();
      final client = harness.client;
      final events = <EventFrame>[];
      final global = client.events.listen(events.add);
      addTearDown(global.cancel);
      Future<List<EventFrame>> read(String id) => client
          .subscribeStream(id)
          .toList()
          .timeout(const Duration(seconds: 2));

      final burst = await read(await client.sendChat('burst', 'hello'));
      expect(burst, hasLength(256));
      expect(burst.last.kind, 'done');
      expect(burst.last.seq, 400);
      final failed = await read(await client.sendChat('failed', 'hello'));
      expect(failed.single.kind, 'error');
      final image = await read(await client.studioGenerate(prompt: 'test'));
      expect(image.map((f) => f.kind), ['image_ready', 'done']);
      expect(client.isStudioStreamActive('studio'), isFalse);

      for (final first in [0, 2, 0]) {
        final room = await read(await client.groupMessage('room', 'hello'));
        expect(room.map((f) => f.kind), ['group_message', 'done']);
        expect(room.first.seq, first);
      }
      expect(events.where((f) => f.streamId == 'burst'), hasLength(401));
      expect(events.where((f) => f.streamId == 'room'), hasLength(6));
    },
  );

  test('handoff buffers bound payloads and make evictions visible to late listeners', () async {
    final harness = _Harness();
    await harness.connect();
    final client = harness.client;
    final large = await client.sendChat('large', 'hi');
    final frames = await client.subscribeStream(large).toList();
    expect(frames.map((e) => e.seq), [3, 4, 5]);
    expect(frames.last.kind, 'done');
    for (var i = 0; i < 40; i++) {
      await client.sendChat('delayed-$i', 'hi');
    }
    await expectLater(
      client.subscribeStream('delayed-0'),
      emitsInOrder([emitsError(isA<StateError>()), emitsDone]),
    );
    expect((await client.subscribeStream('delayed-39').single).kind, 'done');
  });

  test(
    'reconnect resumes only live listeners and skips duplicate replay',
    () async {
      final harness = _Harness();
      await harness.connect();
      final client = harness.client;
      final global = <EventFrame>[];
      final events = client.events.listen(global.add);
      addTearDown(events.cancel);
      for (var i = 0; i < 1000; i++) {
        harness.emit('schedule-$i', 0, 'done');
      }
      await client.runSchedule('task');
      await client.sendChat('no-listener', 'hi');
      final canceled = client.subscribeStream('canceled').listen((_) {});
      await canceled.cancel();
      harness.emit('canceled', 1, 'delta');
      final completed = client.subscribeStream('complete').toList();
      harness.emit('complete', 0, 'done');
      expect((await completed).single.kind, 'done');
      final old = client.subscribeStream('live').listen((_) {});
      final live = client.subscribeStream('live').toList();
      await old.cancel();
      harness.emit('live', 1, 'delta');
      harness.emit('live', 1, 'delta');
      final expired = expectLater(
        client.subscribeStream('expired'),
        emitsInOrder([emitsError(isA<Exception>()), emitsDone]),
      );
      final other = client.subscribeStream('other').toList();
      await client.call('ping', {});
      await harness.socket.close();
      await harness.replayed.future.timeout(const Duration(seconds: 6));
      await expired;
      expect((await live).map((f) => f.seq), [1, 2, 3]);
      expect((await other).map((f) => f.seq), [1, 2, 3]);
      expect(harness.resumes, {'live': 1, 'expired': -1, 'other': -1});
      expect(
        global.where((f) => f.streamId.startsWith('schedule-')),
        hasLength(1000),
      );
      expect(global.where((f) => f.streamId == 'live'), hasLength(3));
    },
  );

  test(
    'dispose closes live subscriptions without closing the singleton event bus',
    () async {
      final harness = _Harness();
      await harness.connect();
      final client = harness.client;
      final stream = client.subscribeStream('test').toList();
      client.dispose();
      expect(await stream.timeout(const Duration(seconds: 1)), isEmpty);
      await client.connect();
      final next = client.events.first;
      harness.emit('host', 0, 'host_event');
      expect((await next).kind, 'host_event');
    },
  );
}
