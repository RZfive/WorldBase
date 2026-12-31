import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:path_provider/path_provider.dart';
import 'package:worldbase_mobile/core/computer_chats.dart';
import 'package:worldbase_mobile/core/connect.dart';
import 'package:worldbase_mobile/core/harness_client.dart';
import 'package:worldbase_mobile/core/harness_ffi.dart';
import 'package:worldbase_mobile/core/remote_receipts.dart';
import 'package:worldbase_mobile/features/connect/controls.dart';

class _Desktops {
  _Desktops(Stream<List<int>> output, this.input, this.exit)
    : replies = StreamIterator(
        output.transform(utf8.decoder).transform(const LineSplitter()),
      );
  final IOSink input;
  final Future<void> Function() exit;
  final StreamIterator<String> replies;
  final bindings = <String, GroupJson>{};

  Future<dynamic> command(
    String id,
    String op, [
    GroupJson data = const {},
    int decision = 0,
  ]) async {
    input.writeln(
      jsonEncode({
        'id': id,
        'input': {
          'op': op,
          ...data,
          if (!data.containsKey('spaceId') && bindings.containsKey(id))
            'spaceId': bindings[id]!['spaceId'],
        },
        'decision': decision,
      }),
    );
    if (!await replies.moveNext().timeout(const Duration(seconds: 45))) {
      throw StateError('No desktop reply for $op');
    }
    final line = jsonDecode(replies.current) as GroupJson;
    if (line['error'] != null) throw StateError('$id $op ${line['error']}');
    return line['result'];
  }

  Future<GroupJson> create(String id, String region) async {
    final result = groupMap(
      await command(id, 'register', {
        'name': 'WorldBase',
        'accountName': 'Account $id',
        'region': region,
      }),
    );
    bindings[id] = result;
    await online(id);
    return result;
  }

  Future<void> online(String id, [String? peer]) async {
    for (var i = 0; i < 40; i++) {
      final data = groupMap(await command(id, 'directory'));
      if (data['connected'] == true &&
          (peer == null ||
              groupRows(data['devices'])
                  .any((d) => d['id'] == peer && d['online'] == true))) {
        return;
      }
      await Future<void>.delayed(const Duration(milliseconds: 150));
    }
    fail('Timed out waiting for desktop $id');
  }

  Future<GroupJson> code(
    String id, [
    String purpose = 'device',
    GroupJson fields = const {},
  ]) async =>
      groupMap(await command(id, 'link', {'purpose': purpose, ...fields}));
  Future<GroupJson> approve(String id, GroupJson link) async {
    final state = groupMap(await command(id, 'directory'));
    final pending = groupRows(state['requests'])
        .singleWhere((r) => r['id'] == link['id']);
    return groupMap(
      await command(id, 'decide', {
        'linkId': link['id'],
        'approved': true,
        'safetyCode': pending['safetyCode'],
      }, 1),
    );
  }

  Future<void> close() async {
    await exit();
    await replies.cancel();
  }
}

/// Common assertions for Flutter's workstation test runner and real device
/// builds. The Node fixture only accepts temporary, non-production identities.
Future<void> checkConnectHosts({
  required String origin,
  String? deviceProof,
  Future<void> Function(ConnectClient, ConnectTarget, ConnectTarget)?
  exerciseWorkspace,
}) async {
  expect(origin, matches(RegExp(r'^http://127\.0\.0\.1:\d+$')));
  // Mirror the Android app's private files directory. Children of cache/
  // can inherit a separate cache group and cannot host provider storage.
  final sandbox =
      await (Platform.isAndroid
              ? await getApplicationSupportDirectory()
              : Directory.systemTemp)
          .createTemp('wb-connect-ffi-');
  final home = Platform.isAndroid
      ? await Directory('${sandbox.path}/files').create()
      : sandbox;
  final port = HarnessFfi.start(dataDir: home.path);
  final container = ProviderContainer();
  final harness = HarnessClient.instance;
  addTearDown(() async {
    container.dispose();
    harness.dispose();
    HarnessFfi.stop();
    await Future<void>.delayed(const Duration(milliseconds: 200));
    await sandbox.delete(recursive: true);
  });
  harness.configure(
    host: '127.0.0.1',
    port: port!,
    authToken: HarnessFfi.authToken!,
  );
  await harness.connect();
  final phone = container.read(connectClientProvider);
  final index = await phone.accounts();
  expect(index.origin.toString(), origin);
  expect(index.accounts, isEmpty);
  late final _Desktops host;
  if (deviceProof == null) {
    final process = await Process.start('node', [
      '--experimental-strip-types',
      '--import',
      './tests/register-ts-hooks.mjs',
      'tests/connect-host.mjs',
    ], workingDirectory: '../electron');
    process.stderr.listen(stderr.add);
    host = _Desktops(process.stdout, process.stdin, () async {
      await process.stdin.close();
      expect(await process.exitCode.timeout(const Duration(seconds: 20)), 0);
    });
  } else {
    expect(deviceProof, matches(RegExp(r'^[a-f0-9]{64}$')));
    expect(origin, 'http://127.0.0.1:18791');
    final socket = await Socket.connect(
      InternetAddress.loopbackIPv4,
      18792,
      timeout: const Duration(seconds: 5),
    );
    socket.writeln(deviceProof);
    host = _Desktops(socket.cast<List<int>>(), socket, () async {
      try {
        socket.writeln('done');
        await socket.flush();
        expect(
          await host.replies.moveNext().timeout(const Duration(seconds: 25)),
          false,
        );
      } finally {
        await socket.close();
      }
    });
  }
  addTearDown(host.close);
  final changes = <GroupJson>[];
  final events = phone.events.listen(changes.add);
  addTearDown(events.cancel);
  final a = await host.create('a', 'apac');
  final bLink = await host.code('a');
  final bWait = groupMap(
    await host.command('b', 'pair', {
      'code': bLink['code'],
      'name': 'WorldBase',
      'region': 'weur',
    }),
  );
  await host.approve('a', bLink);
  final b = host.bindings['b'] = groupMap(
    await host.command('b', 'finish', {'spaceId': bWait['spaceId']}),
  );
  expect(b['account'], a['account']);
  final c = await host.create('c', 'wnam');
  final d = await host.create('d', 'enam');
  Future<ConnectAccount> pair(String id) async {
    final link = await host.code(id);
    final wait = await phone.call('pair', {
      'name': 'Phone',
      'code': link['code'],
      'region': 'apac',
    });
    expect(wait['pending'], true);
    expect((await phone.accounts()).pending['spaceId'], wait['spaceId']);
    final answer = await host.approve(id, link);
    expect(answer['safetyCode'], wait['safetyCode']);
    final result = await phone.call('finish', {'spaceId': wait['spaceId']});
    expect(result.containsKey('token'), false);
    return ConnectAccount(result);
  }

  final personal = await pair('a'), work = await pair('c');
  expect(personal.id, isNot(work.id));
  expect(work.id, c['account']['id']);
  expect((await phone.accounts()).accounts, hasLength(2));
  expect(
    groupRows((await phone.directory(personal))['devices'])
        .where((p) => p['kind'] == 'desktop'),
    hasLength(2),
  );
  final renamed = await phone.call(
    'renameAccount',
    personal.input({'previousName': personal.name, 'name': '云端画地图的狐狸'}),
  );
  expect(renamed['id'], personal.id);
  expect(renamed['name'], '云端画地图的狐狸');
  final desktop = groupMap(await host.command('a', 'directory'));
  expect(desktop['account'], renamed);
  expect(desktop['device']['name'], a['device']['name']);
  await host.command('b', 'renameAccount', {
    'previousName': renamed['name'],
    'name': personal.name,
  });
  expect((await phone.directory(personal))['account'], a['account']);
  expect((await phone.directory(work))['account'], c['account']);
  final first = await phone.call('preferences', personal.input());
  expect(first['revision'], 0);
  final draft = {'revision': 0, 'theme': 'dark', 'chatFontSize': 18};
  final synced = await phone.call(
    'savePreferences',
    personal.input({'preferences': draft}),
  );
  expect(synced['revision'], 1);
  expect(await host.command('a', 'preferences'), synced);
  expect(await host.command('b', 'preferences'), synced);
  expect((await phone.call('preferences', work.input()))['revision'], 0);
  final fromDesktop = await host.command('b', 'savePreferences', {
    'preferences': {'revision': 1, 'theme': 'light', 'chatFontSize': 17},
  });
  await expectLater(
    phone.call('savePreferences', personal.input({'preferences': draft})),
    throwsA(anything),
  );
  expect(await phone.call('preferences', personal.input()), fromDesktop);
  expect(fromDesktop['revision'], 2);
  expect(fromDesktop['chatFontSize'], 17);
  // Both directions go through real app-server and mobile native code.
  // The UI sees only a recovery code and per-entry metadata. The local
  // provider store is checked separately, with nonfunctional mock keys.
  Future<GroupJson> mobileVault(String action, [GroupJson fields = const {}]) =>
      phone.call('vault', personal.input({'action': action, ...fields}));
  Future<GroupJson> desktopVault(
    String client,
    String action, [
    GroupJson fields = const {},
  ]) async => groupMap(
    await host.command(client, 'vault', {'action': action, ...fields}, 1),
  );
  final code = (await desktopVault('a', 'generate'))['code'] as String;
  expect(code, matches(RegExp(r'^WBPQ1-[A-Za-z0-9_-]{86}$')));
  final source = groupRows((await desktopVault('a', 'sources'))['sources'])
      .single;
  expect(source.containsKey('apiKey'), false);
  final backup = await desktopVault('a', 'put', {
    'sourceId': source['id'],
    'expectedUrl': source['baseUrl'],
    'revision': 0,
    'recovery': code,
  });
  expect(backup['revision'], 1);
  expect(backup.toString(), isNot(contains('fixture-only')));
  final credentials = {'revision': 1, 'recovery': code};
  final loaded = await mobileVault('unlock', credentials);
  expect(loaded['entries'], backup['entries']);
  final entry = groupRows(loaded['entries']).single;
  final choose = {
    ...credentials,
    'entryId': entry['id'],
    'expectedUrl': entry['baseUrl'],
  };
  await expectLater(
    mobileVault('import', {
      ...choose,
      'expectedUrl': 'https://wrong.example.test',
    }),
    throwsA(anything),
  );
  final receipt = await mobileVault('import', choose);
  expect(receipt['saved'], true);
  expect(receipt.containsKey('transfer'), false);
  expect(receipt.toString(), isNot(contains('fixture-only')));
  await mobileVault('import', choose);
  final local = groupRows((await harness.listProviders())['providers']).single;
  expect(local['apiKey'] == 'fixture-only-desktop-a', true);
  expect(local['apiProtocol'], 'openai-responses');
  expect(groupRows(local['models']).single['id'], 'desktop-demo');
  expect(
    (await phone.call('vault', work.input({'action': 'status'})))['enabled'],
    false,
  );
  expect(
    (await phone.call('vault', work.input({'action': 'sources'})))['sources'],
    isEmpty,
  );
  await harness.saveProvider(
    ProviderEntry(
      id: 'mobile-only',
      name: 'Phone demo',
      baseUrl: 'https://phone.example.test/v1',
      apiKey: 'fixture-only-mobile',
      apiProtocol: 'anthropic',
      activeModel: 'mobile-demo',
    ),
  );
  final localSources = await mobileVault('sources');
  expect(localSources.toString(), isNot(contains('fixture-only')));
  expect(groupRows(localSources['sources']), hasLength(2));
  final selected = {
    ...credentials,
    'sourceId': 'mobile-only',
    'expectedUrl': 'https://phone.example.test/v1',
  };
  await expectLater(
    mobileVault('put', {
      ...selected,
      'source': {'apiKey': 'injected'},
    }),
    throwsA(anything),
  );
  final updated = await mobileVault('put', selected);
  expect(updated['revision'], 2);
  await expectLater(mobileVault('put', selected), throwsA(anything));
  final phoneEntry = groupRows(updated['entries']).last;
  final imported = await desktopVault('b', 'import', {
    'revision': 2,
    'recovery': code,
    'entryId': phoneEntry['id'],
    'expectedUrl': phoneEntry['baseUrl'],
  });
  expect(imported, {'saved': true});
  expect(await host.command('b', 'vaultCheck'), {
    'imported': true,
    'activePreserved': true,
  });
  final next = (await mobileVault('generate'))['code'];
  final rotated = await mobileVault('rotate', {
    'revision': 2,
    'recovery': code,
    'newRecovery': next,
  });
  expect(rotated['revision'], 3);
  await expectLater(
    desktopVault('a', 'unlock', {'revision': 3, 'recovery': code}),
    throwsA(anything),
  );
  final opened = await desktopVault('a', 'unlock', {
    'revision': 3,
    'recovery': next,
  });
  expect(opened['entries'], updated['entries']);
  expect(changes.toString(), isNot(contains('fixture-only')));
  expect(changes.toString(), isNot(contains(code)));

  Future<ConnectTarget> grant(
    String id,
    ConnectAccount user, {
    String? project,
  }) async {
    await host.online(id, user.deviceId);
    final result = await host.command(id, 'grant', {
      'peerId': user.deviceId,
      'safetyCode': user.safetyCode,
      'project': ?project,
      'control': true,
      'shareTeam': true,
      'shareRooms': true,
      if (id == 'a' || id == 'b') 'shareChats': true,
    }, project == null ? 2 : 1);
    expect(result['control'], project == null);
    expect(result['shareRooms'], isFalse);
    final rows = groupRows((await phone.directory(user))['devices']);
    final device = rows.singleWhere(
      (e) => e['id'] == host.bindings[id]!['device']['id'],
    );
    return ConnectTarget(user, device);
  }

  final mac = await grant('a', personal),
      pc = await grant('b', personal),
      linux = await grant('c', work);
  expect(mac.name, pc.name);
  expect(mac.label, isNot(pc.label));
  Future<GroupJson> task(ConnectTarget target) async {
    final list = await phone.task(target, {'op': 'list'});
    expect(
      groupRows(list['tasks']).where((t) => t['kind'] == 'project'),
      hasLength(2),
    );
    return groupRows(list['tasks']).singleWhere((t) => t['kind'] == 'bot');
  }

  await task(mac);
  await task(pc);
  await task(linux);
  // Both desktops have the same display name, but a chat handle and a
  // provider choice are valid only on the computer that issued them.
  Future<GroupJson> chat(ConnectTarget target, GroupJson query) =>
      phone.task(target, {'op': 'phoneChat', 'query': query});
  await expectLater(chat(linux, {'op': 'catalog'}), throwsA(anything));
  for (final id in ['a', 'b']) {
    expect(await host.command(id, 'seedChats'), isTrue);
  }
  expect((await phone.task(mac, {'op': 'list'}))['shareChats'], isTrue);
  final firstPage = await chat(mac, {'op': 'catalog'});
  expect(firstPage['total'], 48);
  expect(firstPage['next'], 30);
  expect(firstPage.toString(), isNot(contains('hidden-')));
  final rest = await chat(mac, {'op': 'catalog', 'offset': firstPage['next']});
  expect(rest['next'], isNull);
  expect(groupRows(rest['chats']), hasLength(18));
  final archived = groupRows(rest['chats'])
      .singleWhere((row) => row['title'] == '电脑上的已有对话');
  final readArchive = {'op': 'messages', 'threadId': archived['threadId']};
  final messages = await chat(mac, readArchive);
  expect(messages.toString(), contains('这条回复来自电脑保存的历史记录。'));
  expect(messages.toString(), isNot(contains('hidden-')));
  expect(
    (await chat(mac, {
      ...readArchive,
      'known': messages['stamp'],
    }))['unchanged'],
    isTrue,
  );
  final older = await chat(mac, {
    ...readArchive,
    'before': messages['before'],
    'known': messages['stamp'],
  });
  expect(older.toString(), contains('帮我列一份检查清单'));
  await chat(pc, {'op': 'catalog', 'offset': 30});
  await expectLater(chat(pc, readArchive), throwsA(anything));
  final projectsOnMac = groupRows(
    (await chat(mac, {'op': 'choices', 'kind': 'projects'}))['choices'],
  );
  final folder = projectsOnMac.singleWhere((row) => row['title'] == '验收清单');
  final app = projectsOnMac.singleWhere(
    (row) => row['title'] == 'Shared project',
  );
  final filteredChats = await chat(mac, {
    'op': 'catalog',
    'search': '电脑历史',
    'project': app['key'],
  });
  expect(groupRows(filteredChats['chats']).single['title'], '电脑历史第 1 条');
  final models = groupRows(
    (await chat(mac, {'op': 'choices', 'kind': 'models'}))['choices'],
  );
  final fast = models.singleWhere((row) => row['title'] == 'fixture-fast');
  expect(fast['provider'], 'Local text provider');
  expect(models.toString(), isNot(contains('fixture-secret')));
  const ask = '手机发起的对话';
  final prompt = {
    'op': 'prompt',
    'ticket': firstPage['createTicket'],
    'project': folder['key'],
    'model': fast['key'],
    'text': ask,
  };
  final created = await chat(mac, prompt);
  expect(created['ok'], true);
  // Simulate losing the original response. Fetching a new ticket must not
  // prevent recovery of the original chat or allow reuse of the spent ticket.
  final chatReceipt = {'op': 'receipt', 'ticket': prompt['ticket']};
  final refreshed = await chat(mac, {'op': 'catalog'});
  expect(refreshed['createTicket'], isNot(prompt['ticket']));
  final accepted = await chat(mac, chatReceipt);
  expect(accepted['status'], 'accepted');
  expect((await chat(pc, chatReceipt))['status'], 'unknown');
  final id = accepted['chat']['threadId'];
  expect(id, created['chat']['threadId']);
  expect(accepted.toString(), isNot(contains(ask)));
  final pageQuery = {'op': 'messages', 'threadId': id};
  await expectLater(chat(mac, prompt), throwsA(anything));
  expect(await chat(mac, chatReceipt), accepted);
  Future<GroupJson> completed([GroupJson? query]) async {
    for (var i = 0; i < 45; i++) {
      final page = await chat(mac, query ?? pageQuery);
      if (page['status'] != 'running') {
        expect(page['status'], 'completed', reason: page.toString());
        return page;
      }
      await Future<void>.delayed(const Duration(milliseconds: 350));
    }
    throw StateError('No desktop result');
  }

  final result = await completed();
  expect(result.toString(), contains('3 / 3 passed'));
  expect(result['model'], 'fixture-fast');
  expect(result['projectName'], '验收清单');
  expect(
    (await chat(mac, {
      'op': 'prompt',
      'ticket': result['ticket'],
      'text': '上一个问题的结果呢？',
      'threadId': id,
    }))['ok'],
    isTrue,
  );
  expect((await completed()).toString(), contains('保留在同一段对话里'));
  final followUp = await chat(mac, {
    'op': 'receipt',
    'ticket': result['ticket'],
  });
  expect(followUp['status'], 'accepted');
  expect(followUp['chat']['threadId'], id);
  final saved = await host.command('a', 'inspectWebChats');
  expect(saved['violations'], isEmpty);
  expect(saved['selectedModels'], ['fixture-fast', 'fixture-fast']);
  final savedRow = groupRows(saved['deviceRows']).single;
  expect(savedRow['turns'], 4);
  expect(savedRow['workspaceRootName'], '验收清单');
  expect((await host.command('b', 'inspectWebChats'))['deviceRows'], isEmpty);
  expect((await chat(pc, {'op': 'catalog', 'search': ask}))['total'], 0);
  expect((await chat(mac, {'op': 'catalog', 'search': ask}))['total'], 1);
  if (exerciseWorkspace != null) {
    await exerciseWorkspace(phone, mac, pc);
    final b = await host.command('b', 'inspectWebChats');
    expect(b['violations'], isEmpty);
    final reply = groupRows(b['deviceRows']).single;
    expect(reply['workspaceRootName'], '验收清单');
    expect(reply['selectedModel'], 'fixture-fast');
    expect(reply['turns'], 2);
  }
  // A conversation actually bound to a managed project also works with
  // the native agent. It receives exactly the two project read tools.
  final appQuery = {
    'op': 'messages',
    'threadId': groupRows(filteredChats['chats']).single['threadId'],
  };
  final fromProject = await chat(mac, appQuery);
  expect(fromProject['projectName'], 'Shared project');
  final followed = await chat(mac, {
    'op': 'prompt',
    'threadId': appQuery['threadId'],
    'ticket': fromProject['ticket'],
    'model': fast['key'],
    'text': '只读检查当前应用项目，列出文件',
  });
  expect(followed['ok'], true);
  expect(followed['chat']['threadId'], appQuery['threadId']);
  expect((await completed(appQuery)).toString(), contains('3 / 3 passed'));
  final appRun = await host.command('a', 'inspectWebChats');
  expect(appRun['violations'], isEmpty);
  expect(
    appRun['projectTools'],
    everyElement(unorderedEquals(['list_project_files', 'read_project_file'])),
  );
  expect(appRun['projectRead'], true);
  // Bring up the existing command list after the directory reads.
  final macRow = await task(mac);
  final pcRow = await task(pc);
  final linuxRow = await task(linux);
  final taskRequest = {
    'op': 'command',
    'ticket': macRow['ticket'],
    'action': 'pause',
  };
  await expectLater(phone.task(pc, taskRequest), throwsA(anything));
  for (final target in [mac, pc, linux]) {
    final row = target == mac
        ? macRow
        : target == pc
        ? pcRow
        : linuxRow;
    final op = {...taskRequest, 'ticket': row['ticket']};
    expect((await phone.task(target, op))['ok'], true);
    expect((await phone.task(target, op))['ok'], true);
    expect(
      (await phone.task(target, {
        'op': 'receipt',
        'ticket': row['ticket'],
      }))['status'],
      'accepted',
    );
    expect((await task(target))['status'], 'paused');
  }
  for (final id in ['a', 'b', 'c']) {
    expect(await host.command(id, 'executions'), 1);
  }
  final share = await host.code('d', 'host', {'audience': work.id});
  await phone.call('claim', work.input({'code': share['code']}));
  await host.approve('d', share);
  final projects = groupRows(await host.command('d', 'projects'));
  final scope = projects.singleWhere(
    (p) => p['title'] == 'Shared project',
  )['project'];
  final shared = await grant('d', work, project: scope);
  expect(shared.owner, d['account']['id']);
  expect(shared.owner, isNot(work.id));
  final restricted = await phone.task(shared, {'op': 'list'});
  expect(restricted['control'], false);
  expect(groupRows(restricted['tasks']).single['title'], 'Shared project');
  expect(restricted.toString(), isNot(contains('Private project')));
  await expectLater(phone.task(shared, taskRequest), throwsA(anything));

  final config = groupMap(
    (await phone.call('models', work.input()))['profile'],
  );
  expect(config['revision'], 0);
  await phone.call(
    'saveProfile',
    work.input({
      'profile': {
        'mode': 'local',
        'modelId': null,
        'revision': 0,
        'dailyTokens': 800,
        'perRunTokens': 100,
        'allowedHostIds': [linux.id],
      },
    }),
  );
  expect((await host.command('c', 'models'))['profile']['revision'], 1);
  expect((await host.command('a', 'models'))['profile']['revision'], 0);
  await expectLater(
    phone.call(
      'saveProfile',
      work.input({
        'profile': {'revision': 1, 'apiKey': 'forbidden'},
      }),
    ),
    throwsA(anything),
  );

  final group = groupMap(
    await host.command('a', 'groups', {
      'action': 'create',
      'args': [
        {'name': 'Test group'},
      ],
    }),
  );
  final link = await host.code('a', 'group', {
    'groupId': group['id'],
    'audience': work.id,
  });
  final request = await phone.call(
    'claim',
    work.input({
      'code': parseGroupInvite('$officialGroupPrefix${link['code']}'),
      'purpose': 'group',
    }),
  );
  expect(request['pending'], isTrue);
  final delivered = await host.approve('a', request);
  expect(delivered['accountMembership'], isTrue);
  final restored = await phone.directory(work);
  expect(restored.toString(), isNot(contains('accessToken')));
  expect(
    groupRows(restored['officialGroups'])
        .singleWhere((m) => m['groupId'] == group['id'])['role'],
    'member',
  );
  final inbox = groupMap(await phone.group(work.spaceId, 'state', []));
  expect(inbox.toString(), isNot(contains('inviteToken')));
  expect(groupRows(inbox['inbox']), isEmpty);
  expect(groupRows(inbox['groups']).single['id'], group['id']);
  await phone.group(work.spaceId, 'sendMessage', [
    group['id'],
    '@all From Flutter',
  ]);
  final copy = await host.command('a', 'groups', {
    'action': 'getGroup',
    'args': [group['id']],
  });
  expect(copy['group']['messages'].toString(), contains('From Flutter'));
  Future<GroupJson> summary() async => groupRows(
    await host.command('a', 'groups', {
      'action': 'sidebar',
      'args': [group['id']],
    }),
  ).single;
  final row = await summary();
  expect(row['unreadCount'], 1);
  expect(row['mentioned'], true);
  expect(row['notificationMention']['text'], '@all From Flutter');
  expect(row.containsKey('messages'), false);
  expect(row.containsKey('accessToken'), false);
  await host.command('a', 'groups', {
    'action': 'setViewedGroup',
    'args': [group['id']],
  });
  await host.command('a', 'groups', {
    'action': 'markMessagesRead',
    'args': [
      group['id'],
      [row['notificationMention']['messageId']],
    ],
  });
  final read = await summary();
  expect(read['unreadCount'], 0);
  expect(read['mentioned'], false);
  expect(read['notificationMention'], isNull);
  // Use the same signed-in phone's other account to issue one multi-use
  // invitation. A desktop and the phone then join using that same payload.
  final mobileRoom = groupMap(
    await phone.group(personal.spaceId, 'create', [
      {'name': 'From mobile'},
    ]),
  );
  final invite = await phone.call(
    'link',
    personal.input({
      'purpose': 'group',
      'groupId': mobileRoom['id'],
      'maxUses': 2,
      'approvalRequired': false,
      'seconds': 3600,
    }),
  );
  final sharedUrl = '$officialGroupPrefix${invite['code']}';
  final payload = {'purpose': 'group', 'code': parseGroupInvite(sharedUrl)};
  final desktopJoin = groupMap(await host.command('d', 'claim', payload));
  expect(desktopJoin['groupId'], mobileRoom['id']);
  expect(desktopJoin['pending'], isFalse);
  final mobileJoin = await phone.call('claim', work.input(payload));
  expect(mobileJoin['groupId'], mobileRoom['id']);
  expect(mobileJoin['pending'], isFalse);
  final table = groupMap(await host.command('b', 'directory'));
  expect(
    groupRows(table['groupInvites'])
        .singleWhere((i) => i['id'] == invite['id'])['used'],
    2,
  );
  expect(table.toString(), isNot(contains(invite['code'])));
  expect(groupMap((await phone.directory(work))['groupQuota'])['used'], 0);
  await host.command('b', 'revokeGroupLink', {
    'groupId': mobileRoom['id'],
    'linkId': invite['id'],
  });
  await expectLater(
    phone.call('claim', work.input(payload)),
    throwsA(anything),
  );
  await host.command('a', 'removeMember', {
    'groupId': mobileRoom['id'],
    'accountId': work.id,
  }, 1);
  expect(
    groupRows((await phone.directory(work))['officialGroups'])
        .single['groupId'],
    group['id'],
  );
  expect((await task(linux))['status'], 'paused');
  expect(
    changes.any((e) => e['spaceId'] == work.spaceId && e['directory'] == true),
    true,
  );
  expect(
    changes.any((e) => e['spaceId'] == work.spaceId && e['directory'] != true),
    true,
  );
  // An external shared computer must not remember the phone permanently.
  await expectLater(
    host.command('d', 'trustPhone', {
      'peerId': work.deviceId,
      'safetyCode': work.safetyCode,
    }, 1),
    throwsStateError,
  );
  await host.command('d', 'unshare', {'peerId': work.deviceId});
  await expectLater(phone.task(shared, {'op': 'list'}), throwsA(anything));

  // One native choice persists, while control sessions and task tickets do
  // not. Project and rights come from the real Electron confirmation.
  final sharedProject = groupRows(await host.command('a', 'projects'))
      .singleWhere((p) => p['title'] == 'Shared project');
  final approved = await host.command('a', 'trustPhone', {
    'peerId': personal.deviceId,
    'safetyCode': personal.safetyCode,
    'project': sharedProject['project'],
    'shareChats': true,
    'control': true,
  }, 1);
  Future<GroupJson> computer() async =>
      groupRows((await phone.directory(personal))['devices'])
          .singleWhere((row) => row['id'] == mac.id);
  final idle = await computer();
  expect(idle['grant'], isNull);
  expect(idle['trust'], approved);
  expect(ConnectTarget.trusted(personal, idle), isTrue);
  expect(ConnectTarget.trusted(work, idle), isFalse);
  await expectLater(phone.task(mac, {'op': 'list'}), throwsA(anything));
  final firstSession = await phone.openTrustedSession(personal, idle);
  expect(firstSession.isTrusted, isTrue);
  expect(firstSession.control, isFalse);
  expect(firstSession.project, sharedProject['project']);
  final only = await phone.task(firstSession, {'op': 'listWithTeam'});
  expect(groupRows(only['tasks']).single['title'], 'Shared project');
  expect(only.toString(), isNot(contains('Private project')));
  expect(only['shareChats'], true);
  final scoped = await chat(firstSession, {'op': 'catalog'});
  expect(scoped['createTicket'], isNull);
  expect(groupRows(scoped['chats']).single['title'], '电脑历史第 1 条');
  await expectLater(
    chat(firstSession, {'op': 'choices', 'kind': 'models'}),
    throwsA(anything),
  );
  await expectLater(chat(firstSession, pageQuery), throwsA(anything));
  expect(firstSession.matches(await computer()), isTrue);
  await phone.task(firstSession, {'op': 'disconnect'});
  expect((await computer())['trust'], approved);
  final nextSession = await phone.openTrustedSession(personal, idle);
  expect(nextSession.version, isNot(firstSession.version));
  await expectLater(
    phone.task(firstSession, {'op': 'list'}),
    throwsA(anything),
  );
  await phone.task(nextSession, {'op': 'list'});
  expect((await chat(nextSession, {'op': 'catalog'}))['total'], 1);
  await expectLater(
    chat(nextSession, {
      'op': 'messages',
      'threadId': groupRows(scoped['chats']).single['threadId'],
    }),
    throwsA(anything),
  );
  // Lose the response after a real send, then rebuild the desktop process
  // and the mobile controller with only the two independent stores left.
  await host.command('a', 'trustPhone', {
    'peerId': personal.deviceId,
    'safetyCode': personal.safetyCode,
    'shareChats': true,
  }, 2);
  final writable = await phone.openTrustedSession(personal, await computer());
  expect((await phone.task(writable, {'op': 'list'}))['shareChats'], true);
  final ledger = File('${sandbox.path}/test-receipts.json');
  late ComputerChats sender;
  late GroupJson sent, original;
  final dropReply = ConnectClient((input) async {
    final response = await phone.transport(input);
    final query = groupMap(groupMap(input['request'])['query']);
    if (query['op'] == 'prompt') {
      original = query;
      sent = groupMap(response);
      sender.dispose();
      throw StateError('Simulated lost acknowledgement');
    }
    return response;
  }, phone.events);
  sender = ComputerChats(
    dropReply,
    writable,
    ComputerDrafts()..detail = true,
    receipts: RemoteReceipts.file(ledger),
    control: true,
    visible: () => true,
    onExpire: () => fail('expired'),
  );
  const once = '重启后只应出现一次的消息';
  await sender.refresh();
  sender.input.text = once;
  await sender.submit();
  expect(sent['ok'], true);
  expect(await ledger.readAsString(), isNot(contains(once)));
  final oldThread = sent['chat']['threadId'];
  String? turnStatus;
  for (var i = 0; i < 45; i++) {
    final page = await chat(writable, {
      'op': 'messages',
      'threadId': oldThread,
    });
    turnStatus = page['status'] as String?;
    if (turnStatus != 'running') break;
    await Future<void>.delayed(const Duration(milliseconds: 250));
  }
  expect(turnStatus, 'completed');
  final bot = await task(writable);
  expect(bot['status'], 'paused');
  final resume = {'op': 'command', 'action': 'resume', 'ticket': bot['ticket']};
  expect((await phone.task(writable, resume))['ok'], true);
  expect(await host.command('a', 'restartDesktop'), true);
  await host.online('a', personal.deviceId);
  final restoredTarget = ConnectTarget(personal, await computer());
  expect(restoredTarget.version, writable.version);
  // A receipt alone cannot grant access. The controller has to reactivate
  // the same verified consent with a directory read before querying again.
  await expectLater(
    chat(restoredTarget, {'op': 'receipt', 'ticket': original['ticket']}),
    throwsA(anything),
  );
  final reopened = ComputerChats(
    phone,
    restoredTarget,
    ComputerDrafts(),
    receipts: RemoteReceipts.file(ledger),
    control: true,
    visible: () => true,
    onExpire: () => fail('expired'),
  );
  try {
    await reopened.refresh();
    expect(reopened.error, isNull);
    expect(reopened.id, oldThread);
    expect(reopened.messages.where((m) => m['text'] == once), hasLength(1));
    expect(
      await RemoteReceipts.file(ledger).read(restoredTarget, 'chat'),
      isEmpty,
    );
    await expectLater(chat(restoredTarget, original), throwsA(anything));
    expect(
      (await chat(restoredTarget, {'op': 'catalog', 'search': once}))['total'],
      1,
    );
    expect((await host.command('a', 'inspectWebChats'))['calls'], isEmpty);
    expect(
      (await phone.task(restoredTarget, {
        'op': 'receipt',
        'ticket': resume['ticket'],
      }))['status'],
      'accepted',
    );
    expect((await phone.task(restoredTarget, resume))['ok'], true);
    expect(await host.command('a', 'executions'), 0);
  } finally {
    reopened.dispose();
  }
  await phone.call('unshare', personal.input({'peerId': mac.id}));
  expect((await computer())['trust'], isNull);
  await expectLater(phone.task(nextSession, {'op': 'list'}), throwsA(anything));
  await expectLater(
    phone.openTrustedSession(personal, idle),
    throwsA(anything),
  );
  expect((await task(pc))['status'], 'paused');
  await phone.call('logout', personal.input());
  await expectLater(phone.task(mac, {'op': 'list'}), throwsA(anything));
  expect((await phone.accounts()).accounts.single.id, work.id);
  expect((await task(linux))['status'], 'paused');
}
