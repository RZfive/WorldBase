import 'dart:async';

import 'package:flutter/cupertino.dart';
import 'package:flutter/material.dart' show MaterialApp;
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:worldbase_mobile/core/harness_client.dart';
import 'package:worldbase_mobile/core/ios_ui.dart';
import 'package:worldbase_mobile/features/settings/agent_memory_access.dart';
import 'package:worldbase_mobile/features/settings/memory_entry.dart';
import 'package:worldbase_mobile/features/settings/memory_workspace.dart';

const _original = '以后请帮我用中文回复。';
final _preference = WorkspaceMemoryEntry.fromMap({
  'id': 'pref',
  'memoryType': 'user_trait',
  'scopeType': 'user',
  'scopeId': 'local-user',
  'title': '默认用中文',
  'summary': '默认用中文',
  'details': _original,
  'sourceText': _original,
  'sourceConversationId': 'conversation',
  'sourceSessionId': 'session',
  'sourceMessageIds': ['msg-1', 'msg-2'],
  'tags': ['语言'],
  'importance': .85,
  'confidence': .95,
  'pinned': true,
  'origin': 'automatic',
  'status': 'active',
  'evidenceCount': 3,
  'createdAt': '2026-01-01T00:00:00Z',
  'updatedAt': '2026-11-01T00:00:00Z',
  'lastConfirmedAt': '2026-11-01T00:00:00Z',
  'lastUsedAt': '2026-12-01T00:00:00Z',
});
const _step = WorkspaceMemoryEntry(
  id: 'step',
  scopeType: 'agent',
  scopeId: 'reviewer',
  memoryType: 'step',
  title: '发布检查',
  summary: '先跑测试，再打包',
  origin: 'automatic',
);

class _Client implements HarnessClient {
  final rows = [_preference, _step];
  final queries = <String?>[];
  final limits = <int>[];
  final saved = <WorkspaceMemoryEntry>[];
  final pins = <(String, bool)>[];
  final removed = <String>[];
  final pending = Completer<List<WorkspaceMemoryEntry>>();
  bool rejectPin = false;
  String? rejectSave;
  bool offline = false;
  int compactions = 0;
  Map<String, dynamic> index = {'state': 'disabled'};

  @override
  Future<List<WorkspaceMemoryEntry>> listWorkspaceMemories({
    String? query,
    List<String> memoryTypes = const [],
    int limit = 200,
  }) async {
    queries.add(query);
    limits.add(limit);
    if (offline) throw Exception('test private diagnostic');
    if (query == '迟到') return pending.future;
    return rows
        .where((row) => query == null || row.title.contains(query))
        .take(limit)
        .toList();
  }

  @override
  Future<Map<String, dynamic>> memoryIndexStatus() async => index;
  @override
  Future<Map<String, dynamic>> memoryCompactionStatus() async =>
      compactions == 0
      ? {}
      : {
          'id': 'task',
          'status': 'completed',
          'result': {'scanned': 2, 'updated': 1},
        };

  @override
  Future<String> startMemoryCompaction({
    String? providerId,
    String? model,
  }) async {
    compactions++;
    return 'task';
  }

  @override
  Future<WorkspaceMemoryEntry> saveWorkspaceMemory(
    WorkspaceMemoryEntry entry,
  ) async {
    saved.add(entry);
    if (rejectSave != null) throw Exception(rejectSave);
    rows.removeWhere((row) => row.id == entry.id);
    rows.insert(0, entry);
    return entry;
  }

  @override
  Future<bool> pinWorkspaceMemory(String id, bool pinned) async {
    pins.add((id, pinned));
    if (rejectPin) return false;
    final i = rows.indexWhere((row) => row.id == id);
    rows[i] = WorkspaceMemoryEntry.fromMap({
      ...rows[i].toJson(),
      'pinned': pinned,
    });
    return true;
  }

  @override
  Future<bool> deleteWorkspaceMemory(String id) async {
    removed.add(id);
    rows.removeWhere((row) => row.id == id);
    return true;
  }

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

void main() {
  final search = find.byType(CupertinoSearchTextField);
  final fields = find.descendant(
    of: find.byType(MemoryEditor),
    matching: find.byType(CupertinoTextField),
  );

  Future<void> show(
    WidgetTester tester,
    _Client client, {
    double scale = 1,
    bool dark = false,
    Size size = const Size(375, 812),
    Widget? child,
  }) async {
    await tester.binding.setSurfaceSize(size);
    addTearDown(() => tester.binding.setSurfaceSize(null));
    await tester.pumpWidget(
      ProviderScope(
        child: MaterialApp(
          theme: dark ? buildDawnDarkTheme() : buildIosTheme(),
          builder: (context, child) => MediaQuery(
            data: MediaQuery.of(context)
                .copyWith(textScaler: TextScaler.linear(scale)),
            child: child!,
          ),
          home: IosScreen(
            navBar: const IosNavBar(title: 'Agent 工作区'),
            child: child ?? MemoryWorkspace(client: client),
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();
  }

  Future<void> tap(WidgetTester tester, String label) async {
    await tester.pump();
    final target = find.text(label).hitTestable();
    await tester.tap(target);
    await tester.pumpAndSettle();
  }

  testWidgets(
    'filters loaded memories and never shows stale search replies after clearing',
    (tester) async {
      final client = _Client();
      await show(tester, client, size: const Size(320, 568));
      expect(find.text('全部 2'), findsOneWidget);
      await tap(tester, '已置顶');
      expect(find.text('发布检查'), findsNothing);
      await tap(tester, '助手');
      expect(find.text('默认用中文'), findsNothing);
      expect(find.text('发布检查'), findsOneWidget);
      await tap(tester, '全部 2');
      await tester.enterText(search, '迟');
      await tester.pump(const Duration(milliseconds: 90));
      await tester.enterText(search, '迟到');
      await tester.pump(const Duration(milliseconds: 300));
      expect(client.queries, [null, '迟到']);
      await tester.enterText(search, '发布');
      await tester.pump(const Duration(milliseconds: 300));
      await tester.pumpAndSettle();
      expect(find.text('发布检查'), findsOneWidget);
      expect(find.text('默认用中文'), findsNothing);
      await tester.enterText(search, '');
      await tester.pumpAndSettle();
      client.pending.complete([]);
      await tester.pumpAndSettle();
      expect(client.queries.last, isNull);
      expect(find.text('全部 2'), findsOneWidget);
      expect(find.text('默认用中文'), findsOneWidget);
    },
  );

  testWidgets(
    'sources are opt-in and disappear on app switch, corrections unbind stale evidence',
    (tester) async {
      final client = _Client();
      await show(tester, client);
      await tap(tester, '默认用中文');
      expect(find.textContaining('自动记录 · 已记录 3 次'), findsOneWidget);
      expect(find.textContaining('上次提供给模型'), findsOneWidget);
      expect(find.text(_original), findsNothing);
      await tap(tester, '查看原文');
      expect(find.text(_original), findsOneWidget);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
      await tester.pump();
      expect(find.text(_original), findsNothing);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
      await tap(tester, '编辑');
      await tester.enterText(fields.last, '语言, 格式，语言');
      await tap(tester, '保存');
      final tagged = client.saved.single;
      expect(tagged.sourceText, _original);
      expect(tagged.details, _original);
      expect(tagged.tags, ['语言', '格式']);
      await tap(tester, '默认用中文');
      await tap(tester, '编辑');
      await tester.enterText(fields.first, '默认用英文');
      await tap(tester, '保存');
      final corrected = client.saved.last.toJson();
      expect(corrected['summary'], '默认用英文');
      expect(corrected['title'], '默认用英文');
      expect(corrected['sourceText'], isNull);
      expect(corrected['details'], isNull);
      for (final key in [
        'id',
        'memoryType',
        'scopeId',
        'scopeType',
        'sourceConversationId',
        'sourceSessionId',
        'sourceMessageIds',
        'lastUsedAt',
        'createdAt',
        'updatedAt',
        'pinned',
        'importance',
        'confidence',
      ]) {
        expect(corrected[key], _preference.toJson()[key], reason: key);
      }
      expect(find.text('默认用英文'), findsOneWidget);
    },
  );

  testWidgets(
    'blank title is generated from the new preference, errors do not leak RPC diagnostics',
    (tester) async {
      final client = _Client()..rows.clear();
      await show(
        tester,
        client,
        size: const Size(320, 568),
        dark: true,
        scale: 1.25,
      );
      await tap(tester, '添加第一条记忆');
      await tap(tester, '偏好与背景');
      await tap(tester, '创建');
      expect(find.text('请填写要记住的内容。'), findsOneWidget);
      await tester.enterText(fields.first, '先说明结论');
      client.rejectSave = 'memory exceeds 16 KiB: private diagnostic';
      await tap(tester, '创建');
      expect(find.textContaining('16 KiB'), findsOneWidget);
      expect(find.textContaining('private diagnostic'), findsNothing);
      client.rejectSave = null;
      await tap(tester, '创建');
      expect(client.saved.last.title, '先说明结论');
      expect(client.saved.last.memoryType, 'user_trait');
      expect(client.saved.last.scopeId, 'local-user');
      expect(client.saved.last.toJson().containsKey('updatedAt'), isFalse);
      expect(find.text('先说明结论'), findsOneWidget);
    },
  );

  testWidgets(
    'large type and the keyboard keep save reachable on a short screen',
    (tester) async {
      final client = _Client();
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.resetDevicePixelRatio);
      addTearDown(tester.view.resetViewInsets);
      await show(tester, client, size: const Size(320, 568), scale: 1.6);
      await tester.tap(find.byIcon(CupertinoIcons.plus_circle_fill));
      await tester.pumpAndSettle();
      await tester.enterText(fields.first, '先给结论');
      tester.view.viewInsets = const FakeViewPadding(bottom: 264);
      await tester.pumpAndSettle();
      expect(tester.getBottomLeft(find.text('创建')).dy, lessThan(304));
      expect(tester.takeException(), isNull);
      await tester.binding.setSurfaceSize(const Size(960, 684));
      await tester.pumpAndSettle();
      expect(find.text('先给结论'), findsOneWidget);
      await tap(tester, '创建');
      expect(client.saved.single.summary, '先给结论');
    },
  );

  testWidgets(
    'explains semantic search privacy and supports a status refresh without exposing the raw error',
    (tester) async {
      final client = _Client()
        ..index = {
          'state': 'indexing',
          'embeddingEnabled': true,
          'modelId': 'embedding-fixture',
          'documents': {'total': 4, 'indexed': 2},
        };
      await show(tester, client);
      await tap(tester, '本机保存 · 正在建立语义索引 2/4');
      expect(find.textContaining('embedding-fixture'), findsOneWidget);
      expect(find.textContaining('向量模型会收到索引内容和普通查询'), findsOneWidget);
      expect(find.textContaining('关闭聊天脱敏，向量请求也会遮蔽'), findsOneWidget);
      expect(find.textContaining('只在本机精确查找'), findsOneWidget);
      client.index = {'state': 'failed', 'lastError': 'private diagnostic'};
      await tap(tester, '刷新状态');
      expect(find.textContaining('语义检索异常'), findsOneWidget);
      expect(find.textContaining('private diagnostic'), findsNothing);
    },
  );

  testWidgets('stale edits can refresh without issuing a second save', (
    tester,
  ) async {
    final client = _Client()..rejectSave = 'memory changed while editing';
    await show(tester, client);
    await tap(tester, '默认用中文');
    await tap(tester, '编辑');
    await tester.enterText(fields.first, '修改前版本');
    client.rows.removeAt(0);
    await tap(tester, '保存');
    await tap(tester, '放弃本次修改并刷新');
    expect(client.saved, hasLength(1));
    expect(find.text('默认用中文'), findsNothing);
  });

  testWidgets(
    'new entries can be restricted to one assistant and drafts survive a cancelled dismissal',
    (tester) async {
      final client = _Client();
      await show(
        tester,
        client,
        child: MemoryWorkspace(
          client: client,
          scopeNames: const {
            ('agent', 'reviewer'): '评审助手',
            ('group', 'room'): '讨论群',
          },
        ),
      );
      expect(find.textContaining('助手 · 评审助手 · 操作步骤'), findsOneWidget);
      await tester.tap(find.byIcon(CupertinoIcons.plus_circle_fill));
      await tester.pumpAndSettle();
      await tap(tester, '个人记忆');
      expect(find.text('仅 讨论群'), findsNothing);
      await tap(tester, '仅 评审助手');
      await tester.enterText(fields.first, '评审报告格式');
      await tester.pumpAndSettle();
      await tester.tap(find.byIcon(CupertinoIcons.xmark));
      await tester.pumpAndSettle();
      await tap(tester, '继续编辑');
      expect(find.text('评审报告格式'), findsOneWidget);
      await tap(tester, '创建');
      expect(client.saved.single.scopeId, 'reviewer');
      expect(client.saved.single.scopeType, 'agent');
      expect(client.saved.single.memoryType, 'knowledge');
    },
  );

  testWidgets('unresolved placeholders remain visible and repairable', (
    tester,
  ) async {
    final client = _Client();
    final broken = WorkspaceMemoryEntry.fromMap({
      'id': 'needs-repair',
      'scopeId': 'local-user',
      'title': '旧收件人',
      'summary': '联系 [REDACTED_email]',
      'needsRepair': true,
    });
    expect(broken.toJson().containsKey('needsRepair'), isFalse);
    client.rows.add(broken);
    await show(tester, client);
    await tap(tester, '暂不使用');
    expect(find.textContaining('待修复'), findsOneWidget);
    await tap(tester, '旧收件人');
    expect(find.textContaining('已暂停召回'), findsOneWidget);
    await tap(tester, '编辑');
    expect(find.text('编辑记忆'), findsOneWidget);
  });

  testWidgets(
    'inactive status never implies an item is still eligible, and deleted rows are hidden',
    (tester) async {
      final client = _Client();
      client.rows.addAll(const [
        WorkspaceMemoryEntry(
          id: 'v1',
          title: '已替换内容',
          summary: '替换',
          status: 'superseded',
        ),
        WorkspaceMemoryEntry(
          id: 'v2',
          title: '过期内容',
          summary: '过期',
          expiresAt: '2001-01-01T12:00:00Z',
        ),
        WorkspaceMemoryEntry(
          id: 'v3',
          title: '已删除内容',
          summary: '删除',
          status: 'deleted',
        ),
      ]);
      await show(tester, client);
      expect(find.text('全部 4'), findsOneWidget);
      await tap(tester, '暂不使用');
      expect(find.textContaining('已被替代'), findsOneWidget);
      expect(find.textContaining('已过期'), findsOneWidget);
      expect(find.text('已删除内容'), findsNothing);
      expect(find.text('默认用中文'), findsNothing);
    },
  );

  testWidgets(
    'pin failures are visible, deletion requires explicit confirmation',
    (tester) async {
      final client = _Client()..rejectPin = true;
      await show(tester, client);
      await tester.tap(find.byIcon(CupertinoIcons.pin_fill));
      await tester.pumpAndSettle();
      expect(find.text('未能确认更改'), findsOneWidget);
      await tap(tester, '刷新');
      client.rejectPin = false;
      await tester.tap(find.byIcon(CupertinoIcons.pin_fill));
      await tester.pumpAndSettle();
      expect(client.pins, [('pref', false), ('pref', false)]);
      expect(find.byIcon(CupertinoIcons.pin_fill), findsNothing);
      await tap(tester, '发布检查');
      await tap(tester, '删除记忆');
      await tap(tester, '取消');
      expect(client.removed, isEmpty);
      await tap(tester, '删除记忆');
      await tap(tester, '确认删除');
      expect(client.removed, ['step']);
      expect(find.text('发布检查'), findsNothing);
    },
  );

  testWidgets(
    'AI processing is separate from loading and confirms the unfiltered scope',
    (tester) async {
      final client = _Client()
        ..index = {'state': 'failed', 'lastError': 'private diagnostic'};
      await show(tester, client);
      expect(find.textContaining('语义检索异常'), findsOneWidget);
      expect(find.textContaining('private diagnostic'), findsNothing);
      await tap(tester, '个人');
      await tap(tester, 'AI 整理');
      expect(find.textContaining('个人记忆和置顶内容不会发送'), findsOneWidget);
      expect(find.textContaining('不受当前筛选影响'), findsOneWidget);
      await tap(tester, '取消');
      expect(client.compactions, 0);
      await tap(tester, 'AI 整理');
      await tap(tester, '开始整理');
      expect(client.compactions, 1);
      expect(find.textContaining('扫描 2 条'), findsOneWidget);
      await tap(tester, '好');
      expect(find.text('发布检查'), findsNothing);
    },
  );

  testWidgets(
    'recovers from offline state and exposes filtered pages beyond 200',
    (tester) async {
      final client = _Client()..offline = true;
      client.rows.insertAll(
        0,
        List.generate(
          200,
          (i) =>
              WorkspaceMemoryEntry(id: 'm$i', title: '条目 $i', summary: '个人知识'),
        ),
      );
      await show(tester, client);
      client.offline = false;
      await tap(tester, '无法读取记忆，点按重试');
      expect(find.text('全部 200+'), findsOneWidget);
      expect(find.byType(MemoryTile).evaluate().length, lessThan(25));
      await tap(tester, '助手');
      await tap(tester, '继续载入');
      expect(find.text('发布检查'), findsOneWidget);
      expect(client.limits.last, 401);
    },
  );

  testWidgets(
    'agent memory access is scoped and draft edits leave other policies intact',
    (tester) async {
      final agent = AgentDefinition(
        id: 'a',
        name: '测试',
        memoryScopes: const ['user', 'agent', 'project', 'group'],
        memoryWritePolicy: const {'allowSteps': false, 'allowKnowledge': false},
      );
      final draft = AgentMemoryAccessDraft(agent);
      await show(
        tester,
        _Client(),
        child: ListView(children: [AgentMemoryAccess(draft: draft)]),
      );
      await tap(tester, '本机对话记忆');
      final switches = find.byType(CupertinoSwitch);
      await tester.tap(switches.at(1));
      await tester.pumpAndSettle();
      await tester.tap(switches.first);
      await tester.pumpAndSettle();
      expect(find.text('自动记录个人偏好'), findsNothing);
      await tester.tap(switches.at(1));
      await tester.pumpAndSettle();
      expect(find.text('不使用长期记忆'), findsOneWidget);
      expect(draft.scopes, {'project', 'group'});
      expect(draft.policy, {
        'allowSteps': false,
        'allowKnowledge': false,
        'allowUserTraits': false,
      });
      expect(agent.memoryScopes, ['user', 'agent', 'project', 'group']);
      expect(agent.memoryWritePolicy.containsKey('allowUserTraits'), isFalse);
    },
  );
}
