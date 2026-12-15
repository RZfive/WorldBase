/// Shared phone and unfolded-window controls for settings, tools and chat.
library;

import 'package:flutter/cupertino.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import 'glass.dart';
import 'markdown_renderer.dart';
import 'providers.dart';
import 'workbench.dart';

/// 晨蓝（晨昏主色，原 iOS 系统蓝 #007AFF 的替换）。
const Color iosBlue = Color(0xFF5B6BE0);
const Color iosGreen = Color(0xFF34C759);
const Color iosRed = Color(0xFFFF3B30);
const Color iosOrange = Color(0xFFFF9500);
const Color iosPurple = Color(0xFF9A6BD6);
const Color iosTeal = Color(0xFF30B0C7);
const Color iosIndigo = Color(0xFF5B6BE0);
const Color iosPink = Color(0xFFE8826B);

/// 曦橙（渐变副色）。
const Color dawnCoral = Color(0xFFE8826B);

/// 分组列表背景（薄雾蓝，原冷灰 #F2F2F7 的升温版）。
const Color iosGroupedBg = Color(0xFFEEF0F6);

/// 卡片背景。
const Color iosCardBg = Color(0xFFFFFFFF);

/// 分隔线。
const Color iosSeparator = Color(0xFFE3E5EE);

/// 主文字。
const Color iosLabel = Color(0xFF24252D);

/// 次级文字。
const Color iosSecondaryLabel = Color(0xFF6A6F85);

/// 助手气泡背景（晨昏雾白）。
const Color iosBubbleGray = Color(0xFFF7F8FC);

/// App 全局主题：iOS 观感的浅色 Material 容器（保留 Navigator 能力）。
ThemeData buildIosTheme() {
  final base = ThemeData(
    useMaterial3: true,
    brightness: Brightness.light,
    platform: TargetPlatform.iOS,
    colorScheme: const ColorScheme.light(
      primary: iosBlue,
      onPrimary: Color(0xFFFFFFFF),
      surface: iosCardBg,
      onSurface: iosLabel,
    ),
  );
  return base.copyWith(
    scaffoldBackgroundColor: iosGroupedBg,
    pageTransitionsTheme: const PageTransitionsTheme(
      builders: {
        TargetPlatform.iOS: CupertinoPageTransitionsBuilder(),
        TargetPlatform.macOS: CupertinoPageTransitionsBuilder(),
      },
    ),
    textTheme: base.textTheme.apply(
      bodyColor: iosLabel,
      displayColor: iosLabel,
      fontFamilyFallback: const [
        'SF Pro Text',
        'SF Pro Display',
        'PingFang SC',
        'Helvetica Neue',
      ],
    ),
    dialogTheme: const DialogThemeData(
      backgroundColor: iosCardBg,
      surfaceTintColor: Colors.transparent,
    ),
    splashFactory: NoSplash.splashFactory,
  );
}

/// 晨昏深色主题：夜色蓝紫底,玻璃高光保留(对话主页的深色由 DawnPalette 驱动)。
ThemeData buildDawnDarkTheme() {
  final base = ThemeData(
    useMaterial3: true,
    brightness: Brightness.dark,
    platform: TargetPlatform.iOS,
    colorScheme: const ColorScheme.dark(
      primary: Color(0xFF8B96F0),
      onPrimary: Color(0xFF14161F),
      surface: Color(0xFF1C1E28),
      onSurface: Color(0xFFECEDF2),
    ),
  );
  return base.copyWith(
    scaffoldBackgroundColor: const Color(0xFF14161F),
    pageTransitionsTheme: const PageTransitionsTheme(
      builders: {
        TargetPlatform.iOS: CupertinoPageTransitionsBuilder(),
        TargetPlatform.macOS: CupertinoPageTransitionsBuilder(),
      },
    ),
    textTheme: base.textTheme.apply(
      bodyColor: const Color(0xFFECEDF2),
      displayColor: const Color(0xFFECEDF2),
      fontFamilyFallback: const [
        'SF Pro Text',
        'SF Pro Display',
        'PingFang SC',
        'Helvetica Neue',
      ],
    ),
    dialogTheme: const DialogThemeData(
      backgroundColor: Color(0xFF1C1E28),
      surfaceTintColor: Colors.transparent,
    ),
    splashFactory: NoSplash.splashFactory,
  );
}

class IosNavBar extends StatelessWidget {
  const IosNavBar({
    super.key,
    this.title,
    this.leading,
    this.actions = const [],
    this.bottom,
  });
  final String? title;
  final Widget? leading;
  final List<Widget> actions;
  final Widget? bottom;
  @override
  Widget build(BuildContext context) {
    final p = DawnPalette.of(context);
    final back =
        leading ??
        (Navigator.of(context).canPop()
            ? WorkbenchIcon(
                label: '返回',
                icon: CupertinoIcons.chevron_left,
                onTap: () => Navigator.maybePop(context),
              )
            : const SizedBox(width: 44));
    final compact =
        actions.length > 1 || actions.any((a) => a is! IosIconButton);
    return Column(
      mainAxisSize: MainAxisSize.min,
      children: [
        Padding(
          padding: const EdgeInsets.symmetric(horizontal: 9, vertical: 3),
          child: Row(
            children: [
              back,
              if (compact) const SizedBox(width: 6),
              Expanded(
                child: Text(
                  title ?? '',
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  textAlign: compact ? TextAlign.left : TextAlign.center,
                  style: TextStyle(
                    fontSize: 17,
                    fontWeight: FontWeight.w600,
                    color: p.ink,
                  ),
                ),
              ),
              if (actions.isEmpty)
                const SizedBox(width: 44)
              else
                for (final action in actions)
                  if (action is IosIconButton)
                    action
                  else
                    Flexible(
                      flex: 2,
                      child: Align(
                        alignment: Alignment.centerRight,
                        child: action,
                      ),
                    ),
            ],
          ),
        ),
        ?bottom,
      ],
    );
  }
}

class IosScreen extends StatelessWidget {
  const IosScreen({required this.child, this.navBar, super.key});
  final Widget child;
  final Widget? navBar;
  @override
  Widget build(BuildContext context) => Scaffold(
    backgroundColor: DawnPalette.of(context).cardBg,
    body: WorkbenchBackground(
      child: SafeArea(
        child: Center(
          child: ConstrainedBox(
            constraints: const BoxConstraints(maxWidth: 760),
            child: LayoutBuilder(
              builder: (context, box) => Column(
                children: [
                  if (navBar != null && box.maxHeight > 145) navBar!,
                  Expanded(child: child),
                ],
              ),
            ),
          ),
        ),
      ),
    ),
  );
}

class IosSection extends StatelessWidget {
  const IosSection({
    required this.children,
    this.header,
    this.footer,
    super.key,
  });
  final List<Widget> children;
  final String? header;
  final String? footer;
  @override
  Widget build(BuildContext context) {
    final p = DawnPalette.of(context);
    return Padding(
      padding: const EdgeInsets.symmetric(horizontal: 16),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          if (header != null && header!.trim().isNotEmpty)
            Padding(
              padding: const EdgeInsets.fromLTRB(5, 11, 5, 8),
              child: Text(
                header!,
                style: TextStyle(
                  fontSize: 13.5,
                  fontWeight: FontWeight.w600,
                  color: p.ink2,
                ),
              ),
            ),
          if (children.isNotEmpty)
            WorkbenchPanel(
              child: Column(
                children: [
                  for (var i = 0; i < children.length; i++) ...[
                    if (i > 0)
                      WorkbenchDivider(inset: children[i] is IosRow ? 56 : 16),
                    children[i],
                  ],
                ],
              ),
            ),
          if (footer != null)
            Padding(
              padding: const EdgeInsets.fromLTRB(5, 8, 5, 0),
              child: Text(
                footer!,
                style: TextStyle(fontSize: 12.5, height: 1.48, color: p.ink2),
              ),
            ),
        ],
      ),
    );
  }
}

class IosRow extends StatelessWidget {
  const IosRow({
    required this.icon,
    required this.iconColor,
    required this.title,
    this.subtitle,
    this.trailing,
    this.onTap,
    this.onLongPress,
    super.key,
  });
  final IconData icon;
  final Color iconColor;
  final String title;
  final String? subtitle;
  final Widget? trailing;
  final VoidCallback? onTap;
  final VoidCallback? onLongPress;

  @override
  Widget build(BuildContext context) {
    final p = DawnPalette.of(context);
    final tone = Color.lerp(iconColor, p.ink, p.isDark ? .23 : .20)!;
    final content = Padding(
      padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 11),
      child: Row(
        children: [
          DecoratedBox(
            decoration: BoxDecoration(
              color: iconColor.withValues(alpha: p.isDark ? .16 : .092),
              borderRadius: BorderRadius.circular(10),
            ),
            child: SizedBox.square(
              dimension: 31,
              child: Icon(icon, size: 17, color: tone),
            ),
          ),
          const SizedBox(width: 12),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  title,
                  maxLines: 2,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(
                    fontSize: 15.5,
                    fontWeight: FontWeight.w500,
                    color: p.ink,
                  ),
                ),
                if (subtitle != null && subtitle!.isNotEmpty) ...[
                  const SizedBox(height: 3),
                  Text(
                    subtitle!,
                    style: TextStyle(
                      fontSize: 12.5,
                      height: 1.38,
                      color: p.ink2,
                    ),
                    maxLines: 2,
                    overflow: TextOverflow.ellipsis,
                  ),
                ],
              ],
            ),
          ),
          if (trailing != null) ...[
            const SizedBox(width: 5),
            trailing!,
          ] else if (onTap != null) ...[
            const SizedBox(width: 8),
            Icon(CupertinoIcons.chevron_forward, size: 13, color: p.ink3),
          ],
        ],
      ),
    );
    return GestureDetector(
      onLongPress: onLongPress,
      behavior: HitTestBehavior.opaque,
      child: onTap == null
          ? content
          : CupertinoButton(
              padding: EdgeInsets.zero,
              onPressed: onTap,
              child: content,
            ),
    );
  }
}

class IosIconButton extends StatelessWidget {
  const IosIconButton({
    required this.icon,
    required this.onPressed,
    this.tooltip,
    super.key,
  });
  final IconData icon;
  final VoidCallback? onPressed;
  final String? tooltip;

  @override
  Widget build(BuildContext context) {
    final label =
        tooltip ??
        switch (icon) {
          CupertinoIcons.chevron_left => '返回',
          CupertinoIcons.add_circled || CupertinoIcons.plus => '新建',
          CupertinoIcons.refresh => '刷新',
          CupertinoIcons.square_list => '任务看板',
          CupertinoIcons.person_2_fill => '群组列表',
          _ => '操作',
        };
    return WorkbenchButton(
      label: label,
      onTap: onPressed,
      child: WorkbenchGlass(
        child: SizedBox.square(
          dimension: 34,
          child: Icon(
            icon == CupertinoIcons.add_circled ? CupertinoIcons.plus : icon,
            size: 18,
            color: onPressed == null
                ? DawnPalette.of(context).ink3
                : DawnPalette.of(context).ink,
          ),
        ),
      ),
    );
  }
}

/// 连接状态徽标（右上角小圆点 + 文字）。
class ConnectionBadge extends ConsumerWidget {
  const ConnectionBadge({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final state = ref.watch(connectionProvider);
    final (color, label) = switch (state) {
      HarnessState.connected => (iosGreen, '已连接'),
      HarnessState.connecting => (iosOrange, '连接中'),
      HarnessState.disconnected => (iosRed, '未连接'),
    };
    return Container(
      margin: const EdgeInsets.only(right: 12),
      padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
      decoration: BoxDecoration(
        color: color.withValues(alpha: 0.14),
        borderRadius: BorderRadius.circular(20),
      ),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          Container(
            width: 7,
            height: 7,
            decoration: BoxDecoration(color: color, shape: BoxShape.circle),
          ),
          const SizedBox(width: 5),
          Text(
            label,
            style: TextStyle(
              fontSize: 12,
              fontWeight: FontWeight.w500,
              color: color,
            ),
          ),
        ],
      ),
    );
  }
}

/// iOS Messages 风格聊天气泡。
class IosBubble extends StatelessWidget {
  const IosBubble({
    required this.text,
    required this.isUser,
    this.isStreaming = false,
    this.isGroup = false,
    this.member,
    this.onLongPress,
    super.key,
  });

  final String text;
  final bool isUser;
  final bool isStreaming;
  final bool isGroup;
  final String? member;
  final VoidCallback? onLongPress;

  @override
  Widget build(BuildContext context) {
    final p = DawnPalette.of(context);
    return Align(
      alignment: isUser ? Alignment.centerRight : Alignment.centerLeft,
      child: GestureDetector(
        onLongPress: onLongPress,
        child: Container(
          margin: EdgeInsets.fromLTRB(isUser ? 54 : 17, 6, 16, 6),
          padding: isUser
              ? const EdgeInsets.symmetric(horizontal: 14, vertical: 10)
              : const EdgeInsets.symmetric(vertical: 4),
          decoration: !isUser
              ? null
              : BoxDecoration(
                  color: p.isDark
                      ? const Color(0xff233857)
                      : const Color(0xffe5efff),
                  borderRadius: const BorderRadius.only(
                    topLeft: Radius.circular(19),
                    topRight: Radius.circular(19),
                    bottomLeft: Radius.circular(19),
                    bottomRight: Radius.circular(6),
                  ),
                ),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              if (isGroup && member != null)
                Padding(
                  padding: const EdgeInsets.only(bottom: 6),
                  child: Text(
                    member!,
                    style: TextStyle(
                      fontSize: 13,
                      fontWeight: FontWeight.w600,
                      color: p.indigo,
                    ),
                  ),
                ),
              if (isUser && !text.contains('\n'))
                Text(
                  text,
                  style: TextStyle(fontSize: 16, height: 1.48, color: p.ink),
                )
              else if (text.isNotEmpty)
                MarkdownMessage(
                  data: text,
                  isUser: false,
                  isStreaming: isStreaming,
                ),
              if (isStreaming)
                const Padding(
                  padding: EdgeInsets.only(top: 4),
                  child: CupertinoActivityIndicator(radius: 7),
                ),
            ],
          ),
        ),
      ),
    );
  }
}

class IosChatInputBar extends StatelessWidget {
  const IosChatInputBar({
    required this.controller,
    required this.onSend,
    this.hint = '信息',
    this.onSubmitted,
    this.onChanged,
    this.focusNode,
    this.leading,
    this.enabled = true,
    this.sendEnabled = true,
    super.key,
  });

  final TextEditingController controller;
  final VoidCallback onSend;
  final ValueChanged<String>? onSubmitted;
  final ValueChanged<String>? onChanged;
  final FocusNode? focusNode;
  final Widget? leading;
  final String hint;
  final bool enabled;
  final bool sendEnabled;

  @override
  Widget build(BuildContext context) {
    final p = DawnPalette.of(context);
    return Padding(
      padding: const EdgeInsets.fromLTRB(12, 6, 12, 6),
      child: WorkbenchGlass(
        radius: 26,
        child: Padding(
          padding: const EdgeInsets.all(5),
          child: Row(
            crossAxisAlignment: CrossAxisAlignment.end,
            children: [
              if (leading != null)
                SizedBox.square(dimension: 44, child: Center(child: leading)),
              Expanded(
                child: CupertinoTextField(
                  controller: controller,
                  focusNode: focusNode,
                  enabled: enabled,
                  placeholder: hint,
                  placeholderStyle: TextStyle(fontSize: 16, color: p.ink2),
                  padding: const EdgeInsets.symmetric(
                    horizontal: 9,
                    vertical: 11,
                  ),
                  decoration: const BoxDecoration(),
                  style: TextStyle(fontSize: 16, color: p.ink, height: 1.4),
                  onSubmitted: onSubmitted,
                  onChanged: onChanged,
                  minLines: 1,
                  maxLines:
                      MediaQuery.sizeOf(context).height -
                              MediaQuery.viewInsetsOf(context).bottom <
                          390
                      ? 1
                      : 4,
                ),
              ),
              ValueListenableBuilder<TextEditingValue>(
                valueListenable: controller,
                builder: (_, value, _) => Semantics(
                  label: '发送',
                  child: DawnSendButton(
                    onTap:
                        enabled && sendEnabled && value.text.trim().isNotEmpty
                        ? onSend
                        : null,
                  ),
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

class IosPrimaryButton extends StatelessWidget {
  const IosPrimaryButton({
    required this.label,
    required this.onPressed,
    this.icon,
    super.key,
  });

  final String label;
  final VoidCallback? onPressed;
  final IconData? icon;

  @override
  Widget build(BuildContext context) {
    return CupertinoButton(
      color: const Color(0xff495fe2),
      foregroundColor: Colors.white,
      borderRadius: BorderRadius.circular(26),
      padding: const EdgeInsets.symmetric(horizontal: 18, vertical: 12),
      onPressed: onPressed,
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          if (icon != null) ...[Icon(icon, size: 16), const SizedBox(width: 6)],
          Text(
            label,
            style: const TextStyle(fontSize: 15, fontWeight: FontWeight.w600),
          ),
        ],
      ),
    );
  }
}

/// iOS 空态视图。
class IosEmptyHint extends StatelessWidget {
  const IosEmptyHint({
    required this.icon,
    required this.title,
    this.subtitle,
    super.key,
  });

  final IconData icon;
  final String title;
  final String? subtitle;

  @override
  Widget build(BuildContext context) {
    final p = DawnPalette.of(context);
    return Center(
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          Icon(icon, size: 30, color: p.ink2),
          const SizedBox(height: 12),
          Text(
            title,
            style: TextStyle(
              fontSize: 17,
              fontWeight: FontWeight.w600,
              letterSpacing: -0.4,
              color: p.ink,
            ),
          ),
          if (subtitle != null) ...[
            const SizedBox(height: 4),
            Text(
              subtitle!,
              textAlign: TextAlign.center,
              style: TextStyle(fontSize: 13, color: p.ink2),
            ),
          ],
        ],
      ),
    );
  }
}

/// Cupertino 右滑返回路由。
PageRouteBuilder cupertinoRoute(Widget page) {
  return PageRouteBuilder(
    pageBuilder: (_, _, _) => page,
    transitionsBuilder: (_, animation, _, child) => SlideTransition(
      position: Tween(
        begin: const Offset(1, 0),
        end: Offset.zero,
      ).animate(CurvedAnimation(parent: animation, curve: Curves.easeOutCubic)),
      child: child,
    ),
    transitionDuration: const Duration(milliseconds: 320),
    reverseTransitionDuration: const Duration(milliseconds: 280),
  );
}

/// 抽屉/子页通用容器（分组底,跟随深浅色）。
class IosDrawer extends StatelessWidget {
  const IosDrawer({required this.child, super.key});

  final Widget child;

  @override
  Widget build(BuildContext context) {
    return Drawer(
      backgroundColor: DawnPalette.of(context).groupedBg,
      shape: const RoundedRectangleBorder(),
      child: child,
    );
  }
}
