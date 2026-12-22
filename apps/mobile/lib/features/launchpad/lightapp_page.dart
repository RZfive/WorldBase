import 'dart:convert';

import 'package:flutter/cupertino.dart';
import 'package:flutter/material.dart' show SelectableText;
import 'package:webview_flutter/webview_flutter.dart';

import '../../core/glass.dart';
import '../../core/harness_client.dart';
import '../../core/workbench.dart';
import 'lightapp_runtime.dart';

class LightAppPage extends StatefulWidget {
  const LightAppPage({super.key, required this.app, this.client});

  final LightApp app;
  final HarnessClient? client;

  @override
  State<LightAppPage> createState() => _LightAppPageState();
}

class _LightAppPageState extends State<LightAppPage> {
  late Future<Widget> _page = _load();
  LightAppSession? _session;
  bool _busy = false;

  Future<bool> _approve(LightApp app, String task, String? input) async {
    if (!mounted || ModalRoute.of(context)?.isCurrent != true) return false;
    final accepted = await showWorkbenchForm<bool>(
      context: context,
      builder: (ctx) => WorkbenchSheet(
        title: '允许使用 WorldBase Agent？',
        shrink: true,
        footer: WorkbenchSubmit(
          title: '允许这一次',
          onTap: () => Navigator.pop(ctx, true),
        ),
        child: SingleChildScrollView(
          padding: const EdgeInsets.symmetric(horizontal: 20, vertical: 8),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text('“${app.name}”将把以下内容发给当前模型，可能产生费用。回复将交回这个小工具。'),
              const WorkbenchCaption('任务'),
              SelectableText(task),
              if (input != null) ...[
                const WorkbenchCaption('附带的数据'),
                SelectableText(input),
              ],
            ],
          ),
        ),
      ),
    );
    return accepted == true &&
        mounted &&
        ModalRoute.of(context)?.isCurrent == true;
  }

  Future<Widget> _load() async {
    _session?.dispose();
    final client = widget.client ?? HarnessClient.instance;
    final app = await client.getLightApp(widget.app.id);
    if (!mounted) return const SizedBox.shrink();
    if (!app.enabled) return const Center(child: Text('这个小工具已停用'));
    final session = _session = LightAppSession(
      app,
      client,
      approve: (task, input) => _approve(app, task, input),
      onBusy: (value) {
        if (mounted) setState(() => _busy = value);
      },
    );
    if (app.format != 'html') return _ActionList(session: session);
    final html = app.html;
    if (html == null || html.trim().isEmpty) throw StateError('小工具不可用');
    final base = 'https://${app.id}.lightapp.invalid/';
    final document = lightAppDocument(
      html,
      dark: DawnPalette.of(context).isDark,
    );
    final controller = WebViewController();
    await controller.setNavigationDelegate(
      NavigationDelegate(
        onNavigationRequest: (request) {
          final url = request.url;
          return request.isMainFrame &&
                  (url == 'about:blank' ||
                      url == base ||
                      url.startsWith('$base#'))
              ? NavigationDecision.navigate
              : NavigationDecision.prevent;
        },
      ),
    );
    await controller.setJavaScriptMode(JavaScriptMode.unrestricted);
    await controller.addJavaScriptChannel(
      'WbLightApp',
      onMessageReceived: (message) async {
        final result = await session.handle(message.message);
        if (!mounted || !identical(session, _session) || result == null) return;
        try {
          await controller.runJavaScript(
            'window.wbReceive(JSON.parse(${jsonEncode(result)}))',
          );
        } catch (_) {
          // The document may have been replaced or closed during a request.
        }
      },
    );
    await controller.loadHtmlString(document, baseUrl: base);
    return WebViewWidget(controller: controller);
  }

  @override
  void dispose() {
    _session?.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => WorkbenchPage(
    title: widget.app.name,
    footer: !_busy
        ? null
        : Row(
            mainAxisAlignment: MainAxisAlignment.center,
            children: [
              const CupertinoActivityIndicator(),
              const SizedBox(width: 10),
              const Text('Agent 正在处理'),
              CupertinoButton(
                onPressed: _session?.cancel,
                child: const Text('停止'),
              ),
            ],
          ),
    child: FutureBuilder<Widget>(
      future: _page,
      builder: (context, snapshot) {
        if (snapshot.hasData) return snapshot.requireData;
        if (snapshot.hasError) {
          return Center(
            child: CupertinoButton(
              onPressed: () => setState(() => _page = _load()),
              child: const Text('小工具已删除或暂时无法打开，点按重试'),
            ),
          );
        }
        return const Center(child: CupertinoActivityIndicator());
      },
    ),
  );
}

class _ActionList extends StatelessWidget {
  const _ActionList({required this.session});
  final LightAppSession session;

  @override
  Widget build(BuildContext context) {
    final app = session.app;
    final palette = DawnPalette.of(context);
    return ListView(
      padding: const EdgeInsets.all(18),
      children: [
        if (app.description.isNotEmpty) Text(app.description),
        if (app.format == 'tsx')
          Text(
            '此界面需要在电脑上打开。${app.actions.isEmpty ? '' : '手机上可以直接运行以下操作。'}',
            style: TextStyle(color: palette.ink2),
          ),
        if (app.actions.isNotEmpty) const WorkbenchCaption('可用操作'),
        for (final action in app.actions)
          Padding(
            padding: const EdgeInsets.only(bottom: 10),
            child: WorkbenchPanel(
              child: CupertinoButton(
                onPressed: () => showWorkbenchForm<void>(
                  context: context,
                  builder: (_) =>
                      _ActionSheet(session: session, action: action),
                ),
                child: Row(
                  children: [
                    Expanded(
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Text(
                            action.description,
                            style: TextStyle(color: palette.ink),
                          ),
                          const SizedBox(height: 4),
                          Text(
                            '${action.name} · ${action.mutates ? "更新小工具数据" : "只读"}',
                            style: TextStyle(fontSize: 13, color: palette.ink2),
                          ),
                        ],
                      ),
                    ),
                    const Icon(CupertinoIcons.chevron_right, size: 16),
                  ],
                ),
              ),
            ),
          ),
      ],
    );
  }
}

class _ActionSheet extends StatefulWidget {
  const _ActionSheet({required this.session, required this.action});
  final LightAppSession session;
  final LightAppAction action;

  @override
  State<_ActionSheet> createState() => _ActionSheetState();
}

class _ActionSheetState extends State<_ActionSheet> {
  late final schema = widget.action.inputSchema;
  late final fields = (schema['properties'] as Map? ?? {})
      .cast<String, dynamic>();
  late final requiredKeys = schema['required'] is List
      ? (schema['required'] as List).whereType<String>().toSet()
      : const <String>{};
  final values = <String, String>{};
  String? result;
  String? error;
  bool busy = false;

  Future<void> _run() async {
    setState(() {
      busy = true;
      error = result = null;
    });
    try {
      final input = <String, dynamic>{};
      for (final field in fields.entries) {
        final raw = values[field.key] ?? '';
        if (raw.isEmpty && !requiredKeys.contains(field.key)) continue;
        final type = field.value is Map ? field.value['type'] : null;
        input[field.key] = switch (type) {
          'string' || null => raw,
          _ => jsonDecode(raw),
        };
      }
      final value = await widget.session.invoke('action', {
        'name': widget.action.name,
        'input': input,
      });
      result = value is String
          ? value
          : const JsonEncoder.withIndent('  ').convert(value);
    } catch (_) {
      error = '操作未完成，请检查输入或重新打开小工具';
    } finally {
      if (mounted) setState(() => busy = false);
    }
  }

  @override
  Widget build(BuildContext context) => WorkbenchSheet(
    title: widget.action.name,
    shrink: true,
    footer: WorkbenchSubmit(
      title: widget.action.mutates ? '运行并保存更改' : '运行',
      onTap: _run,
      busy: busy,
      error: error,
    ),
    child: SingleChildScrollView(
      padding: const EdgeInsets.symmetric(horizontal: 18, vertical: 8),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(widget.action.description),
          for (final field in fields.entries) ...[
            WorkbenchCaption(
              '${field.key}${requiredKeys.contains(field.key) ? " *" : ""}',
            ),
            CupertinoTextField(
              enabled: !busy,
              padding: const EdgeInsets.all(12),
              placeholder: field.value is Map
                  ? (field.value['description'] ?? field.value['type'])
                        ?.toString()
                  : null,
              onChanged: (value) => values[field.key] = value,
            ),
          ],
          if (result != null) ...[
            const WorkbenchCaption('运行结果'),
            SelectableText(result!),
          ],
        ],
      ),
    ),
  );
}
