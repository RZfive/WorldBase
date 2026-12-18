import 'dart:math' as math;
import 'dart:ui' show DisplayFeature, DisplayFeatureType;

import 'package:flutter/cupertino.dart';
import 'package:flutter/material.dart' show Colors;

import '../../core/glass.dart';
import '../../core/ios_ui.dart';
import '../../core/workbench.dart';

export '../../core/workbench.dart';

/// Logical sizes after removing the device safe area. Neither orientation nor
/// a model name identifies a wide window (multitasking can change either).
class WorkbenchLayout {
  const WorkbenchLayout._(this.sidebar, this.gutter, this.separated);

  final double sidebar;
  final double gutter;
  final bool separated;
  bool get split => sidebar > 0;
  // Leave at least 336 points for the composer, including when a side
  // status bar consumes part of the inner display.
  static const splitAt = 580.0;

  factory WorkbenchLayout.resolve(
    Size safeSize, {
    EdgeInsets insets = EdgeInsets.zero,
    List<DisplayFeature> features = const [],
    bool collapsed = false,
  }) {
    for (final feature in features) {
      final bounds = feature.bounds;
      if ((feature.type == DisplayFeatureType.hinge ||
              feature.type == DisplayFeatureType.fold) &&
          bounds.height >= safeSize.height * .8 &&
          bounds.width < bounds.height) {
        final left = bounds.left - insets.left;
        final gap = math.max(1.0, bounds.width);
        if (left >= 240 && safeSize.width - left - gap >= 300) {
          return WorkbenchLayout._(left, gap, true);
        }
      }
    }
    if (!collapsed && safeSize.width >= splitAt) {
      return WorkbenchLayout._(
        (safeSize.width * .34).clamp(244.0, 328.0),
        1,
        false,
      );
    }
    return const WorkbenchLayout._(0, 0, false);
  }
}

class WorkbenchBar extends StatelessWidget {
  const WorkbenchBar({
    super.key,
    required this.remote,
    required this.leading,
    required this.onChange,
    required this.onNew,
    this.activity,
  });

  final bool remote;
  final Widget leading;
  final ValueChanged<bool> onChange;
  final VoidCallback onNew;
  final Widget? activity;

  @override
  Widget build(BuildContext context) {
    final p = DawnPalette.of(context);
    Widget tab(bool desktop, String name, IconData icon) {
      final selected = desktop == remote;
      return Expanded(
        child: WorkbenchButton(
          label: name,
          selected: selected,
          onTap: () => onChange(desktop),
          child: Padding(
            padding: const EdgeInsets.symmetric(horizontal: 5),
            child: FittedBox(
              fit: BoxFit.scaleDown,
              child: Row(
                mainAxisSize: MainAxisSize.min,
                children: [
                  Icon(icon, size: 15, color: selected ? iosBlue : p.ink2),
                  const SizedBox(width: 5),
                  Text(
                    name,
                    style: TextStyle(
                      fontSize: 13,
                      color: selected ? p.ink : p.ink2,
                      fontWeight: selected ? FontWeight.w600 : FontWeight.w500,
                    ),
                  ),
                ],
              ),
            ),
          ),
        ),
      );
    }

    return LayoutBuilder(
      builder: (context, constraints) {
        final small = constraints.maxWidth < 350;
        final width = small ? 150.0 : 164.0;
        return Padding(
          padding: EdgeInsets.symmetric(horizontal: small ? 6 : 9, vertical: 3),
          child: Row(
            mainAxisAlignment: MainAxisAlignment.spaceBetween,
            children: [
              SizedBox.square(dimension: 44, child: leading),
              Flexible(
                child: SizedBox(
                  width: width,
                  height: 44,
                  child: Stack(
                    alignment: Alignment.center,
                    children: [
                      WorkbenchGlass(
                        tint: true,
                        child: Container(
                          height: 34,
                          padding: const EdgeInsets.all(2),
                          child: AnimatedAlign(
                            alignment: remote
                                ? Alignment.centerRight
                                : Alignment.centerLeft,
                            duration: workbenchMotion(context, 265),
                            curve: Curves.easeOutCubic,
                            child: FractionallySizedBox(
                              widthFactor: .5,
                              child: DecoratedBox(
                                decoration: BoxDecoration(
                                  color: p.isDark
                                      ? const Color(0xff50525a)
                                      : Colors.white,
                                  borderRadius: BorderRadius.circular(99),
                                  boxShadow: const [
                                    BoxShadow(
                                      color: Color(0x200b192a),
                                      blurRadius: 5,
                                      offset: Offset(0, 1),
                                    ),
                                  ],
                                ),
                                child: const SizedBox.expand(),
                              ),
                            ),
                          ),
                        ),
                      ),
                      Row(
                        children: [
                          tab(
                            false,
                            '本机',
                            CupertinoIcons.device_phone_portrait,
                          ),
                          tab(true, '协作', CupertinoIcons.device_laptop),
                        ],
                      ),
                    ],
                  ),
                ),
              ),
              Row(
                mainAxisSize: MainAxisSize.min,
                children: [
                  ?activity,
                  WorkbenchIcon(
                    key: const ValueKey('new-chat'),
                    label: remote ? '新建协作对话' : '新建本机对话',
                    icon: CupertinoIcons.plus,
                    onTap: onNew,
                  ),
                ],
              ),
            ],
          ),
        );
      },
    );
  }
}

class WorkbenchWelcome extends StatelessWidget {
  const WorkbenchWelcome({super.key, this.title = '今天想做点什么？'});
  final String title;

  @override
  Widget build(BuildContext context) => LayoutBuilder(
    builder: (context, constraints) {
      if (constraints.maxHeight < 54) return const SizedBox.shrink();
      final compact = constraints.maxHeight < 180;
      return Align(
        alignment: const Alignment(0, -.045),
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 24, vertical: 6),
          child: FittedBox(
            fit: BoxFit.scaleDown,
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                if (constraints.maxHeight >= 100) ...[
                  CustomPaint(
                    size: compact ? const Size(43, 35) : const Size(58, 49),
                    painter: const _WordmarkPainter(),
                  ),
                  SizedBox(height: compact ? 6 : 12),
                ],
                Text(
                  title,
                  style: TextStyle(
                    fontSize: compact ? 19 : 23,
                    fontWeight: FontWeight.w600,
                    letterSpacing: -.45,
                    color: DawnPalette.of(context).ink,
                  ),
                ),
              ],
            ),
          ),
        ),
      );
    },
  );
}

/// Vector paths from the approved chat mark, independent of the launcher icon.
class _WordmarkPainter extends CustomPainter {
  const _WordmarkPainter();

  @override
  void paint(Canvas canvas, Size size) {
    canvas.scale(size.width / 108, size.height / 88);
    void ribbon(
      Path path,
      Alignment start,
      Alignment end,
      List<int> colors,
      List<double> stops,
    ) {
      final gradient = LinearGradient(
        begin: start,
        end: end,
        colors: colors.map(Color.new).toList(),
        stops: stops,
      );
      canvas.drawPath(
        path,
        Paint()..shader = gradient.createShader(path.getBounds()),
      );
    }

    ribbon(
      Path()
        ..moveTo(4, 20)
        ..quadraticBezierTo(0, 8, 12.6, 8)
        ..lineTo(22.4, 8)
        ..quadraticBezierTo(29.1, 8, 31.4, 15)
        ..lineTo(45, 54)
        ..lineTo(35, 77)
        ..quadraticBezierTo(28, 77, 25, 68)
        ..close(),
      Alignment.topLeft,
      const Alignment(.04, 1),
      [0xff9ff9fc, 0xff3fbcff, 0xff2866f3],
      [0, .43, 1],
    );
    ribbon(
      Path()
        ..moveTo(25, 68)
        ..lineTo(44, 20)
        ..cubicTo(46, 14, 49, 11, 54, 11)
        ..cubicTo(59, 11, 62, 14, 64, 20)
        ..lineTo(67, 32)
        ..lineTo(53, 64)
        ..cubicTo(46, 82, 30, 83, 25, 68)
        ..close(),
      const Alignment(.68, -.9),
      const Alignment(-.5, .98),
      [0xff677bfa, 0xff304ce2, 0xff283ac4, 0xff5792ff],
      [0, .42, .86, 1],
    );
    ribbon(
      Path()
        ..moveTo(44, 20)
        ..quadraticBezierTo(47, 11, 54, 11)
        ..quadraticBezierTo(61, 11, 64, 20)
        ..lineTo(83, 68)
        ..lineTo(73, 77.2)
        ..quadraticBezierTo(62, 78, 57, 65)
        ..lineTo(46, 36)
        ..quadraticBezierTo(42, 26, 44, 20)
        ..close(),
      const Alignment(-.54, -.9),
      const Alignment(.36, .82),
      [0xffc3d9ff, 0xff79b0ff, 0xff5650f2],
      [0, .49, 1],
    );
    ribbon(
      Path()
        ..moveTo(57, 65)
        ..quadraticBezierTo(63, 70, 68, 55)
        ..lineTo(80, 17)
        ..quadraticBezierTo(82, 8, 92, 8)
        ..lineTo(99, 8)
        ..quadraticBezierTo(108, 8, 105, 18)
        ..lineTo(85, 67)
        ..quadraticBezierTo(81.3, 77, 72, 77)
        ..cubicTo(65, 77, 60, 73, 57, 65)
        ..close(),
      Alignment.topRight,
      const Alignment(-.7, 1),
      [0xffbbbeff, 0xff7d86ff, 0xff4550dc, 0xff3039c6],
      [0, .38, .73, 1],
    );
    canvas.drawPath(
      Path()
        ..moveTo(6, 17)
        ..quadraticBezierTo(4, 10, 14, 10)
        ..lineTo(22, 10)
        ..quadraticBezierTo(27, 10, 29, 16)
        ..moveTo(45, 23)
        ..quadraticBezierTo(51, 6, 61, 16)
        ..moveTo(80, 23)
        ..quadraticBezierTo(82, 10, 91, 10)
        ..lineTo(98, 10),
      Paint()
        ..color = const Color(0xa6ffffff)
        ..style = PaintingStyle.stroke
        ..strokeWidth = 1.5
        ..strokeCap = StrokeCap.round,
    );
  }

  @override
  bool shouldRepaint(covariant _WordmarkPainter oldDelegate) => false;
}
