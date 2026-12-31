import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:crypto/crypto.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:worldbase_mobile/core/computer_chats.dart';
import 'package:worldbase_mobile/core/connect.dart';
import 'package:worldbase_mobile/core/remote_receipts.dart';

final _expires = DateTime.now().millisecondsSinceEpoch ~/ 1000 + 600;

ConnectTarget _target({
  String account = 'owner',
  String host = 'desktop-a',
  String grant = 'grant-a',
  String? scope,
  int? expiry,
  bool trusted = false,
}) {
  final access = {
    'host': host,
    'phone': 'phone-a',
    'project': ?scope,
    'control': true,
    'shareTeam': false,
    'shareRooms': false,
  };
  return ConnectTarget(
    ConnectAccount({
      'spaceId': 'space-a',
      'account': {'id': account, 'name': 'Private account name'},
      'device': {
        'id': 'phone-a',
        'name': 'Phone',
        'safetyCode': 'AAAA BBBB CCCC',
      },
    }),
    {
      'id': host,
      'accountId': account,
      'kind': 'desktop',
      'name': 'Desktop',
      'online': true,
      'safetyCode': 'DDDD EEEE FFFF',
      if (trusted) 'trust': {...access, 'version': 'trusted-a'},
      'grant': {
        ...access,
        if (trusted) 'trustVersion': 'trusted-a',
        'version': grant,
        'expiresAt': expiry ?? _expires,
      },
    },
  );
}

ComputerChats _controller(
  RemoteReceipts receipts,
  ConnectTransport send, {
  ConnectTarget? target,
  bool startNew = false,
}) => ComputerChats(
  ConnectClient(send, const Stream.empty()),
  target ?? _target(),
  ComputerDrafts()..detail = startNew,
  receipts: receipts,
  control: true,
  visible: () => true,
  onExpire: () => fail('unexpected grant expiry'),
);

GroupJson _query(GroupJson m) {
  final request = groupMap(m['request']);
  return request['op'] == 'phoneChat' ? groupMap(request['query']) : request;
}

const _first = RemoteReceipt(kind: 'chat', ticket: 'first', action: 'prompt');
const _command = RemoteReceipt(kind: 'task', ticket: 'command');

void main() {
  late Directory directory;
  late File file;
  setUp(() async {
    directory = await Directory.systemTemp.createTemp('wb-receipt-');
    file = File('${directory.path}/ledger.json');
  });
  tearDown(() async => directory.delete(recursive: true));

  test('write is durable before dispatch, cold restart uses the original ticket without a draft', () async {
    final dispatched = Completer<void>();
    final delayed = Completer<GroupJson>();
    final first = _controller(RemoteReceipts.file(file), (m) async {
      final query = _query(m);
      if (query['op'] == 'catalog') {
        return {'createTicket': 'first', 'chats': []};
      }
      expect(query['op'], 'prompt');
      dispatched.complete();
      return delayed.future;
    }, startNew: true);
    await first.refresh();
    first.input.text = 'Private prompt text';
    first.drafts.models[''] = {'key': 'Private model', 'title': 'Model title'};
    first.drafts.project = {'key': 'Private local project'};
    final send = first.submit();
    await dispatched.future.timeout(const Duration(seconds: 5));
    final raw = await file.readAsString();
    for (final secret in [
      'Private',
      'Model title',
      'grant-a',
      'AAAA',
      'desktop-a',
      'space-a',
    ]) {
      expect(raw, isNot(contains(secret)));
    }
    expect(
      (await RemoteReceipts.file(file).read(_target(), 'chat')).single.ticket,
      'first',
    );
    first.dispose();
    delayed.complete({
      'ok': true,
      'chat': {'threadId': 'destination'},
    });
    await send;

    final queries = <GroupJson>[];
    var accepted = false;
    final restored = _controller(RemoteReceipts.file(file), (m) async {
      final query = _query(m);
      queries.add(query);
      if (query['op'] == 'receipt') {
        return {
          'status': accepted ? 'accepted' : 'unknown',
          if (accepted)
            'chat': {'threadId': 'destination', 'status': 'running'},
        };
      }
      return {'title': 'Recovered', 'status': 'running', 'messages': []};
    });
    addTearDown(restored.dispose);
    await restored.refresh();
    expect(restored.input.text, isEmpty);
    expect(restored.awaitingReceipt, true);
    expect(restored.canSend, false);
    await restored.submit();
    expect(queries, [
      {'op': 'receipt', 'ticket': 'first'},
    ]);
    accepted = true;
    await restored.refresh();
    expect(restored.id, 'destination');
    expect(queries.map((q) => q['op']), ['receipt', 'receipt', 'messages']);
    expect(queries.last['threadId'], 'destination');
    expect(await RemoteReceipts.file(file).read(_target(), 'chat'), isEmpty);
  });

  test('concurrent callers cannot claim the same slot, stale finishes do not delete a later write', () async {
    final target = _target();
    final stores = List.generate(8, (_) => RemoteReceipts.file(file));
    final claims = await Future.wait([
      for (final (i, store) in stores.indexed)
        store.begin(
          target,
          RemoteReceipt(kind: 'chat', ticket: 'new-$i', action: 'prompt'),
        ),
      stores.first.begin(target, _command),
      stores.last.begin(
        target,
        const RemoteReceipt(
          kind: 'chat',
          thread: 'older',
          action: 'stop',
          ticket: 'stop',
        ),
      ),
    ]);
    expect(claims.take(8).where((ok) => ok), hasLength(1));
    expect(claims.skip(8), everyElement(true));
    final store = RemoteReceipts.file(file);
    final rows = await store.read(target, 'chat');
    expect(rows, hasLength(2));
    final previous = rows.singleWhere((r) => r.thread.isEmpty).ticket;
    await store.finish(target, previous);
    expect(await store.begin(target, _first), true);
    await store.finish(target, previous);
    expect(
      (await store.read(target, 'chat')).map((r) => r.ticket),
      contains('first'),
    );
    expect((await store.read(target, 'task')).single.ticket, 'command');
  });

  test('account, device, grant, project and expiry are isolated; revoke is scoped and expires are pruned', () async {
    final store = RemoteReceipts.file(file);
    final target = _target();
    await store.begin(target, _first);
    await store.begin(target, _command);
    final other = _target(host: 'desktop-b');
    for (final different in [
      other,
      _target(account: 'another'),
      _target(grant: 'new'),
      _target(scope: 'scope'),
      _target(expiry: _expires - 1),
      _target(trusted: true),
    ]) {
      expect(await store.read(different, 'chat'), isEmpty);
      await store.finish(different, 'first');
    }
    expect((await store.read(target, 'chat')).single.ticket, 'first');
    expect(await store.begin(other, _first), true);
    await store.revoke(target);
    expect(await store.read(target, 'task'), isEmpty);
    expect(await store.read(target, 'chat'), isEmpty);
    expect((await store.read(other, 'chat')).single.ticket, 'first');
    final contents = jsonDecode(await file.readAsString());
    contents['rows'].first['expiresAt'] = 0;
    contents['checksum'] = sha256
        .convert(utf8.encode(jsonEncode(contents['rows'])))
        .toString();
    await file.writeAsString(jsonEncode(contents));
    expect(await store.read(other, 'chat'), isEmpty);
    expect(await file.readAsString(), isNot(contains('first')));
  });

  test('a failed claim or corrupt ledger cannot dispatch; restoring the file allows a manual retry', () async {
    final calls = <String>[];
    final chat = _controller(RemoteReceipts.file(file), (m) async {
      final op = _query(m)['op'] as String;
      calls.add(op);
      return {'createTicket': 'first', 'chats': []};
    }, startNew: true);
    addTearDown(chat.dispose);
    await chat.refresh();
    final blocked = await Directory('${file.path}.tmp').create();
    chat.input.text = 'retain';
    await chat.submit();
    expect(chat.input.text, 'retain');
    expect(chat.notice, contains('未发送'));
    expect(calls, everyElement('catalog'));
    await blocked.delete();
    await file.writeAsString('{"v":1,"rows":[]}');
    final cold = _controller(
      RemoteReceipts.file(file),
      (m) async => fail('unexpected transport'),
      startNew: true,
    );
    addTearDown(cold.dispose);
    await cold.refresh();
    expect(cold.canSend, false);
    expect(cold.error, contains('暂停发送'));
    expect(await file.readAsString(), '{"v":1,"rows":[]}');
  });

  test('failure to clear an accepted interrupt keeps sending locked until durable cleanup succeeds', () async {
    await RemoteReceipts.file(file).begin(
      _target(),
      const RemoteReceipt(
        kind: 'chat',
        thread: 'existing',
        action: 'steer',
        ticket: 'steer',
      ),
    );
    final blocked = await Directory('${file.path}.tmp').create();
    final calls = <String>[];
    final chat = _controller(RemoteReceipts.file(file), (m) async {
      final op = _query(m)['op'] as String;
      calls.add(op);
      return op == 'receipt'
          ? {'status': 'accepted'}
          : {'status': 'running', 'messages': [], 'ticket': 'next'};
    });
    addTearDown(chat.dispose);
    await chat.refresh();
    expect(chat.canSend, false);
    expect(chat.pendingTicket, 'steer');
    expect(chat.notice, contains('暂停发送'));
    await blocked.delete();
    await chat.refresh();
    expect(chat.pendingTicket, isNull);
    expect(chat.canSend, true);
    expect(calls, ['receipt', 'messages', 'receipt', 'messages']);
  });

  test('trusted host restart reactivates the grant once, then checks the same receipt again', () async {
    final target = _target(trusted: true);
    final store = RemoteReceipts.file(file);
    await store.begin(target, _first);
    final queries = <GroupJson>[];
    final chat = _controller(store, (m) async {
      final q = _query(m);
      queries.add(q);
      if (queries.length == 1) throw Exception('授权已失效。');
      if (q['op'] == 'list') return {'control': true, 'shareChats': true};
      return {'status': 'pending'};
    }, target: target);
    addTearDown(chat.dispose);
    await chat.refresh();
    expect(queries, [
      {'op': 'receipt', 'ticket': 'first'},
      {'op': 'list'},
      {'op': 'receipt', 'ticket': 'first'},
    ]);
    expect(chat.awaitingReceipt, true);
    expect((await store.read(target, 'chat')).single.ticket, 'first');
  });
}
