import 'dart:async';

import 'package:flutter/cupertino.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:webview_flutter/webview_flutter.dart';

import '../../app/host_bridge_ui.dart';
import '../../core/glass.dart';
import '../../core/ios_ui.dart';
import '../../core/providers.dart';
import '../../core/workbench.dart';

/// 应用页(晨昏 2.0):Agent 生成的轻应用与网页快捷方式合并为一个网格,
/// 不再分类、无默认条目。长按删除,右上角添加网页快捷方式。
class LaunchpadTab extends ConsumerStatefulWidget {
  const LaunchpadTab({super.key});

  @override
  ConsumerState<LaunchpadTab> createState() => _LaunchpadTabState();
}

class _LaunchpadTabState extends ConsumerState<LaunchpadTab> {
  List<LightApp>? _generatedApps;
  bool _failed = false;
  String _search = '';
  StreamSubscription? _connSub;

  @override
  void initState() {
    super.initState();
    _loadGenerated();
    // 连接建立/恢复后重载(首帧时 WS 可能尚未就绪)
    _connSub = HarnessClient.instance.stateStream.listen((state) {
      if (state == HarnessState.connected) _loadGenerated();
    });
  }

  @override
  void dispose() {
    _connSub?.cancel();
    super.dispose();
  }

  Future<void> _loadGenerated() async {
    try {
      final apps = await HarnessClient.instance.listLightApps();
      if (mounted) {
        setState(() {
          _generatedApps = apps;
          _failed = false;
        });
      }
    } catch (_) {
      if (mounted) {
        setState(() {
          _failed = true;
          _generatedApps ??= [];
        });
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    // 版本号变化(工具生成新应用)→ 刷新轻应用列表
    ref.listen(lightAppsVersionProvider, (_, _) => _loadGenerated());
    final webApps = ref.watch(webAppsProvider).value ?? const <WebApp>[];

    final items =
        <({String name, bool web, VoidCallback open, VoidCallback remove})>[
          for (final app in _generatedApps ?? const <LightApp>[])
            (
              name: app.name,
              web: false,
              open: () => Navigator.of(
                context,
              ).push(cupertinoRoute(_LightAppPage(app: app))),
              remove: () => _confirmRemoveGenerated(context, app),
            ),
          for (final (index, app) in webApps.indexed)
            (
              name: app.name,
              web: true,
              open: () => Navigator.of(
                context,
              ).push(cupertinoRoute(_WebviewPage(app: app))),
              remove: () => _confirmRemoveWeb(context, ref, index),
            ),
        ];
    final filtered = items
        .where((item) => item.name.toLowerCase().contains(_search))
        .toList();
    return IosScreen(
      navBar: IosNavBar(
        title: '应用广场',
        actions: [
          IosIconButton(
            icon: CupertinoIcons.add_circled,
            tooltip: '添加网页快捷方式',
            onPressed: () => _addApp(context, ref),
          ),
        ],
      ),
      child: CustomScrollView(
        keyboardDismissBehavior: ScrollViewKeyboardDismissBehavior.onDrag,
        slivers: [
          if (_failed)
            SliverToBoxAdapter(
              child: CupertinoButton(
                onPressed: _loadGenerated,
                child: const Text(
                  '无法刷新轻应用，点按重试',
                  style: TextStyle(fontSize: 14),
                ),
              ),
            ),
          if (items.length > 6 || _search.isNotEmpty)
            SliverToBoxAdapter(
              child: Padding(
                padding: const EdgeInsets.fromLTRB(16, 8, 16, 6),
                child: CupertinoSearchTextField(
                  placeholder: '搜索应用',
                  onChanged: (v) =>
                      setState(() => _search = v.trim().toLowerCase()),
                ),
              ),
            ),
          if (_generatedApps == null && items.isEmpty)
            const SliverFillRemaining(
              hasScrollBody: false,
              child: Center(child: CupertinoActivityIndicator()),
            )
          else if (filtered.isEmpty)
            SliverFillRemaining(
              hasScrollBody: false,
              child: IosEmptyHint(
                icon: CupertinoIcons.square_grid_2x2,
                title: _search.isEmpty ? '还没有应用' : '没有匹配的应用',
                subtitle: _search.isEmpty ? '在本机对话中生成小工具，或点右上角添加网页。' : null,
              ),
            )
          else
            SliverPadding(
              padding: const EdgeInsets.fromLTRB(16, 16, 16, 20),
              sliver: SliverGrid.builder(
                gridDelegate: const SliverGridDelegateWithMaxCrossAxisExtent(
                  maxCrossAxisExtent: 124,
                  mainAxisExtent: 108,
                  crossAxisSpacing: 6,
                  mainAxisSpacing: 6,
                ),
                itemCount: filtered.length,
                itemBuilder: (_, index) {
                  final item = filtered[index];
                  return _AppIcon(
                    name: item.name,
                    web: item.web,
                    onOpen: item.open,
                    onLongPress: item.remove,
                  );
                },
              ),
            ),
        ],
      ),
    );
  }

  Future<void> _confirmRemoveGenerated(
    BuildContext context,
    LightApp app,
  ) async {
    _confirmRemove(
      context,
      name: app.name,
      onRemove: () async {
        await HarnessClient.instance.deleteLightApp(app.id);
        _loadGenerated();
      },
    );
  }

  Future<void> _confirmRemoveWeb(
    BuildContext context,
    WidgetRef ref,
    int index,
  ) async {
    final apps = ref.read(webAppsProvider).value ?? [];
    if (index >= apps.length) return;
    _confirmRemove(
      context,
      name: apps[index].name,
      onRemove: () async => ref.read(webAppsProvider.notifier).removeAt(index),
    );
  }

  void _confirmRemove(
    BuildContext context, {
    required String name,
    required Future<void> Function() onRemove,
  }) {
    showCupertinoModalPopup<void>(
      context: context,
      builder: (ctx) => CupertinoActionSheet(
        title: Text(name),
        actions: [
          CupertinoActionSheetAction(
            isDestructiveAction: true,
            onPressed: () async {
              Navigator.pop(ctx);
              await onRemove();
            },
            child: const Text('删除'),
          ),
        ],
        cancelButton: CupertinoActionSheetAction(
          onPressed: () => Navigator.pop(ctx),
          child: const Text('取消'),
        ),
      ),
    );
  }

  Future<void> _addApp(BuildContext context, WidgetRef ref) async {
    final name = TextEditingController();
    final url = TextEditingController();
    String? error;
    final result = await showCupertinoModalPopup<WebApp>(
      context: context,
      builder: (ctx) => StatefulBuilder(
        builder: (_, update) => WorkbenchSheet(
          title: '添加网页快捷方式',
          shrink: true,
          footer: WorkbenchSubmit(
            title: '添加',
            error: error,
            onTap: () {
              final text = url.text.trim();
              final uri = Uri.tryParse(
                text.contains('://') ? text : 'https://$text',
              );
              if (uri == null ||
                  uri.host.isEmpty ||
                  uri.userInfo.isNotEmpty ||
                  !['http', 'https'].contains(uri.scheme)) {
                update(() => error = '请输入有效的网页地址。');
                return;
              }
              Navigator.pop(
                ctx,
                WebApp(
                  name: name.text.trim().isEmpty ? uri.host : name.text.trim(),
                  url: uri.toString(),
                ),
              );
            },
          ),
          child: SingleChildScrollView(
            padding: const EdgeInsets.fromLTRB(16, 6, 16, 16),
            child: WorkbenchPanel(
              child: Column(
                children: [
                  CupertinoTextField(
                    controller: name,
                    placeholder: '名称（选填）',
                    decoration: const BoxDecoration(),
                    padding: const EdgeInsets.all(14),
                  ),
                  const WorkbenchDivider(),
                  CupertinoTextField(
                    controller: url,
                    placeholder: 'https://example.com',
                    decoration: const BoxDecoration(),
                    autocorrect: false,
                    keyboardType: TextInputType.url,
                    padding: const EdgeInsets.all(14),
                  ),
                ],
              ),
            ),
          ),
        ),
      ),
    );
    name.dispose();
    url.dispose();
    if (mounted && result != null) {
      ref.read(webAppsProvider.notifier).add(result);
    }
  }
}

class _AppIcon extends StatelessWidget {
  const _AppIcon({
    required this.name,
    required this.web,
    required this.onOpen,
    required this.onLongPress,
  });
  final String name;
  final bool web;
  final VoidCallback onOpen;
  final VoidCallback onLongPress;
  @override
  Widget build(BuildContext context) {
    final p = DawnPalette.of(context);
    final accent = [
      p.indigo,
      iosTeal,
      iosPurple,
      iosOrange,
    ][name.hashCode.abs() % 4];
    return Semantics(
      button: true,
      label: web ? '网页 $name' : '轻应用 $name',
      child: GestureDetector(
        behavior: HitTestBehavior.opaque,
        onTap: onOpen,
        onLongPress: onLongPress,
        child: Column(
          mainAxisAlignment: MainAxisAlignment.center,
          children: [
            WorkbenchPanel(
              radius: 16,
              child: Container(
                width: 52,
                height: 52,
                color: accent.withValues(alpha: .08),
                alignment: Alignment.center,
                child: web
                    ? Icon(CupertinoIcons.globe, color: accent, size: 23)
                    : Text(
                        name.isEmpty
                            ? 'W'
                            : name.characters.first.toUpperCase(),
                        maxLines: 1,
                        style: TextStyle(
                          fontSize: 21,
                          fontWeight: FontWeight.w600,
                          color: accent,
                        ),
                      ),
              ),
            ),
            const SizedBox(height: 7),
            Text(
              name,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              textAlign: TextAlign.center,
              style: TextStyle(fontSize: 13, color: p.ink),
            ),
          ],
        ),
      ),
    );
  }
}

class _LightAppPage extends StatelessWidget {
  const _LightAppPage({required this.app});

  final LightApp app;

  @override
  Widget build(BuildContext context) {
    final p = DawnPalette.of(context);
    return CupertinoPageScaffold(
      navigationBar: CupertinoNavigationBar(
        middle: Text(app.name, style: const TextStyle(fontSize: 16)),
        leading: CupertinoButton(
          padding: EdgeInsets.zero,
          onPressed: () => Navigator.pop(context),
          child: Icon(CupertinoIcons.chevron_left, size: 24, color: p.indigo),
        ),
      ),
      child: SafeArea(
        child: WebViewWidget(
          controller: WebViewController()
            ..setJavaScriptMode(JavaScriptMode.unrestricted)
            ..loadRequest(
              HarnessClient.instance.resourceUri('/lightapp/${app.id}'),
            ),
        ),
      ),
    );
  }
}

/// 网页快捷方式 WebView 页。
class _WebviewPage extends StatefulWidget {
  const _WebviewPage({required this.app});

  final WebApp app;

  @override
  State<_WebviewPage> createState() => _WebviewPageState();
}

class _WebviewPageState extends State<_WebviewPage> {
  late final WebViewController _controller;

  @override
  void initState() {
    super.initState();
    _controller = WebViewController()
      ..setJavaScriptMode(JavaScriptMode.unrestricted)
      ..setNavigationDelegate(
        NavigationDelegate(
          onPageFinished: (url) {
            WebviewControllerHolder.instance.url = url;
            _controller
                .runJavaScriptReturningResult('document.title')
                .then((t) {
                  WebviewControllerHolder.instance.title = t.toString();
                })
                .catchError((_) {});
          },
        ),
      )
      ..loadRequest(Uri.parse(widget.app.url));
    WebviewControllerHolder.instance.controller = _controller;
    WebviewControllerHolder.instance.url = widget.app.url;
  }

  @override
  void dispose() {
    WebviewControllerHolder.instance.controller = null;
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final p = DawnPalette.of(context);
    return CupertinoPageScaffold(
      navigationBar: CupertinoNavigationBar(
        middle: Text(widget.app.name, style: const TextStyle(fontSize: 16)),
        leading: CupertinoButton(
          padding: EdgeInsets.zero,
          onPressed: () => Navigator.pop(context),
          child: Icon(CupertinoIcons.chevron_left, size: 24, color: p.indigo),
        ),
        trailing: CupertinoButton(
          padding: const EdgeInsets.all(4),
          onPressed: () => _controller.reload(),
          child: Icon(CupertinoIcons.refresh, size: 22, color: p.indigo),
        ),
      ),
      child: SafeArea(child: WebViewWidget(controller: _controller)),
    );
  }
}
