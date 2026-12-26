import 'dart:convert';

import '../../core/providers.dart';

String operationLabel(String? name) => switch (name) {
  'read_file' => '读取文件',
  'write_file' => '写入文件',
  'edit_file' || 'apply_patch' || 'patch_file' => '修改文件',
  'list_files' || 'list_directory' || 'list_dir' => '查看目录',
  'read_transcript_range' => '阅读历史消息',
  'recall_context' => '回忆相关内容',
  'search_transcript' => '搜索对话',
  'search_files' || 'grep' || 'glob' => '搜索文件',
  'web_search' || 'search_web' => '搜索网页',
  'fetch_url' || 'web_fetch' || 'fetch_webpage' => '读取网页',
  'generate_image' => '生成图片',
  'edit_image' => '编辑图片',
  'create_lightweight_app' => '生成小工具',
  'read_lightweight_app' => '读取小工具',
  'create_agent' => '创建助手',
  'create_agent_group' => '创建群组',
  'ask_user' => '询问用户',
  'run_command' => '执行命令',
  'update_plan' || 'todo_write' || 'manage_todo_list' => '更新计划',
  'run_skill' || 'skill_run' => '运行技能',
  'create_schedule' || 'create_scheduled_task' || 'schedule_create' => '添加定时任务',
  'delete_file' => '删除文件',
  'list_agent_workspace_catalog' => '查看助手和工具',
  'spawn_subagents' => '分派子任务',
  'todo_read' => '查看计划',
  'skill_list' || 'list_skills' => '查看技能',
  'install_skill' => '安装技能',
  'schedule_list' || 'list_scheduled_tasks' => '查看定时任务',
  'schedule_delete' => '删除定时任务',
  'doc_parse' || 'read_document' => '读取文档',
  'doc_write' => '写入文档',
  'list_documents' => '查看文档',
  'search_tools' => '查找工具',
  'memory_add' => '保存记忆',
  'memory_search' => '检索记忆',
  'memory_delete' => '删除记忆',
  'read_current_page' => '读取当前页',
  'interact_current_page' => '操作当前页',
  'fill_current_page_form' => '填写表单',
  'save_current_page_as_document' => '保存网页',
  'mcp_call' => '调用 MCP 工具',
  'install_mcp_server' => '安装 MCP 服务',
  'mcp_list_servers' => '查看 MCP 服务',
  'mcp_read_resource' => '读取 MCP 资源',
  'mcp_list_resources' => '查看 MCP 资源',
  'mcp_get_prompt' => '读取 MCP 提示词',
  'mcp_list_prompts' => '查看 MCP 提示词',
  null || '' => '工具调用',
  _ => _customLabel(name),
};

String _customLabel(String name) {
  final parts = name.split('__');
  if ((parts.first == 'mcp' || parts.first == 'app') && parts.length >= 3) {
    final label = _label(parts[2]);
    return label.isEmpty ? '工具调用' : label.replaceAll('_', ' ');
  }
  final label = _label(name);
  return label.isEmpty ? '工具调用' : label.replaceAll('_', ' ');
}

typedef _Fields = Map<String, dynamic>;
_Fields _map(Object? value) => value is _Fields ? value : const {};

_Fields _decode(String? text) {
  // Large source files, base64 and old plain-text receipts are reader-only.
  if (text == null || text.length > 65536 || !text.trimLeft().startsWith('{')) {
    return const {};
  }
  try {
    return _map(jsonDecode(text));
  } on FormatException {
    return const {};
  }
}

final _sensitive = RegExp(
  r'[\x00-\x1f\u202a-\u202e]|//|data:|(?:bearer|basic)\s|authorization|cookie|passw(?:or)?d|secret|token\s*[:=]|(?:api|access)[-_ ]?key|sk-[\w-]{12,}|gh[pousr]_\w+|github_pat_|private key',
  caseSensitive: false,
);

String _label(Object? value) {
  if (value is! String || value.length > 2048 || _sensitive.hasMatch(value)) {
    return '';
  }
  final line = value.trim().replaceAll(RegExp(r'\s+'), ' ');
  if (line.length <= 100) return line;
  return '${String.fromCharCodes(line.runes.take(96))}…';
}

String _host(Object? value) {
  if (value is! String || value.length > 8192) return '';
  final uri = Uri.tryParse(value);
  return uri != null && (uri.scheme == 'https' || uri.scheme == 'http')
      ? _label(uri.host)
      : '';
}

String _count(Object? value, String unit) {
  final count = value is List ? value.length : value;
  return count is int && count >= 0 ? '$count $unit' : '';
}

String _join(Iterable<String> values) =>
    values.where((s) => s.isNotEmpty).join(' · ');

// Each tool opts into specific identifying fields. In particular, never
// display the first line of user data, an error payload or a shell command.
String _target(String? name, _Fields a, _Fields r) => switch (name) {
  'read_file' ||
  'write_file' ||
  'delete_file' ||
  'edit_file' ||
  'patch_file' ||
  'apply_patch' ||
  'doc_parse' ||
  'doc_write' => _label(a['path'] ?? a['file'] ?? a['filename'] ?? r['path']),
  'list_dir' ||
  'list_directory' ||
  'list_files' => _label(a['path'] ?? r['path'] ?? '当前目录'),
  'web_search' || 'search_web' || 'search_tools' => _label(a['query']),
  'grep' || 'glob' || 'search_files' => _label(a['pattern'] ?? a['query']),
  'fetch_url' || 'web_fetch' || 'fetch_webpage' => _host(
    a['url'] ??
        (a['urls'] is List ? (a['urls'] as List).firstOrNull : null) ??
        r['url'],
  ),
  'read_current_page' => _host(_map(r['page'])['url']),
  'interact_current_page' => _join([
    _label(a['action']),
    _host(_map(r['page'])['url']),
  ]),
  'fill_current_page_form' => _count(a['fields'], '个字段'),
  'save_current_page_as_document' => _label(r['file_name'] ?? a['file_name']),
  'create_lightweight_app' || 'read_lightweight_app' => _label(
    _map(r['app'])['name'] ?? a['name'] ?? a['id'],
  ),
  'read_document' => _label(r['fileName'] ?? a['artifact_id']),
  'run_skill' || 'skill_run' || 'install_skill' => _join([
    _label(a['skill_name'] ?? a['name']),
    _label(a['relative_path']),
  ]),
  'mcp_call' => _join([
    _label(a['server'] ?? a['server_id']),
    _label(a['tool']),
  ]),
  'mcp_list_resources' ||
  'mcp_read_resource' ||
  'mcp_list_prompts' ||
  'mcp_get_prompt' => _label(a['server_id']),
  'create_schedule' || 'schedule_create' || 'create_scheduled_task' => _label(
    a['title'] ?? a['name'] ?? a['schedule_kind'],
  ),
  'install_mcp_server' ||
  'create_agent' ||
  'create_agent_group' => _label(a['name']),
  'generate_image' ||
  'edit_image' => _join([_label(a['model']), _label(a['size'])]),
  'read_transcript_range' when a['messageId'] is int => '消息 #${a['messageId']}',
  'ask_user' => _count(a['questions'], '个问题'),
  String tool when tool.startsWith('mcp__') => _label(tool.split('__')[1]),
  _ => '',
};

String _receipt(String? name, _Fields r) => switch (name) {
  'read_file' || 'write_file' => _count(r['size'] ?? r['bytes_written'], '字节'),
  'edit_file' ||
  'patch_file' => _count(r['replaced'] ?? r['patches_applied'], '处变更'),
  'list_dir' || 'list_files' || 'list_directory' => _count(r['entries'], '项'),
  'glob' => _count(r['files'], '个文件'),
  'grep' ||
  'recall_context' ||
  'search_transcript' ||
  'memory_search' => _count(r['hits'] ?? r['hitCount'], '个匹配'),
  'search_tools' => _count(r['candidates'], '个匹配'),
  'read_transcript_range' => _count(r['messages'], '条消息'),
  'web_search' || 'search_web' =>
    r['access'] == 'blocked' ? '搜索受限' : _count(r['results'], '条结果'),
  'web_fetch' || 'fetch_url' when r['status'] is int => 'HTTP ${r['status']}',
  'fetch_webpage' => _join([
    _count(r['success_count'], '页成功'),
    _count(r['failure_count'], '页失败'),
  ]),
  'save_current_page_as_document' => _count(r['total_length'], '个字符'),
  'read_current_page' => _count(
    _map(r['page'])['interactiveElements'],
    '个可操作元素',
  ),
  'fill_current_page_form' => _count(
    _map(r['action_result'])['filled'] ?? r['filled'],
    '个已填字段',
  ),
  'list_documents' => _count(r['documents'], '份文档'),
  'doc_parse' || 'doc_write' => _join([
    _count(r['sheets'], '张工作表'),
    _count(r['pages'], '页'),
    _count(r['slides'] ?? r['slide_count'], '张幻灯片'),
    _count(r['rows'], '行'),
    if (r['readback_checked'] == true) '已回读核对',
  ]),
  'read_document' when r['chunkIndex'] is int && r['totalChunks'] is int =>
    '第 ${r['chunkIndex'] + 1}/${r['totalChunks']} 段',
  'schedule_list' ||
  'list_scheduled_tasks' => _count(r['tasks'] ?? r['schedules'], '项任务'),
  'skill_list' || 'list_skills' => _count(r['skills'], '项技能'),
  'todo_read' ||
  'todo_write' ||
  'manage_todo_list' => _count(r['items'] ?? r['todos'] ?? r['count'], '项任务'),
  'ask_user' => _count(r['answers'], '个回复'),
  'list_agent_workspace_catalog' => _count(r['agents'], '个助手'),
  'spawn_subagents' => _count(r['results'], '项任务'),
  'read_lightweight_app' => _count(r['apps'], '个小工具'),
  'mcp_list_servers' => _count(r['servers'], '个服务'),
  'mcp_list_resources' ||
  'mcp_read_resource' => _count(r['resources'] ?? r['contents'], '项资源'),
  'mcp_list_prompts' => _count(r['prompts'], '个提示词'),
  'mcp_get_prompt' => _count(r['messages'], '条消息'),
  'mcp_call' => _count(r['content'], '项结果'),
  String tool when tool.startsWith('mcp__') => _count(r['content'], '项结果'),
  'memory_add' when r['stored'] == true => '已保存',
  'memory_delete' ||
  'delete_file' ||
  'schedule_delete' when r['deleted'] is bool => r['deleted'] ? '已删除' : '无变化',
  _ => '',
};

String _failure(String text) {
  final message = text.substring(0, text.length.clamp(0, 512)).toLowerCase();
  if (message.contains('permission denied') || message.contains('无权限')) {
    return '没有操作权限';
  }
  if (message.contains('not found') || message.contains('no such file')) {
    return '找不到目标';
  }
  if (message.contains('timeout') || message.contains('timed out')) {
    return '请求超时';
  }
  return '';
}

class TaskSummary {
  TaskSummary(UiMessage message, {String? appName})
    : label = operationLabel(message.toolName),
      failed = message.isError,
      running =
          message.toolPhase == ToolPhase.running ||
          message.imageStatus == 'waiting',
      queued = message.imageStatus == 'queued',
      incomplete =
          message.toolPhase == ToolPhase.recorded ||
          message.toolPhase == ToolPhase.interrupted {
    final args = _decode(message.toolArguments);
    final data =
        appName == null && !failed && !running && !incomplete && !queued
        ? _decode(message.text)
        : const <String, dynamic>{};
    final target = appName == null
        ? _target(message.toolName, args, data)
        : _label(appName);
    var result = _receipt(message.toolName, data);
    if (message.imageExpected > 0) {
      result = '已生成 ${message.imageReceived}/${message.imageExpected} 张';
    } else if (failed) {
      result = _failure(message.text);
    } else if (data['truncated'] == true ||
        message.text.startsWith('[Tool result persisted to file]')) {
      result = _join([result, '内容已截断']);
    }
    if (target.isEmpty && result.isEmpty) {
      if (args.isNotEmpty) result = '${args.length} 个参数';
      if (data.isNotEmpty) result = _join([result, '${data.length} 个返回字段']);
    }
    summary = _join([target, result]);
  }

  final String label;
  final bool failed, running, queued, incomplete;
  late final String summary;
  String get status => failed
      ? '失败'
      : running
      ? '执行中'
      : queued
      ? '已排队'
      : incomplete
      ? '未收到结果'
      : '已完成';

  String subtitle({required bool active}) {
    if (active && !running) return '正在生成回复';
    final heading = active
        ? '正在$label'
        : '$label · ${failed ? '执行失败' : status}';
    return _join([heading, summary]);
  }
}
