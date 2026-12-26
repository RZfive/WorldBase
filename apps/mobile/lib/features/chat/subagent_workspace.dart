import 'package:flutter/cupertino.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../core/glass.dart';
import '../../core/ios_ui.dart';
import '../../core/providers.dart';
import '../../core/workbench.dart';
import 'workbench_tools.dart';

// The current conversation owns the snapshots. Keep them in the model to
// support replay, but never render arguments or raw receipts in the transcript.
final _batches = Provider.autoDispose((ref) {
  final messages = ref.watch(chatProvider);
  return [
    for (final message in messages.reversed)
      if (message.isSubagentCall)
        if (message.subagents?.ordered case final List<SubagentTask> tasks
            when tasks.isNotEmpty)
          tasks,
  ];
});

Color _tone(BuildContext context, SubagentStatus status) {
  final p = DawnPalette.of(context);
  return switch (status) {
    SubagentStatus.completed =>
      p.isDark ? const Color(0xff68d3ae) : const Color(0xff197b5c),
    SubagentStatus.failed => CupertinoColors.systemRed.resolveFrom(context),
    SubagentStatus.cancelled || SubagentStatus.queued => p.ink2,
    _ => p.indigo,
  };
}

class SubagentWorkspaceLink extends ConsumerWidget {
  const SubagentWorkspaceLink({super.key, required this.onInsert});
  final ValueChanged<String> onInsert;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final batches = ref.watch(_batches);
    if (batches.isEmpty) return const SizedBox.shrink();
    final live = batches.where(
      (batch) => batch.any((task) => task.status.active),
    );
    final current = live.isEmpty
        ? batches.first
        : live.expand((batch) => batch);
    final done = current
        .where((task) => task.status == SubagentStatus.completed)
        .length;
    final status = current
        .map((task) => task.status)
        .reduce((a, b) => a.index <= b.index ? a : b);
    final tone = _tone(context, status);
    return WorkbenchButton(
      label: '子智能体，${status.label}，共 ${current.length} 项，已完成 $done 项',
      onTap: () {
        FocusManager.instance.primaryFocus?.unfocus();
        Navigator.of(context)
            .push(cupertinoRoute(_Workspace(onInsert: onInsert)));
      },
      child: WorkbenchGlass(
        child: Container(
          height: 34,
          constraints: const BoxConstraints(maxWidth: 70),
          padding: const EdgeInsets.symmetric(horizontal: 9),
          child: FittedBox(
            fit: BoxFit.scaleDown,
            child: Row(
              mainAxisSize: MainAxisSize.min,
              children: [
                Icon(
                  switch (status) {
                    SubagentStatus.reviewing => CupertinoIcons.shield,
                    SubagentStatus.failed =>
                      CupertinoIcons.exclamationmark_circle,
                    SubagentStatus.completed => CupertinoIcons.checkmark_circle,
                    _ => CupertinoIcons.square_stack_3d_up,
                  },
                  size: 16,
                  color: tone,
                ),
                const SizedBox(width: 4),
                Text(
                  '$done/${current.length}',
                  style: TextStyle(
                    fontSize: 12,
                    color: tone,
                    fontWeight: FontWeight.w600,
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

class _TaskConnection extends StatelessWidget {
  const _TaskConnection({
    required this.task,
    required this.owner,
    required this.tone,
  });

  final SubagentTask task;
  final String owner;
  final Color tone;

  @override
  Widget build(BuildContext context) {
    final returned = switch (task.status) {
      SubagentStatus.handoff ||
      SubagentStatus.failed ||
      SubagentStatus.completed => true,
      _ => false,
    };
    final stopped =
        task.status == SubagentStatus.cancelled || owner == '上级记录缺失';
    final direction = stopped
        ? '关联'
        : returned
        ? '交回'
        : '来自';
    return Semantics(
      label: '${task.status.label}，$direction $owner',
      excludeSemantics: true,
      child: Row(
        children: [
          Flexible(
            child: Text(
              owner,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: TextStyle(
                fontSize: 12,
                color: DawnPalette.of(context).ink2,
              ),
            ),
          ),
          Padding(
            padding: const EdgeInsets.symmetric(horizontal: 5),
            child: Icon(
              stopped
                  ? CupertinoIcons.pause
                  : returned
                  ? CupertinoIcons.arrow_left
                  : CupertinoIcons.arrow_right,
              color: tone,
              size: 15,
            ),
          ),
          Flexible(
            child: Text(
              task.status.label,
              style: TextStyle(fontSize: 13, color: tone),
            ),
          ),
        ],
      ),
    );
  }
}

class _Workspace extends ConsumerWidget {
  const _Workspace({required this.onInsert});
  final ValueChanged<String> onInsert;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final batches = ref.watch(_batches);
    final tasks = batches.expand((batch) => batch);
    // Historical batch keys can repeat. Resolve each sender in its own batch.
    final owners = <SubagentTask, String>{};
    for (final batch in batches) {
      final titles = {for (final task in batch) task.id: task.description};
      for (final task in batch) {
        owners[task] = task.parent == null
            ? 'WorldBase'
            : titles[task.parent] ?? '上级记录缺失';
      }
    }
    final active = tasks.where((task) => task.status.active).toList();
    final done = tasks.where((task) => !task.status.active).toList();
    final p = DawnPalette.of(context);
    final entries = <Object>[
      if (active.isNotEmpty) '进行中 · ${active.length}',
      ...active,
      if (done.isNotEmpty) '已结束 · ${done.length}',
      ...done,
    ];
    return WorkbenchPage(
      title: '子智能体',
      child: entries.isEmpty
          ? const Center(child: Text('暂无子任务'))
          : ListView.builder(
              padding: const EdgeInsets.fromLTRB(16, 0, 16, 24),
              itemCount: entries.length,
              itemBuilder: (context, i) {
                final task = entries[i];
                if (task is String) {
                  return Semantics(
                    header: true,
                    child: Padding(
                      padding: const EdgeInsets.fromLTRB(6, 20, 6, 8),
                      child: Text(
                        task,
                        style: TextStyle(
                          color: p.ink2,
                          fontWeight: FontWeight.w600,
                          fontSize: 13,
                        ),
                      ),
                    ),
                  );
                }
                return _row(context, task as SubagentTask, owners[task]!);
              },
            ),
    );
  }

  Widget _row(BuildContext context, SubagentTask task, String owner) {
    final p = DawnPalette.of(context);
    final tone = _tone(context, task.status);
    final result = task.output.isNotEmpty;
    final row = Container(
      padding: EdgeInsets.fromLTRB(task.parent == null ? 6 : 22, 14, 6, 14),
      decoration: BoxDecoration(
        border: Border(bottom: BorderSide(color: p.separator, width: .5)),
      ),
      child: Row(
        children: [
          Icon(
            switch (task.status) {
              SubagentStatus.reviewing => CupertinoIcons.shield,
              SubagentStatus.running => CupertinoIcons.play_circle,
              SubagentStatus.queued => CupertinoIcons.clock,
              SubagentStatus.handoff => CupertinoIcons.arrow_turn_up_left,
              SubagentStatus.completed => CupertinoIcons.checkmark_circle,
              SubagentStatus.failed => CupertinoIcons.exclamationmark_circle,
              SubagentStatus.cancelled => CupertinoIcons.stop_circle,
            },
            size: 18,
            color: tone,
          ),
          const SizedBox(width: 12),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  task.description,
                  style: TextStyle(
                    fontSize: 15,
                    color: p.ink,
                    fontWeight: FontWeight.w500,
                  ),
                ),
                const SizedBox(height: 4),
                _TaskConnection(task: task, owner: owner, tone: tone),
              ],
            ),
          ),
          if (result)
            Icon(CupertinoIcons.chevron_right, size: 15, color: p.ink2),
        ],
      ),
    );
    if (!result) return row;
    return WorkbenchButton(
      label: '${task.description}，${task.status.label}，上级任务 $owner，查看结果',
      onTap: () {
        final nav = Navigator.of(context);
        nav.push(
          cupertinoRoute(
            WorkbenchReader(
              title: task.description,
              markdown: task.output,
              allowNetworkImages: false,
              onInsert: (text) {
                if (!context.mounted) return;
                nav.pop();
                onInsert(text);
              },
            ),
          ),
        );
      },
      child: row,
    );
  }
}
