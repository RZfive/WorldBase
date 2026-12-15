import 'dart:ui' show ImageFilter;

import 'package:flutter/cupertino.dart';
import 'package:flutter/material.dart' show Colors, Scaffold;

import 'glass.dart';

Duration workbenchMotion(BuildContext context, int ms) =>
    MediaQuery.disableAnimationsOf(context)
    ? Duration.zero
    : Duration(milliseconds: ms);

class WorkbenchBackground extends StatelessWidget {
  const WorkbenchBackground({super.key, required this.child});

  final Widget child;

  @override
  Widget build(BuildContext context) {
    final dark = DawnPalette.of(context).isDark;
    return DecoratedBox(
      decoration: BoxDecoration(
        gradient: LinearGradient(
          begin: Alignment.topCenter,
          end: Alignment.bottomCenter,
          colors: dark
              ? const [Color(0xff1c1e22), Color(0xff101114)]
              : const [Color(0xffffffff), Color(0xfff6f7f9)],
        ),
      ),
      child: DecoratedBox(
        decoration: BoxDecoration(
          gradient: RadialGradient(
            center: const Alignment(.1, 1.38),
            radius: .76,
            colors: [
              dark ? const Color(0x324452ac) : const Color(0x256e8cf8),
              const Color(0x007184ff),
            ],
          ),
        ),
        child: child,
      ),
    );
  }
}

/// Keep expensive filters off scrolling rows and bubbles.
class WorkbenchGlass extends StatelessWidget {
  const WorkbenchGlass({
    super.key,
    required this.child,
    this.radius = 99,
    this.tint = false,
  });

  final Widget child;
  final double radius;
  final bool tint;

  @override
  Widget build(BuildContext context) {
    final p = DawnPalette.of(context);
    final highContrast = MediaQuery.highContrastOf(context);
    final rounding = BorderRadius.circular(radius);
    final fill = highContrast
        ? p.cardBg
        : p.isDark
        ? (tint ? const Color(0xc038393f) : const Color(0xd3292b30))
        : (tint ? const Color(0xbeedeff3) : const Color(0xdaffffff));
    final content = DecoratedBox(
      decoration: BoxDecoration(
        color: fill,
        borderRadius: rounding,
        border: Border.all(
          color: highContrast
              ? p.ink2
              : p.isDark
              ? const Color(0x3fffffff)
              : const Color(0xecffffff),
          width: .85,
        ),
        gradient: LinearGradient(
          begin: Alignment.topLeft,
          end: Alignment.bottomRight,
          colors: [
            Color.alphaBlend(
              Colors.white.withValues(alpha: p.isDark ? .065 : .2),
              fill,
            ),
            fill,
          ],
        ),
      ),
      child: child,
    );
    return DecoratedBox(
      decoration: BoxDecoration(
        borderRadius: rounding,
        boxShadow: [
          BoxShadow(
            color: p.isDark ? const Color(0x48000000) : const Color(0x1324344f),
            blurRadius: radius == 99 ? 13 : 23,
            offset: const Offset(0, 4),
          ),
          BoxShadow(
            color: p.isDark ? const Color(0x66000000) : const Color(0x14263852),
            blurRadius: 2,
          ),
        ],
      ),
      child: ClipRRect(
        borderRadius: rounding,
        child: highContrast
            ? content
            : BackdropFilter(
                filter: ImageFilter.blur(sigmaX: 18, sigmaY: 18),
                child: content,
              ),
      ),
    );
  }
}

/// An iPhone-sized visible control with a separate 44 pt hit region.
class WorkbenchButton extends StatefulWidget {
  const WorkbenchButton({
    super.key,
    required this.label,
    required this.child,
    required this.onTap,
    this.selected,
  });

  final String label;
  final Widget child;
  final VoidCallback? onTap;
  final bool? selected;

  @override
  State<WorkbenchButton> createState() => _WorkbenchButtonState();
}

class _WorkbenchButtonState extends State<WorkbenchButton> {
  bool _down = false;

  void _press(bool pressed) {
    if (mounted && pressed != _down) setState(() => _down = pressed);
  }

  @override
  Widget build(BuildContext context) => Semantics(
    label: widget.label,
    button: true,
    enabled: widget.onTap != null,
    selected: widget.selected,
    onTap: widget.onTap,
    excludeSemantics: true,
    child: GestureDetector(
      behavior: HitTestBehavior.opaque,
      onTap: widget.onTap,
      onTapDown: widget.onTap == null ? null : (_) => _press(true),
      onTapCancel: () => _press(false),
      onTapUp: (_) => _press(false),
      child: ConstrainedBox(
        constraints: const BoxConstraints(minWidth: 44, minHeight: 44),
        child: Center(
          widthFactor: 1,
          heightFactor: 1,
          child: AnimatedScale(
            scale: _down ? .96 : 1,
            duration: workbenchMotion(context, _down ? 85 : 155),
            curve: Curves.easeOut,
            child: widget.child,
          ),
        ),
      ),
    ),
  );
}

class WorkbenchIcon extends StatelessWidget {
  const WorkbenchIcon({
    super.key,
    required this.label,
    required this.icon,
    required this.onTap,
  });
  final String label;
  final IconData icon;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) => WorkbenchButton(
    label: label,
    onTap: onTap,
    child: WorkbenchGlass(
      child: SizedBox.square(
        dimension: 34,
        child: Icon(icon, size: 18, color: DawnPalette.of(context).ink),
      ),
    ),
  );
}

class WorkbenchPage extends StatelessWidget {
  const WorkbenchPage({
    super.key,
    required this.title,
    required this.child,
    this.action,
    this.maxWidth = 760,
    this.close = false,
    this.footer,
  });

  final String title;
  final Widget child;
  final Widget? action;
  final double maxWidth;
  final bool close;
  final Widget? footer;

  @override
  Widget build(BuildContext context) {
    final p = DawnPalette.of(context);
    return Scaffold(
      backgroundColor: p.cardBg,
      body: WorkbenchBackground(
        child: SafeArea(
          child: Center(
            child: ConstrainedBox(
              constraints: BoxConstraints(maxWidth: maxWidth),
              child: Column(
                children: [
                  Padding(
                    padding: const EdgeInsets.symmetric(
                      horizontal: 9,
                      vertical: 3,
                    ),
                    child: Row(
                      children: [
                        WorkbenchIcon(
                          label: close ? '关闭' : '返回',
                          icon: close
                              ? CupertinoIcons.xmark
                              : CupertinoIcons.chevron_left,
                          onTap: () => Navigator.maybePop(context),
                        ),
                        Expanded(
                          child: Text(
                            title,
                            style: TextStyle(
                              color: p.ink,
                              fontSize: 17,
                              fontWeight: FontWeight.w600,
                            ),
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            textAlign: TextAlign.center,
                          ),
                        ),
                        action ?? const SizedBox(width: 44),
                      ],
                    ),
                  ),
                  Expanded(child: child),
                  ?footer,
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }
}

/// A light, solid surface for scrolling content. Reserve backdrop blur for
/// floating controls so lists remain cheap on a phone.
class WorkbenchPanel extends StatelessWidget {
  const WorkbenchPanel({super.key, required this.child, this.radius = 20});
  final Widget child;
  final double radius;

  @override
  Widget build(BuildContext context) {
    final p = DawnPalette.of(context);
    return Container(
      decoration: BoxDecoration(
        color: p.isDark ? const Color(0xe62a2b31) : const Color(0xfaffffff),
        border: Border.all(
          width: .7,
          color: p.ink.withValues(
            alpha: MediaQuery.highContrastOf(context) ? .32 : .085,
          ),
        ),
        borderRadius: BorderRadius.circular(radius),
        boxShadow: [
          BoxShadow(
            color: p.isDark ? const Color(0x1c000000) : const Color(0x09242f50),
            blurRadius: 15,
            offset: const Offset(0, 4),
          ),
        ],
      ),
      clipBehavior: Clip.antiAlias,
      child: child,
    );
  }
}

class WorkbenchDivider extends StatelessWidget {
  const WorkbenchDivider({super.key, this.inset = 16});
  final double inset;

  @override
  Widget build(BuildContext context) => Container(
    height: 1 / MediaQuery.devicePixelRatioOf(context),
    margin: EdgeInsets.only(left: inset),
    color: DawnPalette.of(context).ink.withValues(alpha: .14),
  );
}

class WorkbenchCaption extends StatelessWidget {
  const WorkbenchCaption(this.text, {super.key, this.action});
  final String text;
  final Widget? action;

  @override
  Widget build(BuildContext context) => Padding(
    padding: const EdgeInsets.only(left: 6, right: 4),
    child: ConstrainedBox(
      constraints: const BoxConstraints(minHeight: 44),
      child: Row(
        children: [
          Expanded(
            child: Text(
              text,
              style: TextStyle(
                color: DawnPalette.of(context).ink2,
                fontSize: 13,
                fontWeight: FontWeight.w600,
              ),
            ),
          ),
          ?action,
        ],
      ),
    ),
  );
}

/// Shared sticky action. The hit target remains usable with the keyboard open.
class WorkbenchSubmit extends StatelessWidget {
  const WorkbenchSubmit({
    super.key,
    required this.title,
    required this.onTap,
    this.busy = false,
    this.error,
    this.icon,
  });
  final String title;
  final VoidCallback? onTap;
  final bool busy;
  final String? error;
  final IconData? icon;

  @override
  Widget build(BuildContext context) {
    final p = DawnPalette.of(context);
    final small =
        MediaQuery.sizeOf(context).height -
            MediaQuery.viewInsetsOf(context).bottom <
        420;
    return Padding(
      padding: EdgeInsets.fromLTRB(18, small ? 2 : 8, 18, small ? 2 : 10),
      child: ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: 480),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            if (error != null)
              Padding(
                padding: const EdgeInsets.only(bottom: 6),
                child: Semantics(
                  liveRegion: true,
                  child: Text(
                    error!,
                    textAlign: TextAlign.center,
                    style: TextStyle(
                      color: CupertinoColors.systemRed.resolveFrom(context),
                      fontSize: 13,
                    ),
                  ),
                ),
              ),
            SizedBox(
              width: double.infinity,
              child: CupertinoButton(
                borderRadius: BorderRadius.circular(28),
                color: const Color(0xff495fe2),
                disabledColor: busy
                    ? const Color(0xff495fe2)
                    : p.ink.withValues(alpha: .13),
                padding: EdgeInsets.symmetric(
                  horizontal: 12,
                  vertical: small ? 9 : 13,
                ),
                onPressed: busy ? null : onTap,
                child: busy
                    ? const CupertinoActivityIndicator(color: Colors.white)
                    : Row(
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          if (icon != null) ...[
                            Icon(icon, size: 17, color: Colors.white),
                            const SizedBox(width: 7),
                          ],
                          Flexible(
                            child: Text(
                              title,
                              textAlign: TextAlign.center,
                              style: TextStyle(
                                fontSize: 16,
                                fontWeight: FontWeight.w600,
                                color: onTap == null ? p.ink2 : Colors.white,
                              ),
                            ),
                          ),
                        ],
                      ),
              ),
            ),
          ],
        ),
      ),
    );
  }
}

/// Form owners may dispose their controllers immediately after this returns.
/// Navigator.push resolves on pop, while the overlay can still be painting.
Future<T?> showWorkbenchForm<T>({
  required BuildContext context,
  required WidgetBuilder builder,
}) async {
  final route = CupertinoModalPopupRoute<T>(
    builder: builder,
    barrierColor: CupertinoDynamicColor.resolve(
      kCupertinoModalBarrierColor,
      context,
    ),
  );
  final value = await Navigator.of(context, rootNavigator: true).push(route);
  await route.completed;
  return value;
}

/// Shared container for sheets launched from any pane. It owns the keyboard
/// and safe-area insets exactly once, regardless of the current window size.
class WorkbenchSheet extends StatelessWidget {
  const WorkbenchSheet({
    super.key,
    required this.title,
    required this.child,
    this.action,
    this.footer,
    this.showClose = true,
    this.fraction = .88,
    this.maxWidth = 560,
    this.shrink = false,
  });
  final String title;
  final Widget child;
  final Widget? action;
  final Widget? footer;
  final double fraction;
  final double maxWidth;
  final bool shrink;
  final bool showClose;

  @override
  Widget build(BuildContext context) {
    final p = DawnPalette.of(context);
    final media = MediaQuery.of(context);
    final wide = media.size.width - media.padding.horizontal >= maxWidth + 40;
    final available =
        (media.size.height - media.viewInsets.vertical - media.padding.vertical)
            .clamp(0.0, double.infinity);
    final height = available < 440 ? available : available * fraction;
    final radius = Radius.circular(available < 300 ? 16 : 26);
    return Padding(
      padding: EdgeInsets.only(bottom: media.viewInsets.bottom),
      child: SafeArea(
        bottom: wide,
        minimum: EdgeInsets.only(bottom: wide && available > 440 ? 14 : 0),
        child: Align(
          alignment: wide ? Alignment.center : Alignment.bottomCenter,
          child: Container(
            width: maxWidth,
            constraints: BoxConstraints(
              maxHeight: height + (wide ? 0 : media.padding.bottom),
            ),
            padding: EdgeInsets.only(bottom: wide ? 0 : media.padding.bottom),
            decoration: BoxDecoration(
              color: p.isDark
                  ? const Color(0xff1c1d22)
                  : const Color(0xfff7f8fb),
              borderRadius: BorderRadius.vertical(
                top: radius,
                bottom: wide ? radius : Radius.zero,
              ),
              border: Border.all(
                color: p.isDark ? const Color(0x22ffffff) : Colors.white,
                width: .7,
              ),
              boxShadow: const [
                BoxShadow(
                  color: Color(0x190c1436),
                  blurRadius: 28,
                  offset: Offset(0, -4),
                ),
              ],
            ),
            clipBehavior: Clip.antiAlias,
            child: MediaQuery.removeViewInsets(
              context: context,
              removeBottom: true,
              child: Column(
                mainAxisSize: MainAxisSize.min,
                children: [
                  if (!wide && available > 320)
                    Container(
                      width: 36,
                      height: 4,
                      margin: const EdgeInsets.only(top: 7),
                      decoration: BoxDecoration(
                        color: p.ink.withValues(alpha: .17),
                        borderRadius: BorderRadius.circular(3),
                      ),
                    ),
                  Padding(
                    padding: const EdgeInsets.symmetric(
                      horizontal: 10,
                      vertical: 4,
                    ),
                    child: Row(
                      children: [
                        if (showClose)
                          WorkbenchIcon(
                            label: '关闭',
                            icon: CupertinoIcons.xmark,
                            onTap: () => Navigator.maybePop(context),
                          )
                        else
                          const SizedBox(width: 44),
                        Expanded(
                          child: Text(
                            title,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            textAlign: TextAlign.center,
                            style: TextStyle(
                              color: p.ink,
                              fontWeight: FontWeight.w600,
                              fontSize: 17,
                            ),
                          ),
                        ),
                        action ?? const SizedBox(width: 44),
                      ],
                    ),
                  ),
                  Flexible(
                    fit: shrink ? FlexFit.loose : FlexFit.tight,
                    child: child,
                  ),
                  ?footer,
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }
}
