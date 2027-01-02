import 'package:flutter/cupertino.dart';

import '../../core/glass.dart';
import '../../core/workbench.dart';

/// A typed projection. Never display tool arguments, source text or project
/// paths as a label, even when talking to a newer host.
class MemoryReflection {
  const MemoryReflection(
    this.id,
    this.title,
    this.context,
    this.basis,
    this.ready,
  );
  final String id;
  final String title;
  final String context;
  final String basis;
  final bool ready;

  static const _tasks = {
    'compare': '比较选型',
    'handoff': '进度与交接',
    'review': '评审',
    'repair': '排查修复',
    'implement': '功能开发',
    'optimize': '性能优化',
    'refactor': '重构',
    'explain': '讲解',
    'plan': '制定计划',
    'research': '调研',
    'summary': '总结',
  };
  static const _styles = {
    'uncertain': '还不能判断选型时更看重什么',
    'runningCost': '相似条件下，倾向持续费用更低的方案',
    'latency': '相似条件下，倾向响应更快的方案',
    'disk': '倾向磁盘占用小的方案',
    'memory': '倾向内存占用小的方案',
    'throughput': '倾向吞吐量高的方案',
    'table': '用表格并列展示',
    'bullets': '逐点列出要点',
    'prose': '用自然段讲解',
    'concise': '保留重点，减少铺垫',
    'detailed': '具体说明理由和限制',
    'resultFirst': '先给结论再说明依据',
    'evidenceFirst': '先给依据再下结论',
    'beforeAfter': '列出前后数据与差异',
    'checks': '报告实际验证结果',
    'realUse': '说明真实工程或数据的复测情况',
    'risk': '说明主要风险或局限',
    'sources': '标明支持结论的依据或出处',
    'example': '补充一个具体例子',
    'nextAction': '给出一个下一步建议',
    'rollback': '说明如何回退改动',
    'hold': '暂停沿用此前的建议',
  };

  static List<MemoryReflection> read(
    Map<String, dynamic>? settings,
    Map<(String, String), String> names,
  ) {
    final rows = settings?['reflections'];
    if (rows is! List) return const [];
    final list = <MemoryReflection>[];
    for (final row in rows.whereType<Map>()) {
      final id = row['id'], choice = row['choice'], task = _tasks[row['task']];
      if (id is! String ||
          !RegExp(r'^[a-f0-9]{64}$').hasMatch(id) ||
          task == null ||
          choice is! Map) {
        continue;
      }
      final project = row['project'],
          owner = row['owner'],
          component = row['component'];
      if (project is! String || owner is! String || component is! String) {
        continue;
      }
      final rule = choice['action'];
      final check = row['checkLabel'] is String
          ? row['checkLabel'] as String
          : '项目检查';
      final title = switch (rule) {
        'reproduce' => '先用 $check 复现，修改后重跑同一检查',
        'retest' => '再次修正后，用相同参数重跑 $check',
        _ => _styles[rule],
      };
      if (title == null) continue;
      final total = row['observations'],
          count = row['support'],
          corrections = row['corrections'];
      if (total is! int ||
          count is! int ||
          corrections is! int ||
          total < 1 ||
          count < 0 ||
          count > total) {
        continue;
      }
      final alternative = row['alternative'];
      String? other;
      if (alternative is Map &&
          alternative['choice'] is Map &&
          alternative['support'] is int) {
        final action = _styles[alternative['choice']['action']];
        final n = alternative['support'] as int;
        if (action != null && n >= 3 && count >= 3 && n + count <= total) {
          other = '$action · $n 次';
        }
      }
      final label = [
        task,
        if (component.isNotEmpty) component,
        if (const {
          '管理层',
          '技术团队',
          '产品团队',
          '初学者',
          '客户',
        }.contains(row['audience']))
          "面向${row['audience']}",
        if (project.isNotEmpty)
          names[('project', project)] ??
              (project.startsWith('folder-') ? '本机文件夹' : '项目')
        else
          '个人',
        if (owner.isNotEmpty) names[('agent', owner)] ?? '专属助手',
      ].join(' · ');
      final ready = row['ready'] == true;
      final basis = [
        if (rule == 'hold') '有反例' else if (ready) '可参考' else '观察中',
        if (other != null) '仅在主题明确时参考' else '$total 个会话 · $count 条依据',
        if (other == null && corrections > 0) '更正 $corrections 次',
        if (row['axis'] == 'followUp') '从追问中归纳，至少需要 3 个不同任务',
        if (row['axis'] == 'tradeoff') '同一用途至少 4 次取舍一致，且选项位置有变化',
      ].join(' · ');
      final summary = other == null
          ? title
          : '按主题选择表达方式\n$title · $count 次\n$other';
      list.add(MemoryReflection(id, summary, label, basis, ready));
    }
    return list;
  }
}

class MemoryReflectionCard extends StatefulWidget {
  const MemoryReflectionCard({
    super.key,
    required this.items,
    required this.enabled,
    required this.onDismiss,
  });
  final List<MemoryReflection> items;
  final bool enabled;
  final Future<void> Function(String?)? onDismiss;

  @override
  State<MemoryReflectionCard> createState() => _MemoryReflectionCardState();
}

class _MemoryReflectionCardState extends State<MemoryReflectionCard> {
  bool _open = false;
  int _limit = 4;

  Future<void> _confirm([MemoryReflection? item]) async {
    final ok = await showCupertinoDialog<bool>(
      context: context,
      builder: (ctx) => CupertinoAlertDialog(
        title: Text(item == null ? '清空所有经验推断？' : '移除这项推断？'),
        content: Text(
          [
            if (item != null) item.title,
            '推断依据会一并移除，原对话和明确保存的记忆会保留。',
          ].join('\n\n'),
        ),
        actions: [
          CupertinoDialogAction(
            onPressed: () => Navigator.pop(ctx, false),
            child: const Text('取消'),
          ),
          CupertinoDialogAction(
            isDestructiveAction: true,
            onPressed: () => Navigator.pop(ctx, true),
            child: Text(item == null ? '确认清空' : '确认移除'),
          ),
        ],
      ),
    );
    if (ok == true && mounted) await widget.onDismiss?.call(item?.id);
  }

  @override
  Widget build(BuildContext context) {
    final p = DawnPalette.of(context);
    final items = widget.items;
    final ready = items.where((r) => r.ready).length;
    final hint = TextStyle(fontSize: 12, color: p.ink2, height: 1.5);
    final main = TextStyle(
      fontSize: 15,
      color: p.ink,
      fontWeight: FontWeight.w600,
      height: 1.4,
    );
    return Padding(
      padding: const EdgeInsets.only(bottom: 12),
      child: WorkbenchPanel(
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 14),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Semantics(
                expanded: _open,
                child: CupertinoButton(
                  padding: const EdgeInsets.symmetric(vertical: 12),
                  onPressed: () => setState(() => _open = !_open),
                  child: Row(
                    children: [
                      Icon(CupertinoIcons.lightbulb, color: p.indigo, size: 20),
                      const SizedBox(width: 10),
                      Expanded(
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            Text('近期任务的经验推断', style: main),
                            Text(
                              widget.enabled
                                  ? '$ready 条可参考 · ${items.length - ready} 条观察中'
                                  : '已暂停应用',
                              style: hint,
                            ),
                          ],
                        ),
                      ),
                      Icon(
                        _open
                            ? CupertinoIcons.chevron_up
                            : CupertinoIcons.chevron_down,
                        color: p.ink2,
                        size: 14,
                      ),
                    ],
                  ),
                ),
              ),
              if (_open) ...[
                Padding(
                  padding: const EdgeInsets.only(bottom: 10),
                  child: Text(
                    '只在相关任务中参考，优先遵从你的明确要求。每组核对近 30 天最多 8 个会话，遇到反例就暂停。',
                    style: hint,
                  ),
                ),
                for (final item in items.take(_limit)) ...[
                  const WorkbenchDivider(inset: 0),
                  Row(
                    children: [
                      Expanded(
                        child: Padding(
                          padding: const EdgeInsets.symmetric(vertical: 12),
                          child: Column(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: [
                              Text(item.context, style: hint),
                              const SizedBox(height: 4),
                              Text(item.title, style: main),
                              const SizedBox(height: 4),
                              Text(
                                item.basis,
                                style: item.ready && widget.enabled
                                    ? hint.copyWith(color: p.indigo)
                                    : hint,
                              ),
                            ],
                          ),
                        ),
                      ),
                      Semantics(
                        label: '移除 ${item.title}',
                        button: true,
                        excludeSemantics: true,
                        enabled: widget.onDismiss != null,
                        onTap: widget.onDismiss == null
                            ? null
                            : () => _confirm(item),
                        child: CupertinoButton(
                          padding: const EdgeInsets.only(left: 12),
                          onPressed: widget.onDismiss == null
                              ? null
                              : () => _confirm(item),
                          child: const Text(
                            '移除',
                            style: TextStyle(fontSize: 14),
                          ),
                        ),
                      ),
                    ],
                  ),
                ],
                const WorkbenchDivider(inset: 0),
                if (items.length > _limit)
                  CupertinoButton(
                    onPressed: () => setState(() => _limit += 10),
                    child: Text('查看更多（${items.length - _limit}）'),
                  ),
                CupertinoButton(
                  onPressed: widget.onDismiss == null ? null : _confirm,
                  child: Text(
                    '清空经验推断',
                    style: TextStyle(color: p.ink2, fontSize: 14),
                  ),
                ),
              ],
            ],
          ),
        ),
      ),
    );
  }
}
