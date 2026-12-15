/// Presentation of the embedded Harness task. Scanning, model requests,
/// filtering, retry and applying the plan all live in Rust.
class MemoryCompactionProgress {
  const MemoryCompactionProgress(this.label, {this.result});

  final String label;
  final Map<String, dynamic>? result;

  factory MemoryCompactionProgress.fromStatus(
    String id,
    Map<String, dynamic> status,
  ) {
    if (id.isEmpty || status['id'] != id) {
      throw const CompactionFailure('整理任务已变更，请刷新记忆列表。');
    }
    switch (status['status']) {
      case 'completed':
        final value = status['result'];
        if (value is Map) {
          return MemoryCompactionProgress(
            '整理完成',
            result: value.cast<String, dynamic>(),
          );
        }
        throw const CompactionFailure('无法读取整理结果，请刷新记忆列表。');
      case 'failed':
        throw const CompactionFailure('未能完成整理，请检查模型和记忆列表后再试。');
      case 'running':
        final total = (status['totalChunks'] as num?)?.toInt() ?? 0;
        final completed = (status['completedChunks'] as num?)?.toInt() ?? 0;
        return MemoryCompactionProgress(switch (status['stage']) {
          'applying' => '正在保存整理结果…',
          'planning' when total > 0 =>
            '正在整理第 ${(completed + 1).clamp(1, total)} / $total 批',
          _ => '正在扫描记忆…',
        });
      default:
        throw const CompactionFailure('整理已中断，请刷新记忆列表。');
    }
  }
}

class CompactionFailure implements Exception {
  const CompactionFailure(this.message);
  final String message;
}

/// Leaving the page only stops observation. Reopening can attach by ID
/// without starting a second request or incurring duplicate model charges.
Stream<MemoryCompactionProgress> observeMemoryCompaction(
  String id, {
  required Future<Map<String, dynamic>> Function() read,
  required bool Function() isVisible,
  Duration interval = const Duration(milliseconds: 900),
}) async* {
  while (isVisible()) {
    final status = await read();
    if (!isVisible()) return;
    final progress = MemoryCompactionProgress.fromStatus(id, status);
    yield progress;
    if (progress.result != null) return;
    await Future<void>.delayed(interval);
  }
}
