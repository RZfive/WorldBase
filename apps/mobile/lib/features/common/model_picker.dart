import 'package:flutter/cupertino.dart';

import '../../core/glass.dart';
import '../../core/workbench.dart';
import '../../core/providers.dart';

/// 供应商/模型快速切换弹层。
///
/// [imageOnly] 为 true 时仅列出具备生图/编辑能力的供应商与模型（绘图用）；
/// [imageMode] 可进一步限定为 `generate` 或 `edit`，避免把仅支持编辑的
/// 模型提交到生成接口（反之亦然）。
/// 选中后回调 (providerId, model, providerName)，providerId 为 null 表示默认。
Future<void> showModelPickerSheet(
  BuildContext context, {
  required void Function(
    String? providerId,
    String? model,
    String? providerName,
  )
  onSelected,
  String? selectedProviderId,
  String? selectedModel,
  Map<String, dynamic>? cachedConfig,
  VoidCallback? onAddProvider,
  bool imageOnly = false,
  String? imageMode,
  String title = '选择供应商与模型',
}) async {
  Map<String, dynamic> config;
  try {
    config = cachedConfig ?? await HarnessClient.instance.listProviders();
  } catch (_) {
    if (!context.mounted) return;
    await showCupertinoDialog<void>(
      context: context,
      builder: (ctx) => CupertinoAlertDialog(
        title: const Text('无法加载模型'),
        content: const Text('请检查本机引擎连接，稍后重试。'),
        actions: [
          CupertinoDialogAction(
            isDefaultAction: true,
            onPressed: () => Navigator.pop(ctx),
            child: const Text('好'),
          ),
        ],
      ),
    );
    return;
  }
  final list = (config['providers'] as List? ?? [])
      .map((e) => ProviderEntry.fromJson((e as Map).cast<String, dynamic>()))
      .toList();

  bool supportsImage(ModelInfo model) {
    if (imageMode == 'generate') return model.imageGeneration;
    if (imageMode == 'edit') return model.imageEditing;
    return model.imageGeneration || model.imageEditing;
  }

  if (!context.mounted) return;
  final p = DawnPalette.of(context);
  var query = '';
  final count = list.fold<int>(0, (total, item) => total + item.models.length);
  final add = await showCupertinoModalPopup<bool>(
    context: context,
    builder: (ctx) => StatefulBuilder(
      builder: (ctx, refresh) {
        final rows = <Widget>[];
        Widget choice(
          String name,
          String subtitle,
          bool selected,
          VoidCallback choose,
        ) {
          return CupertinoButton(
            padding: const EdgeInsets.fromLTRB(12, 11, 12, 11),
            onPressed: () {
              Navigator.pop(ctx, false);
              choose();
            },
            child: Row(
              children: [
                Icon(
                  selected
                      ? CupertinoIcons.check_mark_circled_solid
                      : CupertinoIcons.circle,
                  size: 18,
                  color: selected ? p.indigo : p.ink3,
                ),
                const SizedBox(width: 10),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        name,
                        style: TextStyle(
                          fontSize: 15.5,
                          color: p.ink,
                          fontWeight: FontWeight.w500,
                        ),
                      ),
                      if (subtitle.isNotEmpty) ...[
                        const SizedBox(height: 3),
                        Text(
                          subtitle,
                          style: TextStyle(fontSize: 12.5, color: p.ink2),
                        ),
                      ],
                    ],
                  ),
                ),
              ],
            ),
          );
        }

        if (query.isEmpty) {
          final active = list
              .where((entry) => entry.id == config['activeProviderId'])
              .firstOrNull;
          rows.add(
            WorkbenchPanel(
              child: choice(
                '跟随默认设置',
                [
                  active?.name,
                  active?.activeModel,
                ].whereType<String>().where((s) => s.isNotEmpty).join(' · '),
                selectedProviderId == null,
                () => onSelected(null, null, null),
              ),
            ),
          );
        }
        for (final item in list) {
          final models = item.models
              .where(
                (model) =>
                    (!imageOnly || supportsImage(model)) &&
                    '${item.name} ${model.id}'.toLowerCase().contains(query),
              )
              .toList();
          if (query.isNotEmpty && models.isEmpty) continue;
          rows.add(
            WorkbenchCaption(
              '${item.name} · ${protocolLabel(item.apiProtocol)}',
            ),
          );
          if (models.isEmpty) {
            if (item.models.isEmpty && imageOnly && item.imageGeneration) {
              rows.add(
                WorkbenchPanel(
                  child: choice(
                    '使用默认图片模型',
                    '',
                    item.id == selectedProviderId,
                    () => onSelected(item.id, null, item.name),
                  ),
                ),
              );
            } else {
              rows.add(
                Padding(
                  padding: const EdgeInsets.fromLTRB(6, 2, 6, 12),
                  child: Text(
                    imageOnly
                        ? '请在供应商的模型设置中启用图片${imageMode == 'edit' ? '编辑' : '生成'}。'
                        : '还没有添加模型。',
                    style: TextStyle(fontSize: 13.5, color: p.ink2),
                  ),
                ),
              );
            }
            continue;
          }
          for (final m in models) {
            final selected =
                m.id == selectedModel && item.id == selectedProviderId;
            final label = [
              if (m.id == item.activeModel) '默认',
              if (m.contextWindowK > 0) '${m.contextWindowK}K',
              if (m.imageGeneration) '生图',
              if (m.imageEditing) '编辑',
            ].join(' · ');
            rows.add(
              DecoratedBox(
                decoration: BoxDecoration(
                  color: selected
                      ? p.indigo.withValues(alpha: .08)
                      : p.ink.withValues(alpha: .025),
                  borderRadius: BorderRadius.vertical(
                    top: m == models.first
                        ? const Radius.circular(16)
                        : Radius.zero,
                    bottom: m == models.last
                        ? const Radius.circular(16)
                        : Radius.zero,
                  ),
                ),
                child: Column(
                  children: [
                    if (m != models.first) const WorkbenchDivider(inset: 42),
                    choice(
                      m.id,
                      label,
                      selected,
                      () => onSelected(item.id, m.id, item.name),
                    ),
                  ],
                ),
              ),
            );
          }
        }
        if (rows.isEmpty) {
          rows.add(
            Padding(
              padding: const EdgeInsets.all(26),
              child: Text(
                '没有匹配的模型',
                textAlign: TextAlign.center,
                style: TextStyle(color: p.ink2, fontSize: 14),
              ),
            ),
          );
        }
        return WorkbenchSheet(
          title: title,
          shrink: true,
          fraction: .82,
          footer: onAddProvider == null
              ? null
              : CupertinoButton(
                  onPressed: () => Navigator.pop(ctx, true),
                  child: Text(
                    '添加供应商',
                    style: TextStyle(fontSize: 15, color: p.indigo),
                  ),
                ),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              if (count > 6)
                Padding(
                  padding: const EdgeInsets.fromLTRB(16, 4, 16, 10),
                  child: CupertinoSearchTextField(
                    placeholder: '搜索供应商或模型',
                    onChanged: (v) =>
                        refresh(() => query = v.toLowerCase().trim()),
                  ),
                ),
              Flexible(
                child: ListView.builder(
                  shrinkWrap: true,
                  keyboardDismissBehavior:
                      ScrollViewKeyboardDismissBehavior.onDrag,
                  padding: const EdgeInsets.fromLTRB(16, 6, 16, 14),
                  itemCount: rows.length,
                  itemBuilder: (_, index) => rows[index],
                ),
              ),
            ],
          ),
        );
      },
    ),
  );
  if (add == true && context.mounted) onAddProvider?.call();
}

/// 当前选择的展示芯片（对话页 / 绘图页共用）。
class ModelPickerChip extends StatelessWidget {
  const ModelPickerChip({required this.label, required this.onTap, super.key});

  final String label;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final p = DawnPalette.of(context);
    return WorkbenchButton(
      label: label,
      onTap: onTap,
      child: WorkbenchGlass(
        radius: 18,
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
          child: Row(
            mainAxisSize: MainAxisSize.min,
            children: [
              Flexible(
                child: Text(
                  label,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(fontSize: 13, color: p.ink),
                ),
              ),
              const SizedBox(width: 6),
              Icon(CupertinoIcons.chevron_down, size: 11, color: p.ink2),
            ],
          ),
        ),
      ),
    );
  }
}
