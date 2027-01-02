import 'dart:async';

import 'package:flutter/cupertino.dart';

import '../../core/glass.dart';
import '../../core/harness_client.dart';
import '../../core/workbench.dart';

String? memoryMethodLabel(Map<String, dynamic>? settings) {
  if (settings == null) return null;
  if (settings['useMemory'] == false) {
    return settings['updateMemory'] == true ? '仅更新，不读取' : '记忆已暂停';
  }
  if (settings['updateMemory'] == false) return '只读，不自动更新';
  if (settings['searchMode'] == 'lexical') return '关键词检索';
  if (settings['searchMode'] != 'device') return null;
  return switch (settings['device']?['phase']) {
    'ready' => '本机语义已就绪',
    'downloading' => '正在下载语义模型',
    'verifying' || 'installed' => '正在校验模型',
    _ => '本机模型不可用，使用关键词',
  };
}

class MemoryControls extends StatefulWidget {
  const MemoryControls({
    super.key,
    required this.client,
    required this.changed,
  });
  final HarnessClient client;
  final ValueChanged<Map<String, dynamic>> changed;

  @override
  State<MemoryControls> createState() => _MemoryControlsState();
}

class _MemoryControlsState extends State<MemoryControls> {
  Timer? _timer;
  bool _busy = false;
  bool _failed = false;
  Map<String, dynamic>? _settings;
  int _version = 0;

  @override
  void initState() {
    super.initState();
    _change();
  }

  @override
  void dispose() {
    _timer?.cancel();
    super.dispose();
  }

  Future<void> _change([Map<String, dynamic> patch = const {}]) async {
    if (_busy || !mounted) return;
    _timer?.cancel();
    final current = ++_version;
    if (patch.isNotEmpty) setState(() => _busy = true);
    try {
      final prefs = await widget.client.memoryPreferences(patch);
      if (!mounted || current != _version) return;
      setState(() {
        _settings = prefs;
        _failed = false;
      });
      widget.changed(prefs);
      final state = prefs['device']?['phase'];
      if (state == 'downloading' ||
          state == 'verifying' ||
          (prefs['searchMode'] == 'device' &&
              prefs['useMemory'] == true &&
              state == 'installed')) {
        _timer = Timer(const Duration(seconds: 1), () => _change());
      }
    } catch (_) {
      if (mounted && current == _version) setState(() => _failed = true);
    } finally {
      if (mounted && current == _version) setState(() => _busy = false);
    }
  }

  Future<void> _confirm(
    String title,
    String message,
    Map<String, dynamic> patch,
  ) async {
    final ok = await showCupertinoDialog<bool>(
      context: context,
      builder: (ctx) => CupertinoAlertDialog(
        title: Text(title),
        content: Text(message),
        actions: [
          CupertinoDialogAction(
            onPressed: () => Navigator.pop(ctx, false),
            child: const Text('取消'),
          ),
          CupertinoDialogAction(
            onPressed: () => Navigator.pop(ctx, true),
            isDefaultAction: true,
            child: const Text('继续'),
          ),
        ],
      ),
    );
    if (ok == true && mounted) await _change(patch);
  }

  @override
  Widget build(BuildContext context) {
    final p = DawnPalette.of(context);
    final settings = _settings;
    final device = settings?['device'] as Map? ?? const {};
    final state = device['phase'];
    final waiting = state == 'downloading' || state == 'verifying';
    final installed = state == 'installed' || state == 'ready';
    final total = (device['totalBytes'] as num?)?.toInt() ?? 0;
    final bytes = (device['downloadedBytes'] as num?)?.toInt() ?? 0;

    Widget text(String value, {bool hint = false}) => Text(
      value,
      style: TextStyle(
        color: hint ? p.ink2 : p.ink,
        fontSize: hint ? 13 : 15,
        height: 1.45,
        fontWeight: hint ? FontWeight.normal : FontWeight.w600,
      ),
    );
    Widget toggle(
      String key,
      String title,
      String hint, {
      bool enabled = true,
    }) => MergeSemantics(
      child: Padding(
        padding: const EdgeInsets.symmetric(vertical: 11),
        child: Row(
          children: [
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  text(title),
                  const SizedBox(height: 4),
                  text(hint, hint: true),
                ],
              ),
            ),
            const SizedBox(width: 12),
            CupertinoSwitch(
              key: ValueKey('memory-$key'),
              value: settings?[key] == true,
              onChanged: !enabled || _busy ? null : (v) => _change({key: v}),
            ),
          ],
        ),
      ),
    );
    Widget method(String id, String name, String hint) {
      final selected = settings?['searchMode'] == id;
      return CupertinoButton(
        padding: const EdgeInsets.symmetric(vertical: 9),
        onPressed: _busy || waiting
            ? null
            : () {
                if (id == 'device' && !installed) {
                  _confirm(
                    '下载并启用本机语义？',
                    '将从 Hugging Face 下载约 ${(total / 1000000).ceil()} MB。校验完成前先用关键词查找。此操作不会上传记忆。',
                    {'deviceAction': 'install'},
                  );
                  return;
                }
                if (selected) return;
                if (id == 'configured') {
                  _confirm('切换至向量服务？', '如果已配置服务，处理过的记忆与普通查询将发给该服务。', {
                    'searchMode': id,
                  });
                } else {
                  _change({'searchMode': id});
                }
              },
        child: Row(
          children: [
            Icon(
              selected
                  ? CupertinoIcons.check_mark_circled_solid
                  : CupertinoIcons.circle,
              color: selected ? p.indigo : p.ink3,
              size: 20,
            ),
            const SizedBox(width: 10),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [text(name), text(hint, hint: true)],
              ),
            ),
          ],
        ),
      );
    }

    Widget panel(List<Widget> children) => WorkbenchPanel(
      child: Padding(
        padding: const EdgeInsets.fromLTRB(16, 6, 16, 8),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: children,
        ),
      ),
    );
    return WorkbenchSheet(
      title: '记忆与学习',
      child: SingleChildScrollView(
        padding: const EdgeInsets.fromLTRB(16, 4, 16, 28),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            if (_failed)
              CupertinoButton(
                onPressed: _busy ? null : () => _change(),
                child: const Text('记忆设置暂不可用，点此重试'),
              ),
            if (settings == null && !_failed)
              const CupertinoActivityIndicator(),
            if (settings != null) ...[
              panel([
                toggle('useMemory', '使用已有记忆', '按权限查找相关内容。关闭后仍可管理已保存的记录。'),
                const WorkbenchDivider(),
                toggle('updateMemory', '更新记忆', '对话成功后，保留长期偏好和更正。'),
                const WorkbenchDivider(),
                toggle(
                  'learnWorkflows',
                  '从工作结果和反馈中学习',
                  '归纳反复出现的选择、纠正和验证方式。允许查找历史时，用近 14 天的路径指纹提示相关文件。',
                  enabled: settings['updateMemory'] == true,
                ),
                if (settings.containsKey('portableStyle')) ...[
                  const WorkbenchDivider(),
                  toggle(
                    'portableStyle',
                    '跨项目复用表达偏好',
                    '只共享开启后在多个项目重复出现的排版、详略和说明顺序。关闭会清除跨项目依据。',
                    enabled:
                        settings['portableStyle'] == true ||
                        (settings['learnWorkflows'] == true &&
                            settings['useMemory'] == true &&
                            settings['updateMemory'] == true),
                  ),
                ],
                if (settings['useMemory'] == false &&
                    settings['updateMemory'] == true)
                  text('读取已暂停，仍可记录新信息。', hint: true),
              ]),
              const SizedBox(height: 18),
              text('查找方式'),
              const SizedBox(height: 8),
              panel([
                method('lexical', '关键词', '在本机匹配原文'),
                method('device', '本机语义', installed ? '离线匹配原文和含义' : '需要先下载模型'),
                method('configured', '向量服务', '使用已配置的服务，未开启时按关键词查找'),
              ]),
              const SizedBox(height: 12),
              if (state != 'missing' || settings['searchMode'] == 'device')
                panel([
                  const SizedBox(height: 8),
                  text('本机语义模型'),
                  const SizedBox(height: 4),
                  text(
                    '${(device['repository'] as String? ?? '').split('/').last}${device['rerankerRepository'] == null ? '' : ' + ${(device['rerankerRepository'] as String).split('/').last}'} · ${(total / 1000000).ceil()} MB',
                    hint: true,
                  ),
                  const SizedBox(height: 4),
                  text(
                    '从 Hugging Face 下载并校验后，在本机匹配多语言内容。英文问题还会对候选片段重新排序。模型不可用时按关键词查找。',
                    hint: true,
                  ),
                  if (state == 'failed')
                    text('下载或校验失败，请检查网络和可用空间。', hint: true),
                  if (waiting)
                    Semantics(
                      liveRegion: true,
                      child: Row(
                        children: [
                          const CupertinoActivityIndicator(),
                          const SizedBox(width: 8),
                          Expanded(
                            child: text(
                              state == 'verifying'
                                  ? '校验中'
                                  : '正在下载 ${total == 0 ? 0 : (bytes * 100 / total).floor()}%',
                              hint: true,
                            ),
                          ),
                          if (state == 'downloading')
                            CupertinoButton(
                              onPressed: _busy
                                  ? null
                                  : () => _change({'deviceAction': 'cancel'}),
                              child: const Text('取消'),
                            ),
                        ],
                      ),
                    ),
                  if (!waiting && !installed)
                    CupertinoButton(
                      onPressed: _busy
                          ? null
                          : () => _confirm(
                              '下载并启用本机语义？',
                              '将从 Hugging Face 下载约 ${(total / 1000000).ceil()} MB。校验完成前先用关键词查找。',
                              {'deviceAction': 'install'},
                            ),
                      child: const Text('下载并启用'),
                    ),
                  if (!waiting && (installed || state == 'failed'))
                    CupertinoButton(
                      onPressed: _busy
                          ? null
                          : () => _confirm('移除本机模型？', '将切换到关键词检索，已有记忆会保留。', {
                              'deviceAction': 'remove',
                            }),
                      child: const Text('移除模型'),
                    ),
                ]),
              const SizedBox(height: 12),
              text(
                '关键词和本机语义都会暂停向量服务。相关记忆仍可能随对话或手动整理请求发给所选模型。联系方式等标识只在本机精确匹配。',
                hint: true,
              ),
            ],
          ],
        ),
      ),
    );
  }
}
