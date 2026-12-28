import 'dart:async';

import 'package:flutter/cupertino.dart';
import 'package:flutter/material.dart' show MaterialApp;
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:worldbase_mobile/core/computer_chats.dart';
import 'package:worldbase_mobile/core/connect.dart';
import 'package:worldbase_mobile/core/ios_ui.dart';
import 'package:worldbase_mobile/features/chat/desktop_collaboration.dart';
import 'package:worldbase_mobile/features/connect/dashboard.dart';

final _expiry = DateTime.now().millisecondsSinceEpoch ~/ 1000 + 3600;
GroupJson _account(String id) => {
  'spaceId': 'space-$id',
  'account': {'id': 'account-$id', 'name': '工作室 $id'},
  'device': {'id': 'phone-$id', 'name': '手机', 'safetyCode': 'ABCD 1234 7890'},
};

GroupJson _desktop(String id, {bool readOnly = false}) => {
  'id': 'desktop-$id',
  'name': '电脑 $id',
  'kind': 'desktop',
  'accountId': 'account-$id',
  'online': true,
  'safetyCode': 'ABCD 4321 6789',
  'grant': {
    'version': 'grant-$id',
    'phone': 'phone-$id',
    'host': 'desktop-$id',
    'control': !readOnly,
    'expiresAt': _expiry,
  },
};

class _Cloud {
  final events = StreamController<GroupJson>.broadcast();
  final writes = <GroupJson>[], calls = <GroupJson>[];
  bool readOnly = false, revoked = false, denied = false, generating = false;
  Completer<GroupJson>? delayedRead;
  Completer<void>? restoring;
  int readCount = 0;
  final readStarted = Completer<void>();
  GroupJson row(String id, String thread, String title) => {
    'threadId': thread,
    'title': title,
    'status': 'completed',
    'updatedAt': DateTime.now().millisecondsSinceEpoch,
    'projectName': '项目 $id',
  };
  late final client = ConnectClient(send, events.stream);
  ConnectTarget target(String id) => ConnectTarget(
    ConnectAccount(_account(id)),
    _desktop(id, readOnly: readOnly),
  );

  Future<dynamic> send(GroupJson message) async {
    calls.add(message);
    final id = message['spaceId'] == 'space-A' ? 'A' : 'B';
    final computer = _desktop(id, readOnly: readOnly);
    switch (message['op']) {
      case 'accounts':
        if (restoring != null) await restoring!.future;
        return {
          'origin': 'https://connect.worldbase.world',
          'accounts': [_account('A'), _account('B')],
        };
      case 'directory':
        return {
          ..._account(id),
          'connected': true,
          'devices': [if (!revoked) computer],
          'grants': [if (!revoked) computer['grant']],
        };
      case 'releaseTask':
        return {'ok': true};
      case 'task':
        // Timer-driven reads can arrive inside the test binding's pump.
        expectSync(message['peerId'], 'desktop-$id');
        expectSync(message['version'], 'grant-$id');
        final request = groupMap(message['request']);
        if (denied) throw Exception('授权已失效，请重新授权。');
        if (request['op'] == 'list') {
          return {
            'remainingSeconds': 3300,
            'shareChats': true,
            'control': !readOnly,
            'tasks': [],
          };
        }
        expectSync(request['op'], 'phoneChat');
        final q = groupMap(request['query']);
        switch (q['op']) {
          case 'catalog':
            final second = q['offset'] != null;
            final filtered = q['project'] != null || q['search'] != null;
            return {
              'createTicket': readOnly ? null : 'create-$id',
              'total': filtered ? 1 : 2,
              'chats': [
                if (!second && !filtered)
                  row(id, 'same-thread', '周报草稿 $id')
                else
                  row(id, 'older', '往期对话 $id'),
              ],
              'next': second || filtered ? null : 1,
              'defaultModel': '对话模型',
              'defaultProvider': '供应商甲',
            };
          case 'choices':
            if (q['kind'] == 'projects') {
              return {
                'choices': [
                  {'key': 'project-$id', 'title': '项目 $id'},
                ],
              };
            }
            final first = q['offset'] == 0;
            return {
              'choices': [
                if (first)
                  {'key': 'default-$id', 'title': '对话模型', 'provider': '供应商甲'}
                else
                  {'key': 'fast-$id', 'title': '快速模型', 'provider': '供应商乙'},
              ],
              'next': first ? 1 : null,
            };
          case 'messages':
            readCount++;
            if (!readStarted.isCompleted) readStarted.complete();
            if (delayedRead != null) return delayedRead!.future;
            final earlier = q.containsKey('before');
            if (earlier) expectSync(q['known'], 'stamp-$id');
            return {
              'title': '周报草稿 $id',
              'stamp': 'stamp-$id',
              'ticket': readOnly ? null : 'continue-$id',
              'model': '对话模型',
              'provider': '供应商甲',
              'projectName': '项目 $id',
              'status': generating ? 'running' : 'completed',
              'before': earlier ? null : {'index': 1, 'offset': 0},
              'messages': [
                if (earlier)
                  {'role': 'user', 'index': 0, 'offset': 0, 'text': '早期记录 $id'}
                else
                  {
                    'role': 'assistant',
                    'index': 1,
                    'offset': 0,
                    'text': generating ? '正在整理 $id' : '电脑结果 $id',
                  },
              ],
            };
          case 'prompt':
          case 'interrupt':
            writes.add({'target': id, ...q});
            return {'ok': true, 'chat': row(id, 'same-thread', '周报草稿 $id')};
        }
    }
    throw StateError('unexpected $message');
  }

  Future<void> open(
    WidgetTester tester, {
    Size size = const Size(393, 852),
  }) async {
    await tester.binding.setSurfaceSize(size);
    addTearDown(() => tester.binding.setSurfaceSize(null));
    addTearDown(events.close);
    await tester.pumpWidget(
      ProviderScope(
        overrides: [connectClientProvider.overrideWithValue(client)],
        child: MaterialApp(
          theme: buildIosTheme(),
          home: const ConnectDashboard(),
        ),
      ),
    );
    await tester.pumpAndSettle();
    await _tap(tester, find.text('电脑 A · ktop-A'));
  }
}

Finder _key(String name) => find.byKey(ValueKey('computer-$name'));
Future<void> _tap(WidgetTester t, Finder target) async {
  await t.ensureVisible(target);
  await t.tap(target);
  await t.pumpAndSettle();
}

Future<void> _finish(WidgetTester tester) async {
  await tester.pumpWidget(const SizedBox.shrink());
  await tester.pumpAndSettle();
}

void main() {
  test('split text joins only contiguous UTF-16 offsets of the same turn', () {
    final older = [
      {'role': 'assistant', 'index': 4, 'offset': 0, 'text': 'A🙂'},
    ];
    final tail = {'role': 'assistant', 'index': 4, 'offset': 3, 'text': '例子'};
    expect(prependComputerMessages(older, [tail]).single['text'], 'A🙂例子');
    expect(
      () => prependComputerMessages(older, [
        {...tail, 'offset': 4},
      ]),
      throwsStateError,
    );
    expect(
      () => prependComputerMessages(older, [
        {...tail, 'role': 'user'},
      ]),
      throwsStateError,
    );
  });

  testWidgets(
    'browse, search and read older turns, then continue the exact desktop chat',
    (tester) async {
      final f = _Cloud();
      await f.open(tester, size: const Size(320, 568));
      expect(find.text('电脑对话'), findsOneWidget);
      await _tap(tester, _key('more'));
      expect(find.text('往期对话 A'), findsOneWidget);
      await tester.enterText(_key('search'), '往期');
      await tester.pump(const Duration(milliseconds: 320));
      await tester.pumpAndSettle();
      expect(find.text('周报草稿 A'), findsNothing);
      await _tap(tester, find.text('往期对话 A'));
      await _tap(tester, _key('older'));
      expect(find.textContaining('早期记录 A', findRichText: true), findsWidgets);
      expect(find.textContaining('电脑结果 A', findRichText: true), findsWidgets);
      await tester.enterText(_key('input'), '这周再检查一次');
      await tester.pump();
      await _tap(tester, _key('send'));
      expect(f.writes.single, {
        'target': 'A',
        'op': 'prompt',
        'ticket': 'continue-A',
        'text': '这周再检查一次',
        'threadId': 'older',
      });
      await _finish(tester);
    },
  );

  testWidgets(
    'filter by project, then choose a provider and model for a new desktop chat',
    (tester) async {
      final f = _Cloud();
      await f.open(tester);
      await _tap(tester, _key('filter'));
      await _tap(tester, find.text('项目 A').last);
      expect(find.text('往期对话 A'), findsOneWidget);
      await _tap(tester, _key('new'));
      expect(find.text('项目 A'), findsOneWidget);
      await _tap(tester, _key('project'));
      await _tap(tester, find.text('不指定项目'));
      await _tap(tester, _key('project'));
      await _tap(tester, find.text('项目 A').last);
      await _tap(tester, _key('model'));
      await _tap(tester, find.text('供应商乙').first);
      await _tap(tester, find.text('快速模型'));
      expect(find.textContaining('快速模型 · 供应商乙'), findsOneWidget);
      await tester.enterText(_key('input'), '帮我检查这个项目');
      await tester.pump();
      await _tap(tester, _key('send'));
      expect(f.writes.single, {
        'target': 'A',
        'op': 'prompt',
        'ticket': 'create-A',
        'text': '帮我检查这个项目',
        'project': 'project-A',
        'model': 'fast-A',
      });
      expect(find.textContaining('电脑结果 A', findRichText: true), findsWidgets);
      await _finish(tester);
    },
  );

  testWidgets(
    'switch from the composer and preserve drafts but never send one to another account',
    (tester) async {
      final f = _Cloud();
      await f.open(tester);
      await _tap(tester, find.text('周报草稿 A'));
      await tester.enterText(_key('input'), '仅属于 A 的草稿');
      await _tap(tester, _key('switch'));
      await _tap(tester, find.text('电脑 B · ktop-B').last);
      expect(find.text('周报草稿 A'), findsNothing);
      await _tap(tester, find.text('周报草稿 B'));
      expect(find.textContaining('仅属于 A'), findsNothing);
      await tester.enterText(_key('input'), '发给 B');
      await tester.pump();
      await _tap(tester, _key('send'));
      expect(f.writes.single['target'], 'B');
      expect(f.writes.single['text'], '发给 B');
      await _tap(tester, _key('switch'));
      await _tap(tester, find.text('电脑 A · ktop-A').last);
      expect(find.text('仅属于 A 的草稿'), findsOneWidget);
      expect(find.textContaining('电脑结果 B', findRichText: true), findsNothing);
      expect(find.textContaining('电脑结果 A', findRichText: true), findsWidgets);
      expect(
        f.calls.where((m) => m['op'] == 'releaseTask').map((m) => m['peerId']),
        containsAllInOrder(['desktop-A', 'desktop-B']),
      );
      await _finish(tester);
    },
  );

  testWidgets(
    'read-only grant hides write controls and removes the transcript on revoke',
    (tester) async {
      final f = _Cloud()..readOnly = true;
      await f.open(tester);
      expect(_key('new'), findsNothing);
      await _tap(tester, find.text('周报草稿 A'));
      expect(find.textContaining('电脑结果 A', findRichText: true), findsWidgets);
      expect(_key('input'), findsNothing);
      expect(_key('model'), findsNothing);
      f.revoked = true;
      f.events.add({'spaceId': 'space-A', 'directory': true});
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 350));
      await tester.pumpAndSettle();
      expect(find.textContaining('电脑结果 A', findRichText: true), findsNothing);
      expect(f.writes, isEmpty);
      await _finish(tester);
    },
  );

  testWidgets(
    'a visible conversation checks for handoff, backs off and stops while hidden',
    (tester) async {
      final f = _Cloud();
      var visible = true;
      final chat = ComputerChats(
        f.client,
        f.target('A'),
        ComputerDrafts(),
        control: true,
        visible: () => visible,
        onExpire: () => fail('Unexpected expiry'),
      );
      chat.open(f.row('A', 'same-thread', '周报草稿 A'));
      await tester.pump(Duration.zero);
      expect(chat.error, isNull);
      expect(f.readCount, 1);
      for (final seconds in [5, 8, 14, 22, 25, 25]) {
        final before = f.readCount;
        await tester.pump(Duration(seconds: seconds - 1));
        expect(f.readCount, before);
        await tester.pump(const Duration(seconds: 1));
        expect(f.readCount, before + 1);
      }
      final before = f.readCount;
      visible = false;
      await tester.pump(const Duration(seconds: 40));
      expect(f.readCount, before);
      visible = true;
      final resumed = chat.refresh();
      await tester.pump();
      await resumed;
      await tester.pump(const Duration(seconds: 5));
      expect(f.readCount, before + 2);
      chat.dispose();
      await f.events.close();
    },
  );

  testWidgets(
    'active reply polls, background suspends and resume reads the answer',
    (tester) async {
      final f = _Cloud()..generating = true;
      await f.open(tester);
      await tester.tap(find.text('周报草稿 A'));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 100));
      expect(_key('stop'), findsOneWidget);
      await tester.pump(const Duration(seconds: 3));
      expect(f.readCount, greaterThan(1));
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.paused);
      await tester.pump();
      final held = f.readCount;
      await tester.pump(const Duration(seconds: 35));
      expect(f.readCount, held);
      expect(_key('input'), findsNothing);
      f.generating = false;
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
      await tester.pumpAndSettle();
      expect(find.textContaining('电脑结果 A', findRichText: true), findsWidgets);
      await _finish(tester);
    },
  );

  test('a streamed reply preserves earlier history only across matching UTF-16 ranges', () {
    final old = [
      {'index': 0, 'offset': 0, 'role': 'user', 'text': '问'},
      {'index': 1, 'offset': 0, 'role': 'assistant', 'text': '🌍结果'},
    ];
    final latest = {
      'index': 1,
      'offset': 2,
      'role': 'assistant',
      'text': '结果如下',
    };
    final joined = retainComputerHistory(old, [latest])!;
    expect(joined.first['text'], '问');
    expect(joined.last['text'], '🌍结果如下');
    expect(joined.last['offset'], 0);
    expect(
      retainComputerHistory(old, [
        {...latest, 'text': '不同'},
      ]),
      isNull,
    );
    expect(
      retainComputerHistory(old, [
        {...latest, 'offset': 4},
      ]),
      isNull,
    );
    expect(
      retainComputerHistory(old, [
        {...latest, 'role': 'user'},
      ]),
      isNull,
    );
  });

  testWidgets(
    'choose project or model with the keyboard up on a compact display',
    (tester) async {
      final f = _Cloud();
      await f.open(tester, size: const Size(320, 568));
      await _tap(tester, _key('new'));
      await tester.binding.setSurfaceSize(const Size(320, 219));
      await tester.pumpAndSettle();
      expect(_key('project'), findsOneWidget);
      expect(_key('model'), findsOneWidget);
      expect(_key('send'), findsOneWidget);
      expect(tester.takeException(), isNull);
      await _finish(tester);
    },
  );

  testWidgets(
    'a revoked grant closes the model sheet and removes the composer',
    (tester) async {
      final f = _Cloud();
      await f.open(tester);
      await _tap(tester, find.text('周报草稿 A'));
      f.denied = true;
      await _tap(tester, _key('model'));
      expect(_key('input'), findsNothing);
      expect(find.textContaining('电脑结果 A', findRichText: true), findsNothing);
      expect(find.textContaining('电脑授权已失效'), findsWidgets);
      expect(tester.takeException(), isNull);
      expect(f.writes, isEmpty);
      await _finish(tester);
    },
  );

  testWidgets(
    'switch computers through the tasks panel without returning to the previous one',
    (tester) async {
      final f = _Cloud();
      await f.open(tester);
      await _tap(tester, _key('tasks'));
      await _tap(tester, find.text('切换电脑'));
      await _tap(tester, find.text('电脑 B · ktop-B').last);
      expect(find.text('周报草稿 A'), findsNothing);
      expect(find.text('周报草稿 B'), findsOneWidget);
      expect(f.writes, isEmpty);
      await _finish(tester);
    },
  );

  for (final loading in [true, false]) {
    testWidgets(
      loading
          ? 'new while restoring accounts opens the computer picker, never a project URL'
          : 'new with one filtered desktop opens the remote composer without a picker',
      (tester) async {
        final f = _Cloud();
        if (loading) f.restoring = Completer<void>();
        addTearDown(f.events.close);
        final collaboration = GlobalKey<DesktopCollaborationState>();
        await tester.pumpWidget(
          ProviderScope(
            overrides: [connectClientProvider.overrideWithValue(f.client)],
            child: MaterialApp(
              theme: buildIosTheme(),
              home: DesktopCollaboration(
                key: collaboration,
                visible: true,
                onCanPop: (_) {},
                onTakeLocal: (_) {},
              ),
            ),
          ),
        );
        expect(find.text('连接项目'), findsNothing);
        if (!loading) {
          await tester.pumpAndSettle();
          await _tap(
            tester,
            find.byKey(
              const ValueKey<(String, String?)>(('account-filter', 'space-A')),
            ),
          );
          expect(find.text('电脑 B · ktop-B'), findsNothing);
        }
        collaboration.currentState!.newConversation();
        await tester.pump();
        if (loading) f.restoring!.complete();
        await tester.pumpAndSettle();
        expect(find.text('连接项目'), findsNothing);
        if (loading) {
          await _tap(tester, find.text('电脑 B · ktop-B').last);
        }
        expect(_key('input'), findsOneWidget);
        expect(_key('project'), findsOneWidget);
        expect(_key('model'), findsOneWidget);
        final selected = loading ? 'space-B' : 'space-A';
        expect(
          f.calls
              .where((e) => e['op'] == 'task')
              .map((e) => e['spaceId'])
              .toSet(),
          {selected},
        );
        expect(f.writes, isEmpty);
        await _finish(tester);
      },
    );
  }

  test('an old page cannot replace a newly selected thread', () async {
    final f = _Cloud();
    final c = ComputerChats(
      f.client,
      f.target('A'),
      ComputerDrafts(),
      control: true,
      visible: () => true,
      onExpire: () => fail('unexpected expiration'),
    );
    await c.refresh();
    final first = Completer<GroupJson>();
    final finished = Completer<void>();
    c.addListener(() {
      if (c.id == 'next' &&
          !c.reading &&
          c.messages.isNotEmpty &&
          !finished.isCompleted) {
        finished.complete();
      }
    });
    f.delayedRead = first;
    c.open(c.rows.single);
    await f.readStarted.future.timeout(const Duration(seconds: 2));
    f.delayedRead = null;
    c.open(f.row('A', 'next', '新对话'));
    first.complete({
      'messages': [
        {'role': 'assistant', 'text': '过期结果'},
      ],
    });
    await finished.future.timeout(const Duration(seconds: 2));
    expect(f.readCount, 2);
    expect(c.error, isNull);
    expect(c.id, 'next');
    expect(c.messages.single['text'], '电脑结果 A');
    expect(f.writes, isEmpty);
    c.dispose();
    await f.events.close();
  });
}
