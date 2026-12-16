import 'package:flutter/cupertino.dart';

import '../../core/glass.dart';
import '../../core/workbench.dart';

/// Compact glyphs share a 44-point touch target with the other chat actions.
class ComposerAttachmentButton extends StatelessWidget {
  const ComposerAttachmentButton({
    super.key,
    required this.onTap,
    this.label = '添加附件',
  });

  final VoidCallback? onTap;
  final String label;

  @override
  Widget build(BuildContext context) {
    final p = DawnPalette.of(context);
    return WorkbenchButton(
      label: label,
      onTap: onTap,
      child: AnimatedContainer(
        duration: workbenchMotion(context, 160),
        width: 30,
        height: 30,
        decoration: BoxDecoration(
          shape: BoxShape.circle,
          color: p.ink.withValues(alpha: onTap == null ? .04 : .08),
        ),
        child: Icon(
          CupertinoIcons.plus,
          size: 18,
          color: onTap == null ? p.ink3 : p.ink2,
        ),
      ),
    );
  }
}
