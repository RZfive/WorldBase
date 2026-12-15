import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:worldbase_mobile/core/desktop_project.dart';
import 'package:worldbase_mobile/core/harness_client.dart';
import 'package:worldbase_mobile/core/harness_ffi.dart';

void main() {
  late Directory home;
  setUpAll(() async {
    home = await Directory.systemTemp.createTemp('wb-project-rpc-');
    final port = HarnessFfi.start(dataDir: home.path);
    HarnessClient.instance.configure(
      host: '127.0.0.1',
      port: port!,
      authToken: HarnessFfi.authToken!,
    );
    await HarnessClient.instance.connect();
  });
  tearDownAll(() async {
    HarnessClient.instance.dispose();
    HarnessFfi.stop();
    await Future<void>.delayed(const Duration(milliseconds: 200));
    await home.delete(recursive: true);
  });

  test(
    'desktop connections require a scoped link and protected transport',
    () async {
      for (final invalid in [
        'http://192.168.1.2:19527/tool/example',
        'https://unrelated.test/path',
        'https://user:password@example.test/tool/example',
        'https://example.test/tool/a%2Fb',
        'https://example.test/tool/../escape',
        'wss://example.test/ws',
      ]) {
        await expectLater(
          DesktopProject().open(invalid, 'secret'),
          throwsA(isA<DesktopFailure>()),
        );
      }
      await expectLater(
        DesktopProject().open('https://example.test/tool/one', ''),
        throwsA(isA<DesktopFailure>()),
      );
      final access = DesktopProject();
      await access.open(
        'https://example.test:443/tool/one/?the_world_lan_token=secret',
        '',
      );
      expect(access.id, 'one');
      expect(access.host, 'example.test');
      expect(access.toString(), isNot(contains('secret')));
      access.close();
    },
  );

  late HttpServer server;
  late DesktopProject project;
  setUp(() async {
    server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    project = DesktopProject();
    await project.open(
      'http://127.0.0.1:${server.port}/tool/demo',
      'test-session',
    );
  });
  tearDown(() async {
    project.close();
    await server.close(force: true);
  });

  test(
    'existing desktop project endpoints receive only selected actions',
    () async {
      final seen = <String>[];
      server.listen((request) async {
        expect(
          request.headers.value(HttpHeaders.authorizationHeader),
          'Bearer test-session',
        );
        expect(request.uri.hasQuery, isFalse);
        final endpoint = '${request.method} ${request.uri.path}';
        seen.add(endpoint);
        final response = request.response;
        response.headers.contentType = ContentType.json;
        final body = await utf8.decoder.bind(request).join();
        if (endpoint == 'POST /api/ai/chat') {
          expect(jsonDecode(body), {
            'messages': [
              {'role': 'user', 'content': '桌面问题'},
            ],
          });
        }
        response.write(
          jsonEncode(switch (endpoint) {
            'GET /api/projects' => {
              'projects': [
                {
                  'id': 'second',
                  'name': '第二个项目',
                  'runtime': {
                    'status': 'stopped',
                    'running': false,
                    'projectId': 'second',
                  },
                },
                {
                  'id': 'mismatch',
                  'runtime': {
                    'status': 'running',
                    'running': true,
                    'projectId': 'other',
                  },
                },
              ],
            },
            'GET /api/projects/second/logs' => {
              'logs': [
                {'text': 'hello test-session'},
                'ready',
              ],
            },
            'POST /api/projects/second/start' => {'status': 'running'},
            'GET /api/projects/demo' => {
              'id': 'demo',
              'name': '测试工作区',
              'runtime': {
                'status': 'running',
                'running': true,
                'projectId': 'demo',
              },
            },
            'POST /api/ai/chat' => {
              'role': 'assistant',
              'content': [
                {'type': 'text', 'text': '**完成**'},
              ],
            },
            'GET /api/projects/demo/files' => {
              'files': [
                {'type': 'file', 'path': 'README.md'},
                {
                  'type': 'directory',
                  'path': 'notes',
                  'children': [
                    {'type': 'file', 'path': 'notes/meeting.txt'},
                  ],
                },
                {'type': 'file', 'path': '.hidden/config.md'},
                {'type': 'file', 'path': '../notes.md'},
                {'type': 'file', 'path': 'app.bin'},
              ],
            },
            'GET /api/projects/demo/files/README.md' => {'content': '# 文档'},
            'POST /api/projects/demo/start' => {'status': 'running'},
            'POST /api/projects/demo/stop' => {'status': 'stopped'},
            _ => throw StateError('Unexpected endpoint $endpoint'),
          }),
        );
        await response.close();
      });
      final status = await project.sync();
      expect(status.name, '测试工作区');
      expect(status.running, isTrue);
      expect(await project.documents(), ['README.md', 'notes/meeting.txt']);
      expect(await project.read('README.md'), '# 文档');
      await expectLater(
        project.read('../outside.md'),
        throwsA(isA<DesktopFailure>()),
      );
      expect(await project.send([(user: true, text: '桌面问题')]), '**完成**');
      await project.setRunning(false);
      await project.setRunning(true);
      expect(seen.length, 6);
      await expectLater(project.logs('second'), throwsA(isA<DesktopFailure>()));
      final list = await project.projects();
      expect(list.single.name, '第二个项目');
      expect(await project.logs('second'), 'hello ••••\nready');
      await project.setRunning(true, projectId: list.single.id);
      expect(seen.length, 9);
      project.close();
      await expectLater(project.sync(), throwsA(isA<DesktopFailure>()));
    },
  );

  test('denied, redirected and malformed replies cannot become online', () async {
    var calls = 0;
    server.listen((req) async {
      final res = req.response;
      calls++;
      if (calls == 1) {
        res.statusCode = HttpStatus.found;
        res.headers.set(HttpHeaders.locationHeader, '/must-not-follow');
      } else if (calls == 2) {
        res.statusCode = HttpStatus.forbidden;
        res.write('test-session');
      } else {
        res.write(
          '{"runtime":{"status":"running","running":true,"projectId":"other"}}',
        );
      }
      await res.close();
    });
    await expectLater(project.sync(), throwsA(isA<DesktopFailure>()));
    expect(calls, 1);
    await expectLater(
      project.sync(),
      throwsA(
        isA<DesktopFailure>()
            .having((e) => e.disconnected, 'revoked', isTrue)
            .having(
              (e) => e.message,
              'no token',
              isNot(contains('test-session')),
            ),
      ),
    );
    await expectLater(project.sync(), throwsA(isA<DesktopFailure>()));
    expect(calls, 3);
  });
}
