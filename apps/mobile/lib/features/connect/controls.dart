import 'package:flutter/cupertino.dart';
import 'package:flutter/services.dart';
import 'package:mobile_scanner/mobile_scanner.dart';

import '../../core/connect.dart';
import '../../core/glass.dart';
import '../../core/ios_ui.dart';

Future<bool> connectConfirm(
  BuildContext context,
  String title,
  String detail,
  String action, {
  bool destructive = false,
}) async =>
    await showCupertinoDialog<bool>(
      context: context,
      builder: (ctx) => CupertinoAlertDialog(
        title: Text(title),
        content: Text(detail),
        actions: [
          CupertinoDialogAction(
            onPressed: () => Navigator.pop(ctx, false),
            child: const Text('取消'),
          ),
          CupertinoDialogAction(
            isDestructiveAction: destructive,
            onPressed: () => Navigator.pop(ctx, true),
            child: Text(action),
          ),
        ],
      ),
    ) ??
    false;

Future<String?> askConnectText(
  BuildContext context,
  String label, {
  String? hint,
  int maxLength = 60,
  String submit = '确定',
}) async {
  var value = '';
  return showCupertinoDialog<String>(
    context: context,
    builder: (ctx) => CupertinoAlertDialog(
      title: Text(label),
      content: Padding(
        padding: const EdgeInsets.only(top: 12),
        child: CupertinoTextField(
          placeholder: hint,
          maxLength: maxLength,
          autofocus: true,
          autocorrect: false,
          onChanged: (v) => value = v.trim(),
        ),
      ),
      actions: [
        CupertinoDialogAction(
          onPressed: () => Navigator.pop(ctx),
          child: const Text('取消'),
        ),
        CupertinoDialogAction(
          onPressed: () => Navigator.pop(ctx, value),
          child: Text(submit),
        ),
      ],
    ),
  );
}

Future<String?> chooseConnectOption(
  BuildContext context,
  String title,
  Map<String, String> choices,
) => showCupertinoModalPopup<String>(
  context: context,
  builder: (ctx) => CupertinoActionSheet(
    title: Text(title),
    actions: [
      for (final option in choices.entries)
        CupertinoActionSheetAction(
          onPressed: () => Navigator.pop(ctx, option.key),
          child: Text(option.value),
        ),
    ],
    cancelButton: CupertinoActionSheetAction(
      onPressed: () => Navigator.pop(ctx),
      child: const Text('取消'),
    ),
  ),
);

class ConnectText extends StatelessWidget {
  const ConnectText(this.message, {super.key, this.error = false});
  final String message;
  final bool error;
  @override
  Widget build(BuildContext context) => Padding(
    padding: const EdgeInsets.fromLTRB(21, 10, 21, 8),
    child: Text(
      message,
      style: TextStyle(
        fontSize: 13,
        height: 1.45,
        color: error ? iosRed : DawnPalette.of(context).ink2,
      ),
    ),
  );
}

class ConnectField extends StatelessWidget {
  const ConnectField(
    this.controller,
    this.label, {
    this.maxLength = 60,
    this.numeric = false,
    this.scan = false,
    this.groupInvite = false,
    this.enabled = true,
    super.key,
  });
  final TextEditingController controller;
  final String label;
  final int maxLength;
  final bool numeric, scan, groupInvite, enabled;
  @override
  Widget build(BuildContext context) => Padding(
    padding: const EdgeInsets.symmetric(vertical: 8, horizontal: 14),
    child: Row(
      children: [
        Expanded(
          child: CupertinoTextField(
            controller: controller,
            placeholder: label,
            autofillHints: scan && !groupInvite
                ? const [AutofillHints.oneTimeCode]
                : null,
            decoration: null,
            autocorrect: false,
            enableSuggestions: false,
            enabled: enabled,
            maxLength: maxLength,
            keyboardType: numeric ? TextInputType.number : TextInputType.text,
            inputFormatters: numeric
                ? [FilteringTextInputFormatter.digitsOnly]
                : null,
            padding: const EdgeInsets.symmetric(vertical: 9),
            clearButtonMode: OverlayVisibilityMode.editing,
          ),
        ),
        if (scan)
          IosIconButton(
            icon: CupertinoIcons.viewfinder,
            tooltip: '扫码填入',
            onPressed: () async {
              if (!enabled) return;
              final result = await Navigator.of(context).push<String>(
                CupertinoPageRoute(
                  builder: (_) => _ScanPage(groupInvite: groupInvite),
                ),
              );
              if (context.mounted && result != null) controller.text = result;
            },
          ),
      ],
    ),
  );
}

// Never open a URL, change origins, sign in, or submit a claim from a camera
// callback. Only the dedicated group field recognizes the website fragment.
const officialGroupPrefix = 'https://worldbase.world/account#group=';

String? parseGroupInvite(String? source) {
  final value = source?.trim();
  if (value == null || value.length > 128) return null;
  return parseConnectCode(
    value.startsWith(officialGroupPrefix)
        ? value.substring(officialGroupPrefix.length)
        : value,
  );
}

String? parseConnectCode(String? source) {
  final code = source?.trim().replaceAll(RegExp(r'[-\s]'), '').toUpperCase();
  if (code == null || !RegExp(r'^[0-9A-F]{20}$').hasMatch(code)) return null;
  return [for (var i = 0; i < 20; i += 4) code.substring(i, i + 4)].join('-');
}

String? parseRecoveryCode(String? source) {
  final code = source?.trim();
  // A 64-byte base64url seed has 86 characters, without padding.
  if (code == null ||
      !RegExp(r'^WBPQ1-[A-Za-z0-9_-]{85}[AQgw]$').hasMatch(code)) {
    return null;
  }
  return code;
}

Future<String?> scanRecoveryCode(BuildContext context) => Navigator.of(context)
    .push<String>(
      CupertinoPageRoute(builder: (_) => const _ScanPage(recovery: true)),
    );

class _ScanPage extends StatefulWidget {
  const _ScanPage({this.recovery = false, this.groupInvite = false});
  final bool recovery, groupInvite;
  @override
  State<_ScanPage> createState() => _ScanState();
}

class _ScanState extends State<_ScanPage> {
  bool _finished = false;
  @override
  Widget build(BuildContext context) => IosScreen(
    navBar: const IosNavBar(title: '扫描 WorldBase 二维码'),
    child: Column(
      children: [
        Expanded(
          child: MobileScanner(
            errorBuilder: (_, _) =>
                const Center(child: ConnectText('相机不可用，请返回手动输入。')),
            onDetect: (capture) {
              if (!mounted ||
                  _finished ||
                  ModalRoute.of(context)?.isCurrent != true) {
                return;
              }
              for (final value in capture.barcodes) {
                if (value.format != BarcodeFormat.qrCode) continue;
                final code = widget.recovery
                    ? parseRecoveryCode(value.rawValue)
                    : widget.groupInvite
                    ? parseGroupInvite(value.rawValue)
                    : parseConnectCode(value.rawValue);
                if (code == null) continue;
                _finished = true;
                Navigator.of(context).pop(code);
                return;
              }
            },
          ),
        ),
        ConnectText(
          widget.recovery
              ? '仅扫描自己设备上显示的 WorldBase 恢复码。'
              : widget.groupInvite
              ? '扫描 WorldBase 官方在线群二维码，返回后确认加入。'
              : '仅识别 WorldBase 的一次性邀请码，扫码后还需要确认。',
        ),
      ],
    ),
  );
}

class ConnectCodeCard extends StatelessWidget {
  const ConnectCodeCard(this.code, {super.key});
  final GroupJson code;
  @override
  Widget build(BuildContext context) => IosSection(
    header:
        '${linkPurposes[code['purpose']]} · ${displayTime(code['expiresAt'])} 前有效',
    footer: '仅发给目标设备。对方提交后，请在本页核对其安全码。',
    children: [
      IosRow(
        icon: CupertinoIcons.doc_on_doc,
        iconColor: iosIndigo,
        title: code['code'],
        subtitle: '轻点复制一次性代码',
        onTap: () => Clipboard.setData(ClipboardData(text: code['code'])),
      ),
    ],
  );
}

/// A permission prompt can remove a list row or change the scroll position.
/// Keep the result visible even when the row has scrolled off screen.
Widget? connectFeedback(String? error, String? notice, VoidCallback close) {
  final text = error ?? notice;
  if (text == null) return null;
  return Semantics(
    liveRegion: true,
    child: Row(
      children: [
        Expanded(
          child: ConstrainedBox(
            constraints: const BoxConstraints(maxHeight: 84),
            child: SingleChildScrollView(
              primary: false,
              child: ConnectText(text, error: error != null),
            ),
          ),
        ),
        IosIconButton(
          icon: CupertinoIcons.xmark,
          tooltip: '关闭提示',
          onPressed: close,
        ),
      ],
    ),
  );
}
