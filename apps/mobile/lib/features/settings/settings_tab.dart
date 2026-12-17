import 'dart:convert';

import 'package:flutter/cupertino.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../core/glass.dart';
import '../../core/ios_ui.dart';
import '../../core/memory_compaction.dart';
import '../../core/providers.dart';
import '../../core/workbench.dart';
import '../../core/markdown_renderer.dart';
import '../common/model_picker.dart';
import '../chat/group_page.dart';
import 'application_catalog_page.dart';
import 'daily_suggestions_page.dart';
import 'provider_editor.dart';
import 'redaction_section.dart';

export 'provider_editor.dart' show showProviderEditor;

/// 我的 Tab：设置层级与 Electron 桌面端一致（降级项除外）：
/// 模型供应商 / 用量统计 / MCP 服务 / 技能 / Agent 工作区 / 定时任务 / 通用与关于。
class SettingsTab extends ConsumerWidget {
  const SettingsTab({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final config = ref.watch(providersProvider);
    final providers = (config.value?['providers'] as List? ?? const [])
        .whereType<Map>();
    final active = providers
        .where((p) => p['id'] == config.value?['activeProviderId'])
        .firstOrNull;
    final name = [
      active?['name'],
      active?['activeModel'],
    ].whereType<String>().where((s) => s.isNotEmpty).join(' · ');
    return IosScreen(
      navBar: const IosNavBar(title: '我的'),
      child: LayoutBuilder(
        builder: (context, box) {
          final first = Column(
            children: [
              IosSection(
                header: '模型与助手',
                children: [
                  SettingsEntry(
                    icon: CupertinoIcons.cloud,
                    iconColor: iosIndigo,
                    title: '模型供应商',
                    subtitle: name.isNotEmpty
                        ? name
                        : providers.isEmpty
                        ? '添加密钥，选择模型'
                        : '管理已连接的服务',
                    page: const ProvidersPage(),
                  ),
                  const SettingsEntry(
                    icon: CupertinoIcons.person_2,
                    iconColor: iosTeal,
                    title: 'Agent 工作区',
                    subtitle: '助手、群聊与长期记忆',
                    page: AgentWorkspacePage(),
                  ),
                  const SettingsEntry(
                    icon: CupertinoIcons.chart_pie,
                    iconColor: iosBlue,
                    title: '用量统计',
                    page: UsagePage(),
                  ),
                ],
              ),
              const SizedBox(height: 12),
              const IosSection(
                header: '任务与效率',
                children: [
                  SettingsEntry(
                    icon: CupertinoIcons.doc_text,
                    iconColor: iosOrange,
                    title: '技能',
                    page: SkillsPage(),
                  ),
                  SettingsEntry(
                    icon: CupertinoIcons.alarm,
                    iconColor: iosGreen,
                    title: '定时任务',
                    page: SchedulesPage(),
                  ),
                  SettingsEntry(
                    icon: CupertinoIcons.lightbulb,
                    iconColor: iosPurple,
                    title: '每日推荐',
                    page: DailySuggestionsPage(),
                  ),
                ],
              ),
            ],
          );
          const second = IosSection(
            header: '应用与连接',
            children: [
              SettingsEntry(
                icon: CupertinoIcons.square_grid_2x2,
                iconColor: iosPurple,
                title: '应用目录',
                page: ApplicationCatalogPage(),
              ),
              SettingsEntry(
                icon: CupertinoIcons.cube_box,
                iconColor: iosPink,
                title: 'MCP 服务',
                page: McpPage(),
              ),
              SettingsEntry(
                icon: CupertinoIcons.gear_alt,
                iconColor: iosIndigo,
                title: '通用与关于',
                page: AdvancedPage(),
              ),
            ],
          );
          return ListView(
            padding: const EdgeInsets.fromLTRB(0, 6, 0, 20),
            children: [
              if (box.maxWidth >= 620)
                Row(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Expanded(child: first),
                    const Expanded(child: second),
                  ],
                )
              else ...[
                first,
                const SizedBox(height: 12),
                second,
              ],
            ],
          );
        },
      ),
    );
  }
}

/// 设置入口行（chevron）。
class SettingsEntry extends StatelessWidget {
  const SettingsEntry({
    required this.icon,
    required this.iconColor,
    required this.title,
    required this.page,
    this.subtitle,
    super.key,
  });

  final IconData icon;
  final Color iconColor;
  final String title;
  final String? subtitle;
  final Widget page;

  @override
  Widget build(BuildContext context) {
    final p = DawnPalette.of(context);
    return IosRow(
      icon: icon,
      iconColor: iconColor,
      title: title,
      subtitle: subtitle,
      trailing: Icon(CupertinoIcons.chevron_forward, size: 14, color: p.ink2),
      onTap: () => Navigator.of(context).push(cupertinoRoute(page)),
    );
  }
}

/// 设置子页面容器：大标题 + 返回。
class SettingsSubPage extends StatelessWidget {
  const SettingsSubPage({required this.title, required this.child, super.key});

  final String title;
  final Widget child;

  @override
  Widget build(BuildContext context) {
    return IosScreen(
      navBar: IosNavBar(
        title: title,
        leading: IosIconButton(
          icon: CupertinoIcons.chevron_left,
          onPressed: () => Navigator.of(context).pop(),
        ),
      ),
      child: child,
    );
  }
}

/// 供应商子页。
class ProvidersPage extends StatelessWidget {
  const ProvidersPage({super.key});

  @override
  Widget build(BuildContext context) {
    return SettingsSubPage(
      title: '模型供应商',
      child: ListView(children: const [_ProvidersCard()]),
    );
  }
}

/// Agent 工作区子页（对齐桌面 agent-workspace 分区：Agent / 群组 / 记忆）。
class AgentWorkspacePage extends ConsumerStatefulWidget {
  const AgentWorkspacePage({super.key});

  @override
  ConsumerState<AgentWorkspacePage> createState() => _AgentWorkspacePageState();
}

class _AgentWorkspacePageState extends ConsumerState<AgentWorkspacePage> {
  int _tab = 0;

  @override
  Widget build(BuildContext context) {
    return SettingsSubPage(
      title: 'Agent 工作区',
      child: Column(
        children: [
          Padding(
            padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 6),
            child: CupertinoSlidingSegmentedControl<int>(
              groupValue: _tab,
              children: const {
                0: Padding(
                  padding: EdgeInsets.symmetric(vertical: 5),
                  child: Text('Agent', style: TextStyle(fontSize: 13)),
                ),
                1: Padding(
                  padding: EdgeInsets.symmetric(vertical: 5),
                  child: Text('群聊', style: TextStyle(fontSize: 13)),
                ),
                2: Padding(
                  padding: EdgeInsets.symmetric(vertical: 5),
                  child: Text('记忆', style: TextStyle(fontSize: 13)),
                ),
              },
              onValueChanged: (v) => setState(() => _tab = v ?? 0),
            ),
          ),
          Expanded(
            child: switch (_tab) {
              0 => ListView(children: const [_AgentsCard()]),
              1 => ListView(children: const [_AgentGroupsCard()]),
              _ => ListView(children: const [_MemoryCard()]),
            },
          ),
        ],
      ),
    );
  }
}

/// 用量子页。
class UsagePage extends StatelessWidget {
  const UsagePage({super.key});

  @override
  Widget build(BuildContext context) {
    return SettingsSubPage(
      title: '用量统计',
      child: ListView(children: const [_UsageCard()]),
    );
  }
}

/// 技能子页。
class SkillsPage extends StatelessWidget {
  const SkillsPage({super.key});

  @override
  Widget build(BuildContext context) {
    return SettingsSubPage(
      title: '技能',
      child: ListView(children: const [_SkillsCard()]),
    );
  }
}

/// 定时任务子页。
class SchedulesPage extends StatelessWidget {
  const SchedulesPage({super.key});

  @override
  Widget build(BuildContext context) {
    return SettingsSubPage(
      title: '定时任务',
      child: ListView(children: const [_SchedulesCard()]),
    );
  }
}

/// MCP 子页。
class McpPage extends StatelessWidget {
  const McpPage({super.key});

  @override
  Widget build(BuildContext context) {
    return SettingsSubPage(
      title: 'MCP 服务',
      child: ListView(children: const [_McpCard()]),
    );
  }
}

/// 通用与关于子页。
class AdvancedPage extends ConsumerWidget {
  const AdvancedPage({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final connection = ref.watch(connectionProvider);
    return SettingsSubPage(
      title: '通用与关于',
      child: ListView(
        children: [
          RedactionSection(
            key: ValueKey(connection),
            client: HarnessClient.instance,
          ),
          const SizedBox(height: 12),
          const _AdvancedCard(),
          const SizedBox(height: 14),
        ],
      ),
    );
  }
}

class _ProvidersCard extends ConsumerStatefulWidget {
  const _ProvidersCard();

  @override
  ConsumerState<_ProvidersCard> createState() => _ProvidersCardState();
}

class _ProvidersCardState extends ConsumerState<_ProvidersCard> {
  String? _activeId() =>
      ref.read(providersProvider).value?['activeProviderId'] as String?;

  @override
  Widget build(BuildContext context) {
    final config = ref.watch(providersProvider);
    final p = DawnPalette.of(context);
    final entries = (config.value?['providers'] as List? ?? const [])
        .whereType<Map>()
        .map((m) => ProviderEntry.fromJson(m.cast<String, dynamic>()))
        .toList();
    final activeId = _activeId();
    return Column(
      children: [
        if (config.isLoading)
          const Padding(
            padding: EdgeInsets.all(20),
            child: CupertinoActivityIndicator(),
          ),
        if (config.hasError)
          Center(
            child: CupertinoButton(
              onPressed: () => ref.read(providersProvider.notifier).refresh(),
              child: const Text('无法读取供应商，点按重试'),
            ),
          ),
        if (entries.isNotEmpty)
          IosSection(
            header: '已添加',
            children: [
              for (final item in entries)
                IosRow(
                  icon: CupertinoIcons.cloud,
                  iconColor: item.id == activeId ? p.indigo : p.ink2,
                  title: item.name,
                  subtitle: [
                    protocolLabel(item.apiProtocol),
                    if (item.activeModel.isNotEmpty) item.activeModel,
                    '${item.models.length} 个模型',
                  ].join(' · '),
                  onTap: () => _editProvider(item),
                  onLongPress: () => _showProviderActions(context, item),
                  trailing: Row(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      if (item.id == activeId)
                        Text(
                          '默认',
                          style: TextStyle(fontSize: 12, color: p.indigo),
                        ),
                      WorkbenchButton(
                        label: '管理 ${item.name}',
                        onTap: () => _showProviderActions(context, item),
                        child: Icon(
                          CupertinoIcons.ellipsis,
                          size: 19,
                          color: p.ink2,
                        ),
                      ),
                    ],
                  ),
                ),
            ],
          ),
        const SizedBox(height: 16),
        IosSection(
          footer: entries.isEmpty
              ? '支持 OpenAI Responses、Chat Completions 和 Anthropic Messages。'
              : '点按服务可编辑模型。更多操作可切换默认供应商。',
          children: [
            IosRow(
              icon: CupertinoIcons.add,
              iconColor: iosBlue,
              title: '添加供应商',
              onTap: () => _editProvider(null),
            ),
          ],
        ),
      ],
    );
  }

  Future<void> _change(ProviderEntry item, {bool delete = false}) async {
    if (delete) {
      final confirmed = await showCupertinoDialog<bool>(
        context: context,
        builder: (ctx) => CupertinoAlertDialog(
          title: Text('删除「${item.name}」？'),
          content: const Text('将移除这项连接及其模型设置，保留已有对话。'),
          actions: [
            CupertinoDialogAction(
              onPressed: () => Navigator.pop(ctx, false),
              child: const Text('取消'),
            ),
            CupertinoDialogAction(
              onPressed: () => Navigator.pop(ctx, true),
              isDestructiveAction: true,
              child: const Text('删除'),
            ),
          ],
        ),
      );
      if (!mounted || confirmed != true) return;
    }
    try {
      if (delete) {
        await HarnessClient.instance.deleteProvider(item.id);
        if (!mounted) return;
        if (ref.read(chatTargetProvider).providerId == item.id) {
          ref.read(chatTargetProvider.notifier).set(const ChatTarget());
        }
      } else {
        await HarnessClient.instance.setActiveProvider(item.id);
      }
      if (mounted) await ref.read(providersProvider.notifier).refresh();
    } catch (_) {
      if (!mounted) return;
      await showCupertinoDialog<void>(
        context: context,
        builder: (ctx) => CupertinoAlertDialog(
          title: const Text('未能更新供应商'),
          content: const Text('请检查本机服务连接后重试。'),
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

  void _showProviderActions(BuildContext context, ProviderEntry p) {
    showCupertinoModalPopup<void>(
      context: context,
      builder: (ctx) => CupertinoActionSheet(
        title: Text(p.name),
        actions: [
          if (p.id != _activeId())
            CupertinoActionSheetAction(
              onPressed: () async {
                Navigator.pop(ctx);
                await _change(p);
              },
              child: const Text('设为默认'),
            ),
          CupertinoActionSheetAction(
            onPressed: () {
              Navigator.pop(ctx);
              _editProvider(p);
            },
            child: const Text('编辑'),
          ),
          CupertinoActionSheetAction(
            isDestructiveAction: true,
            onPressed: () async {
              Navigator.pop(ctx);
              await _change(p, delete: true);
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

  Future<void> _editProvider(ProviderEntry? existing) async {
    final saved = await showProviderEditor(context, existing: existing);
    if (!mounted || saved == null) return;
    final target = ref.read(chatTargetProvider);
    if (target.providerId == saved.id) {
      ref
          .read(chatTargetProvider.notifier)
          .set(
            ChatTarget(
              providerId: saved.id,
              providerName: saved.name,
              model: saved.models.any((m) => m.id == target.model)
                  ? target.model
                  : saved.activeModel,
            ),
          );
    }
    await ref.read(providersProvider.notifier).refresh();
  }
}

class _LoadFailure extends StatelessWidget {
  const _LoadFailure({required this.onRetry});
  final VoidCallback onRetry;
  @override
  Widget build(BuildContext context) => Padding(
    padding: const EdgeInsets.only(top: 16),
    child: IosSection(
      children: [
        IosRow(
          icon: CupertinoIcons.arrow_clockwise,
          iconColor: iosBlue,
          title: '无法读取，点按重试',
          subtitle: '请检查本机引擎是否已连接。',
          onTap: onRetry,
        ),
      ],
    ),
  );
}

class _AgentsCard extends ConsumerStatefulWidget {
  const _AgentsCard();

  @override
  ConsumerState<_AgentsCard> createState() => _AgentsCardState();
}

class _AgentsCardState extends ConsumerState<_AgentsCard> {
  List<AgentDefinition>? _agents;

  @override
  void initState() {
    super.initState();
    _load();
  }

  bool _failed = false;
  Future<void> _load() async {
    try {
      final agents = await HarnessClient.instance.listAgents();
      if (mounted) {
        setState(() {
          _agents = agents;
          _failed = false;
        });
      }
    } catch (_) {
      if (mounted) setState(() => _failed = true);
    }
  }

  @override
  Widget build(BuildContext context) {
    if (_failed) return _LoadFailure(onRetry: _load);
    return IosSection(
      header: '对话助手',
      footer: '在新对话的设置中选择助手。每位助手可以使用独立的模型和提示词。',
      children: [
        if (_agents == null)
          const Padding(
            padding: EdgeInsets.all(16),
            child: CupertinoActivityIndicator(),
          ),
        for (final a in _agents ?? const <AgentDefinition>[])
          IosRow(
            icon: CupertinoIcons.person,
            iconColor: iosTeal,
            title: a.icon.isEmpty ? a.name : '${a.icon} ${a.name}',
            subtitle: a.description.isEmpty ? a.systemPrompt : a.description,
            onTap: () => _editAgent(a),
          ),
        IosRow(
          icon: CupertinoIcons.plus,
          iconColor: iosBlue,
          title: '新建助手',
          onTap: () => _editAgent(null),
        ),
      ],
    );
  }

  Future<void> _editAgent(AgentDefinition? existing) async {
    final p = DawnPalette.of(context);
    final providers = ref.read(providersProvider).value;
    String? selectedModel = existing?.modelId;
    final nameCtrl = TextEditingController(text: existing?.name ?? '');
    final iconCtrl = TextEditingController(
      text: existing?.icon.isEmpty == true ? '🤖' : existing?.icon ?? '🤖',
    );
    final descCtrl = TextEditingController(text: existing?.description ?? '');
    final promptCtrl = TextEditingController(
      text: existing?.systemPrompt ?? '',
    );
    String? providerId = existing?.providerId;
    String? error;
    bool saving = false;

    if (!mounted) return;
    await showWorkbenchForm<void>(
      context: context,
      builder: (ctx) => WorkbenchSheet(
        title: existing == null ? '新建助手' : '编辑助手',
        shrink: true,
        child: StatefulBuilder(
          builder: (ctx, setSheet) => SingleChildScrollView(
            padding: const EdgeInsets.fromLTRB(16, 14, 16, 12),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              mainAxisSize: MainAxisSize.min,
              children: [
                Row(
                  children: [
                    SizedBox(
                      width: 60,
                      child: CupertinoTextField(
                        controller: iconCtrl,
                        textAlign: TextAlign.center,
                        padding: const EdgeInsets.symmetric(vertical: 10),
                        decoration: BoxDecoration(
                          color: p.cardBg,
                          borderRadius: BorderRadius.circular(10),
                          border: Border.all(color: p.separator),
                        ),
                      ),
                    ),
                    const SizedBox(width: 10),
                    Expanded(child: _field(nameCtrl, '名称')),
                  ],
                ),
                const SizedBox(height: 10),
                _field(descCtrl, '描述'),
                const SizedBox(height: 10),
                _field(promptCtrl, '人设（系统提示词）'),
                const SizedBox(height: 12),
                WorkbenchPanel(
                  child: IosRow(
                    icon: CupertinoIcons.cloud,
                    iconColor: p.indigo,
                    title: '对话模型',
                    subtitle:
                        selectedModel ??
                        (providerId == null ? '跟随默认设置' : '使用供应商的默认模型'),
                    onTap: () => showModelPickerSheet(
                      ctx,
                      cachedConfig: providers,
                      selectedProviderId: providerId,
                      selectedModel: selectedModel,
                      onSelected: (id, model, _) {
                        if (ctx.mounted) {
                          setSheet(() {
                            providerId = id;
                            selectedModel = model;
                          });
                        }
                      },
                    ),
                  ),
                ),
                const SizedBox(height: 14),
                SizedBox(
                  width: double.infinity,
                  child: WorkbenchSubmit(
                    title: '保存',
                    busy: saving,
                    error: error,
                    onTap: () async {
                      if (nameCtrl.text.trim().isEmpty) {
                        setSheet(() => error = '请填写助手名称。');
                        return;
                      }
                      setSheet(() {
                        saving = true;
                        error = null;
                      });
                      try {
                        await HarnessClient.instance.saveAgent(
                          AgentDefinition(
                            id: existing?.id ?? '',
                            name: nameCtrl.text.trim(),
                            icon: iconCtrl.text.trim(),
                            description: descCtrl.text.trim(),
                            systemPrompt: promptCtrl.text,
                            providerId: providerId,
                            modelId: selectedModel,
                            reasoningStrength:
                                existing?.reasoningStrength ?? 'medium',
                            skillIds: existing?.skillIds ?? const [],
                            allowedTools: existing?.allowedTools ?? const [],
                            deniedTools: existing?.deniedTools ?? const [],
                            memoryScopes:
                                existing?.memoryScopes ??
                                const ['user', 'agent', 'project'],
                            memoryWritePolicy:
                                existing?.memoryWritePolicy ??
                                const {
                                  'allowUserTraits': true,
                                  'allowAgentSkills': true,
                                  'allowSteps': true,
                                  'allowKnowledge': true,
                                },
                            autoReplyPolicy:
                                existing?.autoReplyPolicy ??
                                const {
                                  'enabled': false,
                                  'requireMention': true,
                                },
                            createdAt: existing?.createdAt ?? '',
                            updatedAt: existing?.updatedAt ?? '',
                          ),
                        );
                        if (ctx.mounted) Navigator.pop(ctx);
                        await _load();
                        if (mounted) {
                          ref.read(agentsProvider.notifier).refresh();
                        }
                      } catch (_) {
                        if (ctx.mounted) {
                          setSheet(() {
                            saving = false;
                            error = '保存失败，请稍后重试。';
                          });
                        }
                      }
                    },
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
    );
    for (final c in [nameCtrl, iconCtrl, descCtrl, promptCtrl]) {
      c.dispose();
    }
  }

  Widget _field(TextEditingController ctrl, String label, {String? hint}) {
    final p = DawnPalette.of(context);
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text(label, style: TextStyle(fontSize: 13, color: p.ink2)),
        const SizedBox(height: 5),
        CupertinoTextField(
          controller: ctrl,
          placeholder: hint,
          maxLines: label.contains('人设') ? 3 : 1,
          padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
          decoration: BoxDecoration(
            color: p.cardBg,
            borderRadius: BorderRadius.circular(10),
            border: Border.all(color: p.separator),
          ),
          style: TextStyle(fontSize: 15, letterSpacing: -0.3, color: p.ink),
        ),
      ],
    );
  }
}

class _AgentGroupsCard extends ConsumerWidget {
  const _AgentGroupsCard();

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final agents = ref.watch(agentsProvider).value ?? const <AgentDefinition>[];
    final names = {for (final agent in agents) agent.id: agent.name};
    final groups = ref.watch(agentGroupsProvider);
    final running = ref
        .watch(activeRoomsProvider)
        .values
        .map((r) => r.logicalGroupId)
        .toSet();
    return IosSection(
      header: '群聊',
      footer: (groups.value ?? []).isEmpty ? null : '长按本机群聊可以删除，正在回复的群聊请先停止。',
      children: [
        IosRow(
          icon: CupertinoIcons.person_2_fill,
          iconColor: iosIndigo,
          title: '全部群聊',
          subtitle: '本机助手与在线群聊',
          onTap: () =>
              Navigator.of(context).push(cupertinoRoute(const GroupPage())),
        ),
        if (groups.hasError)
          IosRow(
            icon: CupertinoIcons.exclamationmark_circle_fill,
            iconColor: iosRed,
            title: '本机群聊加载失败，点按重试',
            onTap: () => ref.read(agentGroupsProvider.notifier).refresh(),
          ),
        for (final group in groups.value ?? const <AgentGroupDefinition>[])
          IosRow(
            icon: CupertinoIcons.bubble_left_bubble_right,
            iconColor: iosTeal,
            title: group.name,
            subtitle: {
              group.coordinatorAgentId,
              ...group.memberAgentIds,
            }.map((id) => names[id]).whereType<String>().join('、'),
            onTap: () => Navigator.of(
              context,
            ).push(cupertinoRoute(GroupPage(initialGroupId: group.id))),
            onLongPress: running.contains(group.id)
                ? null
                : () => _showActions(context, ref, group),
          ),
      ],
    );
  }

  void _showActions(
    BuildContext context,
    WidgetRef ref,
    AgentGroupDefinition group,
  ) {
    showCupertinoModalPopup<void>(
      context: context,
      builder: (ctx) => CupertinoActionSheet(
        title: Text(group.name),
        message: const Text('确认删除这个本机群聊？此操作无法撤销。'),
        actions: [
          CupertinoActionSheetAction(
            isDestructiveAction: true,
            onPressed: () async {
              Navigator.pop(ctx);
              if (ref
                  .read(activeRoomsProvider)
                  .values
                  .any((r) => r.logicalGroupId == group.id)) {
                return;
              }
              try {
                await HarnessClient.instance.deleteAgentGroup(group.id);
                if (context.mounted) {
                  await ref.read(agentGroupsProvider.notifier).refresh();
                }
              } catch (_) {
                if (!context.mounted) return;
                showCupertinoDialog<void>(
                  context: context,
                  builder: (dialog) => CupertinoAlertDialog(
                    title: const Text('未能删除群聊'),
                    actions: [
                      CupertinoDialogAction(
                        onPressed: () => Navigator.pop(dialog),
                        child: const Text('好'),
                      ),
                    ],
                  ),
                );
              }
            },
            child: const Text('删除群聊'),
          ),
        ],
        cancelButton: CupertinoActionSheetAction(
          onPressed: () => Navigator.pop(ctx),
          child: const Text('取消'),
        ),
      ),
    );
  }
}

// ================= 记忆（工作台，对齐桌面 MemorySettingsPanel） =================

class _MemoryCard extends ConsumerStatefulWidget {
  const _MemoryCard();

  @override
  ConsumerState<_MemoryCard> createState() => _MemoryCardState();
}

class _MemoryCardState extends ConsumerState<_MemoryCard> {
  final _queryCtrl = TextEditingController();
  List<WorkspaceMemoryEntry>? _entries;
  String _indexSummary = '';
  bool _memoryFailed = false;
  bool _compacting = false;
  String _compactProgress = '';

  @override
  void initState() {
    super.initState();
    _load();
    _resumeCompaction();
  }

  Future<void> _resumeCompaction() async {
    try {
      final status = await HarnessClient.instance.memoryCompactionStatus();
      final id = status['id'];
      if (mounted &&
          !_compacting &&
          id is String &&
          status['status'] == 'running') {
        await _observeCompaction(id: id);
      }
    } catch (_) {
      // The memory list remains usable even while the local service reconnects.
    }
  }

  @override
  void dispose() {
    _queryCtrl.dispose();
    super.dispose();
  }

  Future<void> _load() async {
    try {
      final entries = await HarnessClient.instance.listWorkspaceMemories(
        query: _queryCtrl.text.trim().isEmpty ? null : _queryCtrl.text.trim(),
      );
      if (mounted) {
        setState(() {
          _entries = entries;
          _memoryFailed = false;
        });
      }
    } catch (_) {
      if (mounted) setState(() => _memoryFailed = true);
    }
    try {
      final status = await HarnessClient.instance.memoryIndexStatus();
      if (mounted) {
        setState(() => _indexSummary = _describeIndexStatus(status));
      }
    } catch (_) {}
  }

  String _describeIndexStatus(Map<String, dynamic> status) {
    final state = status['state']?.toString() ?? '';
    if (state == 'disabled') return '向量召回未启用 · FTS5 全文检索可用';
    final docs = status['documents'];
    final total = docs is Map ? docs['total'] : null;
    final indexed = docs is Map ? docs['indexed'] : null;
    final label = switch (state) {
      'ready' => '就绪',
      'indexing' => '索引中',
      'waiting' => '排队中',
      'empty' => '待索引',
      'failed' => '失败',
      _ => state,
    };
    if (indexed is num && total is num) {
      return '向量召回$label · 已索引 ${indexed.toInt()}/${total.toInt()}';
    }
    return '向量召回$label';
  }

  String _memoryTypeLabel(String type) => switch (type) {
    'user_trait' => '特征',
    'agent_skill' => '技能',
    'step' => '步骤',
    'knowledge' => '知识',
    _ => type,
  };

  Future<void> _runCompaction() async {
    if (_compacting) return;
    final target = ref.read(chatTargetProvider);
    final confirmed = await showCupertinoDialog<bool>(
      context: context,
      builder: (ctx) => CupertinoAlertDialog(
        title: const Text('AI 整理记忆'),
        content: Padding(
          padding: const EdgeInsets.only(top: 8),
          child: Text(
            '将分批发送记忆给 ${target.label}，可能产生费用。'
            '模型会合并、改写或删除重复和无效内容，结果自动保存。个人记忆和置顶内容不会发送。',
            style: const TextStyle(fontSize: 13),
          ),
        ),
        actions: [
          CupertinoDialogAction(
            onPressed: () => Navigator.pop(ctx, false),
            child: const Text('取消'),
          ),
          CupertinoDialogAction(
            isDefaultAction: true,
            onPressed: () => Navigator.pop(ctx, true),
            child: const Text('开始整理'),
          ),
        ],
      ),
    );
    if (confirmed != true || !mounted || _compacting) return;
    await _observeCompaction(target: target);
  }

  Future<void> _observeCompaction({String? id, ChatTarget? target}) async {
    setState(() {
      _compacting = true;
      _compactProgress = '正在扫描记忆…';
    });
    final client = HarnessClient.instance;
    try {
      final task =
          id ??
          await client.startMemoryCompaction(
            providerId: target?.providerId,
            model: target?.model,
          );
      await for (final update in observeMemoryCompaction(
        task,
        read: client.memoryCompactionStatus,
        isVisible: () => mounted,
      )) {
        if (!mounted) return;
        setState(() => _compactProgress = update.label);
        if (update.result != null) {
          await _load();
          if (mounted && ModalRoute.of(context)?.isCurrent == true) {
            _showCompactResult(update.result!);
          }
        }
      }
    } catch (error) {
      if (mounted && ModalRoute.of(context)?.isCurrent == true) {
        await showCupertinoDialog<void>(
          context: context,
          builder: (ctx) => CupertinoAlertDialog(
            title: const Text('整理未完成'),
            content: Text(
              error is CompactionFailure
                  ? error.message
                  : '请稍后重新打开记忆查看进度。手机不会自动重试。',
            ),
            actions: [
              CupertinoDialogAction(
                isDefaultAction: true,
                onPressed: () => Navigator.pop(ctx),
                child: const Text('好'),
              ),
            ],
          ),
        );
      }
    } finally {
      if (mounted) {
        setState(() {
          _compacting = false;
          _compactProgress = '';
        });
      }
    }
  }

  void _showCompactResult(Map<String, dynamic> result) {
    int readInt(String key) => (result[key] as num?)?.toInt() ?? 0;
    showCupertinoDialog<void>(
      context: context,
      builder: (ctx) => CupertinoAlertDialog(
        title: const Text('整理完成'),
        content: Padding(
          padding: const EdgeInsets.only(top: 8),
          child: Text(
            '扫描 ${readInt('scanned')} 条 · 删除 '
            '${readInt('removedUseless')} 条 · '
            '合并 ${readInt('merged')} 条 · 更新 ${readInt('updated')} 条',
            style: const TextStyle(fontSize: 13),
          ),
        ),
        actions: [
          CupertinoDialogAction(
            isDefaultAction: true,
            onPressed: () => Navigator.pop(ctx),
            child: const Text('好'),
          ),
        ],
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final p = DawnPalette.of(context);
    return IosSection(
      header: '长期记忆',
      footer: _indexSummary.isEmpty ? '对话产生的长期记忆保存在这台设备上。' : _indexSummary,
      children: [
        Padding(
          padding: const EdgeInsets.fromLTRB(16, 10, 16, 8),
          child: Row(
            children: [
              Expanded(
                child: CupertinoSearchTextField(
                  controller: _queryCtrl,
                  placeholder: '关键词检索',
                  onSubmitted: (_) => _load(),
                ),
              ),
              const SizedBox(width: 8),
              CupertinoButton(
                padding: const EdgeInsets.all(6),
                onPressed: () => _editEntry(context, null),
                minimumSize: Size(0, 0),
                child: const Icon(
                  CupertinoIcons.add_circled,
                  size: 22,
                  color: iosBlue,
                ),
              ),
            ],
          ),
        ),
        Padding(
          padding: const EdgeInsets.fromLTRB(16, 0, 16, 8),
          child: Row(
            children: [
              Expanded(
                child: Text(
                  _compacting
                      ? (_compactProgress.isEmpty ? '整理中…' : _compactProgress)
                      : '用 AI 合并重复、改写松散、清理碎片记忆',
                  style: TextStyle(fontSize: 12, color: p.ink2),
                ),
              ),
              CupertinoButton(
                padding: const EdgeInsets.symmetric(
                  horizontal: 10,
                  vertical: 4,
                ),
                minimumSize: const Size(0, 0),
                onPressed: _compacting ? null : _runCompaction,
                child: _compacting
                    ? const CupertinoActivityIndicator(radius: 8)
                    : const Text('AI 整理', style: TextStyle(fontSize: 13)),
              ),
            ],
          ),
        ),
        if (_memoryFailed)
          IosRow(
            icon: CupertinoIcons.arrow_clockwise,
            iconColor: p.indigo,
            title: '无法读取记忆，点按重试',
            onTap: _load,
          )
        else if (_entries == null)
          const Padding(
            padding: EdgeInsets.all(16),
            child: CupertinoActivityIndicator(),
          )
        else if (_entries!.isEmpty)
          IosRow(
            icon: CupertinoIcons.sparkles,
            iconColor: p.ink2,
            title: _queryCtrl.text.trim().isEmpty ? '暂无记忆' : '无匹配记忆',
          )
        else
          for (final entry in _entries!)
            IosRow(
              icon: entry.pinned ? CupertinoIcons.pin_fill : CupertinoIcons.pin,
              iconColor: entry.pinned ? iosOrange : p.ink2,
              title: entry.title,
              subtitle:
                  '[${_memoryTypeLabel(entry.memoryType)}] ${entry.summary}',
              onTap: () => _showActions(context, entry),
            ),
      ],
    );
  }

  void _showActions(BuildContext context, WorkspaceMemoryEntry entry) {
    showCupertinoModalPopup<void>(
      context: context,
      builder: (ctx) => CupertinoActionSheet(
        title: Text(entry.title),
        message: Text(entry.summary),
        actions: [
          CupertinoActionSheetAction(
            onPressed: () async {
              Navigator.pop(ctx);
              try {
                await HarnessClient.instance.pinWorkspaceMemory(
                  entry.id,
                  !entry.pinned,
                );
                await _load();
              } catch (_) {}
            },
            child: Text(entry.pinned ? '取消置顶' : '置顶'),
          ),
          CupertinoActionSheetAction(
            onPressed: () {
              Navigator.pop(ctx);
              _editEntry(context, entry);
            },
            child: const Text('编辑'),
          ),
          CupertinoActionSheetAction(
            isDestructiveAction: true,
            onPressed: () async {
              Navigator.pop(ctx);
              try {
                await HarnessClient.instance.deleteWorkspaceMemory(entry.id);
                await _load();
              } catch (_) {}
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

  Widget _memoryField(
    TextEditingController controller,
    String label,
    DawnPalette p, {
    int maxLines = 1,
  }) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text(label, style: TextStyle(fontSize: 13, color: p.ink2)),
        const SizedBox(height: 5),
        CupertinoTextField(
          controller: controller,
          maxLines: maxLines,
          padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
          decoration: BoxDecoration(
            color: p.cardBg,
            borderRadius: BorderRadius.circular(10),
            border: Border.all(color: p.separator),
          ),
          style: TextStyle(fontSize: 14, color: p.ink),
        ),
      ],
    );
  }

  Future<void> _editEntry(
    BuildContext context,
    WorkspaceMemoryEntry? existing,
  ) async {
    final titleCtrl = TextEditingController(text: existing?.title ?? '');
    final summaryCtrl = TextEditingController(text: existing?.summary ?? '');
    final detailsCtrl = TextEditingController(text: existing?.details ?? '');
    final tagsCtrl = TextEditingController(
      text: existing?.tags.join(', ') ?? '',
    );
    var saving = false;
    String? error;

    await showWorkbenchForm<void>(
      context: context,
      builder: (ctx) {
        final p = DawnPalette.of(context);
        return WorkbenchSheet(
          title: existing == null ? '新建记忆' : '编辑记忆',
          shrink: true,
          child: StatefulBuilder(
            builder: (ctx, setSheet) => SingleChildScrollView(
              padding: const EdgeInsets.fromLTRB(16, 14, 16, 16),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  _memoryField(titleCtrl, '标题（必填）', p),
                  const SizedBox(height: 10),
                  _memoryField(summaryCtrl, '摘要（必填）', p, maxLines: 3),
                  const SizedBox(height: 10),
                  _memoryField(detailsCtrl, '详情（可选）', p, maxLines: 4),
                  const SizedBox(height: 10),
                  _memoryField(tagsCtrl, '标签（逗号分隔，可选）', p),
                  if (error != null) ...[
                    const SizedBox(height: 8),
                    Text(
                      error!,
                      style: const TextStyle(fontSize: 13, color: iosRed),
                    ),
                  ],
                  const SizedBox(height: 12),
                  Row(
                    children: [
                      Expanded(
                        child: CupertinoButton(
                          onPressed: saving ? null : () => Navigator.pop(ctx),
                          child: const Text('取消'),
                        ),
                      ),
                      Expanded(
                        child: CupertinoButton.filled(
                          onPressed: saving
                              ? null
                              : () async {
                                  final title = titleCtrl.text.trim();
                                  final summary = summaryCtrl.text.trim();
                                  if (title.isEmpty || summary.isEmpty) {
                                    setSheet(() => error = '标题和摘要不能为空');
                                    return;
                                  }
                                  setSheet(() {
                                    saving = true;
                                    error = null;
                                  });
                                  try {
                                    final tags = tagsCtrl.text
                                        .split(RegExp(r'[,，]'))
                                        .map((tag) => tag.trim())
                                        .where((tag) => tag.isNotEmpty)
                                        .toSet()
                                        .toList();
                                    await HarnessClient.instance
                                        .saveWorkspaceMemory(
                                          WorkspaceMemoryEntry(
                                            id: existing?.id ?? '',
                                            // 编辑时保留原有作用域与类型；新建
                                            // 落在桌面端同一 user:local-user 域。
                                            scopeType:
                                                existing?.scopeType ?? 'user',
                                            scopeId:
                                                existing?.scopeId ??
                                                'local-user',
                                            memoryType:
                                                existing?.memoryType ??
                                                'knowledge',
                                            title: title,
                                            summary: summary,
                                            details: detailsCtrl.text.trim(),
                                            tags: tags,
                                            importance:
                                                existing?.importance ?? 0.5,
                                            confidence:
                                                existing?.confidence ?? 0.5,
                                            pinned: existing?.pinned ?? false,
                                          ),
                                        );
                                    if (ctx.mounted) Navigator.pop(ctx);
                                    await _load();
                                  } catch (e) {
                                    if (ctx.mounted) {
                                      setSheet(() {
                                        saving = false;
                                        error = '$e';
                                      });
                                    }
                                  }
                                },
                          child: Text(existing == null ? '创建' : '保存'),
                        ),
                      ),
                    ],
                  ),
                ],
              ),
            ),
          ),
        );
      },
    );
    titleCtrl.dispose();
    summaryCtrl.dispose();
    detailsCtrl.dispose();
    tagsCtrl.dispose();
  }
}

// ================= MCP =================

class _McpCard extends ConsumerStatefulWidget {
  const _McpCard();

  @override
  ConsumerState<_McpCard> createState() => _McpCardState();
}

class _McpCardState extends ConsumerState<_McpCard> {
  dynamic _mcpState;
  bool _loading = false;

  @override
  void initState() {
    super.initState();
    _load();
  }

  bool _failed = false;
  Future<void> _load() async {
    try {
      final state = await HarnessClient.instance.mcpList();
      if (mounted) {
        setState(() {
          _mcpState = state;
          _failed = false;
        });
      }
    } catch (_) {
      if (mounted) setState(() => _failed = true);
    }
  }

  @override
  Widget build(BuildContext context) {
    if (_failed) return _LoadFailure(onRetry: _load);
    final servers = _mcpState?['servers'] as List? ?? [];
    final tools = _mcpState?['tools'] as List? ?? [];
    return IosSection(
      header: 'MCP 服务',
      footer: '手机支持远程 MCP 服务。更改连接配置后可点按重新加载。',
      children: [
        IosRow(
          icon: CupertinoIcons.cube_box_fill,
          iconColor: iosOrange,
          title: '已配置 ${servers.length} 个服务',
          subtitle: '共 ${tools.length} 个工具',
          trailing: CupertinoButton(
            padding: const EdgeInsets.all(4),
            onPressed: _loading
                ? null
                : () async {
                    setState(() => _loading = true);
                    try {
                      final cfg = await HarnessClient.instance.getSetting(
                        'mcpServers',
                      );
                      await HarnessClient.instance.mcpReload(
                        (cfg?['value'] as List?) ?? [],
                      );
                      await _load();
                    } finally {
                      if (mounted) setState(() => _loading = false);
                    }
                  },
            minimumSize: Size(0, 0),
            child: _loading
                ? const CupertinoActivityIndicator()
                : const Text(
                    '重载',
                    style: TextStyle(fontSize: 14, color: iosBlue),
                  ),
          ),
        ),
        for (final t in tools.whereType<Map>())
          IosRow(
            icon: CupertinoIcons.wrench_fill,
            iconColor: iosTeal,
            title: t['name']?.toString() ?? '工具',
            subtitle: t['server']?.toString(),
          ),
      ],
    );
  }
}

// ================= 高级（连接/关于）=================

class _AdvancedCard extends ConsumerStatefulWidget {
  const _AdvancedCard();

  @override
  ConsumerState<_AdvancedCard> createState() => _AdvancedCardState();
}

class _AdvancedCardState extends ConsumerState<_AdvancedCard> {
  @override
  Widget build(BuildContext context) {
    final state = ref.watch(connectionProvider);
    return IosSection(
      header: '关于',
      footer: '本机引擎随应用启动。AI 对话使用你选择的模型服务。',

      children: [
        const IosRow(
          icon: CupertinoIcons.info_circle_fill,
          iconColor: iosBlue,
          title: 'WorldBase Mobile',
          subtitle: '移动客户端',
        ),
        IosRow(
          icon: CupertinoIcons.bolt,
          iconColor: state == HarnessState.connected ? iosGreen : iosOrange,
          title: '本机引擎',
          subtitle: switch (state) {
            HarnessState.connected => '已连接',
            HarnessState.connecting => '正在连接',
            _ => '未连接，点按重试',
          },
          onTap: state != HarnessState.disconnected
              ? null
              : () async {
                  await ref.read(connectionProvider.notifier).reconnect();
                  if (!mounted) return;
                  ref.read(providersProvider.notifier).refresh();
                  ref.read(conversationsProvider.notifier).refresh();
                },
        ),
      ],
    );
  }
}

// ================= 用量统计 =================

class _UsageCard extends ConsumerStatefulWidget {
  const _UsageCard();

  @override
  ConsumerState<_UsageCard> createState() => _UsageCardState();
}

class _UsageCardState extends ConsumerState<_UsageCard> {
  UsageSummary? _summary;
  bool _expanded = false;

  @override
  void initState() {
    super.initState();
    _load();
  }

  bool _failed = false;
  Future<void> _load() async {
    try {
      final summary = await HarnessClient.instance.usageSummary(days: 30);
      if (mounted) {
        setState(() {
          _summary = summary;
          _failed = false;
        });
      }
    } catch (_) {
      if (mounted) setState(() => _failed = true);
    }
  }

  String _fmtTokens(int n) {
    if (n >= 1000000) return '${(n / 1000000).toStringAsFixed(1)}M';
    if (n >= 1000) return '${(n / 1000).toStringAsFixed(1)}K';
    return '$n';
  }

  @override
  Widget build(BuildContext context) {
    if (_failed) return _LoadFailure(onRetry: _load);
    final s = _summary;
    final p = DawnPalette.of(context);
    return IosSection(
      header: '用量（近 30 天）',
      footer: '费用根据模型设置中的每百万 Token 单价估算。',
      children: [
        if (s == null)
          const Padding(
            padding: EdgeInsets.all(16),
            child: CupertinoActivityIndicator(),
          )
        else ...[
          Padding(
            padding: const EdgeInsets.fromLTRB(16, 10, 16, 6),
            child: Row(
              children: [
                _statBlock('成本', s.totalCost.toStringAsFixed(4), iosBlue),
                const SizedBox(width: 12),
                _statBlock(
                  '输入 tokens',
                  _fmtTokens(s.totalInputTokens),
                  iosGreen,
                ),
                const SizedBox(width: 12),
                _statBlock(
                  '输出 tokens',
                  _fmtTokens(s.totalOutputTokens),
                  iosOrange,
                ),
              ],
            ),
          ),
          if (s.daily.isNotEmpty)
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 4, 16, 8),
              child: SizedBox(height: 64, child: _DailyBars(daily: s.daily)),
            ),
          CupertinoButton(
            padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 6),
            onPressed: () => setState(() => _expanded = !_expanded),
            minimumSize: Size(0, 0),
            child: Align(
              alignment: Alignment.centerLeft,
              child: Text(
                _expanded ? '收起按模型明细 ▲' : '按模型明细 ▼',
                style: const TextStyle(fontSize: 13, color: iosBlue),
              ),
            ),
          ),
          if (_expanded)
            for (final m in s.byModel)
              IosRow(
                icon: CupertinoIcons.chart_bar_fill,
                iconColor: iosIndigo,
                title: m['model']?.toString() ?? '',
                subtitle:
                    '输入 ${_fmtTokens((m['inputTokens'] as num?)?.toInt() ?? 0)} · 输出 ${_fmtTokens((m['outputTokens'] as num?)?.toInt() ?? 0)}',
                trailing: Text(
                  '¥${((m['cost'] as num?)?.toDouble() ?? 0).toStringAsFixed(4)}',
                  style: const TextStyle(
                    fontSize: 13,
                    fontWeight: FontWeight.w500,
                  ),
                ),
              ),
          if (s.byModel.isEmpty && _expanded)
            IosRow(
              icon: CupertinoIcons.chart_bar,
              iconColor: p.ink2,
              title: '暂无用量记录',
            ),
        ],
      ],
    );
  }

  Widget _statBlock(String label, String value, Color color) {
    final p = DawnPalette.of(context);
    return Expanded(
      child: Container(
        padding: const EdgeInsets.all(10),
        decoration: BoxDecoration(
          color: color.withValues(alpha: 0.1),
          borderRadius: BorderRadius.circular(10),
        ),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(label, style: TextStyle(fontSize: 11, color: p.ink2)),
            const SizedBox(height: 2),
            Text(
              value,
              style: TextStyle(
                fontSize: 16,
                fontWeight: FontWeight.w700,
                color: color,
              ),
            ),
          ],
        ),
      ),
    );
  }
}

/// 每日用量柱状图（纯自绘，无三方依赖）。
class _DailyBars extends StatelessWidget {
  const _DailyBars({required this.daily});

  final List<Map<String, dynamic>> daily;

  @override
  Widget build(BuildContext context) {
    final p = DawnPalette.of(context);
    final days = daily.reversed.take(14).toList();
    final maxCost = days
        .map((d) => (d['cost'] as num?)?.toDouble() ?? 0)
        .fold(0.0000001, (a, b) => a > b ? a : b);
    return Row(
      crossAxisAlignment: CrossAxisAlignment.end,
      children: [
        for (final d in days)
          Expanded(
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 2),
              child: Column(
                mainAxisAlignment: MainAxisAlignment.end,
                children: [
                  FractionallySizedBox(
                    widthFactor: 1,
                    child: Container(
                      height:
                          54 *
                          (((d['cost'] as num?)?.toDouble() ?? 0) / maxCost)
                              .clamp(0.04, 1.0),
                      decoration: BoxDecoration(
                        color: iosBlue.withValues(alpha: 0.75),
                        borderRadius: BorderRadius.circular(3),
                      ),
                    ),
                  ),
                  const SizedBox(height: 4),
                  Text(
                    (d['day'] as String).substring(5),
                    style: TextStyle(fontSize: 8, color: p.ink2),
                    overflow: TextOverflow.ellipsis,
                  ),
                ],
              ),
            ),
          ),
      ],
    );
  }
}

// ================= 技能 =================

class _SkillsCard extends ConsumerStatefulWidget {
  const _SkillsCard();

  @override
  ConsumerState<_SkillsCard> createState() => _SkillsCardState();
}

class _SkillsCardState extends ConsumerState<_SkillsCard> {
  List<SkillDescriptor>? _skills;

  @override
  void initState() {
    super.initState();
    _load();
  }

  bool _failed = false;
  Future<void> _load() async {
    try {
      final skills = await HarnessClient.instance.listSkills();
      if (mounted) {
        setState(() {
          _skills = skills;
          _failed = false;
        });
      }
    } catch (_) {
      if (mounted) setState(() => _failed = true);
    }
  }

  @override
  Widget build(BuildContext context) {
    if (_failed) return _LoadFailure(onRetry: _load);
    return IosSection(
      header: '技能',
      footer: '技能保存在本机，可供对话助手调用。',
      children: [
        if (_skills == null)
          const Padding(
            padding: EdgeInsets.all(16),
            child: CupertinoActivityIndicator(),
          )
        else
          for (final s in _skills!)
            IosRow(
              icon: CupertinoIcons.doc_text_fill,
              iconColor: iosOrange,
              title: s.name,
              subtitle: s.description,
              onTap: () => _showSkill(context, s),
            ),
        IosRow(
          icon: CupertinoIcons.add_circled,
          iconColor: iosBlue,
          title: '新建技能',
          onTap: () => _createSkill(context),
        ),
      ],
    );
  }

  void _showSkill(BuildContext context, SkillDescriptor skill) {
    final p = DawnPalette.of(context);
    showCupertinoModalPopup<void>(
      context: context,
      builder: (ctx) => WorkbenchSheet(
        title: skill.name,
        shrink: true,
        child: SingleChildScrollView(
          padding: const EdgeInsets.fromLTRB(16, 8, 16, 16),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              if (skill.description.isNotEmpty)
                Padding(
                  padding: const EdgeInsets.fromLTRB(4, 0, 4, 14),
                  child: Text(
                    skill.description,
                    style: TextStyle(color: p.ink2, fontSize: 14, height: 1.45),
                  ),
                ),
              WorkbenchPanel(
                child: Padding(
                  padding: const EdgeInsets.all(14),
                  child: MarkdownMessage(
                    data: skill.instructions,
                    isUser: false,
                    allowNetworkImages: false,
                  ),
                ),
              ),
              CupertinoButton(
                onPressed: () async {
                  final confirmed = await showCupertinoDialog<bool>(
                    context: ctx,
                    builder: (dialog) => CupertinoAlertDialog(
                      title: Text('删除技能「${skill.name}」？'),
                      actions: [
                        CupertinoDialogAction(
                          onPressed: () => Navigator.pop(dialog),
                          child: const Text('取消'),
                        ),
                        CupertinoDialogAction(
                          onPressed: () => Navigator.pop(dialog, true),
                          isDestructiveAction: true,
                          child: const Text('删除'),
                        ),
                      ],
                    ),
                  );
                  if (confirmed != true || !ctx.mounted) return;
                  await HarnessClient.instance.deleteSkill(skill.name);
                  if (ctx.mounted) Navigator.pop(ctx);
                  if (mounted) _load();
                },
                child: const Text(
                  '删除技能',
                  style: TextStyle(color: iosRed, fontSize: 15),
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }

  Future<void> _createSkill(BuildContext context) async {
    final nameCtrl = TextEditingController();
    final descCtrl = TextEditingController();
    final instrCtrl = TextEditingController();
    final whenCtrl = TextEditingController();
    final toolsCtrl = TextEditingController();
    final argsCtrl = TextEditingController();
    var skillContext = 'inline';
    var saving = false;
    String? error;

    List<SkillArgument> parseArguments(String raw) {
      final value = raw.trim();
      if (value.isEmpty) return const [];
      if (value.startsWith('[')) {
        final decoded = jsonDecode(value);
        if (decoded is! List) {
          throw const FormatException('参数 JSON 必须是数组');
        }
        return decoded
            .whereType<Map>()
            .map((item) => SkillArgument.fromJson(item.cast()))
            .where((argument) => argument.name.trim().isNotEmpty)
            .toList();
      }
      return value
          .split(RegExp(r'[,\n]'))
          .map((item) => item.trim())
          .where((item) => item.isNotEmpty)
          .map((name) => SkillArgument(name: name))
          .toList();
    }

    await showWorkbenchForm<void>(
      context: context,
      builder: (ctx) => StatefulBuilder(
        builder: (ctx, setDialog) => WorkbenchSheet(
          title: '新建技能',
          shrink: true,
          footer: WorkbenchSubmit(
            title: '保存',
            busy: saving,
            onTap: () async {
              if (nameCtrl.text.trim().isEmpty ||
                  instrCtrl.text.trim().isEmpty) {
                setDialog(() => error = '名称和指令内容不能为空');
                return;
              }
              List<SkillArgument> arguments;
              try {
                arguments = parseArguments(argsCtrl.text);
              } catch (e) {
                setDialog(() => error = '$e');
                return;
              }
              setDialog(() {
                saving = true;
                error = null;
              });
              try {
                await HarnessClient.instance.saveSkill(
                  nameCtrl.text.trim(),
                  descCtrl.text.trim(),
                  instrCtrl.text,
                  whenToUse: whenCtrl.text,
                  arguments: arguments,
                  allowedTools: toolsCtrl.text
                      .split(RegExp(r'[,\n]'))
                      .map((tool) => tool.trim())
                      .where((tool) => tool.isNotEmpty)
                      .toList(),
                  context: skillContext,
                );
                if (ctx.mounted) Navigator.pop(ctx);
                _load();
              } catch (e) {
                if (ctx.mounted) {
                  setDialog(() {
                    saving = false;
                    error = '$e';
                  });
                }
              }
            },
          ),
          child: SingleChildScrollView(
            keyboardDismissBehavior: ScrollViewKeyboardDismissBehavior.onDrag,
            padding: const EdgeInsets.fromLTRB(16, 6, 16, 12),
            child: Column(
              children: [
                CupertinoTextField(
                  controller: nameCtrl,
                  placeholder: '名称（英文标识）',
                  padding: const EdgeInsets.symmetric(
                    horizontal: 10,
                    vertical: 8,
                  ),
                ),
                const SizedBox(height: 8),
                CupertinoTextField(
                  controller: descCtrl,
                  placeholder: '描述',
                  padding: const EdgeInsets.symmetric(
                    horizontal: 10,
                    vertical: 8,
                  ),
                ),
                const SizedBox(height: 8),
                CupertinoTextField(
                  controller: whenCtrl,
                  placeholder: '何时使用（可选）',
                  padding: const EdgeInsets.symmetric(
                    horizontal: 10,
                    vertical: 8,
                  ),
                ),
                const SizedBox(height: 8),
                CupertinoTextField(
                  controller: toolsCtrl,
                  placeholder: '允许工具（逗号分隔，可选）',
                  padding: const EdgeInsets.symmetric(
                    horizontal: 10,
                    vertical: 8,
                  ),
                ),
                const SizedBox(height: 8),
                CupertinoTextField(
                  controller: argsCtrl,
                  placeholder: '参数名（逗号分隔，或 JSON 数组）',
                  maxLines: 2,
                  padding: const EdgeInsets.symmetric(
                    horizontal: 10,
                    vertical: 8,
                  ),
                ),
                const SizedBox(height: 8),
                CupertinoSlidingSegmentedControl<String>(
                  groupValue: skillContext,
                  children: const {
                    'inline': Padding(
                      padding: EdgeInsets.symmetric(
                        horizontal: 12,
                        vertical: 5,
                      ),
                      child: Text('inline'),
                    ),
                    'fork': Padding(
                      padding: EdgeInsets.symmetric(
                        horizontal: 12,
                        vertical: 5,
                      ),
                      child: Text('fork'),
                    ),
                  },
                  onValueChanged: (value) {
                    if (saving) return;
                    setDialog(() => skillContext = value ?? skillContext);
                  },
                ),
                const SizedBox(height: 8),
                CupertinoTextField(
                  controller: instrCtrl,
                  placeholder: '指令内容',
                  maxLines: 4,
                  padding: const EdgeInsets.symmetric(
                    horizontal: 10,
                    vertical: 8,
                  ),
                ),
                if (error != null) ...[
                  const SizedBox(height: 6),
                  Text(
                    error!,
                    style: const TextStyle(fontSize: 12, color: iosRed),
                  ),
                ],
              ],
            ),
          ),
        ),
      ),
    );
    for (final c in [
      nameCtrl,
      descCtrl,
      instrCtrl,
      whenCtrl,
      toolsCtrl,
      argsCtrl,
    ]) {
      c.dispose();
    }
  }
}

// ================= 定时任务 =================

class _SchedulesCard extends ConsumerStatefulWidget {
  const _SchedulesCard();

  @override
  ConsumerState<_SchedulesCard> createState() => _SchedulesCardState();
}

class _SchedulesCardState extends ConsumerState<_SchedulesCard> {
  List<ScheduleEntry>? _schedules;
  List<SkillDescriptor> _skills = const [];
  List<McpServerSnapshot> _mcpServers = const [];
  List<ProviderEntry> _providers = const [];
  String? _activeProviderId;

  /// 全局定时任务执行模型（Rust settings），未单独钉扎的任务都走它。
  String? _schedulerProviderId;
  String? _schedulerModelId;

  @override
  void initState() {
    super.initState();
    _load();
  }

  bool _failed = false;
  Future<void> _load() async {
    try {
      final schedules = await HarnessClient.instance.listSchedules();
      if (mounted) {
        setState(() {
          _schedules = schedules;
          _failed = false;
        });
      }
    } catch (_) {
      if (mounted) setState(() => _failed = true);
    }
    try {
      final skills = await HarnessClient.instance.listSkills();
      if (mounted) setState(() => _skills = skills);
    } catch (_) {}
    try {
      final state = await HarnessClient.instance.getMcpState();
      if (mounted) setState(() => _mcpServers = state.servers);
    } catch (_) {}
    try {
      final config = await HarnessClient.instance.listProviders();
      final list = config['providers'] as List? ?? const [];
      final providerValue = await HarnessClient.instance.getSetting(
        'scheduler.providerId',
      );
      final modelValue = await HarnessClient.instance.getSetting(
        'scheduler.modelId',
      );
      final providerId = providerValue?['value']?.toString();
      final modelId = modelValue?['value']?.toString();
      if (mounted) {
        setState(() {
          _providers = list
              .whereType<Map>()
              .map((e) => ProviderEntry.fromJson(e.cast<String, dynamic>()))
              .toList();
          _activeProviderId = config['activeProviderId']?.toString();
          _schedulerProviderId = (providerId == null || providerId.isEmpty)
              ? null
              : providerId;
          _schedulerModelId = (modelId == null || modelId.isEmpty)
              ? null
              : modelId;
        });
      }
    } catch (_) {}
  }

  String? _providerDisplayName(String? id) {
    for (final provider in _providers) {
      if (provider.id == id) return provider.name;
    }
    return id;
  }

  List<String> _modelHintsFor(String? id) {
    if (id == null) return const [];
    for (final provider in _providers) {
      if (provider.id == id) {
        return provider.models.map((model) => model.id).take(8).toList();
      }
    }
    return const [];
  }

  String get _schedulerModelLabel {
    if (_schedulerProviderId == null) {
      if (_schedulerModelId != null) return _schedulerModelId!;
      final active = _providerDisplayName(_activeProviderId);
      return active == null ? '跟随默认供应商' : '跟随默认（$active）';
    }
    final provider =
        _providerDisplayName(_schedulerProviderId) ?? _schedulerProviderId!;
    return _schedulerModelId == null
        ? provider
        : '$provider / $_schedulerModelId';
  }

  Future<void> _saveSchedulerModel() async {
    try {
      await HarnessClient.instance.setSetting(
        'scheduler.providerId',
        _schedulerProviderId,
      );
      await HarnessClient.instance.setSetting(
        'scheduler.modelId',
        _schedulerModelId,
      );
    } catch (_) {}
    if (mounted) setState(() {});
  }

  /// 全局执行模型编辑弹层：与「新建任务」平级的入口，任务未单独钉扎时生效。
  Future<void> _editSchedulerModel() async {
    var providerId = _schedulerProviderId;
    final modelCtrl = TextEditingController(text: _schedulerModelId ?? '');
    var saving = false;
    await showWorkbenchForm<void>(
      context: context,
      builder: (ctx) {
        final p = DawnPalette.of(context);
        return WorkbenchSheet(
          title: '定时任务执行模型',
          shrink: true,
          child: StatefulBuilder(
            builder: (ctx, setSheet) => SingleChildScrollView(
              padding: const EdgeInsets.fromLTRB(16, 14, 16, 16),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  CupertinoButton(
                    padding: const EdgeInsets.symmetric(
                      horizontal: 12,
                      vertical: 10,
                    ),
                    minimumSize: const Size(0, 0),
                    color: p.cardBg,
                    borderRadius: BorderRadius.circular(10),
                    onPressed: saving
                        ? null
                        : () async {
                            final picked =
                                await showCupertinoModalPopup<String>(
                                  context: ctx,
                                  builder: (sheetCtx) => CupertinoActionSheet(
                                    title: const Text('定时任务供应商（与聊天默认分离）'),
                                    actions: [
                                      CupertinoActionSheetAction(
                                        onPressed: () =>
                                            Navigator.pop(sheetCtx, ''),
                                        child: const Text('跟随默认供应商'),
                                      ),
                                      for (final provider in _providers)
                                        CupertinoActionSheetAction(
                                          onPressed: () => Navigator.pop(
                                            sheetCtx,
                                            provider.id,
                                          ),
                                          child: Text(provider.name),
                                        ),
                                    ],
                                    cancelButton: CupertinoActionSheetAction(
                                      onPressed: () => Navigator.pop(sheetCtx),
                                      child: const Text('取消'),
                                    ),
                                  ),
                                );
                            if (picked == null) return;
                            setSheet(() {
                              providerId = picked.isEmpty ? null : picked;
                              if (providerId == null) modelCtrl.clear();
                            });
                          },
                    child: Row(
                      children: [
                        Expanded(
                          child: Text(
                            '供应商：${providerId == null ? '跟随默认供应商' : _providerDisplayName(providerId) ?? providerId!}',
                            style: TextStyle(fontSize: 14, color: p.ink),
                          ),
                        ),
                        Icon(
                          CupertinoIcons.chevron_down,
                          size: 14,
                          color: p.ink3,
                        ),
                      ],
                    ),
                  ),
                  const SizedBox(height: 8),
                  _scheduleField(
                    modelCtrl,
                    '模型 ID（留空 = 供应商默认）',
                    p,
                    hint: _modelHintsFor(providerId).isEmpty
                        ? '如 claude-sonnet-4'
                        : _modelHintsFor(providerId).first,
                  ),
                  if (_modelHintsFor(providerId).length > 1)
                    Padding(
                      padding: const EdgeInsets.only(top: 4),
                      child: Text(
                        '可用模型：${_modelHintsFor(providerId).join(', ')}',
                        style: TextStyle(fontSize: 11, color: p.ink2),
                      ),
                    ),
                  const SizedBox(height: 12),
                  Row(
                    children: [
                      Expanded(
                        child: CupertinoButton(
                          onPressed: saving ? null : () => Navigator.pop(ctx),
                          child: const Text('取消'),
                        ),
                      ),
                      Expanded(
                        child: CupertinoButton.filled(
                          onPressed: saving
                              ? null
                              : () async {
                                  setSheet(() => saving = true);
                                  setState(() {
                                    _schedulerProviderId = providerId;
                                    final text = modelCtrl.text.trim();
                                    _schedulerModelId = text.isEmpty
                                        ? null
                                        : text;
                                  });
                                  await _saveSchedulerModel();
                                  if (ctx.mounted) Navigator.pop(ctx);
                                },
                          child: const Text('保存'),
                        ),
                      ),
                    ],
                  ),
                ],
              ),
            ),
          ),
        );
      },
    );
    modelCtrl.dispose();
  }

  String _scheduleLabel(ScheduleEntry entry) {
    final schedule = entry.schedule;
    if (schedule == null || schedule.kind == 'cron') {
      return entry.cron.isEmpty ? '未设置' : 'cron ${entry.cron}';
    }
    switch (schedule.kind) {
      case 'once':
        return '一次性 ${schedule.runAt ?? '-'}';
      case 'interval':
        final start = schedule.startAt == null
            ? ''
            : ' · 起始 ${schedule.startAt}';
        return '每 ${schedule.everyMinutes ?? '-'} 分钟$start';
      case 'daily':
        return '每天 ${schedule.timeOfDay ?? '-'}';
      case 'weekly':
        final days = schedule.weekdays.isEmpty
            ? '-'
            : schedule.weekdays.join(',');
        return '每周 $days · ${schedule.timeOfDay ?? '-'}';
      case 'dates':
        return '指定日期 ${schedule.dates.length} 次';
      default:
        return schedule.kind;
    }
  }

  String _statusLabel(ScheduleEntry entry) {
    final status = switch (entry.lastStatus) {
      'running' => '执行中',
      'success' || 'completed' || 'done' => '已完成',
      'error' || 'failed' => '执行失败',
      'skipped' => '已跳过',
      'idle' || '' => '待执行',
      _ => entry.lastStatus,
    };
    final enabled = entry.enabled ? '已启用' : '已停用';
    final next = entry.nextRunAt == null ? '' : ' · 下次 ${entry.nextRunAt}';
    final retry = entry.retryPolicy.maxRetries > 0
        ? ' · 重试 ${entry.retryPolicy.maxRetries} 次'
        : '';
    return '$enabled · $status$retry$next';
  }

  String _policyLabel(ScheduleEntry entry) {
    final skills = entry.selectedSkillIds.length;
    final mcp = entry.selectedMcpServerIds.length;
    final auto = entry.toolPolicy == 'autoApprove' ? ' · 自动批准' : '';
    if (skills == 0 && mcp == 0) return auto;
    return ' · 技能 $skills · MCP $mcp$auto';
  }

  /// 与桌面端 ScheduledTasksPanel 的摘要文案保持一致。
  String _policySummary(ScheduleEntry entry) =>
      entry.toolPolicy == 'autoApprove'
      ? '自动批准（含 Shell，毁灭性命令仍拒绝）'
      : '标准（需确认的工具会被跳过）';

  /// 单任务供应商/模型钉扎的展示标签；未钉扎返回空串。
  String _modelLabel(ScheduleEntry entry) {
    if (entry.providerId == null && entry.modelId == null) return '';
    final provider = _providerDisplayName(entry.providerId);
    final model = entry.modelId;
    if (provider == null) return ' · 模型 $model';
    return ' · $provider${model == null ? '' : ' / $model'}';
  }

  @override
  Widget build(BuildContext context) {
    final p = DawnPalette.of(context);
    return IosSection(
      header: '计划列表',
      footer: 'iOS 可能限制后台运行。任务执行时间以客户端记录为准。',
      children: [
        if (_failed)
          IosRow(
            icon: CupertinoIcons.arrow_clockwise,
            iconColor: p.indigo,
            title: '无法刷新任务，点按重试',
            onTap: _load,
          ),
        if (_schedules == null && !_failed)
          const Padding(
            padding: EdgeInsets.all(16),
            child: CupertinoActivityIndicator(),
          )
        else if (_schedules?.isEmpty == true)
          IosRow(icon: CupertinoIcons.alarm, iconColor: p.ink2, title: '暂无任务')
        else
          for (final s in _schedules ?? const <ScheduleEntry>[])
            IosRow(
              icon: CupertinoIcons.alarm_fill,
              iconColor: s.enabled ? iosGreen : p.ink2,
              title: s.name,
              subtitle:
                  '${_scheduleLabel(s)} · ${_statusLabel(s)}${_modelLabel(s)}${_policyLabel(s)}',
              onTap: () => _showActions(context, s),
            ),
        IosRow(
          icon: CupertinoIcons.cube_box,
          iconColor: iosBlue,
          title: '执行模型',
          subtitle: _schedulerModelLabel,
          onTap: _editSchedulerModel,
        ),
        IosRow(
          icon: CupertinoIcons.add_circled,
          iconColor: iosBlue,
          key: const ValueKey('schedule-create'),
          title: '新建定时任务',
          onTap: () => _create(context),
        ),
      ],
    );
  }

  void _showActions(BuildContext context, ScheduleEntry s) {
    showCupertinoModalPopup<void>(
      context: context,
      builder: (ctx) => CupertinoActionSheet(
        title: Text(s.name),
        message: Text(
          '${_scheduleLabel(s)}\n${_statusLabel(s)}${_policyLabel(s)}\n'
          '权限：${_policySummary(s)}\n任务：${s.task}',
        ),
        actions: [
          CupertinoActionSheetAction(
            onPressed: () async {
              Navigator.pop(ctx);
              try {
                await HarnessClient.instance.updateSchedule(
                  s.id,
                  enabled: !s.enabled,
                );
                await _load();
              } catch (e) {
                if (context.mounted) _showError(context, e);
              }
            },
            child: Text(s.enabled ? '停用' : '启用'),
          ),
          CupertinoActionSheetAction(
            onPressed: () async {
              Navigator.pop(ctx);
              try {
                await HarnessClient.instance.runSchedule(s.id);
                if (context.mounted) {
                  _showMessage(context, '任务已开始运行');
                }
              } catch (e) {
                if (context.mounted) _showError(context, e);
              }
            },
            child: const Text('立即运行'),
          ),
          CupertinoActionSheetAction(
            onPressed: () {
              Navigator.pop(ctx);
              _edit(context, s);
            },
            child: const Text('编辑'),
          ),
          CupertinoActionSheetAction(
            isDestructiveAction: true,
            onPressed: () async {
              Navigator.pop(ctx);
              try {
                await HarnessClient.instance.deleteSchedule(s.id);
                await _load();
              } catch (e) {
                if (context.mounted) _showError(context, e);
              }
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

  void _showMessage(BuildContext context, String message) {
    showCupertinoDialog<void>(
      context: context,
      builder: (ctx) => CupertinoAlertDialog(
        content: Text(message),
        actions: [
          CupertinoDialogAction(
            onPressed: () => Navigator.pop(ctx),
            child: const Text('好'),
          ),
        ],
      ),
    );
  }

  void _showError(BuildContext context, Object error) {
    showCupertinoDialog<void>(
      context: context,
      builder: (ctx) => CupertinoAlertDialog(
        title: const Text('操作失败'),
        content: Text('$error'),
        actions: [
          CupertinoDialogAction(
            onPressed: () => Navigator.pop(ctx),
            child: const Text('好'),
          ),
        ],
      ),
    );
  }

  Future<void> _create(BuildContext context) => _edit(context, null);

  Future<void> _edit(BuildContext context, ScheduleEntry? existing) async {
    final nameCtrl = TextEditingController(text: existing?.name ?? '');
    final taskCtrl = TextEditingController(text: existing?.task ?? '');
    final schedule = existing?.schedule;
    var kind = schedule?.kind ?? 'cron';
    final cronCtrl = TextEditingController(
      text: schedule?.expression ?? existing?.cron ?? '0 9 * * 1-5',
    );
    final runAtCtrl = TextEditingController(text: schedule?.runAt ?? '');
    final everyMinutesCtrl = TextEditingController(
      text: schedule?.everyMinutes?.toString() ?? '60',
    );
    final startAtCtrl = TextEditingController(text: schedule?.startAt ?? '');
    final timeOfDayCtrl = TextEditingController(
      text: schedule?.timeOfDay ?? '09:00',
    );
    final weekdaysCtrl = TextEditingController(
      text: schedule?.weekdays.join(',') ?? '1,2,3,4,5',
    );
    final datesCtrl = TextEditingController(
      text: schedule?.dates.join('\n') ?? '',
    );
    final skillsCtrl = TextEditingController(
      text: existing?.selectedSkillIds.join(', ') ?? '',
    );
    final mcpCtrl = TextEditingController(
      text: existing?.selectedMcpServerIds.join(', ') ?? '',
    );
    var toolPolicy = existing?.toolPolicy == 'autoApprove'
        ? 'autoApprove'
        : 'standard';
    // 单任务模型覆盖：null = 未改动/新建；'' = 清除（回归「执行模型」默认）。
    var providerId = existing?.providerId;
    final modelCtrl = TextEditingController(text: existing?.modelId ?? '');

    String providerLabel(String? id) {
      if (id == null || id.isEmpty) return '跟随「执行模型」/ 默认供应商';
      return _providerDisplayName(id) ?? id;
    }

    List<String> modelHints(String? id) => _modelHintsFor(id);
    final maxRetriesCtrl = TextEditingController(
      text: '${existing?.retryPolicy.maxRetries ?? 0}',
    );
    final retryDelayCtrl = TextEditingController(
      text: '${existing?.retryPolicy.retryDelayMinutes ?? 5}',
    );
    var enabled = existing?.enabled ?? true;
    var saving = false;
    String? error;

    List<String> parseStrings(String value) => value
        .split(RegExp(r'[,\n]'))
        .map((item) => item.trim())
        .where((item) => item.isNotEmpty)
        .toSet()
        .toList();
    List<int> parseInts(String value) => value
        .split(RegExp(r'[,\s]+'))
        .map((item) => int.tryParse(item))
        .whereType<int>()
        .toSet()
        .toList();

    ScheduledTaskSchedule buildSchedule() {
      switch (kind) {
        case 'once':
          return ScheduledTaskSchedule(
            kind: kind,
            runAt: runAtCtrl.text.trim(),
          );
        case 'interval':
          return ScheduledTaskSchedule(
            kind: kind,
            everyMinutes: int.tryParse(everyMinutesCtrl.text.trim()) ?? 0,
            startAt: startAtCtrl.text.trim().isEmpty
                ? null
                : startAtCtrl.text.trim(),
          );
        case 'daily':
          return ScheduledTaskSchedule(
            kind: kind,
            timeOfDay: timeOfDayCtrl.text.trim(),
          );
        case 'weekly':
          return ScheduledTaskSchedule(
            kind: kind,
            weekdays: parseInts(weekdaysCtrl.text),
            timeOfDay: timeOfDayCtrl.text.trim(),
          );
        case 'dates':
          return ScheduledTaskSchedule(
            kind: kind,
            dates: parseStrings(datesCtrl.text),
          );
        default:
          return ScheduledTaskSchedule(
            kind: 'cron',
            expression: cronCtrl.text.trim(),
          );
      }
    }

    final route = CupertinoPageRoute<void>(
      builder: (ctx) {
        final p = DawnPalette.of(ctx);
        return StatefulBuilder(
          builder: (ctx, setSheet) {
            Future<void> submit() async {
              if (saving) return;
              FocusScope.of(ctx).unfocus();
              final name = nameCtrl.text.trim();
              final task = taskCtrl.text.trim();
              final schedule = buildSchedule();
              if (name.isEmpty || task.isEmpty) {
                setSheet(() => error = '名称和任务内容不能为空');
                return;
              }
              if (kind == 'cron' && cronCtrl.text.trim().isEmpty) {
                setSheet(() => error = '请输入 cron 表达式');
                return;
              }
              setSheet(() {
                saving = true;
                error = null;
              });
              try {
                final retryPolicy = ScheduledTaskRetryPolicy(
                  maxRetries: int.tryParse(maxRetriesCtrl.text.trim()) ?? 0,
                  retryDelayMinutes:
                      int.tryParse(retryDelayCtrl.text.trim()) ?? 5,
                );
                final skillIds = parseStrings(skillsCtrl.text);
                final mcpIds = parseStrings(mcpCtrl.text);
                final modelIdText = modelCtrl.text.trim();
                if (existing == null) {
                  await HarnessClient.instance.createSchedule(
                    name,
                    kind == 'cron' ? cronCtrl.text.trim() : '',
                    task,
                    schedule: schedule,
                    enabled: enabled,
                    selectedSkillIds: skillIds,
                    selectedMcpServerIds: mcpIds,
                    toolPolicy: toolPolicy,
                    // 新建时空值 = 不钉扎（跟随执行模型）。
                    providerId: providerId == null || providerId!.isEmpty
                        ? null
                        : providerId,
                    modelId: modelIdText.isEmpty ? null : modelIdText,
                    retryPolicy: retryPolicy,
                    createdBy: 'manual',
                  );
                } else {
                  await HarnessClient.instance.updateSchedule(
                    existing.id,
                    name: name,
                    task: task,
                    cron: kind == 'cron' ? cronCtrl.text.trim() : '',
                    schedule: schedule,
                    enabled: enabled,
                    selectedSkillIds: skillIds,
                    selectedMcpServerIds: mcpIds,
                    toolPolicy: toolPolicy,
                    // 空字符串 = 清除钉扎，回归执行模型。
                    providerId: providerId,
                    modelId: modelIdText,
                    retryPolicy: retryPolicy,
                  );
                }
                if (ctx.mounted) Navigator.pop(ctx);
                await _load();
              } catch (e) {
                if (ctx.mounted) {
                  setSheet(() {
                    saving = false;
                    error = '$e';
                  });
                }
              }
            }

            return PopScope(
              canPop: !saving,
              child: WorkbenchPage(
                title: existing == null ? '新建定时任务' : '编辑定时任务',
                close: true,
                maxWidth: 600,
                footer: WorkbenchSubmit(
                  title: existing == null ? '创建' : '保存',
                  onTap: submit,
                  busy: saving,
                  error: error,
                ),
                child: AbsorbPointer(
                  absorbing: saving,
                  child: SingleChildScrollView(
                    keyboardDismissBehavior:
                        ScrollViewKeyboardDismissBehavior.onDrag,
                    padding: const EdgeInsets.fromLTRB(18, 12, 18, 20),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.stretch,
                      children: [
                        _scheduleField(nameCtrl, '任务名称', p, hint: '例如，每周工作回顾'),
                        const SizedBox(height: 10),
                        _scheduleField(
                          taskCtrl,
                          '任务内容',
                          p,
                          hint: '描述希望助手完成的事',
                          maxLines: 3,
                        ),
                        const SizedBox(height: 10),
                        Text(
                          '调度模式',
                          style: TextStyle(fontSize: 13, color: p.ink2),
                        ),
                        const SizedBox(height: 6),

                        LayoutBuilder(
                          builder: (_, box) {
                            final cols = box.maxWidth >= 490 ? 6 : 3;
                            final itemWidth =
                                (box.maxWidth - (cols - 1) * 6) / cols;
                            return Wrap(
                              spacing: 6,
                              runSpacing: 5,
                              children: [
                                for (final option in const {
                                  'once': '一次',
                                  'interval': '间隔',
                                  'daily': '每日',
                                  'weekly': '每周',
                                  'dates': '日期',
                                  'cron': 'cron',
                                }.entries)
                                  Semantics(
                                    selected: kind == option.key,
                                    child: SizedBox(
                                      width: itemWidth,
                                      child: CupertinoButton(
                                        padding: const EdgeInsets.symmetric(
                                          vertical: 10,
                                        ),
                                        borderRadius: BorderRadius.circular(15),
                                        color: kind == option.key
                                            ? p.indigo
                                            : p.ink.withValues(alpha: .055),
                                        onPressed: () =>
                                            setSheet(() => kind = option.key),
                                        child: Text(
                                          option.value,
                                          style: TextStyle(
                                            fontSize: 14,
                                            color: kind == option.key
                                                ? (p.isDark
                                                      ? const Color(0xff16182a)
                                                      : CupertinoColors.white)
                                                : p.ink,
                                            fontWeight: kind == option.key
                                                ? FontWeight.w600
                                                : FontWeight.w400,
                                          ),
                                        ),
                                      ),
                                    ),
                                  ),
                              ],
                            );
                          },
                        ),
                        const SizedBox(height: 10),
                        if (kind == 'cron')
                          _scheduleField(
                            cronCtrl,
                            'Cron 表达式（5 段）',
                            p,
                            hint: '0 9 * * 1-5',
                          )
                        else if (kind == 'once')
                          _scheduleField(
                            runAtCtrl,
                            '运行时间（ISO 8601）',
                            p,
                            hint: '2026-09-05T09:00:00+08:00',
                          )
                        else if (kind == 'interval') ...[
                          _scheduleField(
                            everyMinutesCtrl,
                            '间隔分钟数',
                            p,
                            keyboardType: TextInputType.number,
                          ),
                          const SizedBox(height: 8),
                          _scheduleField(startAtCtrl, '开始时间（可选，ISO 8601）', p),
                        ] else if (kind == 'daily')
                          _scheduleField(
                            timeOfDayCtrl,
                            '每日时间（HH:mm）',
                            p,
                            hint: '09:00',
                          )
                        else if (kind == 'weekly') ...[
                          _scheduleField(
                            weekdaysCtrl,
                            '星期（ISO 1=周一，逗号分隔）',
                            p,
                            hint: '1,2,3,4,5',
                          ),
                          const SizedBox(height: 8),
                          _scheduleField(
                            timeOfDayCtrl,
                            '每周时间（HH:mm）',
                            p,
                            hint: '09:00',
                          ),
                        ] else
                          _scheduleField(
                            datesCtrl,
                            '运行日期（每行一个 ISO 8601）',
                            p,
                            maxLines: 4,
                          ),
                        const SizedBox(height: 10),
                        _scheduleSwitch(
                          '启用任务',
                          enabled,
                          (value) => setSheet(() => enabled = value),
                        ),
                        const SizedBox(height: 8),

                        _scheduleChoices(skillsCtrl, '技能（可选）', p, {
                          for (final skill in _skills) skill.name: skill.name,
                        }),
                        const SizedBox(height: 14),
                        _scheduleChoices(mcpCtrl, 'MCP 服务（可选）', p, {
                          for (final server in _mcpServers)
                            server.id: server.name,
                        }),
                        const SizedBox(height: 16),
                        Text(
                          '模型来源',
                          style: TextStyle(fontSize: 13, color: p.ink2),
                        ),
                        const SizedBox(height: 6),
                        CupertinoButton(
                          padding: const EdgeInsets.symmetric(
                            horizontal: 12,
                            vertical: 10,
                          ),
                          minimumSize: const Size(0, 0),
                          color: p.cardBg,
                          borderRadius: BorderRadius.circular(10),
                          onPressed: saving
                              ? null
                              : () async {
                                  final picked =
                                      await showCupertinoModalPopup<String>(
                                        context: ctx,
                                        builder: (sheetCtx) =>
                                            CupertinoActionSheet(
                                              title: const Text(
                                                '本任务供应商（可单独覆盖）',
                                              ),
                                              actions: [
                                                CupertinoActionSheetAction(
                                                  onPressed: () =>
                                                      Navigator.pop(
                                                        sheetCtx,
                                                        '',
                                                      ),
                                                  child: const Text(
                                                    '跟随执行模型 / 默认',
                                                  ),
                                                ),
                                                for (final provider
                                                    in _providers)
                                                  CupertinoActionSheetAction(
                                                    onPressed: () =>
                                                        Navigator.pop(
                                                          sheetCtx,
                                                          provider.id,
                                                        ),
                                                    child: Text(provider.name),
                                                  ),
                                              ],
                                              cancelButton:
                                                  CupertinoActionSheetAction(
                                                    onPressed: () =>
                                                        Navigator.pop(sheetCtx),
                                                    child: const Text('取消'),
                                                  ),
                                            ),
                                      );
                                  if (picked == null || !ctx.mounted) return;
                                  setSheet(() {
                                    providerId = picked;
                                    if (providerId == null ||
                                        providerId!.isEmpty) {
                                      modelCtrl.clear();
                                    }
                                  });
                                },
                          child: Row(
                            children: [
                              Expanded(
                                child: Text(
                                  '供应商：${providerLabel(providerId)}',
                                  style: TextStyle(fontSize: 14, color: p.ink),
                                ),
                              ),
                              Icon(
                                CupertinoIcons.chevron_down,
                                size: 14,
                                color: p.ink3,
                              ),
                            ],
                          ),
                        ),
                        const SizedBox(height: 8),
                        _scheduleField(
                          modelCtrl,
                          '模型 ID（可选）',
                          p,
                          hint: modelHints(providerId).isEmpty
                              ? '如 claude-sonnet-4'
                              : modelHints(providerId).first,
                        ),
                        if (modelHints(providerId).length > 1)
                          Padding(
                            padding: const EdgeInsets.only(top: 4),
                            child: Text(
                              '可用模型：${modelHints(providerId).join(', ')}',
                              style: TextStyle(fontSize: 13, color: p.ink2),
                            ),
                          ),
                        const SizedBox(height: 10),
                        Text(
                          '工具权限',
                          style: TextStyle(fontSize: 13, color: p.ink2),
                        ),
                        const SizedBox(height: 6),
                        CupertinoSlidingSegmentedControl<String>(
                          groupValue: toolPolicy,
                          children: const {
                            'standard': Padding(
                              padding: EdgeInsets.symmetric(
                                horizontal: 5,
                                vertical: 5,
                              ),
                              child: Text('标准', style: TextStyle(fontSize: 13)),
                            ),
                            'autoApprove': Padding(
                              padding: EdgeInsets.symmetric(
                                horizontal: 5,
                                vertical: 5,
                              ),
                              child: Text(
                                '自动批准',
                                style: TextStyle(fontSize: 13),
                              ),
                            ),
                          },
                          onValueChanged: (value) {
                            if (!saving) {
                              setSheet(() => toolPolicy = value ?? toolPolicy);
                            }
                          },
                        ),
                        const SizedBox(height: 4),
                        Text(
                          toolPolicy == 'autoApprove'
                              ? '执行时将自动批准可用工具的确认请求。请仅用于可信的任务。'
                              : '执行时跳过需要确认的操作。',
                          style: TextStyle(fontSize: 13, color: p.ink2),
                        ),
                        const SizedBox(height: 8),
                        Row(
                          children: [
                            Expanded(
                              child: _scheduleField(
                                maxRetriesCtrl,
                                '最大重试次数',
                                p,
                                keyboardType: TextInputType.number,
                              ),
                            ),
                            const SizedBox(width: 8),
                            Expanded(
                              child: _scheduleField(
                                retryDelayCtrl,
                                '重试间隔（分钟）',
                                p,
                                keyboardType: TextInputType.number,
                              ),
                            ),
                          ],
                        ),
                      ],
                    ),
                  ),
                ),
              ),
            );
          },
        );
      },
    );
    await Navigator.of(context).push(route);
    await route.completed;
    nameCtrl.dispose();
    taskCtrl.dispose();
    cronCtrl.dispose();
    runAtCtrl.dispose();
    everyMinutesCtrl.dispose();
    startAtCtrl.dispose();
    timeOfDayCtrl.dispose();
    weekdaysCtrl.dispose();
    datesCtrl.dispose();
    skillsCtrl.dispose();
    mcpCtrl.dispose();
    modelCtrl.dispose();
    maxRetriesCtrl.dispose();
    retryDelayCtrl.dispose();
  }

  Widget _scheduleChoices(
    TextEditingController controller,
    String title,
    DawnPalette p,
    Map<String, String> names,
  ) {
    if (names.isEmpty) {
      return _scheduleField(controller, title, p, hint: '多个 ID 用逗号分隔');
    }
    return ValueListenableBuilder(
      valueListenable: controller,
      builder: (_, value, _) {
        final selected = value.text
            .split(RegExp(r'[,\n]'))
            .map((id) => id.trim())
            .where((id) => id.isNotEmpty)
            .toSet();
        return Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Text(title, style: TextStyle(color: p.ink2, fontSize: 13)),
            const SizedBox(height: 6),
            WorkbenchPanel(
              child: Column(
                children: [
                  for (final id in {...names.keys, ...selected})
                    IosRow(
                      title: names[id] ?? id,
                      icon: CupertinoIcons.check_mark_circled,
                      iconColor: selected.contains(id) ? p.indigo : p.ink3,
                      trailing: Icon(
                        selected.contains(id)
                            ? CupertinoIcons.check_mark_circled_solid
                            : CupertinoIcons.circle,
                        color: selected.contains(id) ? p.indigo : p.ink3,
                        size: 20,
                      ),
                      onTap: () {
                        if (!selected.remove(id)) selected.add(id);
                        controller.text = selected.join(', ');
                      },
                    ),
                ],
              ),
            ),
          ],
        );
      },
    );
  }

  Widget _scheduleField(
    TextEditingController controller,
    String label,
    DawnPalette p, {
    String? hint,
    int maxLines = 1,
    TextInputType? keyboardType,
  }) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text(label, style: TextStyle(fontSize: 13, color: p.ink2)),
        const SizedBox(height: 5),
        CupertinoTextField(
          controller: controller,
          placeholder: hint,
          maxLines: maxLines,
          keyboardType: keyboardType,
          padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
          decoration: BoxDecoration(
            color: p.cardBg,
            borderRadius: BorderRadius.circular(15),
            border: Border.all(color: p.ink.withValues(alpha: .1), width: .7),
          ),
          style: TextStyle(fontSize: 16, color: p.ink),
        ),
      ],
    );
  }

  Widget _scheduleSwitch(
    String label,
    bool value,
    ValueChanged<bool> onChanged,
  ) {
    final p = DawnPalette.of(context);
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 4),
      child: Row(
        children: [
          Expanded(
            child: Text(label, style: TextStyle(fontSize: 14, color: p.ink)),
          ),
          CupertinoSwitch(
            activeTrackColor: iosGreen,
            value: value,
            onChanged: onChanged,
          ),
        ],
      ),
    );
  }
}
