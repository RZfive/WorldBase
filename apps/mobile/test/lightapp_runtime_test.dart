import 'dart:async';
import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:worldbase_mobile/core/harness_client.dart';
import 'package:worldbase_mobile/features/launchpad/lightapp_page.dart';
import 'package:worldbase_mobile/features/launchpad/lightapp_runtime.dart';

LightApp _app({
  List<String> permissions = const ['db', 'agent.run'],
  String version = 'v1',
}) => LightApp.fromJson({
  'id': 'counter',
  'name': '计数器',
  'version': version,
  'format': 'headless',
  'permissions': permissions,
  'actions': [
    {
      'name': 'increment',
      'description': '累加数量',
      'mutates': true,
      'inputSchema': {
        'type': 'object',
        'properties': {
          'by': {'type': 'integer'},
        },
        'required': ['by'],
      },
    },
  ],
});

class _Client implements HarnessClient {
  LightApp app = _app();
  final calls = <(String, Map<String, dynamic>)>[];
  final frames = StreamController<EventFrame>();
  String? aborted;
  Object? failure;

  @override
  Future<LightApp> getLightApp(String id) async => app;
  @override
  Future<dynamic> call(String method, Map<String, dynamic> params) async {
    calls.add((method, params));
    if (failure != null) throw failure!;
    return switch (method) {
      'lightapp.patch' || 'lightapp.state' => {
        'state': {'count': 2},
      },
      'lightapp.invoke' => {'result': '成功'},
      'chat.send' => {'streamId': 'stream'},
      _ => throw UnsupportedError(method),
    };
  }

  @override
  Stream<EventFrame> subscribeStream(String streamId) => frames.stream;
  @override
  Future<void> abortChat({String? streamId, String? conversationId}) async {
    aborted = streamId;
  }

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

void main() {
  test('legacy HTML retains its own content and the restricted SDK precedes app code', () {
    final app = LightApp.fromJson({
      'id': 'legacy',
      'name': '旧版',
      'html': '<script>useApp()</script>',
    });
    expect(app.format, 'html');
    expect(app.permissions, isEmpty);
    final html = lightAppDocument(app.html!, dark: false);
    expect(
      html.indexOf('Content-Security-Policy'),
      lessThan(html.indexOf('useApp()')),
    );
    expect(html, contains("connect-src 'none'"));
    expect(html.indexOf('window.wb ='), lessThan(html.indexOf('useApp()')));
    expect(html, isNot(contains('chat.send')));
    expect(html, isNot(contains('token=')));
  });

  test(
    'guest cannot replace scope, bypass permissions or invoke arbitrary RPC',
    () async {
      final client = _Client();
      final session = LightAppSession(
        client.app,
        client,
        approve: (_, _) async => false,
        onBusy: (_) {},
      );
      Future<dynamic> ask(String method, Map<String, dynamic> args) async =>
          jsonDecode(
            (await session.handle(
              jsonEncode({'id': 1, 'method': method, 'args': args}),
            ))!,
          );
      final value = await ask('db.patch', {
        'id': 'other',
        'version': 'other',
        'patch': {'count': 2},
      });
      expect(value['value']['count'], 2);
      expect(client.calls.single.$1, 'lightapp.patch');
      expect(client.calls.single.$2, {
        'id': 'counter',
        'version': 'v1',
        'patch': {'count': 2},
      });
      expect((await ask('agent.run', {'task': 'process'}))['error'], isNotNull);
      expect(
        (await ask('action', {'name': 'undeclared', 'input': {}}))['error'],
        isNotNull,
      );
      expect((await ask('chat.send', {}))['error'], isNotNull);
      expect(await session.handle('broken input'), isNull);
      expect(client.calls, hasLength(1));
      final restricted = LightAppSession(
        _app(permissions: []),
        client,
        approve: (_, _) async => true,
        onBusy: (_) {},
      );
      await expectLater(restricted.invoke('db.all', {}), throwsStateError);
      await expectLater(
        restricted.invoke('agent.run', {'task': 'process'}),
        throwsStateError,
      );
      client.failure = StateError('private diagnostic');
      expect(
        (await ask('db.all', {})).toString(),
        isNot(contains('private diagnostic')),
      );
      session.dispose();
      expect(
        await session.handle('{"id":2,"method":"db.all","args":{}}'),
        isNull,
      );
    },
  );

  test('agent task requires approval, re-checks app version and delivers text only', () async {
    final client = _Client();
    final busy = <bool>[];
    final session = LightAppSession(
      client.app,
      client,
      approve: (task, input) async {
        expect(task, 'translate');
        expect(input, '{"hello":1}');
        return true;
      },
      onBusy: busy.add,
    );
    final args = {
      'task': 'translate',
      'input': {'hello': 1},
      'model': 'spoofed',
    };
    client.app = _app(version: 'v2');
    await expectLater(session.invoke('agent.run', args), throwsStateError);
    expect(client.calls, isEmpty);
    client.app = _app();
    final response = session.invoke('agent.run', args);
    for (final (kind, text) in [
      ('thinking_delta', 'private'),
      ('delta', 'discard'),
      ('reset', ''),
      ('delta', 'hello'),
      ('done', ''),
    ]) {
      client.frames.add(EventFrame.fromJson({'kind': kind, 'text': text}));
    }
    expect(await response, 'hello');
    final params = client.calls.single.$2;
    expect(params['sideChatHistory'], isEmpty);
    expect(params['allowedToolNames'], [
      '__electron_policy_denied_all_tools__',
    ]);
    expect(params['deniedToolNames'], ['search_tools']);
    expect(params.toString(), isNot(contains('spoofed')));
    expect(busy, [true, false]);
    await client.frames.close();
  });

  test('closing a light app aborts its own live stream', () async {
    final client = _Client();
    final session = LightAppSession(
      client.app,
      client,
      approve: (_, _) async => true,
      onBusy: (_) {},
    );
    final result = session.invoke('agent.run', {'task': 'summarize'});
    await Future<void>.delayed(Duration.zero);
    session.dispose();
    await expectLater(result, throwsStateError);
    expect(client.aborted, 'stream');
    await client.frames.close();
  });

  testWidgets(
    'headless actions run without a WebView and send typed input to Rust',
    (tester) async {
      final client = _Client();
      await tester.pumpWidget(
        MaterialApp(
          home: LightAppPage(app: client.app, client: client),
        ),
      );
      await tester.pumpAndSettle();
      await tester.tap(find.text('累加数量'));
      await tester.pumpAndSettle();
      await tester.enterText(find.byType(EditableText), '3');
      await tester.tap(find.text('运行并保存更改'));
      await tester.pumpAndSettle();
      expect(client.calls.single.$1, 'lightapp.invoke');
      expect(client.calls.single.$2, {
        'id': 'counter',
        'version': 'v1',
        'name': 'increment',
        'input': {'by': 3},
      });
      expect(find.text('成功'), findsOneWidget);
    },
  );
}
