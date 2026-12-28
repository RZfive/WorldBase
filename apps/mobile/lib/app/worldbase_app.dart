import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../core/daily_suggestions_provider.dart';
import '../core/display_preferences.dart';
import '../core/ios_ui.dart';
import '../core/providers.dart';
import '../features/chat/chat_tab.dart';
import 'host_bridge_ui.dart';

/// 本机对话优先。应用级任务在切换页面、展开或折叠时继续运行。
class WorldBaseApp extends ConsumerStatefulWidget {
  const WorldBaseApp({super.key});

  @override
  ConsumerState<WorldBaseApp> createState() => _WorldBaseAppState();
}

class _WorldBaseAppState extends ConsumerState<WorldBaseApp>
    with WidgetsBindingObserver {
  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    Future.microtask(() async {
      if (!mounted) return;
      await ref.read(connectionProvider.notifier).connect();
      if (!mounted) return;
      // These application-level controllers own long-running chat and image
      // streams, so navigation never controls their lifetime.
      ref.read(chatProvider);
      ref.read(studioQueueProvider);
      ref.read(dailySuggestionsProvider);
      ref.read(conversationsProvider.notifier).refresh();
      ref.read(providersProvider.notifier).refresh();
    });
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.detached) {
      ref.read(connectionProvider.notifier).stopEmbedded();
    }
  }

  @override
  Widget build(BuildContext context) =>
      const WorldBaseAppearance(home: GlobalDialogHost(child: ChatTab()));
}

/// The material theme and message text size share one device preference.
class WorldBaseAppearance extends ConsumerWidget {
  const WorldBaseAppearance({super.key, required this.home});
  final Widget home;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final display =
        ref.watch(displayPreferencesProvider).value ??
        defaultDisplayPreferences;
    return MaterialApp(
      title: 'WorldBase',
      debugShowCheckedModeBanner: false,
      theme: buildIosTheme(),
      darkTheme: buildDawnDarkTheme(),
      themeMode: display.theme,
      // 全局默认文字样式:覆盖所有弹层/对话框(Cupertino 弹层无 Material 祖先时
      // 文字会退化为红色+黄色下划线的调试样式),统一为普通正文样式。
      builder: (context, child) {
        final dark = Theme.of(context).brightness == Brightness.dark;
        return DefaultTextStyle(
          style: TextStyle(
            fontSize: 15,
            color: dark ? const Color(0xFFECEDF2) : iosLabel,
            letterSpacing: -0.3,
            fontFamilyFallback: const [
              'SF Pro Text',
              'PingFang SC',
              'Helvetica Neue',
            ],
          ),
          child: ChatFontSize(
            size: display.chatFontSize,
            child: child ?? const SizedBox.shrink(),
          ),
        );
      },
      home: home,
    );
  }
}
