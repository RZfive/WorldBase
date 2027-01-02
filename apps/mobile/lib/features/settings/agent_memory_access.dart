import 'package:flutter/cupertino.dart';

import '../../core/glass.dart';
import '../../core/harness_client.dart';
import '../../core/ios_ui.dart';
import '../../core/workbench.dart';

/// A separate draft keeps cancellation non-destructive and preserves policies
/// used by other clients, including project/group scopes.
class AgentMemoryAccessDraft {
  AgentMemoryAccessDraft(AgentDefinition? agent) {
    final initial = agent ?? AgentDefinition(id: '', name: '');
    scopes = initial.memoryScopes.toSet();
    policy = Map.of(initial.memoryWritePolicy);
  }

  late final Set<String> scopes;
  late final Map<String, dynamic> policy;
}

class AgentMemoryAccess extends StatefulWidget {
  const AgentMemoryAccess({super.key, required this.draft});
  final AgentMemoryAccessDraft draft;

  @override
  State<AgentMemoryAccess> createState() => _AgentMemoryAccessState();
}

class _AgentMemoryAccessState extends State<AgentMemoryAccess> {
  bool _expanded = false;

  @override
  Widget build(BuildContext context) {
    final p = DawnPalette.of(context);
    final scopes = widget.draft.scopes;
    final policy = widget.draft.policy;
    final active = [
      if (scopes.contains('user')) '个人',
      if (scopes.contains('agent')) '助手专属',
    ];
    Widget toggle(String key, String label, {bool scope = false}) {
      final enabled = scope ? scopes.contains(key) : policy[key] != false;
      return Padding(
        padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 7),
        child: MergeSemantics(
          child: Row(
            children: [
              Expanded(
                child: Text(
                  label,
                  style: TextStyle(fontSize: 14, color: p.ink),
                ),
              ),
              CupertinoSwitch(
                value: enabled,
                activeTrackColor: p.indigo,
                onChanged: (value) => setState(() {
                  if (scope) {
                    value ? scopes.add(key) : scopes.remove(key);
                  } else {
                    policy[key] = value;
                  }
                }),
              ),
            ],
          ),
        ),
      );
    }

    return WorkbenchPanel(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          IosRow(
            icon: CupertinoIcons.book,
            iconColor: p.indigo,
            title: '本机对话记忆',
            subtitle: active.isEmpty ? '不使用长期记忆' : active.join('、'),
            trailing: Icon(
              _expanded
                  ? CupertinoIcons.chevron_up
                  : CupertinoIcons.chevron_down,
              size: 14,
              color: p.ink2,
            ),
            onTap: () => setState(() => _expanded = !_expanded),
          ),
          if (_expanded) ...[
            const WorkbenchDivider(),
            toggle('user', '使用个人记忆', scope: true),
            if (scopes.contains('user')) toggle('allowUserTraits', '自动记录个人偏好'),
            const WorkbenchDivider(),
            toggle('agent', '使用助手专属记忆', scope: true),
            if (scopes.contains('agent')) ...[
              toggle('allowAgentSkills', '自动记录技能组合'),
              toggle('allowKnowledge', '自动记录助手规则与项目约定'),
            ],
            if (active.isNotEmpty) toggle('allowSteps', '记录工作流程与验证步骤'),
            Padding(
              padding: const EdgeInsets.fromLTRB(14, 6, 14, 12),
              child: Text(
                scopes.contains('agent')
                    ? '说“仅此助手以后用英文回复”可单独设置当前助手。助手专属规则优先于个人默认设置，只对这个助手生效。关闭范围后已有内容会保留。'
                    : '关闭一个范围后，此助手在本机对话中不会读取或自动写入这类记忆。已有内容会保留。',
                style: TextStyle(fontSize: 12.5, height: 1.5, color: p.ink2),
              ),
            ),
          ],
        ],
      ),
    );
  }
}
