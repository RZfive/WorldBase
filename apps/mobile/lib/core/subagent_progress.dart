import 'dart:convert';

/// Only the public snapshots on the main stream belong in the conversation.
enum SubagentStatus {
  reviewing('主智能体审核中'),
  running('执行中'),
  queued('排队中'),
  failed('失败'),
  handoff('已交回主智能体'),
  cancelled('已停止'),
  completed('已完成');

  const SubagentStatus(this.label);
  final String label;

  bool get active => this == reviewing || this == running || this == queued;
}

class SubagentTask {
  const SubagentTask(
    this.id,
    this.parent,
    this.index,
    this.seq,
    this.description,
    this.status,
    this.output,
  );

  final String id;
  final String? parent;
  final int index;
  final int seq;
  final String description;
  final SubagentStatus status;
  final String output;

  static SubagentTask? parse(Object? data, int seq, {int? receiptIndex}) {
    if (data is! Map) return null;
    final id = receiptIndex == null ? data['taskId'] : 'result-$receiptIndex';
    final index = receiptIndex ?? data['index'];
    final title = data['description'];
    final status = SubagentStatus.values.asNameMap()[data['status']];
    if (id is! String ||
        id.isEmpty ||
        index is! int ||
        index < 0 ||
        title is! String ||
        title.trim().isEmpty ||
        status == null) {
      return null;
    }
    final parent = data['parentTaskId'];
    final output = status == SubagentStatus.failed
        ? data['error']
        : data['result'];
    return SubagentTask(
      id,
      parent is String ? parent : null,
      index,
      seq,
      title,
      status,
      output is String ? output : '',
    );
  }
}

/// One batch per spawn_subagents call, even when several calls run in parallel.
class SubagentBatch {
  final _tasks = <String, SubagentTask>{};

  bool update(Object? data, int seq) {
    final next = SubagentTask.parse(data, seq);
    if (next == null) return false;
    final previous = _tasks[next.id];
    if (previous != null && (previous.seq >= seq || !previous.status.active)) {
      return false;
    }
    if (next.status.active && _tasks[next.parent]?.status.active == false) {
      return false;
    }
    _tasks[next.id] = next;
    if (!next.status.active) stopPending(parent: next.id);
    return true;
  }

  void stopPending({String? parent}) {
    for (final task in _tasks.values) {
      if (!task.status.active || parent != null && task.parent != parent) {
        continue;
      }
      _tasks[task.id] = SubagentTask(
        task.id,
        task.parent,
        task.index,
        task.seq,
        task.description,
        SubagentStatus.cancelled,
        '',
      );
    }
  }

  // History contains the ordered root results, without stream or task IDs.
  void finish(String content) {
    try {
      final data = jsonDecode(content);
      final results = data is Map ? data['results'] : null;
      if (results is List) {
        final roots = {
          for (final t in _tasks.values)
            if (t.parent == null) t.index: t,
        };
        for (final (index, result) in results.indexed) {
          final task = SubagentTask.parse(result, 0, receiptIndex: index);
          if (task == null || task.status.active) continue;
          final old = roots[index];
          if (old != null && !old.status.active) continue;
          _tasks[old?.id ?? task.id] = old == null
              ? task
              : SubagentTask(
                  old.id,
                  null,
                  index,
                  old.seq,
                  old.description,
                  task.status,
                  task.output,
                );
        }
      }
    } on FormatException {
      // A plain-text tool error is shown by the ordinary tool card.
    }
    stopPending();
  }

  List<SubagentTask> get ordered {
    final roots = <SubagentTask>[];
    final children = <String, List<SubagentTask>>{};
    for (final task in _tasks.values) {
      final parent = task.parent;
      if (parent == null || !_tasks.containsKey(parent)) {
        roots.add(task);
      } else {
        (children[parent] ??= []).add(task);
      }
    }
    int byIndex(SubagentTask a, SubagentTask b) => a.index.compareTo(b.index);
    roots.sort(byIndex);
    for (final siblings in children.values) {
      siblings.sort(byIndex);
    }
    return [
      for (final root in roots) ...[root, ...?children[root.id]],
    ];
  }
}
