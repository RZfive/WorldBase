import 'dart:async';
import 'dart:io';

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:worldbase_mobile/core/harness_ffi.dart';
import 'package:worldbase_mobile/core/providers.dart';

void main() {
  test(
    'the mobile controller receives every native turn, even across room navigation',
    () async {
      final home = await Directory.systemTemp.createTemp('wb-mobile-rooms-');
      final client = HarnessClient.instance;
      final container = ProviderContainer();
      addTearDown(() async {
        container.dispose();
        client.dispose();
        HarnessFfi.stop();
        await Future<void>.delayed(const Duration(milliseconds: 200));
        await home.delete(recursive: true);
      });
      final port = HarnessFfi.start(dataDir: home.path);
      client.configure(
        host: '127.0.0.1',
        port: port!,
        authToken: HarnessFfi.authToken!,
      );
      await client.connect();
      for (final name in ['工程', '工程师', '评审']) {
        await client.call('agent.save', {
          'agent': {'id': '', 'name': name, 'systemPrompt': '参与讨论'},
        });
      }
      final agents = await client.listAgents();
      final ids = [
        for (final name in ['工程', '工程师', '评审'])
          agents.firstWhere((a) => a.name == name).id,
      ];
      final group = await client.saveAgentGroup(
        AgentGroupDefinition(
          id: '',
          name: '本机讨论',
          coordinatorAgentId: ids.first,
          memberAgentIds: ids,
        ),
      );
      final channel = roomChatProvider(group.id);
      final subscription = container.listen(channel, (_, _) {});
      final controller = container.read(channel.notifier);
      await controller.openRoom(group.id);
      final roomId = controller.session!.id;
      Future<void> post(
        String message,
        List<String> members, {
        bool leave = false,
      }) async {
        final done = Completer<void>();
        final running = container.listen(activeRoomsProvider, (prev, next) {
          if (prev?.containsKey(roomId) == true &&
              !next.containsKey(roomId) &&
              !done.isCompleted) {
            done.complete();
          }
        });
        final count = container.read(channel).length;
        final sent = controller.send(message);
        if (leave) subscription.close();
        expect(await sent, isTrue);
        await done.future.timeout(const Duration(seconds: 10));
        running.close();
        if (!leave) {
          final fresh = container.read(channel).skip(count).toList();
          expect(fresh.where((m) => m.role == 'user').single.text, message);
          expect(
            fresh.where((m) => m.isGroup).map((m) => m.member),
            unorderedEquals(members),
          );
          expect(fresh.any((m) => m.streaming || m.isError), isFalse);
        }
      }

      await post('评估计划', ['工程']);
      await post('＠工程师，请估算工时', ['工程师']);
      await post('@工程师 看一下，@评审 看风险', ['工程师', '评审']);
      await post('@全员 给出结论', ['工程', '工程师', '评审'], leave: true);
      await container.pump();
      expect(container.read(activeRoomsProvider), isEmpty);
      final second = container.listen(channel, (_, _) {});
      await container.read(channel.notifier).openRoom(group.id);
      final history = container.read(channel);
      expect(history.where((m) => m.role == 'user'), hasLength(4));
      expect(history.where((m) => m.isGroup), hasLength(7));
      expect(
        history.any((m) => m.text.contains('[[worldbase-group-member]]')),
        isFalse,
      );
      second.close();
    },
  );
}
