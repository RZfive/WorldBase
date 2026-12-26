import 'dart:convert';

import 'package:flutter/material.dart'
    show
        MaterialApp,
        MediaQuery,
        Scaffold,
        SingleChildScrollView,
        Size,
        TextScaler;
import 'package:flutter_test/flutter_test.dart';
import 'package:worldbase_mobile/core/providers.dart';
import 'package:worldbase_mobile/features/chat/task_execution.dart';
import 'package:worldbase_mobile/features/chat/task_summary.dart';

UiMessage _tool(String name, Object args, Object receipt) => UiMessage(
  id: 'receipt',
  role: 'tool',
  toolName: name,
  toolCallId: 'call-42',
  toolArguments: jsonEncode(args),
  toolPhase: ToolPhase.completed,
  text: jsonEncode(receipt),
);

void main() {
  test('chat and task history share the same safe target and counts', () {
    final tool = _tool(
      'grep',
      {'pattern': 'Invoice'},
      {
        'hits': [
          {'text': 'private line'},
          {'text': 'private'},
        ],
      },
    );
    final row = TaskSummary(tool);
    expect(row.summary, 'Invoice · 2 个匹配');
    expect(row.subtitle(active: false), '搜索文件 · 已完成 · Invoice · 2 个匹配');
    tool.toolPhase = ToolPhase.running;
    expect(TaskSummary(tool).subtitle(active: true), '正在搜索文件 · Invoice');
    tool.toolPhase = ToolPhase.interrupted;
    expect(TaskSummary(tool).status, '未收到结果');
    expect(
      TaskSummary(_tool('memory_search', {'query': 'private'}, {'hits': []}))
          .summary,
      '0 个匹配',
    );
    expect(
      TaskSummary(
        _tool(
          'doc_parse',
          {'path': '预算.xlsx'},
          {
            'sheets': [
              {
                'rows': ['private'],
              },
            ],
          },
        ),
      ).summary,
      '预算.xlsx · 1 张工作表',
    );
    expect(
      TaskSummary(
        _tool(
          'web_fetch',
          {'url': 'https://private:private@example.org/private?token=private'},
          {'status': 200},
        ),
      ).summary,
      'example.org · HTTP 200',
    );
  });

  test('MCP rows separate the action and server, and failures omit raw diagnostics', () {
    final m = _tool(
      'mcp__docs__find_text__d87',
      {'query': 'private'},
      {
        'content': ['private'],
      },
    );
    expect(TaskSummary(m).label, 'find text');
    expect(TaskSummary(m).summary, 'docs · 1 项结果');
    m
      ..isError = true
      ..text = 'Permission denied: private';
    expect(
      TaskSummary(m).subtitle(active: false),
      'find text · 执行失败 · docs · 没有操作权限',
    );
  });

  test('untrusted fields and errors never become collapsed previews', () {
    for (final m in [
      _tool('future', {'name': 'private'}, {'title': 'private'}),
      _tool(
        'mcp_call',
        {
          'server': 'docs',
          'tool': 'lookup',
          'arguments': {'query': 'private'},
        },
        {
          'content': ['private'],
        },
      ),
      _tool(
        'web_search',
        {'query': 'Authorization: Bearer private'},
        {'results': []},
      ),
      _tool(
        'read_file',
        {'path': 'file?token=private'},
        {'content': 'private'},
      ),
      _tool(
        'fill_current_page_form',
        {
          'fields': [
            {'value': 'private'},
          ],
        },
        {'filled': 1},
      ),
      _tool('read_file', {}, {})..text = 'private\nmore',
      _tool('read_file', {}, {})
        ..text = 'private error'
        ..isError = true,
      _tool('read_file', {}, {})
        ..text = '{"incomplete":"private"'
        ..toolArguments = 'private' * 10000,
    ]) {
      final row = TaskSummary(m);
      expect(row.summary, isNot(contains('private')));
      expect(row.subtitle(active: false), isNot(contains('private')));
    }
  });

  testWidgets(
    '320px at double text scale shows a compact receipt and opens the complete source',
    (tester) async {
      tester.view.devicePixelRatio = 1;
      tester.view.physicalSize = const Size(320, 568);
      addTearDown(tester.view.reset);
      final message = _tool(
        'write_file',
        {'path': '今日.md', 'content': 'private'},
        {'bytes_written': 17, 'content': 'private' * 200},
      );
      String? opened;
      await tester.pumpWidget(
        MaterialApp(
          builder: (context, child) => MediaQuery(
            data: MediaQuery.of(context)
                .copyWith(textScaler: const TextScaler.linear(2)),
            child: child!,
          ),
          home: Scaffold(
            body: SingleChildScrollView(
              child: TaskExecution(
                message: message,
                onOpenApp: (_) {},
                onRead: (text, source) {
                  expect(source, isTrue);
                  opened = text;
                },
              ),
            ),
          ),
        ),
      );
      expect(find.text('今日.md · 17 字节'), findsOneWidget);
      expect(find.textContaining('private'), findsNothing);
      await tester.tap(find.text('写入文件'));
      await tester.pumpAndSettle();
      expect(find.text('调用 ID · call-42'), findsOneWidget);
      expect(find.text('调用参数'), findsOneWidget);
      final reader = find.bySemanticsLabel('查看完整执行结果');
      await tester.ensureVisible(reader);
      await tester.tap(reader);
      expect(opened, message.text);
      expect(tester.takeException(), isNull);
    },
  );
}
