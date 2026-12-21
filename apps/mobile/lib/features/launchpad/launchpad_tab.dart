import 'package:flutter/cupertino.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:webview_flutter/webview_flutter.dart';

import '../../app/host_bridge_ui.dart';
import '../../core/glass.dart';
import '../../core/ios_ui.dart';
import '../../core/providers.dart';
import '../../core/workbench.dart';

/// Only user-created tools and web shortcuts belong in this library.
class ToolLibrary extends ConsumerStatefulWidget {
  const ToolLibrary({super.key});

  @override
  ConsumerState<ToolLibrary> createState() => _ToolLibraryState();
}

class _ToolLibraryState extends ConsumerState<ToolLibrary> {
  String _search = '';

  @override
  Widget build(BuildContext context) {
    final generated = ref.watch(lightAppsProvider);
    final tools = generated.value ?? const <LightApp>[];
    final links = ref.watch(webAppsProvider).value ?? const <WebApp>[];
    bool matches(String name) => name.toLowerCase().contains(_search);
    final apps = tools.where((app) => matches(app.name)).toList();
    final web = links.where((app) => matches(app.name)).toList();
    final p = DawnPalette.of(context);

    Widget grid<T>(String title, List<T> items, Widget Function(T) tile) =>
        SliverMainAxisGroup(
          slivers: [
            SliverToBoxAdapter(child: WorkbenchCaption(title)),
            SliverGrid.builder(
              gridDelegate: SliverGridDelegateWithMaxCrossAxisExtent(
                maxCrossAxisExtent: 124,
                mainAxisExtent: 85 + MediaQuery.textScalerOf(context).scale(16),
                crossAxisSpacing: 6,
                mainAxisSpacing: 6,
              ),
              itemCount: items.length,
              itemBuilder: (_, index) => tile(items[index]),
            ),
          ],
        );

    return SliverPadding(
      padding: const EdgeInsets.symmetric(horizontal: 16),
      sliver: SliverMainAxisGroup(
        slivers: [
          if (generated.hasError)
            SliverToBoxAdapter(
              child: CupertinoButton(
                onPressed: () => ref.invalidate(lightAppsProvider),
                child: const Text(
                  '无法读取小工具，点按重试',
                  style: TextStyle(fontSize: 14),
                ),
              ),
            )
          else if (generated.isLoading && tools.isEmpty)
            const SliverToBoxAdapter(
              child: Padding(
                padding: EdgeInsets.all(12),
                child: CupertinoActivityIndicator(),
              ),
            ),
          if (tools.length + links.length > 6 || _search.isNotEmpty)
            SliverToBoxAdapter(
              child: Padding(
                padding: const EdgeInsets.only(top: 12),
                child: CupertinoSearchTextField(
                  placeholder: '搜索小工具或网页',
                  onChanged: (v) =>
                      setState(() => _search = v.trim().toLowerCase()),
                ),
              ),
            ),
          if (apps.isNotEmpty)
            grid(
              '我的小工具',
              apps,
              (app) => _AppIcon(
                name: app.name,
                web: false,
                onOpen: () =>
                    Navigator.of(context)
                        .push(cupertinoRoute(LightAppPage(app: app))),
                onLongPress: () => _confirmRemove(app.name, () async {
                  await HarnessClient.instance.deleteLightApp(app.id);
                  if (mounted) ref.invalidate(lightAppsProvider);
                }),
              ),
            ),
          if (web.isNotEmpty)
            grid(
              '网页快捷方式',
              web,
              (app) => _AppIcon(
                name: app.name,
                web: true,
                onOpen: () =>
                    Navigator.of(context)
                        .push(cupertinoRoute(_WebviewPage(app: app))),
                onLongPress: () => _confirmRemove(app.name, () async {
                  final index =
                      ref.read(webAppsProvider).value?.indexOf(app) ?? -1;
                  if (index >= 0) {
                    await ref.read(webAppsProvider.notifier).removeAt(index);
                  }
                }),
              ),
            ),
          if (_search.isNotEmpty &&
              apps.isEmpty &&
              web.isEmpty &&
              !generated.isLoading)
            SliverToBoxAdapter(
              child: Padding(
                padding: const EdgeInsets.all(16),
                child: Text(
                  '没有匹配的结果',
                  textAlign: TextAlign.center,
                  style: TextStyle(color: p.ink2, fontSize: 14),
                ),
              ),
            ),
        ],
      ),
    );
  }

  Future<void> _confirmRemove(
    String name,
    Future<void> Function() onRemove,
  ) async {
    final remove = await showCupertinoModalPopup<bool>(
      context: context,
      builder: (ctx) => CupertinoActionSheet(
        title: Text(name),
        actions: [
          CupertinoActionSheetAction(
            isDestructiveAction: true,
            onPressed: () => Navigator.pop(ctx, true),
            child: const Text('删除'),
          ),
        ],
        cancelButton: CupertinoActionSheetAction(
          onPressed: () => Navigator.pop(ctx),
          child: const Text('取消'),
        ),
      ),
    );
    if (!mounted || remove != true) return;
    try {
      await onRemove();
    } catch (_) {
      if (!mounted) return;
      await showCupertinoDialog<void>(
        context: context,
        builder: (ctx) => CupertinoAlertDialog(
          title: const Text('删除失败，请稍后重试'),
          actions: [
            CupertinoDialogAction(
              onPressed: () => Navigator.pop(ctx),
              child: const Text('好'),
            ),
          ],
        ),
      );
    }
  }
}

Future<void> addWebShortcut(BuildContext context, WidgetRef ref) async {
  final name = TextEditingController();
  final url = TextEditingController();
  String? error;
  final result = await showWorkbenchForm<WebApp>(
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
  if (context.mounted && result != null) {
    ref.read(webAppsProvider.notifier).add(result);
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
      label: web ? '网页 $name' : '小工具 $name',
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

class LightAppPage extends StatefulWidget {
  const LightAppPage({super.key, required this.app});

  final LightApp app;

  @override
  State<LightAppPage> createState() => _LightAppPageState();
}

class _LightAppPageState extends State<LightAppPage> {
  late Future<WebViewController> _page = _load();

  Future<WebViewController> _load() async {
    final id = widget.app.id;
    final html = await HarnessClient.instance.readLightApp(id);
    if (!mounted || html.trim().isEmpty) throw StateError('小工具不可用');
    final base = 'https://$id.lightapp.invalid/';
    final controller = WebViewController();
    await controller.setJavaScriptMode(JavaScriptMode.unrestricted);
    await controller.setNavigationDelegate(
      NavigationDelegate(
        onNavigationRequest: (request) {
          final url = request.url;
          return url == 'about:blank' || url == base || url.startsWith('$base#')
              ? NavigationDecision.navigate
              : NavigationDecision.prevent;
        },
      ),
    );
    await controller.loadHtmlString(html, baseUrl: base);
    return controller;
  }

  @override
  Widget build(BuildContext context) => WorkbenchPage(
    title: widget.app.name,
    child: FutureBuilder<WebViewController>(
      future: _page,
      builder: (context, snapshot) {
        if (snapshot.hasData) {
          return WebViewWidget(controller: snapshot.requireData);
        }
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
