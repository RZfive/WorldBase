import '../../core/workbench.dart';

import 'package:flutter/cupertino.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../core/glass.dart';
import '../../core/ios_ui.dart';
import '../../core/providers.dart';
import '../settings/settings_tab.dart';
import '../settings/memory_workspace.dart';

/// Optional settings stay out of the create-conversation path.
class ChatOptions extends ConsumerStatefulWidget {
  const ChatOptions({super.key});

  @override
  ConsumerState<ChatOptions> createState() => _ChatOptionsState();
}

class _ChatOptionsState extends ConsumerState<ChatOptions> {
  final _budgetCtrl = TextEditingController();

  static const _reasoningLevels = ['low', 'medium', 'high', 'max'];
  static const _reasoningLabels = {
    'low': '低',
    'medium': '中',
    'high': '高',
    'max': '最高',
  };

  @override
  void initState() {
    super.initState();
    final budget = ref.read(chatSwitchesProvider).budgetLimit;
    if (budget != null) _budgetCtrl.text = budget.toString();
  }

  @override
  void dispose() {
    _budgetCtrl.dispose();
    super.dispose();
  }

  Future<void> _pickAgent() async {
    final agents = ref.read(agentsProvider).value ?? const <AgentDefinition>[];
    if (agents.isEmpty) {
      await Navigator.of(context)
          .push(cupertinoRoute(const AgentWorkspacePage()));
      if (mounted) await ref.read(agentsProvider.notifier).refresh();
      return;
    }
    await showCupertinoModalPopup<void>(
      context: context,
      builder: (ctx) => _AgentPickerSheet(
        agents: agents,
        onSelect: ref.read(selectedAgentProvider.notifier).set,
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final p = DawnPalette.of(context);
    final switches = ref.watch(chatSwitchesProvider);
    final reasoningIndex = _reasoningLevels.indexOf(switches.reasoningStrength);
    final normalizedReasoningIndex = reasoningIndex < 0 ? 1 : reasoningIndex;
    final effectiveTemperature =
        switches.temperature ?? _providerDefaultTemperature();

    final selected = ref.watch(selectedAgentProvider);
    final agents = ref.watch(agentsProvider);
    final conversation = ref.watch(currentConversationProvider);
    final existing = conversation != null;
    final controls = ref.read(chatSwitchesProvider.notifier);
    Widget toggle(
      String title,
      bool value,
      ValueChanged<bool> onChanged, {
      Key? key,
    }) => MergeSemantics(
      child: Padding(
        padding: const EdgeInsets.fromLTRB(14, 8, 11, 8),
        child: Row(
          children: [
            Expanded(
              child: Text(title, style: TextStyle(fontSize: 15, color: p.ink)),
            ),
            CupertinoSwitch(
              key: key,
              value: value,
              onChanged: onChanged,
              activeTrackColor: p.indigo,
            ),
          ],
        ),
      ),
    );
    return WorkbenchSheet(
      title: '对话设置',
      shrink: true,
      showClose: false,
      action: CupertinoButton(
        padding: EdgeInsets.zero,
        onPressed: () => Navigator.pop(context),
        child: Text(
          '完成',
          style: TextStyle(
            fontSize: 15,
            fontWeight: FontWeight.w600,
            color: p.indigo,
          ),
        ),
      ),
      child: SingleChildScrollView(
        padding: const EdgeInsets.only(top: 6, bottom: 16),
        keyboardDismissBehavior: ScrollViewKeyboardDismissBehavior.onDrag,
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            if (!existing) ...[
              IosSection(
                children: [
                  IosRow(
                    icon: CupertinoIcons.person_crop_circle,
                    iconColor: iosBlue,
                    title: '对话助手',
                    subtitle:
                        selected?.name ??
                        ((agents.value?.isEmpty ?? false)
                            ? '默认助手 · 管理助手'
                            : '默认助手'),
                    onTap: agents.isLoading ? null : _pickAgent,
                  ),
                ],
              ),
              const SizedBox(height: 14),
            ],
            if (conversation?.isGroup != true) ...[
              ConversationMemorySetting(
                key: ValueKey(conversation?.id),
                id: conversation?.id,
                client: HarnessClient.instance,
              ),
              const SizedBox(height: 14),
            ],
            IosSection(
              footer: '下轮发送时生效。已授权的低风险操作由本地规则处理，需要判断时再交给模型。敏感或无法判断的操作仍需你确认。只有模型审批会增加模型用量。',
              children: [
                toggle(
                  '深度思考',
                  switches.enableThinking,
                  controls.setEnableThinking,
                ),
                if (switches.enableThinking)
                  _AdvancedSliderRow(
                    label:
                        '思考强度  ${_reasoningLabels[switches.reasoningStrength] ?? '中'}',
                    value: normalizedReasoningIndex.toDouble(),
                    min: 0,
                    max: 3,
                    divisions: 3,
                    onChanged: (v) => controls.setReasoningStrength(
                      _reasoningLevels[v.round().clamp(0, 3)],
                    ),
                  ),
                toggle(
                  '帮我审批',
                  switches.reviewApprovals,
                  controls.setReviewApprovals,
                  key: const ValueKey('chat-review-approvals'),
                ),
              ],
            ),
            const SizedBox(height: 14),
            IosSection(
              children: [
                Padding(
                  padding: const EdgeInsets.fromLTRB(14, 4, 14, 4),
                  child: Row(
                    children: [
                      Expanded(
                        child: Text(
                          '预算上限（美元）',
                          style: TextStyle(fontSize: 15, color: p.ink),
                        ),
                      ),
                      SizedBox(
                        width: 88,
                        child: CupertinoTextField(
                          controller: _budgetCtrl,
                          keyboardType: const TextInputType.numberWithOptions(
                            decimal: true,
                          ),
                          textAlign: TextAlign.end,
                          placeholder: '不限',
                          decoration: const BoxDecoration(),
                          padding: const EdgeInsets.symmetric(vertical: 12),
                          style: TextStyle(fontSize: 15, color: p.ink),
                          onChanged: (v) => controls.setBudgetLimit(
                            double.tryParse(v.trim()),
                          ),
                        ),
                      ),
                    ],
                  ),
                ),
                _AdvancedSliderRow(
                  label: '模型温度  ${effectiveTemperature.toStringAsFixed(1)}',
                  value: effectiveTemperature.clamp(0, 2).toDouble(),
                  min: 0,
                  max: 2,
                  divisions: 20,
                  onChanged: controls.setTemperature,
                ),
              ],
            ),
          ],
        ),
      ),
    );
  }

  double _providerDefaultTemperature() {
    final config = ref.watch(providersProvider).value;
    if (config == null) return 0.3;
    final target = ref.watch(chatTargetProvider);
    final selectedAgent = ref.watch(selectedAgentProvider);
    final providerId =
        target.providerId ??
        selectedAgent?.providerId ??
        config['activeProviderId'];
    final providers = (config['providers'] as List? ?? const [])
        .whereType<Map>()
        .map((raw) => ProviderEntry.fromJson(raw.cast<String, dynamic>()));
    for (final provider in providers) {
      if (provider.id == providerId && provider.temperature != null) {
        return provider.temperature!.clamp(0, 2).toDouble();
      }
    }
    return 0.3;
  }
}

class _AdvancedSliderRow extends StatelessWidget {
  const _AdvancedSliderRow({
    required this.label,
    required this.value,
    required this.min,
    required this.max,
    required this.divisions,
    required this.onChanged,
  });

  final String label;
  final double value;
  final double min;
  final double max;
  final int divisions;
  final ValueChanged<double> onChanged;

  @override
  Widget build(BuildContext context) {
    final p = DawnPalette.of(context);
    return Padding(
      padding: const EdgeInsets.fromLTRB(14, 6, 8, 6),
      child: Row(
        children: [
          SizedBox(
            width: 112,
            child: Text(
              label,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: TextStyle(
                fontSize: 13,
                fontWeight: FontWeight.w500,
                color: p.ink,
              ),
            ),
          ),
          Expanded(
            child: CupertinoSlider(
              value: value,
              min: min,
              max: max,
              divisions: divisions,
              activeColor: p.indigo,
              onChanged: onChanged,
            ),
          ),
        ],
      ),
    );
  }
}

/// Agent 选择弹层。
class _AgentPickerSheet extends StatelessWidget {
  const _AgentPickerSheet({required this.agents, required this.onSelect});

  final List<AgentDefinition> agents;
  final ValueChanged<AgentDefinition?> onSelect;

  @override
  Widget build(BuildContext context) {
    return WorkbenchSheet(
      title: '选择对话助手',
      shrink: true,
      child: ListView.builder(
        shrinkWrap: true,
        key: const ValueKey('agent-picker-list'),
        padding: const EdgeInsets.fromLTRB(8, 4, 8, 12),
        itemCount: agents.length + 1,
        itemBuilder: (_, index) {
          final a = index == 0 ? null : agents[index - 1];
          return IosRow(
            icon: a == null
                ? CupertinoIcons.sparkles
                : CupertinoIcons.person_crop_circle,
            iconColor: iosIndigo,
            title: a == null
                ? '默认助手'
                : a.icon.isEmpty
                ? a.name
                : '${a.icon} ${a.name}',
            subtitle: a?.description,
            onTap: () {
              onSelect(a);
              Navigator.pop(context);
            },
          );
        },
      ),
    );
  }
}

class ConversationMemorySetting extends ConsumerStatefulWidget {
  const ConversationMemorySetting({super.key, required this.client, this.id});
  final String? id;
  final HarnessClient client;

  @override
  ConsumerState<ConversationMemorySetting> createState() =>
      _ConversationMemorySettingState();
}

class _ConversationMemorySettingState
    extends ConsumerState<ConversationMemorySetting> {
  static const choices = {'normal': '跟随全局设置', 'readOnly': '只读', 'off': '不使用记忆'};
  String? _saved;
  Map<String, dynamic>? _review;
  int _request = 0;
  bool _saving = false;
  bool _error = false;

  @override
  void initState() {
    super.initState();
    if (widget.id != null) _sync();
  }

  @override
  void didUpdateWidget(ConversationMemorySetting oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (widget.id != oldWidget.id || widget.client != oldWidget.client) {
      _request++;
      _saved = null;
      _review = null;
      _saving = false;
      _error = false;
      if (widget.id != null) _sync();
    }
  }

  Future<void> _sync([String? mode]) async {
    final id = widget.id;
    if (id == null) return;
    final request = ++_request;
    if (mode != null) {
      setState(() {
        _saving = true;
        _review = null;
      });
    }
    try {
      final value = await widget.client.conversationMemory(id, mode: mode);
      if (!mounted || request != _request) return;
      setState(() {
        _saved = value;
        _error = false;
        _review = null;
        _saving = false;
      });
      if (value == 'normal') {
        try {
          final review = await widget.client.conversationMemoryReview(id);
          if (mounted && request == _request) setState(() => _review = review);
        } catch (_) {
          // Older hosts can still read and change the privacy mode.
        }
      }
    } catch (_) {
      if (mounted && request == _request) {
        setState(() {
          _error = true;
          _saving = false;
          _review = null;
        });
      }
    }
  }

  Future<void> _manage() async {
    await Navigator.of(context).push(
      cupertinoRoute(
        SettingsSubPage(
          title: '管理记忆',
          child: MemoryWorkspace(client: widget.client),
        ),
      ),
    );
    if (mounted && widget.id != null) await _sync();
  }

  String? get _provided {
    final data = _review;
    if (data == null ||
        data['useMemory'] != true ||
        data['updateMemory'] != true) {
      return null;
    }
    final counts = data['provided'];
    if (counts is! Map) return null;
    const labels = {
      'user': '个人',
      'agent': '助手',
      'project': '项目',
      'inferred': '经验推断',
    };
    final parts = <String>[];
    for (final scope in labels.entries) {
      final count = counts[scope.key];
      if (count is int && count > 0) parts.add('${scope.value} $count 条');
    }
    return parts.isEmpty ? null : '上次回答前提供的记忆 · ${parts.join(' · ')}';
  }

  String? get _recent {
    final data = _review;
    if (data == null) return null;
    if (data['useMemory'] == false) {
      return data['updateMemory'] == true ? '已暂停读取，仍可更新记忆' : '已暂停读取和更新';
    }
    final rows = data['recent'];
    if (rows is List && rows.isNotEmpty && rows.first is Map) {
      final summary = rows.first['summary'];
      if (summary is String && summary.isNotEmpty) {
        final label = rows.first['scopeType'] == 'agent'
            ? '此助手最近更新'
            : '此对话最近更新';
        return '$label · $summary';
      }
    }
    return data['updateMemory'] == false ? '已暂停更新' : null;
  }

  Future<void> _choose() async {
    if (_error) return _sync();
    final value = await showCupertinoModalPopup<String>(
      context: context,
      builder: (ctx) => CupertinoActionSheet(
        title: const Text('此对话的记忆'),
        message: const Text(
          '只读期间不更新记忆。关闭后也不再查找已有记忆。两种模式下，其他对话均无法搜索此对话，聊天记录仍保留。',
        ),
        actions: [
          for (final entry in choices.entries)
            CupertinoActionSheetAction(
              onPressed: () => Navigator.pop(ctx, entry.key),
              child: Text(entry.value),
            ),
        ],
        cancelButton: CupertinoActionSheetAction(
          onPressed: () => Navigator.pop(ctx),
          child: const Text('取消'),
        ),
      ),
    );
    if (!mounted || value == null) return;
    if (widget.id == null) {
      ref.read(draftMemoryProvider.notifier).set(value);
    } else {
      await _sync(value);
    }
  }

  @override
  Widget build(BuildContext context) {
    final mode = widget.id == null ? ref.watch(draftMemoryProvider) : _saved;
    return IosSection(
      footer: mode == 'normal' ? _provided : null,
      children: [
        IosRow(
          icon: CupertinoIcons.square_stack_3d_up,
          iconColor: iosBlue,
          title: '此对话的记忆',
          subtitle: _error
              ? '读取或保存失败，轻点重试'
              : _saving
              ? '正在保存'
              : choices[mode] ?? '正在读取',
          onTap: _saving || (mode == null && !_error) ? null : _choose,
        ),
        IosRow(
          icon: CupertinoIcons.book,
          iconColor: iosBlue,
          title: '管理记忆',
          subtitle: _recent,
          onTap: _saving ? null : _manage,
        ),
      ],
    );
  }
}
