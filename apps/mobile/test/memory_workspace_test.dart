import 'dart:async';

import 'package:flutter/cupertino.dart';
import 'package:flutter/material.dart' show MaterialApp;
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:worldbase_mobile/core/harness_client.dart';
import 'package:worldbase_mobile/core/ios_ui.dart';
import 'package:worldbase_mobile/features/chat/chat_options.dart';
import 'package:worldbase_mobile/features/settings/agent_memory_access.dart';
import 'package:worldbase_mobile/features/settings/memory_controls.dart';
import 'package:worldbase_mobile/features/settings/memory_entry.dart';
import 'package:worldbase_mobile/features/settings/memory_reflections.dart';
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
  List<MemoryInsight> insights = const [];
  final modes = <String, String>{};
  @override
  Future<Map<String, dynamic>?> conversationMemoryReview(String id) async => {
    'useMemory': true,
    'updateMemory': true,
    if (id == 'one')
      'provided': {'user': 2, 'agent': 0, 'project': 1, 'inferred': 1},
    'recent': [
      if (id == 'one')
        {
          'summary': '发布前由负责人验收',
          'revision': 2,
          'category': 'workflow',
          'scopeType': 'agent',
        },
    ],
  };
  @override
  Future<String> conversationMemory(String id, {String? mode}) async {
    if (mode != null) modes[id] = mode;
    return modes[id] ?? 'normal';
  }

  final preferences = <String, dynamic>{
    'useMemory': true,
    'updateMemory': true,
    'learnWorkflows': true,
    'portableStyle': false,
    'searchMode': 'configured',
    'device': {
      'phase': 'missing',
      'totalBytes': 358749994,
      'repository': 'minishlab/blink-multilingual-64M',
    },
  };
  @override
  Future<Map<String, dynamic>> memoryPreferences([
    Map<String, dynamic> patch = const {},
  ]) async {
    if (patch.containsKey('dismissReflection')) {
      (preferences['reflections'] as List).removeWhere(
        (item) => item['id'] == patch['dismissReflection'],
      );
    }
    if (patch['clearReflections'] == true) preferences['reflections'] = [];
    preferences.addAll(patch);
    return Map.of(preferences);
  }

  @override
  Future<MemoryLibrary> memoryLibrary({String? query, int limit = 200}) async =>
      MemoryLibrary(
        await listWorkspaceMemories(query: query, limit: limit),
        insights: query == null ? insights : const [],
      );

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
  test('Memory status distinguishes learning only, paused and read only', () {
    String? status(bool read, bool write) => memoryMethodLabel({
      'useMemory': read,
      'updateMemory': write,
      'searchMode': 'lexical',
    });
    expect(status(false, false), '记忆已暂停');
    expect(status(false, true), '仅更新，不读取');
    expect(status(true, false), '只读，不自动更新');
    expect(status(true, true), '关键词检索');
  });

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

  test('a profile cannot link missing or differently scoped records', () {
    final data = {
      'category': 'communication',
      'basis': 'stated',
      'entryIds': ['pref'],
      'scopeType': 'user',
      'scopeId': 'local-user',
      'summary': '回复习惯',
    };
    expect(MemoryInsight.parse(data, {'pref': _preference}), isNotNull);
    expect(MemoryInsight.parse(data, {}), isNull);
    expect(
      MemoryInsight.parse({...data, 'scopeId': 'other'}, {'pref': _preference}),
      isNull,
    );
    expect(
      MemoryInsight.parse(
        {
          ...data,
          'entryIds': ['pref', 'missing'],
        },
        {'pref': _preference},
      ),
      isNull,
    );
  });

  testWidgets(
    'overview uses supporting facts and leaves original text privacy gated',
    (tester) async {
      final client = _Client();
      client.insights = [
        MemoryInsight('communication', 'stated', '优先使用中文', [_preference]),
      ];
      await show(tester, client, size: const Size(320, 620), dark: true);
      expect(find.text('当前记忆'), findsOneWidget);
      await tap(tester, '优先使用中文');
      expect(find.text(_original), findsNothing);
      await tap(tester, '详情');
      expect(find.text('查看原文'), findsOneWidget);
      expect(find.text(_original), findsNothing);
      await tap(tester, '查看原文');
      expect(find.text(_original), findsOneWidget);
    },
  );

  testWidgets('a single workflow shows one summary and its current revision', (
    tester,
  ) async {
    final client = _Client();
    const flow = WorkspaceMemoryEntry(
      id: 'flow',
      scopeType: 'project',
      scopeId: 'demo',
      memoryType: 'step',
      title: '发布流程',
      summary: '先检查，再验收',
      origin: 'automatic',
      tags: ['workflow-edit'],
      sourceText: '把打包改成验收',
      revision: 3,
      updatedAt: '2026-12-24T00:00:00Z',
    );
    client.rows.add(flow);
    client.insights = [
      const MemoryInsight('workflow', 'stated', '先检查，再验收', [flow]),
    ];
    await show(tester, client, size: const Size(320, 640), scale: 1.32);
    expect(find.text('已记录 1 次 · 1 条记录'), findsNothing);
    expect(find.textContaining('第 3 版'), findsOneWidget);
    await tap(tester, '先检查，再验收');
    expect(find.text('先检查，再验收'), findsOneWidget);
    expect(find.text('把打包改成验收'), findsNothing);
    await tap(tester, '详情');
    expect(find.text('查看最近一次修改的原话'), findsOneWidget);
    expect(find.text('把打包改成验收'), findsNothing);
  });

  testWidgets(
    'a grouped fact keeps distinct evidence and a single record count',
    (tester) async {
      const tea = WorkspaceMemoryEntry(
        id: 't',
        title: '红茶',
        summary: '用户喜欢红茶',
        origin: 'automatic',
      );
      const coffee = WorkspaceMemoryEntry(
        id: 'c',
        title: '咖啡',
        summary: '用户喜欢咖啡',
        origin: 'automatic',
      );
      final client = _Client();
      client.rows.addAll([tea, coffee]);
      client.insights = [
        const MemoryInsight('interests', 'stated', '用户喜欢红茶、咖啡', [tea, coffee]),
      ];
      await show(tester, client, dark: true);
      expect(find.text('归纳自 2 条记录'), findsOneWidget);
      await tap(tester, '用户喜欢红茶、咖啡');
      expect(find.text('用户喜欢咖啡'), findsOneWidget);
      expect(find.text('用户喜欢红茶'), findsOneWidget);
      expect(find.text('详情'), findsNWidgets(2));
    },
  );

  test('engineering feedback is labelled without copying task contents', () {
    for (final task in {
      'implement': '功能开发',
      'refactor': '重构',
      'optimize': '性能优化',
    }.entries) {
      final rows = MemoryReflection.read({
        'reflections': [
          {
            'id': 'a' * 64,
            'task': task.key,
            'axis': 'followUp',
            'choice': {'action': 'realUse'},
            'project': 'hidden-label',
            'corrections': 0,
            'owner': '',
            'component': '',
            'observations': 3,
            'support': 3,
            'ready': true,
          },
        ],
      }, {});
      expect(rows.single.context, contains(task.value));
      expect(rows.single.context, isNot(contains('hidden-label')));
      expect(rows.single.title, contains('真实工程'));
    }
  });

  testWidgets('different presentation habits by subject fit a narrow screen', (
    tester,
  ) async {
    final client = _Client();
    client.preferences['reflections'] = [
      {
        'id': 'e' * 64,
        'task': 'handoff',
        'component': '',
        'project': '',
        'owner': '',
        'axis': 'followUp',
        'choice': {'action': 'risk'},
        'support': 3,
        'observations': 3,
        'corrections': 0,
        'ready': true,
      },
      {
        'id': 'd' * 64,
        'task': 'review',
        'component': '',
        'audience': '技术团队',
        'project': 'folder-private',
        'owner': '',
        'axis': 'depth',
        'choice': {'action': 'concise'},
        'support': 4,
        'corrections': 0,
        'observations': 7,
        'ready': true,
        'alternative': {
          'choice': {'action': 'detailed'},
          'support': 3,
        },
      },
    ];
    await show(tester, client, size: const Size(320, 640), scale: 1.32);
    await tap(tester, '近期任务的经验推断');
    expect(find.textContaining('保留重点，减少铺垫 · 4 次'), findsOneWidget);
    expect(find.textContaining('具体说明理由和限制 · 3 次'), findsOneWidget);
    expect(find.textContaining('面向技术团队'), findsOneWidget);
    expect(find.textContaining('说明主要风险或局限'), findsOneWidget);
    expect(find.textContaining('从追问中归纳'), findsOneWidget);
    expect(find.textContaining('folder-private'), findsNothing);
    expect(tester.takeException(), isNull);
  });

  testWidgets(
    'inspect and withdraw scoped lessons without disturbing explicit cards',
    (tester) async {
      final client = _Client();
      final items = [
        for (final id in ['a', 'b'])
          {
            'id': id * 64,
            'task': id == 'a' ? 'repair' : 'compare',
            'axis': id == 'a' ? 'recovery' : 'tradeoff',
            'choice': {'action': id == 'a' ? 'reproduce' : 'uncertain'},
            'project': 'folder-secret',
            'owner': '',
            'component': id == 'a' ? 'Rust' : '交互请求',
            'ready': id == 'a',
            'observations': 2,
            'support': 2,
            'corrections': 0,
            'checkLabel': 'cargo test',
          },
      ];
      client.preferences['reflections'] = items;
      await show(
        tester,
        client,
        size: const Size(320, 640),
        scale: 1.32,
        dark: true,
      );
      expect(find.text('1 条可参考 · 1 条观察中'), findsOneWidget);
      await tap(tester, '近期任务的经验推断');
      expect(find.textContaining('先用 cargo test 复现'), findsOneWidget);
      expect(find.textContaining('交互请求'), findsOneWidget);
      expect(find.textContaining('同一用途至少 4 次'), findsOneWidget);
      expect(find.textContaining('folder-secret'), findsNothing);
      await tester.ensureVisible(find.text('移除').first);
      await tester.pumpAndSettle();
      await tester.tap(find.text('移除').first);
      await tester.pumpAndSettle();
      await tap(tester, '取消');
      expect(items.length, 2);
      await tester.tap(find.text('移除').first);
      await tester.pumpAndSettle();
      await tap(tester, '确认移除');
      expect(items.single['id'], 'b' * 64);
      expect(find.textContaining('先用 cargo test 复现'), findsNothing);
      await tester.ensureVisible(find.text('清空经验推断'));
      await tester.pumpAndSettle();
      await tap(tester, '清空经验推断');
      await tap(tester, '确认清空');
      expect(find.text('近期任务的经验推断'), findsNothing);
      expect(client.removed, isEmpty);
      expect(client.rows.length, 2);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets('sharing is opt in and can be revoked with learning paused', (
    tester,
  ) async {
    final client = _Client();
    await show(tester, client);
    await tester.tap(find.bySemanticsLabel('记忆与学习'));
    await tester.pumpAndSettle();
    final sharing = find.byKey(const ValueKey('memory-portableStyle'));
    expect(tester.widget<CupertinoSwitch>(sharing).value, isFalse);
    await tester.ensureVisible(sharing);
    await tester.pumpAndSettle();
    await tester.tap(sharing);
    await tester.pumpAndSettle();
    final update = find.byKey(const ValueKey('memory-updateMemory'));
    await tester.ensureVisible(update);
    await tester.pumpAndSettle();
    await tester.tap(update);
    await tester.pumpAndSettle();
    expect(client.preferences['updateMemory'], false);
    expect(client.preferences['portableStyle'], true);
    await tester.ensureVisible(sharing);
    await tester.pumpAndSettle();
    await tester.tap(sharing);
    await tester.pumpAndSettle();
    expect(client.preferences['portableStyle'], false);
    expect(tester.widget<CupertinoSwitch>(sharing).onChanged, isNull);
    expect(tester.takeException(), isNull);
  });

  testWidgets(
    'mobile switches keep learning separate from retrieval and do not install implicitly',
    (tester) async {
      final client = _Client();
      await show(tester, client, size: const Size(320, 620), scale: 1.32);
      await tester.tap(find.bySemanticsLabel('记忆与学习'));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const ValueKey('memory-updateMemory')));
      await tester.pumpAndSettle();
      expect(client.preferences['updateMemory'], false);
      expect(client.preferences['useMemory'], true);
      expect(
        tester
            .widget<CupertinoSwitch>(
              find.byKey(const ValueKey('memory-learnWorkflows')),
            )
            .onChanged,
        isNull,
      );
      await tester.ensureVisible(find.text('关键词'));
      await tester.pumpAndSettle();
      await tap(tester, '关键词');
      expect(client.preferences['searchMode'], 'lexical');
      await tester.ensureVisible(find.text('本机语义'));
      await tester.pumpAndSettle();
      await tap(tester, '本机语义');
      expect(find.text('下载并启用本机语义？'), findsOneWidget);
      await tap(tester, '取消');
      expect(client.preferences['searchMode'], 'lexical');
      expect(client.preferences.containsKey('deviceAction'), false);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'manage opens the library from a narrow chat and refreshes on return',
    (tester) async {
      final client = _Client();
      await show(
        tester,
        client,
        size: const Size(320, 568),
        child: ConversationMemorySetting(client: client, id: 'one'),
      );
      await tap(tester, '管理记忆');
      expect(find.byType(MemoryWorkspace), findsOneWidget);
      expect(find.text('全部 2'), findsOneWidget);
      // Another view may change this thread while the library is open.
      client.modes['one'] = 'readOnly';
      await tester.tap(
        find.byIcon(CupertinoIcons.chevron_left).hitTestable().first,
      );
      await tester.pumpAndSettle();
      expect(find.byType(MemoryWorkspace), findsNothing);
      expect(find.text('只读'), findsOneWidget);
      expect(find.textContaining('负责人验收'), findsNothing);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets('read-only is saved on the selected chat and never on another', (
    tester,
  ) async {
    final client = _Client();
    await show(
      tester,
      client,
      child: ConversationMemorySetting(client: client, id: 'one'),
    );
    expect(find.text('此助手最近更新 · 发布前由负责人验收'), findsOneWidget);
    expect(
      find.text('上次回答前提供的记忆 · 个人 2 条 · 项目 1 条 · 经验推断 1 条'),
      findsOneWidget,
    );
    await tap(tester, '此对话的记忆');
    await tap(tester, '只读');
    expect(find.textContaining('负责人验收'), findsNothing);
    expect(client.modes, {'one': 'readOnly'});
    expect(find.textContaining('上次回答前提供'), findsNothing);
    expect(find.text('只读'), findsOneWidget);
    await show(
      tester,
      client,
      child: ConversationMemorySetting(
        key: const ValueKey('another'),
        client: client,
        id: 'two',
      ),
    );
    expect(find.text('跟随全局设置'), findsOneWidget);
  });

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
    'an obsolete workflow can be inspected without recommending its prior checks',
    (tester) async {
      final client = _Client();
      client.rows.add(
        const WorkspaceMemoryEntry(
          id: 'paused',
          title: '旧的构建流程',
          summary: '阅读源码 → cargo build',
          origin: 'automatic',
          tags: ['workflow', 'observed'],
          memoryType: 'step',
          scopeType: 'project',
          status: 'pending_confirmation',
          evidenceCount: 3,
        ),
      );
      await show(tester, client);
      await tap(tester, '暂不使用');
      expect(find.textContaining('待确认'), findsOneWidget);
      expect(find.textContaining('重复验证'), findsNothing);
      await tap(tester, '旧的构建流程');
      expect(find.textContaining('流程已暂停'), findsOneWidget);
      expect(find.textContaining('重复验证'), findsNothing);
    },
  );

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
      expect(find.textContaining('仅此助手以后用英文回复'), findsOneWidget);
      final knowledge = find.descendant(
        of: find
            .ancestor(
              of: find.text('自动记录助手规则与项目约定'),
              matching: find.byType(Row),
            )
            .first,
        matching: switches,
      );
      await tester.tap(knowledge);
      await tester.pumpAndSettle();
      expect(draft.policy['allowKnowledge'], isTrue);
      expect(agent.memoryWritePolicy['allowKnowledge'], isFalse);
      await tester.tap(knowledge);
      await tester.pumpAndSettle();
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
