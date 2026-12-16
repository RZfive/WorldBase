import 'package:flutter/cupertino.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../core/glass.dart';
import '../../core/ios_ui.dart';
import '../../core/providers.dart';
import '../common/model_picker.dart';
import '../settings/provider_editor.dart';
import 'chat_options.dart';
import 'composer_actions.dart';
import 'workbench_chrome.dart';

Future<void> addChatProvider(BuildContext context, WidgetRef ref) async {
  final entry = await showProviderEditor(context);
  if (!context.mounted || entry == null) return;
  ref
      .read(chatTargetProvider.notifier)
      .set(
        ChatTarget(
          providerId: entry.id,
          model: entry.activeModel,
          providerName: entry.name,
        ),
      );
  await ref.read(providersProvider.notifier).refresh();
}

class ChatComposer extends ConsumerWidget {
  const ChatComposer({
    super.key,
    required this.controller,
    required this.focusNode,
    required this.onSend,
    required this.onAttach,
    required this.onTools,
    this.onStop,
    this.attachments,
    this.error,
    this.importing = false,
    this.submitting = false,
    this.empty = false,
    this.reasoningFallback = false,
  });

  final TextEditingController controller;
  final FocusNode focusNode;
  final VoidCallback onSend;
  final VoidCallback onAttach;
  final VoidCallback onTools;
  final VoidCallback? onStop;
  final Widget? attachments;
  final String? error;
  final bool importing;
  final bool submitting;
  final bool empty;
  final bool reasoningFallback;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final p = DawnPalette.of(context);
    final busy = onStop != null;
    final target = ref.watch(chatTargetProvider);
    final switches = ref.watch(chatSwitchesProvider);
    final config = ref.watch(providersProvider).value;
    final agent = ref.watch(selectedAgentProvider);
    final selected =
        target.providerId ?? agent?.providerId ?? config?['activeProviderId'];
    final providers = (config?['providers'] as List? ?? []).whereType<Map>();
    final active = providers
        .where((item) => item['id'] == selected)
        .firstOrNull;
    final model =
        [
          target.model,
          agent?.modelId,
          active?['activeModel'] as String?,
          target.providerName,
          active?['name'] as String?,
        ].whereType<String>().where((s) => s.isNotEmpty).firstOrNull ??
        (config != null && providers.isEmpty ? '添加供应商' : '默认模型');
    final hasOptions = switches.reviewApprovals || switches.enableThinking;
    final mode = switches.reviewApprovals
        ? '帮我审批'
        : switches.enableThinking
        ? '思考'
        : '设置';
    final settingsColor = hasOptions ? p.indigo : p.ink2;

    void models() {
      focusNode.unfocus();
      if (config != null && providers.isEmpty) {
        addChatProvider(context, ref);
        return;
      }
      showModelPickerSheet(
        context,
        cachedConfig: config,
        onAddProvider: () => addChatProvider(context, ref),
        title: '选择模型',
        selectedProviderId: target.providerId,
        selectedModel: target.model,
        onSelected: (id, model, name) {
          if (!context.mounted) return;
          ref
              .read(chatTargetProvider.notifier)
              .set(
                ChatTarget(providerId: id, model: model, providerName: name),
              );
        },
      );
    }

    void options() {
      focusNode.unfocus();
      showCupertinoModalPopup<void>(
        context: context,
        builder: (_) => const ChatOptions(),
      );
    }

    return LayoutBuilder(
      builder: (context, box) {
        final narrow = box.maxWidth < 350;
        final short = box.maxHeight < 152;
        final inline = box.maxHeight < 92;
        final scale = MediaQuery.textScalerOf(context).scale(14) / 14;
        final showLabels = !busy && box.maxWidth >= 380 && scale < 1.3;
        final showOptionLabel =
            showLabels && (hasOptions || box.maxWidth >= 430);
        final showToolLabel =
            showLabels && (!switches.reviewApprovals || box.maxWidth >= 420);
        final input = CupertinoTextField(
          key: const ValueKey('local-input'),
          controller: controller,
          focusNode: focusNode,
          placeholder: busy
              ? '补充信息或纠正方向…'
              : empty && !inline
              ? '试试说「帮我做个旅行清单」'
              : '给 WorldBase 发消息',
          placeholderStyle: TextStyle(
            color: p.ink2.withValues(alpha: .85),
            fontSize: 16,
            height: 1.4,
          ),
          style: TextStyle(fontSize: 16, height: 1.4, color: p.ink),
          padding: EdgeInsets.symmetric(
            horizontal: inline ? 6 : 10,
            vertical: short ? 5 : 9,
          ),
          decoration: const BoxDecoration(),
          minLines: 1,
          maxLines: short
              ? 1
              : box.maxHeight < 230
              ? 2
              : 5,
          keyboardType: TextInputType.multiline,
          textInputAction: TextInputAction.newline,
          onTapOutside: (_) => focusNode.unfocus(),
        );
        final send = ValueListenableBuilder<TextEditingValue>(
          valueListenable: controller,
          builder: (context, value, _) {
            final ready =
                !importing &&
                !submitting &&
                (value.text.trim().isNotEmpty || attachments != null) &&
                (!busy ||
                    (attachments == null &&
                        ref.read(chatProvider.notifier).activeStreamId !=
                            null));
            return Semantics(
              label: busy ? '发送补充说明' : '发送',
              child: DawnSendButton(onTap: ready ? onSend : null),
            );
          },
        );
        final attach = ComposerAttachmentButton(
          key: const ValueKey('chat-attach'),
          onTap: busy || importing ? null : onAttach,
        );
        final stop = WorkbenchButton(
          label: '停止本轮',
          onTap: onStop,
          child: Container(
            width: 32,
            height: 32,
            decoration: BoxDecoration(shape: BoxShape.circle, color: p.ink),
            child: Icon(CupertinoIcons.stop_fill, size: 15, color: p.cardBg),
          ),
        );
        final actions = Row(
          children: [
            attach,
            WorkbenchButton(
              key: const ValueKey('chat-tools'),
              label: '工具库',
              onTap: onTools,
              child: Row(
                mainAxisSize: MainAxisSize.min,
                children: [
                  Icon(CupertinoIcons.sparkles, size: 19, color: p.ink2),
                  if (showToolLabel) ...[
                    const SizedBox(width: 5),
                    Text(
                      '工具',
                      style: TextStyle(
                        fontSize: 13,
                        color: p.ink2,
                        fontWeight: FontWeight.w500,
                      ),
                    ),
                  ],
                ],
              ),
            ),
            SizedBox(width: showToolLabel ? 8 : 2),
            Expanded(
              child: WorkbenchButton(
                key: const ValueKey('chat-model-selector'),
                label: '选择模型，$model',
                onTap: models,
                child: _ModelLabel(model),
              ),
            ),
            if (showOptionLabel) const SizedBox(width: 6),
            WorkbenchButton(
              key: const ValueKey('chat-options'),
              label: hasOptions ? '对话设置，$mode' : '对话设置',
              onTap: options,
              child: AnimatedContainer(
                duration: workbenchMotion(context, 160),
                padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 6),
                decoration: BoxDecoration(
                  color: p.indigo.withValues(alpha: hasOptions ? .11 : 0),
                  borderRadius: BorderRadius.circular(13),
                ),
                child: Row(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Icon(
                      switches.reviewApprovals
                          ? CupertinoIcons.checkmark_shield
                          : CupertinoIcons.slider_horizontal_3,
                      size: 18,
                      color: settingsColor,
                    ),
                    if (showOptionLabel) ...[
                      const SizedBox(width: 5),
                      Text(
                        mode,
                        style: TextStyle(
                          fontSize: 13,
                          fontWeight: FontWeight.w500,
                          color: settingsColor,
                        ),
                      ),
                    ],
                  ],
                ),
              ),
            ),
            if (busy) stop,
            send,
          ],
        );
        return Padding(
          padding: EdgeInsets.fromLTRB(
            narrow ? 10 : 14,
            0,
            narrow ? 10 : 14,
            short ? 2 : 5,
          ),
          child: WorkbenchGlass(
            radius: 26,
            child: SingleChildScrollView(
              reverse: true,
              primary: false,
              padding: EdgeInsets.fromLTRB(6, short ? 3 : 7, 6, short ? 3 : 5),
              child: Column(
                mainAxisSize: MainAxisSize.min,
                children: [
                  ?attachments,
                  if (reasoningFallback)
                    Semantics(
                      liveRegion: true,
                      child: Padding(
                        padding: const EdgeInsets.symmetric(
                          horizontal: 10,
                          vertical: 4,
                        ),
                        child: Text(
                          '供应商未接受持续推理，本轮已切换为普通推理。',
                          style: TextStyle(fontSize: 12, color: p.ink2),
                        ),
                      ),
                    ),
                  if (importing || error != null)
                    Padding(
                      padding: const EdgeInsets.symmetric(
                        horizontal: 10,
                        vertical: 4,
                      ),
                      child: Row(
                        children: [
                          if (importing)
                            const CupertinoActivityIndicator(radius: 6)
                          else
                            const Icon(
                              CupertinoIcons.exclamationmark_circle,
                              color: iosRed,
                              size: 15,
                            ),
                          const SizedBox(width: 5),
                          Expanded(
                            child: Text(
                              importing ? '正在读取附件…' : error!,
                              maxLines: 2,
                              overflow: TextOverflow.ellipsis,
                              style: TextStyle(
                                fontSize: 12,
                                color: importing ? p.ink2 : iosRed,
                              ),
                            ),
                          ),
                        ],
                      ),
                    ),
                  if (inline)
                    Row(
                      children: [
                        attach,
                        Expanded(child: input),
                        if (busy) stop,
                        send,
                      ],
                    )
                  else ...[
                    input,
                    actions,
                  ],
                ],
              ),
            ),
          ),
        );
      },
    );
  }
}

class _ModelLabel extends StatelessWidget {
  const _ModelLabel(this.model);

  final String model;

  @override
  Widget build(BuildContext context) {
    final p = DawnPalette.of(context);
    return Container(
      constraints: const BoxConstraints(maxWidth: 218),
      decoration: BoxDecoration(
        color: p.ink.withValues(alpha: .052),
        borderRadius: BorderRadius.circular(16),
      ),
      padding: const EdgeInsets.symmetric(horizontal: 9, vertical: 6),
      child: LayoutBuilder(
        builder: (context, box) {
          // Keep the picker recognizable when Stop and Send share a narrow row.
          final unit = MediaQuery.textScalerOf(context).scale(13);
          final textWidth = box.maxWidth - 15;
          if (textWidth < 2 * unit) {
            return Icon(CupertinoIcons.cube, size: 17, color: p.ink2);
          }
          return Row(
            mainAxisSize: MainAxisSize.min,
            children: [
              Flexible(
                child: Text(
                  textWidth < 4 * unit ? '模型' : model,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(
                    fontSize: 13,
                    fontWeight: FontWeight.w500,
                    color: p.ink,
                  ),
                ),
              ),
              const SizedBox(width: 4),
              Icon(CupertinoIcons.chevron_down, size: 11, color: p.ink2),
            ],
          );
        },
      ),
    );
  }
}
