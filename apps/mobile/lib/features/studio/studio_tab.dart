import 'dart:convert';

import 'package:flutter/cupertino.dart';
import 'package:flutter/material.dart' show Colors;
import 'package:flutter/services.dart' show Clipboard, ClipboardData;
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../../core/glass.dart';
import '../../core/ios_ui.dart';
import '../../core/providers.dart';
import '../../core/workbench.dart';
import '../settings/provider_editor.dart';
import '../common/model_picker.dart';

/// 绘图 Studio：生成 / 编辑 / 图库 / 队列四个并列功能（顶部分段切换），参数对齐桌面端。
class StudioTab extends ConsumerStatefulWidget {
  const StudioTab({super.key, this.showQueue = false});
  final bool showQueue;

  @override
  ConsumerState<StudioTab> createState() => _StudioTabState();
}

class _StudioTabState extends ConsumerState<StudioTab> {
  final _promptCtrl = TextEditingController();
  final _negativeCtrl = TextEditingController();
  final _searchCtrl = TextEditingController();
  late int _view = widget.showQueue ? 3 : 0; // 0 生成 | 1 编辑 | 2 图库 | 3 队列
  String _aspect = '1:1';
  String _resolution = '1K';
  String _quality = 'auto';
  String _format = 'png';
  int _n = 1;
  bool _advanced = false;
  bool _submitting = false;
  ImageEntry? _editSource;
  List<ImageEntry> _gallery = [];
  String _search = '';
  String? _activeFolder;
  final List<String> _folderNames = [];
  String? _providerId; // null = 默认
  String? _model;
  String _providerName = '';

  List<StudioTask> get _tasks => ref.read(studioQueueProvider).tasks;
  int get _maxConcurrentTasks =>
      ref.read(studioQueueProvider).maxConcurrentTasks;

  static const _aspects = ['1:1', '3:2', '2:3', '16:9', '9:16', '4:3', '3:4'];
  static const _resolutions = ['1K', '2K', '4K'];
  static const _qualities = ['auto', 'low', 'medium', 'high'];
  static const _formats = ['png', 'jpeg', 'webp'];
  static const _folderPrefsKey = 'studio:imageFolders';

  bool _hasEntryParam(ImageEntry entry, String? value, List<String> allowed) =>
      value != null && allowed.contains(value);

  void _applyEntryParams(ImageEntry entry) {
    _promptCtrl.text = entry.prompt;
    _negativeCtrl.text = entry.negativePrompt;
    _aspect = _hasEntryParam(entry, entry.aspect, _aspects)
        ? entry.aspect!
        : '1:1';
    _resolution = _hasEntryParam(entry, entry.resolution, _resolutions)
        ? entry.resolution!
        : '1K';
    _quality = _hasEntryParam(entry, entry.quality, _qualities)
        ? entry.quality!
        : 'auto';
    _format = _hasEntryParam(entry, entry.format, _formats)
        ? entry.format!
        : 'png';
    _n = 1;
    _providerId = entry.providerId;
    _model = entry.model;
    _providerName = entry.providerId == null ? '' : '原图';
  }

  Future<void> _showPromptOptimizer({required bool isNegative}) async {
    final sourceCtrl = isNegative ? _negativeCtrl : _promptCtrl;
    final original = sourceCtrl.text.trim();
    if (original.isEmpty) return;
    final p = DawnPalette.of(context);
    final optimizedCtrl = TextEditingController();
    var optimizing = true;
    var started = false;
    String? error;

    Future<void> optimize(void Function(void Function()) setState) async {
      setState(() {
        optimizing = true;
        error = null;
      });
      try {
        final optimized = await HarnessClient.instance.optimizeStudioPrompt(
          prompt: original,
          isNegative: isNegative,
          providerId: _providerId,
        );
        setState(() {
          optimizedCtrl.text = optimized;
          optimizing = false;
        });
      } catch (e) {
        setState(() {
          error = '$e';
          optimizing = false;
        });
      }
    }

    await showCupertinoModalPopup<void>(
      context: context,
      builder: (ctx) => StatefulBuilder(
        builder: (ctx, setModalState) {
          if (!started) {
            started = true;
            optimize(setModalState);
          }
          return Container(
            constraints: BoxConstraints(
              maxHeight: MediaQuery.of(ctx).size.height * 0.82,
            ),
            decoration: BoxDecoration(
              color: p.groupedBg,
              borderRadius: const BorderRadius.vertical(
                top: Radius.circular(14),
              ),
            ),
            child: SafeArea(
              child: Padding(
                padding: const EdgeInsets.all(16),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Row(
                      children: [
                        Expanded(
                          child: Text(
                            isNegative ? 'AI 优化负向提示词' : 'AI 优化提示词',
                            style: const TextStyle(
                              fontSize: 17,
                              fontWeight: FontWeight.w700,
                            ),
                          ),
                        ),
                        CupertinoButton(
                          padding: EdgeInsets.zero,
                          minimumSize: const Size(28, 28),
                          onPressed: () => Navigator.pop(ctx),
                          child: const Icon(CupertinoIcons.xmark, size: 18),
                        ),
                      ],
                    ),
                    const SizedBox(height: 8),
                    Text(
                      '优化模型：${_providerName.isEmpty ? '默认' : _providerName}',
                      style: TextStyle(fontSize: 12, color: p.ink2),
                    ),
                    const SizedBox(height: 12),
                    Text(
                      '原始提示词',
                      style: TextStyle(fontSize: 12, color: p.ink2),
                    ),
                    const SizedBox(height: 4),
                    Container(
                      width: double.infinity,
                      padding: const EdgeInsets.all(10),
                      decoration: BoxDecoration(
                        color: p.cardBg,
                        borderRadius: BorderRadius.circular(8),
                        border: Border.all(color: p.separator),
                      ),
                      child: Text(
                        original,
                        style: const TextStyle(fontSize: 13),
                      ),
                    ),
                    const SizedBox(height: 12),
                    if (optimizing)
                      const Padding(
                        padding: EdgeInsets.symmetric(vertical: 20),
                        child: Center(child: CupertinoActivityIndicator()),
                      )
                    else if (error != null)
                      Padding(
                        padding: const EdgeInsets.symmetric(vertical: 12),
                        child: Text(
                          '失败：$error',
                          style: const TextStyle(color: iosRed, fontSize: 13),
                        ),
                      )
                    else ...[
                      Text(
                        '优化结果（可编辑）',
                        style: TextStyle(fontSize: 12, color: p.ink2),
                      ),
                      const SizedBox(height: 4),
                      CupertinoTextField(
                        controller: optimizedCtrl,
                        maxLines: 6,
                        minLines: 4,
                        padding: const EdgeInsets.all(10),
                        decoration: BoxDecoration(
                          color: p.cardBg,
                          borderRadius: BorderRadius.circular(8),
                          border: Border.all(color: p.separator),
                        ),
                        style: const TextStyle(fontSize: 13),
                      ),
                    ],
                    const SizedBox(height: 14),
                    Row(
                      children: [
                        Expanded(
                          child: CupertinoButton(
                            color: p.cardBg,
                            onPressed: optimizing
                                ? null
                                : () => optimize(setModalState),
                            child: const Text('重新优化'),
                          ),
                        ),
                        const SizedBox(width: 10),
                        Expanded(
                          child: CupertinoButton.filled(
                            onPressed: optimizing
                                ? null
                                : () {
                                    final value = optimizedCtrl.text.trim();
                                    if (value.isNotEmpty) {
                                      sourceCtrl.text = value;
                                    }
                                    Navigator.pop(ctx);
                                  },
                            child: const Text('应用'),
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
      ),
    );
  }

  @override
  void initState() {
    super.initState();
    _loadGallery();
    _loadFolders();
    ref.read(studioQueueProvider.notifier);
  }

  @override
  void dispose() {
    _promptCtrl.dispose();
    _negativeCtrl.dispose();
    _searchCtrl.dispose();
    super.dispose();
  }

  Future<void> _loadGallery() async {
    try {
      final images = await HarnessClient.instance.studioList(
        search: _search.isEmpty ? null : _search,
      );
      if (mounted) setState(() => _gallery = images);
    } catch (_) {}
  }

  Future<void> _loadFolders() async {
    try {
      final remote = await HarnessClient.instance.studioListFolders();
      if (mounted) {
        setState(() {
          _folderNames
            ..clear()
            ..addAll(remote);
        });
        await _saveFolders();
        return;
      }
    } catch (_) {
      // Older hosts may not expose studio.folder; use the local mirror below.
    }
    try {
      final prefs = await SharedPreferences.getInstance();
      final saved = prefs.getStringList(_folderPrefsKey) ?? const <String>[];
      if (!mounted) return;
      setState(() {
        _folderNames
          ..clear()
          ..addAll(saved.where((name) => name.trim().isNotEmpty).toSet());
      });
    } catch (_) {}
  }

  Future<void> _saveFolders() async {
    try {
      final prefs = await SharedPreferences.getInstance();
      await prefs.setStringList(_folderPrefsKey, _folderNames);
    } catch (_) {}
  }

  void _enqueueTask(
    Map<String, dynamic> request, {
    bool createdByAgent = false,
  }) {
    ref
        .read(studioQueueProvider.notifier)
        .enqueue(request, createdByAgent: createdByAgent);
  }

  Future<void> _loadTasks() =>
      ref.read(studioQueueProvider.notifier).refresh(preserveRunning: true);

  Future<void> _setConcurrency(int next) =>
      ref.read(studioQueueProvider.notifier).setConcurrency(next);

  void _retryTask(String id) =>
      ref.read(studioQueueProvider.notifier).retryTask(id);

  void _removeTask(String id) =>
      ref.read(studioQueueProvider.notifier).removeTask(id);

  void _clearFinishedTasks() =>
      ref.read(studioQueueProvider.notifier).clearFinishedTasks();

  void _retryAllFailedTasks() =>
      ref.read(studioQueueProvider.notifier).retryAllFailedTasks();

  Future<void> _runGenerate({required bool editMode}) async {
    final prompt = _promptCtrl.text.trim();
    if (prompt.isEmpty || _submitting) return;
    if (editMode && _editSource == null) {
      _toast('请先选择参考图');
      return;
    }
    FocusScope.of(context).unfocus();
    setState(() => _submitting = true);
    final request = <String, dynamic>{
      'mode': editMode ? 'edit' : 'generate',
      'prompt': prompt,
      if (!editMode && _negativeCtrl.text.trim().isNotEmpty)
        'negativePrompt': _negativeCtrl.text.trim(),
      'aspect': _aspect,
      'resolution': _resolution,
      'size': _resolution,
      'quality': _quality,
      'format': _format,
      'n': editMode ? 1 : _n,
      'providerId': ?_providerId,
      if (_model?.isNotEmpty == true) 'model': _model,
    };
    try {
      _enqueueTask({...request, if (editMode) 'inputImageId': _editSource!.id});
      if (_view == (editMode ? 1 : 0)) setState(() => _view = 3);
    } catch (_) {
      if (mounted) _toast('无法创建绘图任务，请检查模型和参考图。');
    } finally {
      if (mounted) setState(() => _submitting = false);
    }
  }

  void _toast(String message) {
    if (!mounted) return;
    showCupertinoDialog<void>(
      context: context,
      builder: (ctx) => CupertinoAlertDialog(
        title: const Text('Studio'),
        content: Text(message),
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

  void _pickEditSource() {
    showCupertinoModalPopup<void>(
      context: context,
      builder: (ctx) => WorkbenchSheet(
        title: '选择参考图',
        fraction: .74,
        child: _gallery.isEmpty
            ? const IosEmptyHint(
                icon: CupertinoIcons.photo,
                title: '图库里还没有图片',
                subtitle: '先在生成页创作一张图片，再回来编辑。',
              )
            : GridView.builder(
                padding: const EdgeInsets.all(14),
                gridDelegate: const SliverGridDelegateWithMaxCrossAxisExtent(
                  maxCrossAxisExtent: 150,
                  crossAxisSpacing: 8,
                  mainAxisSpacing: 8,
                ),
                itemCount: _gallery.length,
                itemBuilder: (_, i) {
                  final item = _gallery[i];
                  return GestureDetector(
                    onTap: () {
                      setState(() => _editSource = item);
                      Navigator.pop(ctx);
                    },
                    child: ClipRRect(
                      borderRadius: BorderRadius.circular(13),
                      child: Image.network(
                        HarnessClient.instance
                            .resourceUri('/studio/${item.id}')
                            .toString(),
                        fit: BoxFit.cover,
                        errorBuilder: (_, _, _) =>
                            const Icon(CupertinoIcons.photo),
                      ),
                    ),
                  );
                },
              ),
      ),
    );
  }

  Future<String?> _askForName({String title = '新建文件夹', String initial = ''}) {
    final ctrl = TextEditingController(text: initial);
    return showCupertinoDialog<String>(
      context: context,
      builder: (ctx) => CupertinoAlertDialog(
        title: Text(title),
        content: Padding(
          padding: const EdgeInsets.only(top: 12),
          child: CupertinoTextField(
            controller: ctrl,
            autofocus: true,
            placeholder: '文件夹名称',
            onSubmitted: (_) {
              final value = ctrl.text.trim();
              if (value.isNotEmpty) Navigator.pop(ctx, value);
            },
          ),
        ),
        actions: [
          CupertinoDialogAction(
            onPressed: () => Navigator.pop(ctx),
            child: const Text('取消'),
          ),
          CupertinoDialogAction(
            isDefaultAction: true,
            onPressed: () {
              final value = ctrl.text.trim();
              Navigator.pop(ctx, value.isEmpty ? null : value);
            },
            child: const Text('确定'),
          ),
        ],
      ),
    ).whenComplete(ctrl.dispose);
  }

  Future<void> _createFolder() async {
    final name = await _askForName();
    if (!mounted || name == null || name.isEmpty) return;
    if (name == '全部' || name == '未分类' || _folderNames.contains(name)) {
      _toast(name == '全部' || name == '未分类' ? '这是系统文件夹名称' : '文件夹已存在');
      return;
    }
    try {
      final remote = await HarnessClient.instance.studioCreateFolder(name);
      final nextNames = remote.isEmpty
          ? (<String>{..._folderNames, name}.toList()..sort())
          : remote;
      setState(() {
        _folderNames
          ..clear()
          ..addAll(nextNames);
      });
    } catch (_) {
      setState(() => _folderNames.add(name));
    }
    await _saveFolders();
  }

  Future<void> _renameFolder(String oldName) async {
    final name = await _askForName(title: '重命名文件夹', initial: oldName);
    if (!mounted || name == null || name.isEmpty || name == oldName) return;
    if (name == '全部' || name == '未分类' || _folderNames.contains(name)) {
      _toast(name == '全部' || name == '未分类' ? '这是系统文件夹名称' : '文件夹已存在');
      return;
    }
    List<String>? remote;
    try {
      remote = await HarnessClient.instance.studioRenameFolder(oldName, name);
    } catch (_) {
      final entries = _gallery.where((e) => e.folder == oldName).toList();
      for (final entry in entries) {
        await HarnessClient.instance.studioTag(entry.id, name, entry.tags);
      }
    }
    setState(() {
      if (remote != null) {
        _folderNames
          ..clear()
          ..addAll(remote);
      } else {
        final i = _folderNames.indexOf(oldName);
        if (i >= 0) _folderNames[i] = name;
      }
      if (_activeFolder == oldName) _activeFolder = name;
    });
    await _saveFolders();
    await _loadGallery();
  }

  Future<void> _deleteFolder(String name) async {
    final shouldDelete = await showCupertinoDialog<bool>(
      context: context,
      builder: (ctx) => CupertinoAlertDialog(
        title: Text('删除“$name”？'),
        content: const Text('文件夹中的图片会保留在图库根目录。'),
        actions: [
          CupertinoDialogAction(
            onPressed: () => Navigator.pop(ctx, false),
            child: const Text('取消'),
          ),
          CupertinoDialogAction(
            isDestructiveAction: true,
            onPressed: () => Navigator.pop(ctx, true),
            child: const Text('删除'),
          ),
        ],
      ),
    );
    if (!mounted || shouldDelete != true) return;
    List<String>? remote;
    try {
      remote = await HarnessClient.instance.studioDeleteFolder(name);
    } catch (_) {
      final entries = _gallery.where((e) => e.folder == name).toList();
      for (final entry in entries) {
        await HarnessClient.instance.studioTag(entry.id, '', entry.tags);
      }
    }
    setState(() {
      if (remote != null) {
        _folderNames
          ..clear()
          ..addAll(remote);
      } else {
        _folderNames.remove(name);
      }
      if (_activeFolder == name) _activeFolder = null;
    });
    await _saveFolders();
    await _loadGallery();
  }

  void _showFolderActions(String name) {
    showCupertinoModalPopup<void>(
      context: context,
      builder: (ctx) => CupertinoActionSheet(
        title: Text(name),
        actions: [
          CupertinoActionSheetAction(
            onPressed: () {
              Navigator.pop(ctx);
              _renameFolder(name);
            },
            child: const Text('重命名'),
          ),
          CupertinoActionSheetAction(
            isDestructiveAction: true,
            onPressed: () {
              Navigator.pop(ctx);
              _deleteFolder(name);
            },
            child: const Text('删除文件夹'),
          ),
        ],
        cancelButton: CupertinoActionSheetAction(
          onPressed: () => Navigator.pop(ctx),
          child: const Text('取消'),
        ),
      ),
    );
  }

  Future<void> _addImageProvider() async {
    final item = await showProviderEditor(context);
    if (!mounted || item == null) return;
    await ref.read(providersProvider.notifier).refresh();
    if (!mounted) return;
    final model = item.models
        .where((m) => _view == 1 ? m.imageEditing : m.imageGeneration)
        .firstOrNull;
    if (model != null) {
      setState(() {
        _providerId = item.id;
        _providerName = item.name;
        _model = model.id;
      });
    } else {
      await showCupertinoDialog<void>(
        context: context,
        builder: (ctx) => CupertinoAlertDialog(
          title: const Text('已保存供应商'),
          content: Text(
            '这个服务还没有启用图片${_view == 1 ? '编辑' : '生成'}的模型。在模型设置中勾选相应能力后即可使用。',
          ),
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

  String _taskStatus(String status) => switch (status) {
    'running' => '生成中',
    'queued' => '排队中',
    'success' => '已完成',
    'error' => '生成失败',
    _ => '未完成',
  };

  Future<void> _showTaskDetail(StudioTask initial) async {
    await showCupertinoModalPopup<void>(
      context: context,
      builder: (ctx) => Consumer(
        builder: (ctx, ref, _) {
          final task = ref.watch(
            studioQueueProvider.select(
              (state) =>
                  state.tasks.where((t) => t.id == initial.id).firstOrNull,
            ),
          );
          if (task == null) {
            return const WorkbenchSheet(
              title: '任务详情',
              shrink: true,
              child: Padding(padding: EdgeInsets.all(24), child: Text('记录已移除')),
            );
          }
          final p = DawnPalette.of(ctx);
          final status = _taskStatus(task.status);
          final running = task.status == 'running';
          final failed = task.status == 'error';
          final queued = task.status == 'queued';
          final metadata = [
            if (task.request['aspect'] != null) task.request['aspect'],
            if (task.request['resolution'] != null) task.request['resolution'],
            if (task.request['quality'] != null) task.request['quality'],
            if (task.request['n'] != null) '${task.request['n']} 张',
          ].whereType<String>().join(' · ');
          return WorkbenchSheet(
            title: task.request['mode'] == 'edit' ? '编辑任务' : '生成任务',
            shrink: true,
            footer: running
                ? null
                : Padding(
                    padding: const EdgeInsets.fromLTRB(16, 4, 16, 8),
                    child: Row(
                      mainAxisAlignment: MainAxisAlignment.center,
                      children: [
                        Flexible(
                          child: CupertinoButton(
                            onPressed: () {
                              Navigator.pop(ctx);
                              _removeTask(task.id);
                            },
                            child: Text(
                              queued ? '取消排队' : '移除记录',
                              style: const TextStyle(
                                color: iosRed,
                                fontSize: 15,
                              ),
                            ),
                          ),
                        ),
                        if (failed)
                          Expanded(
                            child: CupertinoButton(
                              padding: const EdgeInsets.symmetric(vertical: 12),
                              color: const Color(0xff495fe2),
                              borderRadius: BorderRadius.circular(26),
                              onPressed: () {
                                Navigator.pop(ctx);
                                _retryTask(task.id);
                              },
                              child: const Text(
                                '重试任务',
                                style: TextStyle(
                                  color: Colors.white,
                                  fontSize: 15,
                                ),
                              ),
                            ),
                          ),
                      ],
                    ),
                  ),
            child: SingleChildScrollView(
              padding: const EdgeInsets.fromLTRB(16, 8, 16, 12),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  Row(
                    children: [
                      if (running)
                        CupertinoActivityIndicator(radius: 8, color: p.indigo)
                      else
                        Icon(
                          failed
                              ? CupertinoIcons.exclamationmark_circle
                              : queued
                              ? CupertinoIcons.clock
                              : CupertinoIcons.check_mark_circled,
                          size: 19,
                          color: failed ? iosRed : p.indigo,
                        ),
                      const SizedBox(width: 8),
                      Text(
                        status,
                        style: TextStyle(
                          fontSize: 15,
                          color: p.ink,
                          fontWeight: FontWeight.w600,
                        ),
                      ),
                      if (task.entries.isNotEmpty)
                        Text(
                          ' · ${task.entries.length} 张',
                          style: TextStyle(fontSize: 14, color: p.ink2),
                        ),
                    ],
                  ),
                  const SizedBox(height: 12),
                  if (task.entries.isNotEmpty)
                    SizedBox(
                      height: 202,
                      child: ListView.separated(
                        scrollDirection: Axis.horizontal,
                        itemCount: task.entries.length,
                        separatorBuilder: (_, _) => const SizedBox(width: 8),
                        itemBuilder: (_, i) => GestureDetector(
                          onTap: () {
                            Navigator.pop(ctx);
                            _showImageDetail(task.entries[i]);
                          },
                          child: ClipRRect(
                            borderRadius: BorderRadius.circular(14),
                            child: Image.network(
                              HarnessClient.instance
                                  .resourceUri('/studio/${task.entries[i].id}')
                                  .toString(),
                              width: 202,
                              fit: BoxFit.cover,
                              errorBuilder: (_, _, _) =>
                                  const Center(child: Text('无法加载图片')),
                            ),
                          ),
                        ),
                      ),
                    ),
                  if (task.entries.isNotEmpty) const SizedBox(height: 14),
                  WorkbenchPanel(
                    child: Padding(
                      padding: const EdgeInsets.fromLTRB(16, 14, 16, 0),
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          if (failed)
                            _detailInfoRow('失败原因', task.error ?? '请检查模型与连接'),
                          _detailInfoRow(
                            '提示词',
                            task.request['prompt'] as String? ?? task.label,
                          ),
                          _detailInfoRow(
                            '模型',
                            '${task.request['model'] ?? '默认模型'}',
                          ),
                          _detailInfoRow('参数', metadata),
                          if (task.request['negativePrompt'] is String)
                            _detailInfoRow(
                              '负向提示词',
                              task.request['negativePrompt'] as String,
                            ),
                        ],
                      ),
                    ),
                  ),
                ],
              ),
            ),
          );
        },
      ),
    );
  }

  Widget _detailInfoRow(String label, String value) {
    final p = DawnPalette.of(context);
    if (value.isEmpty) return const SizedBox.shrink();
    return Padding(
      padding: const EdgeInsets.only(bottom: 14),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(label, style: TextStyle(fontSize: 12.5, color: p.ink2)),
          const SizedBox(height: 4),
          Text(
            value,
            style: TextStyle(fontSize: 15, height: 1.45, color: p.ink),
          ),
        ],
      ),
    );
  }

  Future<void> _showImageDetail(ImageEntry entry) async {
    final p = DawnPalette.of(context);
    final transform = TransformationController();
    var zoom = 1.0;
    var copied = false;
    final dimensions = entry.width != null && entry.height != null
        ? '${entry.width}×${entry.height}'
        : '';
    final metadata = [
      entry.mode == 'edit' ? '编辑' : '生成',
      if (entry.aspect?.isNotEmpty == true) entry.aspect!,
      if (entry.resolution?.isNotEmpty == true) entry.resolution!,
      if (entry.quality?.isNotEmpty == true) entry.quality!,
      if (entry.format?.isNotEmpty == true) entry.format!.toUpperCase(),
      if (dimensions.isNotEmpty) dimensions,
    ].join(' · ');
    try {
      await Navigator.of(context).push<void>(
        CupertinoPageRoute(
          builder: (pageContext) => StatefulBuilder(
            builder: (pageContext, setPreviewState) => CupertinoPageScaffold(
              backgroundColor: p.groupedBg,
              navigationBar: CupertinoNavigationBar(
                backgroundColor: p.cardBg,
                border: Border(bottom: BorderSide(color: p.separator)),
                leading: CupertinoNavigationBarBackButton(
                  color: p.indigo,
                  previousPageTitle: '图库',
                  onPressed: () => Navigator.pop(pageContext),
                ),
                middle: Text(
                  '图片预览',
                  style: TextStyle(
                    color: p.ink,
                    fontSize: 15,
                    fontWeight: FontWeight.w600,
                  ),
                ),
                trailing: CupertinoButton(
                  padding: const EdgeInsets.all(5),
                  minimumSize: const Size(30, 30),
                  onPressed: () async {
                    final confirmed = await showCupertinoDialog<bool>(
                      context: pageContext,
                      builder: (dialogContext) => CupertinoAlertDialog(
                        title: const Text('删除这张图片？'),
                        content: const Text('删除后无法恢复。'),
                        actions: [
                          CupertinoDialogAction(
                            onPressed: () =>
                                Navigator.pop(dialogContext, false),
                            child: const Text('取消'),
                          ),
                          CupertinoDialogAction(
                            isDestructiveAction: true,
                            onPressed: () => Navigator.pop(dialogContext, true),
                            child: const Text('删除'),
                          ),
                        ],
                      ),
                    );
                    if (confirmed != true || !pageContext.mounted) return;
                    await HarnessClient.instance.studioDelete(entry.id);
                    if (pageContext.mounted) Navigator.pop(pageContext);
                    _loadGallery();
                  },
                  child: const Icon(
                    CupertinoIcons.trash,
                    size: 19,
                    color: iosRed,
                  ),
                ),
              ),
              child: SafeArea(
                top: false,
                child: Column(
                  children: [
                    Expanded(
                      child: Container(
                        width: double.infinity,
                        color: p.isDark
                            ? const Color(0xFF0C0D12)
                            : const Color(0xFFE9EAF0),
                        child: Stack(
                          children: [
                            Positioned.fill(
                              child: GestureDetector(
                                onDoubleTap: () {
                                  transform.value = Matrix4.identity();
                                  setPreviewState(() => zoom = 1);
                                },
                                child: InteractiveViewer(
                                  transformationController: transform,
                                  minScale: .7,
                                  maxScale: 5,
                                  boundaryMargin: const EdgeInsets.all(120),
                                  onInteractionUpdate: (_) {
                                    setPreviewState(() {
                                      zoom = transform.value
                                          .getMaxScaleOnAxis();
                                    });
                                  },
                                  child: Center(
                                    child: Image.network(
                                      HarnessClient.instance
                                          .resourceUri('/studio/${entry.id}')
                                          .toString(),
                                      fit: BoxFit.contain,
                                      errorBuilder: (_, _, _) => Icon(
                                        CupertinoIcons.photo,
                                        size: 42,
                                        color: p.ink3,
                                      ),
                                    ),
                                  ),
                                ),
                              ),
                            ),
                            Positioned(
                              right: 10,
                              bottom: 10,
                              child: Container(
                                height: 34,
                                padding: const EdgeInsets.symmetric(
                                  horizontal: 3,
                                ),
                                decoration: BoxDecoration(
                                  color: p.cardBg.withValues(alpha: .92),
                                  borderRadius: BorderRadius.circular(9),
                                  border: Border.all(color: p.separator),
                                ),
                                child: Row(
                                  mainAxisSize: MainAxisSize.min,
                                  children: [
                                    _previewButton(CupertinoIcons.minus, () {
                                      final next = (zoom - .25).clamp(.7, 5.0);
                                      transform.value = _zoomMatrix(next);
                                      setPreviewState(() => zoom = next);
                                    }),
                                    SizedBox(
                                      width: 42,
                                      child: Text(
                                        '${(zoom * 100).round()}%',
                                        textAlign: TextAlign.center,
                                        style: TextStyle(
                                          fontSize: 10,
                                          color: p.ink2,
                                        ),
                                      ),
                                    ),
                                    _previewButton(CupertinoIcons.plus, () {
                                      final next = (zoom + .25).clamp(.7, 5.0);
                                      transform.value = _zoomMatrix(next);
                                      setPreviewState(() => zoom = next);
                                    }),
                                    _previewButton(
                                      CupertinoIcons.arrow_counterclockwise,
                                      () {
                                        transform.value = Matrix4.identity();
                                        setPreviewState(() => zoom = 1);
                                      },
                                    ),
                                  ],
                                ),
                              ),
                            ),
                          ],
                        ),
                      ),
                    ),
                    Container(
                      width: double.infinity,
                      padding: const EdgeInsets.fromLTRB(14, 10, 14, 10),
                      decoration: BoxDecoration(
                        color: p.cardBg,
                        border: Border(top: BorderSide(color: p.separator)),
                      ),
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          Text(
                            entry.prompt.isEmpty ? '无提示词' : entry.prompt,
                            maxLines: 2,
                            overflow: TextOverflow.ellipsis,
                            style: TextStyle(
                              fontSize: 13,
                              height: 1.25,
                              fontWeight: FontWeight.w600,
                              color: p.ink,
                            ),
                          ),
                          const SizedBox(height: 4),
                          Text(
                            [
                              if (entry.folder.isNotEmpty) entry.folder,
                              metadata,
                            ].where((value) => value.isNotEmpty).join(' · '),
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: TextStyle(fontSize: 10.5, color: p.ink2),
                          ),
                          const SizedBox(height: 8),
                          SizedBox(
                            height: 34,
                            child: ListView(
                              scrollDirection: Axis.horizontal,
                              children: [
                                _previewAction(
                                  icon: copied
                                      ? CupertinoIcons.checkmark
                                      : CupertinoIcons.doc_on_doc,
                                  label: copied ? '已复制' : '复制提示词',
                                  onPressed: () async {
                                    await Clipboard.setData(
                                      ClipboardData(text: entry.prompt),
                                    );
                                    if (!pageContext.mounted) return;
                                    setPreviewState(() => copied = true);
                                    await Future<void>.delayed(
                                      const Duration(milliseconds: 1200),
                                    );
                                    if (pageContext.mounted) {
                                      setPreviewState(() => copied = false);
                                    }
                                  },
                                ),
                                const SizedBox(width: 7),
                                _previewAction(
                                  icon: CupertinoIcons.slider_horizontal_3,
                                  label: '载入参数',
                                  onPressed: () {
                                    setState(() {
                                      _applyEntryParams(entry);
                                      _view = 0;
                                    });
                                    Navigator.pop(pageContext);
                                  },
                                ),
                                const SizedBox(width: 7),
                                _previewAction(
                                  icon: CupertinoIcons.arrow_clockwise,
                                  label: '重新生成',
                                  onPressed: () {
                                    setState(() {
                                      _applyEntryParams(entry);
                                      _view = 0;
                                    });
                                    Navigator.pop(pageContext);
                                    _runGenerate(editMode: false);
                                  },
                                ),
                                const SizedBox(width: 7),
                                _previewAction(
                                  icon: CupertinoIcons.wand_stars,
                                  label: '用作输入',
                                  onPressed: () {
                                    setState(() {
                                      _editSource = entry;
                                      _promptCtrl.clear();
                                      _providerId = entry.providerId;
                                      _model = entry.model;
                                      _providerName = entry.providerId == null
                                          ? ''
                                          : '原图';
                                      _view = 1;
                                    });
                                    Navigator.pop(pageContext);
                                  },
                                ),
                                const SizedBox(width: 7),
                                _previewAction(
                                  icon: CupertinoIcons.folder,
                                  label: '整理',
                                  onPressed: () =>
                                      _showImageOrganizer(pageContext, entry),
                                ),
                              ],
                            ),
                          ),
                        ],
                      ),
                    ),
                  ],
                ),
              ),
            ),
          ),
        ),
      );
    } finally {
      transform.dispose();
    }
  }

  Widget _previewButton(IconData icon, VoidCallback onPressed) {
    final p = DawnPalette.of(context);
    return CupertinoButton(
      padding: const EdgeInsets.all(4),
      minimumSize: const Size(27, 27),
      onPressed: onPressed,
      child: Icon(icon, size: 15, color: p.ink),
    );
  }

  Widget _previewAction({
    required IconData icon,
    required String label,
    required VoidCallback onPressed,
  }) {
    final p = DawnPalette.of(context);
    return Container(
      decoration: BoxDecoration(
        color: p.groupedBg,
        borderRadius: BorderRadius.circular(8),
        border: Border.all(color: p.separator),
      ),
      child: CupertinoButton(
        padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 5),
        minimumSize: const Size(0, 32),
        onPressed: onPressed,
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            Icon(icon, size: 14, color: p.indigo),
            const SizedBox(width: 5),
            Text(
              label,
              style: TextStyle(
                fontSize: 11.5,
                fontWeight: FontWeight.w500,
                color: p.ink,
              ),
            ),
          ],
        ),
      ),
    );
  }

  Future<void> _showImageOrganizer(
    BuildContext pageContext,
    ImageEntry entry,
  ) async {
    final p = DawnPalette.of(pageContext);
    final tagCtrl = TextEditingController(text: entry.tags.join(', '));
    final folderCtrl = TextEditingController(text: entry.folder);
    try {
      await showWorkbenchForm<void>(
        context: pageContext,
        builder: (sheetContext) => Container(
          decoration: BoxDecoration(
            color: p.groupedBg,
            borderRadius: const BorderRadius.vertical(top: Radius.circular(18)),
          ),
          child: SafeArea(
            child: Padding(
              padding: const EdgeInsets.fromLTRB(16, 12, 16, 14),
              child: Column(
                mainAxisSize: MainAxisSize.min,
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Row(
                    children: [
                      Expanded(
                        child: Text(
                          '整理图片',
                          style: TextStyle(
                            fontSize: 16,
                            fontWeight: FontWeight.w600,
                            color: p.ink,
                          ),
                        ),
                      ),
                      CupertinoButton(
                        padding: const EdgeInsets.all(4),
                        minimumSize: const Size(28, 28),
                        onPressed: () => Navigator.pop(sheetContext),
                        child: Icon(
                          CupertinoIcons.xmark_circle_fill,
                          size: 21,
                          color: p.ink3,
                        ),
                      ),
                    ],
                  ),
                  const SizedBox(height: 10),
                  Row(
                    children: [
                      Expanded(child: _sheetField(folderCtrl, '文件夹')),
                      const SizedBox(width: 10),
                      Expanded(child: _sheetField(tagCtrl, '标签（逗号分隔）')),
                    ],
                  ),
                  const SizedBox(height: 12),
                  SizedBox(
                    width: double.infinity,
                    height: 36,
                    child: CupertinoButton(
                      color: p.indigo,
                      padding: EdgeInsets.zero,
                      onPressed: () async {
                        final folder = folderCtrl.text.trim();
                        if (folder == '全部' || folder == '未分类') {
                          _toast('请使用自定义文件夹名称');
                          return;
                        }
                        await HarnessClient.instance.studioTag(
                          entry.id,
                          folder,
                          tagCtrl.text
                              .split(',')
                              .map((tag) => tag.trim())
                              .where((tag) => tag.isNotEmpty)
                              .toList(),
                        );
                        if (folder.isNotEmpty &&
                            !_folderNames.contains(folder)) {
                          setState(() => _folderNames.add(folder));
                          await _saveFolders();
                        }
                        if (sheetContext.mounted) {
                          Navigator.pop(sheetContext);
                        }
                        _loadGallery();
                      },
                      child: const Text(
                        '保存更改',
                        style: TextStyle(
                          fontSize: 13,
                          fontWeight: FontWeight.w600,
                          color: Color(0xFFFFFFFF),
                        ),
                      ),
                    ),
                  ),
                ],
              ),
            ),
          ),
        ),
      );
    } finally {
      tagCtrl.dispose();
      folderCtrl.dispose();
    }
  }

  Matrix4 _zoomMatrix(double value) {
    return Matrix4.identity()
      ..setEntry(0, 0, value)
      ..setEntry(1, 1, value)
      ..setEntry(2, 2, value);
  }

  Widget _sheetField(TextEditingController ctrl, String label) {
    final p = DawnPalette.of(context);
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text(label, style: TextStyle(fontSize: 11, color: p.ink2)),
        const SizedBox(height: 4),
        CupertinoTextField(
          controller: ctrl,
          padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
          decoration: BoxDecoration(
            color: p.cardBg,
            borderRadius: BorderRadius.circular(8),
            border: Border.all(color: p.separator),
          ),
          style: const TextStyle(fontSize: 13),
        ),
      ],
    );
  }

  @override
  Widget build(BuildContext context) {
    final queueState = ref.watch(studioQueueProvider);
    ref.listen<int>(
      studioQueueProvider.select((value) => value.galleryRevision),
      (previous, next) {
        if (previous != next) _loadGallery();
      },
    );
    final activeTaskCount = queueState.tasks
        .where((task) => task.status == 'queued' || task.status == 'running')
        .length;
    final queueLabel = activeTaskCount > 0 ? '队列 $activeTaskCount' : '队列';
    return IosScreen(
      navBar: IosNavBar(
        title: '绘图',
        actions: [
          ModelPickerChip(
            label: _model == null || _model!.isEmpty
                ? (_providerName.isEmpty ? '默认模型' : '$_providerName · 默认')
                : (_providerName.isEmpty
                      ? _model!
                      : '$_providerName · $_model'),
            onTap: () => showModelPickerSheet(
              context,
              title: '生图供应商与模型',
              imageOnly: true,
              imageMode: _view == 1 ? 'edit' : 'generate',
              selectedProviderId: _providerId,
              selectedModel: _model,
              onAddProvider: _addImageProvider,
              onSelected: (pid, model, pname) => setState(() {
                _providerId = pid;
                _model = model;
                _providerName = pname ?? '';
              }),
            ),
          ),
          if (_view == 2)
            IosIconButton(icon: CupertinoIcons.refresh, onPressed: _loadGallery)
          else if (_view == 3)
            IosIconButton(icon: CupertinoIcons.refresh, onPressed: _loadTasks),
        ],
        bottom: Padding(
          padding: const EdgeInsets.fromLTRB(16, 4, 16, 10),
          child: SizedBox(
            width: double.infinity,
            child: CupertinoSlidingSegmentedControl<int>(
              groupValue: _view,
              children: {
                for (final (index, label) in [
                  '生成',
                  '编辑',
                  '图库',
                  queueLabel,
                ].indexed)
                  index: Padding(
                    padding: const EdgeInsets.symmetric(vertical: 6),
                    child: FittedBox(
                      fit: BoxFit.scaleDown,
                      child: Text(
                        label,
                        style: TextStyle(
                          fontSize: 14,
                          fontWeight: index == _view
                              ? FontWeight.w600
                              : FontWeight.w400,
                        ),
                      ),
                    ),
                  ),
              },
              onValueChanged: (value) {
                FocusScope.of(context).unfocus();
                if (value != null) setState(() => _view = value);
              },
            ),
          ),
        ),
      ),
      child: _view < 2
          ? _studioForm(_view == 1)
          : _view == 2
          ? _buildLibraryView()
          : _buildQueueView(),
    );
  }

  Widget _studioForm(bool edit) {
    final p = DawnPalette.of(context);
    final busy = _tasks.any(
      (t) => t.status == 'running' || t.status == 'queued',
    );
    Widget prompt({bool negative = false}) => WorkbenchPanel(
      child: Column(
        children: [
          CupertinoTextField(
            controller: negative ? _negativeCtrl : _promptCtrl,
            minLines: negative ? 1 : 4,
            maxLines: negative ? 3 : 8,
            keyboardType: TextInputType.multiline,
            padding: const EdgeInsets.fromLTRB(15, 14, 15, 8),
            decoration: const BoxDecoration(),
            style: TextStyle(color: p.ink, fontSize: 16, height: 1.48),
            placeholder: negative
                ? '不希望出现的元素…'
                : edit
                ? '描述如何修改这张图片…'
                : '描述你想要的图像…',
            placeholderStyle: TextStyle(
              fontSize: 15.5,
              color: p.ink2,
              height: 1.48,
            ),
          ),
          Align(
            alignment: Alignment.centerRight,
            child: Padding(
              padding: const EdgeInsets.only(right: 14),
              child: WorkbenchButton(
                label: negative ? '优化负向提示词' : '优化提示词',
                onTap: () => _showPromptOptimizer(isNegative: negative),
                child: Row(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Icon(CupertinoIcons.wand_stars, color: p.indigo, size: 16),
                    const SizedBox(width: 6),
                    Text(
                      '优化提示词',
                      style: TextStyle(
                        fontSize: 13.5,
                        fontWeight: FontWeight.w500,
                        color: p.indigo,
                      ),
                    ),
                  ],
                ),
              ),
            ),
          ),
        ],
      ),
    );
    return LayoutBuilder(
      builder: (context, box) {
        final wide = box.maxWidth >= 640;
        final form = Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            if (edit) ...[
              WorkbenchPanel(
                child: IosRow(
                  icon: CupertinoIcons.photo_on_rectangle,
                  iconColor: p.indigo,
                  title: _editSource == null ? '选择参考图' : '更换参考图',
                  subtitle: _editSource?.prompt,
                  onTap: _pickEditSource,
                  trailing: _editSource == null
                      ? null
                      : ClipRRect(
                          borderRadius: BorderRadius.circular(10),
                          child: Image.network(
                            HarnessClient.instance
                                .resourceUri('/studio/${_editSource!.id}')
                                .toString(),
                            width: 50,
                            height: 50,
                            fit: BoxFit.cover,
                            errorBuilder: (_, _, _) =>
                                const Icon(CupertinoIcons.photo),
                          ),
                        ),
                ),
              ),
              const SizedBox(height: 12),
            ],
            prompt(),
            if (!edit && _advanced) ...[
              const WorkbenchCaption('负向提示词'),
              prompt(negative: true),
            ],
          ],
        );
        final settings = WorkbenchPanel(
          child: Column(
            children: [
              _paramRow(
                '比例',
                _aspects,
                _aspect,
                (v) => setState(() => _aspect = v),
              ),
              if (!edit) ...[
                const WorkbenchDivider(),
                _paramRow(
                  '分辨率',
                  _resolutions,
                  _resolution,
                  (v) => setState(() => _resolution = v),
                ),
                const WorkbenchDivider(),
                _paramRow(
                  '数量',
                  const ['1', '2', '3', '4'],
                  '$_n',
                  (v) => setState(() => _n = int.parse(v)),
                ),
              ],
              const WorkbenchDivider(),
              CupertinoButton(
                padding: const EdgeInsets.symmetric(
                  horizontal: 14,
                  vertical: 13,
                ),
                onPressed: () => setState(() => _advanced = !_advanced),
                child: Row(
                  children: [
                    Expanded(
                      child: Text(
                        '更多参数',
                        style: TextStyle(color: p.ink, fontSize: 15),
                      ),
                    ),
                    Text(
                      '${_qualityLabel(_quality)} · ${_format.toUpperCase()}',
                      style: TextStyle(fontSize: 13, color: p.ink2),
                    ),
                    const SizedBox(width: 8),
                    AnimatedRotation(
                      turns: _advanced ? .5 : 0,
                      duration: workbenchMotion(context, 160),
                      child: Icon(
                        CupertinoIcons.chevron_down,
                        size: 13,
                        color: p.ink2,
                      ),
                    ),
                  ],
                ),
              ),
              AnimatedSize(
                duration: workbenchMotion(context, 180),
                alignment: Alignment.topCenter,
                child: !_advanced
                    ? const SizedBox.shrink()
                    : Column(
                        children: [
                          _paramRow(
                            '质量',
                            _qualities,
                            _quality,
                            (v) => setState(() => _quality = v),
                          ),
                          _paramRow(
                            '格式',
                            _formats,
                            _format,
                            (v) => setState(() => _format = v),
                          ),
                        ],
                      ),
              ),
            ],
          ),
        );
        return Column(
          children: [
            Expanded(
              child: SingleChildScrollView(
                padding: const EdgeInsets.fromLTRB(16, 6, 16, 20),
                keyboardDismissBehavior:
                    ScrollViewKeyboardDismissBehavior.onDrag,
                child: wide
                    ? Row(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Expanded(child: form),
                          const SizedBox(width: 14),
                          Expanded(child: settings),
                        ],
                      )
                    : Column(
                        children: [form, const SizedBox(height: 16), settings],
                      ),
              ),
            ),
            if (box.maxHeight > 160)
              ValueListenableBuilder<TextEditingValue>(
                valueListenable: _promptCtrl,
                builder: (_, v, _) => WorkbenchSubmit(
                  title: busy
                      ? '加入队列'
                      : edit
                      ? '开始编辑'
                      : '开始生成',
                  icon: edit
                      ? CupertinoIcons.wand_stars
                      : CupertinoIcons.sparkles,
                  busy: _submitting,
                  onTap: v.text.trim().isEmpty
                      ? null
                      : () => _runGenerate(editMode: edit),
                ),
              ),
          ],
        );
      },
    );
  }

  String _qualityLabel(String value) => switch (value) {
    'auto' => '自动',
    'low' => '低',
    'medium' => '中',
    'high' => '高',
    _ => value,
  };

  Widget _buildLibraryView() {
    final p = DawnPalette.of(context);
    final folders = <String>{
      ..._folderNames,
      ..._gallery.map((entry) => entry.folder).where((name) => name.isNotEmpty),
    }.toList()..sort();
    final visible = _activeFolder == null
        ? _gallery
        : _gallery.where((entry) => entry.folder == _activeFolder).toList();
    return Column(
      children: [
        Padding(
          padding: const EdgeInsets.fromLTRB(18, 14, 18, 4),
          child: Row(
            children: [
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    const Text(
                      '图库',
                      style: TextStyle(
                        fontSize: 22,
                        fontWeight: FontWeight.w700,
                      ),
                    ),
                    Text(
                      _activeFolder == null
                          ? '所有创作'
                          : (_activeFolder!.isEmpty ? '未分类' : _activeFolder!),
                      style: TextStyle(fontSize: 12, color: p.ink2),
                    ),
                  ],
                ),
              ),
              Text(
                '${visible.length} 张',
                style: TextStyle(fontSize: 12, color: p.ink2),
              ),
              const SizedBox(width: 4),
              if (_activeFolder != null && _activeFolder!.isNotEmpty)
                IosIconButton(
                  icon: CupertinoIcons.ellipsis_circle,
                  tooltip: '文件夹操作',
                  onPressed: () => _showFolderActions(_activeFolder!),
                ),
              IosIconButton(
                icon: CupertinoIcons.folder_badge_plus,
                tooltip: '新建文件夹',
                onPressed: _createFolder,
              ),
            ],
          ),
        ),
        Padding(
          padding: const EdgeInsets.fromLTRB(16, 8, 16, 2),
          child: CupertinoSearchTextField(
            controller: _searchCtrl,
            placeholder: '搜索提示词',
            onSubmitted: (v) {
              setState(() => _search = v.trim());
              _loadGallery();
            },
            onSuffixTap: () {
              _searchCtrl.clear();
              setState(() => _search = '');
              _loadGallery();
            },
          ),
        ),
        SizedBox(
          height: 54,
          child: ListView(
            padding: const EdgeInsets.fromLTRB(16, 10, 16, 8),
            scrollDirection: Axis.horizontal,
            children: [
              _folderChip(
                '全部',
                _activeFolder == null,
                () => setState(() => _activeFolder = null),
                count: _gallery.length,
              ),
              const SizedBox(width: 8),
              _folderChip(
                '未分类',
                _activeFolder == '',
                () => setState(() => _activeFolder = ''),
                count: _gallery.where((entry) => entry.folder.isEmpty).length,
              ),
              for (final name in folders) ...[
                const SizedBox(width: 8),
                _folderChip(
                  name,
                  _activeFolder == name,
                  () => setState(() => _activeFolder = name),
                  onLongPress: () => _showFolderActions(name),
                  count: _gallery.where((entry) => entry.folder == name).length,
                ),
              ],
            ],
          ),
        ),
        Expanded(
          child: visible.isEmpty
              ? IosEmptyHint(
                  icon: _gallery.isEmpty
                      ? CupertinoIcons.photo_on_rectangle
                      : CupertinoIcons.folder,
                  title: _gallery.isEmpty
                      ? '还没有图像'
                      : (_activeFolder == '' ? '未分类文件夹为空' : '此文件夹暂无图片'),
                  subtitle: _gallery.isEmpty
                      ? '去「生成」或「编辑」创作一张吧'
                      : '在图片详情中移动图片到这里',
                )
              : GridView.builder(
                  padding: const EdgeInsets.fromLTRB(16, 4, 16, 20),
                  gridDelegate: const SliverGridDelegateWithFixedCrossAxisCount(
                    crossAxisCount: 2,
                    crossAxisSpacing: 12,
                    mainAxisSpacing: 12,
                    childAspectRatio: .79,
                  ),
                  itemCount: visible.length,
                  itemBuilder: (ctx, i) => _ImageCard(
                    entry: visible[i],
                    onOpen: () => _showImageDetail(visible[i]),
                    onDelete: () async {
                      await HarnessClient.instance.studioDelete(visible[i].id);
                      _loadGallery();
                    },
                  ),
                ),
        ),
      ],
    );
  }

  Widget _folderChip(
    String label,
    bool selected,
    VoidCallback onTap, {
    VoidCallback? onLongPress,
    int? count,
  }) {
    final p = DawnPalette.of(context);
    return GestureDetector(
      onTap: onTap,
      onLongPress: onLongPress,
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 7),
        decoration: BoxDecoration(
          color: selected ? p.indigo : p.cardBg,
          borderRadius: BorderRadius.circular(10),
          border: Border.all(color: selected ? p.indigo : p.separator),
        ),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            Icon(
              label == '未分类' ? CupertinoIcons.tray : CupertinoIcons.folder_fill,
              size: 14,
              color: selected ? Colors.white : p.ink2,
            ),
            const SizedBox(width: 5),
            Text(
              count == null ? label : '$label  $count',
              style: TextStyle(
                fontSize: 12,
                fontWeight: selected ? FontWeight.w600 : FontWeight.w400,
                color: selected ? Colors.white : p.ink,
              ),
            ),
          ],
        ),
      ),
    );
  }

  Widget _buildQueueView() {
    final p = DawnPalette.of(context);
    final tasks = _tasks;
    final failed = tasks.where((task) => task.status == 'error').length;
    final finished = tasks
        .where((task) => task.status == 'success' || task.status == 'error')
        .length;
    final concurrency = _maxConcurrentTasks;
    return ListView.builder(
      padding: const EdgeInsets.fromLTRB(16, 6, 16, 24),
      itemCount: tasks.isEmpty ? 2 : tasks.length + 1,
      itemBuilder: (ctx, index) {
        if (index == 0) {
          return Column(
            children: [
              WorkbenchPanel(
                child: Padding(
                  padding: const EdgeInsets.fromLTRB(14, 4, 4, 4),
                  child: Row(
                    children: [
                      Expanded(
                        child: Text(
                          '同时运行',
                          style: TextStyle(fontSize: 15, color: p.ink),
                        ),
                      ),
                      for (final diff in [-1, 1]) ...[
                        if (diff == 1)
                          Text(
                            '$concurrency',
                            style: TextStyle(
                              fontSize: 15,
                              fontWeight: FontWeight.w600,
                              color: p.ink,
                            ),
                          ),
                        WorkbenchButton(
                          label: diff < 0 ? '减少并发数' : '增加并发数',
                          onTap:
                              concurrency + diff < 1 || concurrency + diff > 8
                              ? null
                              : () => _setConcurrency(concurrency + diff),
                          child: Icon(
                            diff < 0
                                ? CupertinoIcons.minus
                                : CupertinoIcons.plus,
                            size: 16,
                            color:
                                concurrency + diff < 1 || concurrency + diff > 8
                                ? p.ink3
                                : p.indigo,
                          ),
                        ),
                      ],
                    ],
                  ),
                ),
              ),
              if (tasks.isNotEmpty)
                WorkbenchCaption(
                  '队列 · ${tasks.length}',
                  action: finished == 0
                      ? null
                      : WorkbenchButton(
                          label: '队列操作',
                          onTap: () => _queueActions(failed),
                          child: Icon(
                            CupertinoIcons.ellipsis,
                            color: p.ink2,
                            size: 18,
                          ),
                        ),
                ),
            ],
          );
        }
        if (tasks.isEmpty) {
          return const Padding(
            padding: EdgeInsets.only(top: 24),
            child: IosEmptyHint(
              icon: CupertinoIcons.list_bullet,
              title: '队列为空',
              subtitle: '生成、编辑或对话触发的绘图任务会显示在这里',
            ),
          );
        }
        final task = tasks[index - 1];
        final mode = task.request['mode'] == 'edit' ? '编辑' : '生成';
        final running = task.status == 'running';
        final error = task.status == 'error';
        final tone = error
            ? iosRed
            : task.status == 'success'
            ? CupertinoColors.systemGreen.resolveFrom(context)
            : p.indigo;
        final icon = Container(
          width: 42,
          height: 42,
          alignment: Alignment.center,
          color: tone.withValues(alpha: .08),
          child: running
              ? CupertinoActivityIndicator(radius: 8, color: tone)
              : Icon(
                  error
                      ? CupertinoIcons.exclamationmark_circle
                      : mode == '编辑'
                      ? CupertinoIcons.pencil
                      : CupertinoIcons.sparkles,
                  color: tone,
                  size: 19,
                ),
        );
        Widget thumbnail() {
          if (task.entries.isNotEmpty) {
            return Image.network(
              HarnessClient.instance
                  .resourceUri('/studio/${task.entries.first.id}')
                  .toString(),
              width: 42,
              height: 42,
              fit: BoxFit.cover,
              errorBuilder: (_, _, _) => icon,
            );
          }
          final source = task.request['inputImageId'];
          if (source is String && source.isNotEmpty) {
            return Image.network(
              HarnessClient.instance.resourceUri('/studio/$source').toString(),
              width: 42,
              height: 42,
              fit: BoxFit.cover,
              errorBuilder: (_, _, _) => icon,
            );
          }
          final encoded = task.request['inputImageB64'];
          if (encoded is String && encoded.isNotEmpty) {
            try {
              return Image.memory(
                base64Decode(encoded.split(',').last),
                cacheWidth: 126,
                width: 42,
                height: 42,
                fit: BoxFit.cover,
                errorBuilder: (_, _, _) => icon,
              );
            } on FormatException {
              return icon;
            }
          }
          return icon;
        }

        return Padding(
          padding: const EdgeInsets.only(bottom: 8),
          child: WorkbenchPanel(
            child: Row(
              children: [
                Expanded(
                  child: CupertinoButton(
                    padding: const EdgeInsets.fromLTRB(12, 12, 4, 12),
                    onPressed: () => _showTaskDetail(task),
                    child: Row(
                      children: [
                        ClipRRect(
                          borderRadius: BorderRadius.circular(12),
                          child: thumbnail(),
                        ),
                        const SizedBox(width: 12),
                        Expanded(
                          child: Column(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: [
                              Text(
                                task.label,
                                maxLines: 2,
                                overflow: TextOverflow.ellipsis,
                                style: TextStyle(
                                  fontSize: 15,
                                  height: 1.36,
                                  color: p.ink,
                                  fontWeight: FontWeight.w500,
                                ),
                              ),
                              const SizedBox(height: 4),
                              Text(
                                '${task.createdByAgent ? 'AI · ' : ''}$mode · ${_taskStatus(task.status)}',
                                style: TextStyle(
                                  fontSize: 12.5,
                                  color: error ? iosRed : p.ink2,
                                ),
                              ),
                              if (error && task.error?.isNotEmpty == true)
                                Padding(
                                  padding: const EdgeInsets.only(top: 4),
                                  child: Text(
                                    task.error!,
                                    maxLines: 2,
                                    overflow: TextOverflow.ellipsis,
                                    style: TextStyle(
                                      fontSize: 12.5,
                                      color: p.ink2,
                                    ),
                                  ),
                                ),
                            ],
                          ),
                        ),
                      ],
                    ),
                  ),
                ),
                if (error)
                  WorkbenchButton(
                    label: '重试任务',
                    onTap: () => _retryTask(task.id),
                    child: Icon(
                      CupertinoIcons.arrow_clockwise,
                      size: 17,
                      color: p.indigo,
                    ),
                  ),
                WorkbenchButton(
                  label: '查看任务详情',
                  onTap: () => _showTaskDetail(task),
                  child: Icon(
                    CupertinoIcons.chevron_forward,
                    size: 14,
                    color: p.ink3,
                  ),
                ),
              ],
            ),
          ),
        );
      },
    );
  }

  Future<void> _queueActions(int failed) async {
    final result = await showCupertinoModalPopup<String>(
      context: context,
      builder: (ctx) => CupertinoActionSheet(
        title: const Text('绘图队列'),
        actions: [
          if (failed > 0)
            CupertinoActionSheetAction(
              onPressed: () => Navigator.pop(ctx, 'retry'),
              child: Text('重试 $failed 个失败任务'),
            ),
          CupertinoActionSheetAction(
            isDestructiveAction: true,
            onPressed: () => Navigator.pop(ctx, 'clear'),
            child: const Text('清除完成和失败的记录'),
          ),
        ],
        cancelButton: CupertinoActionSheetAction(
          onPressed: () => Navigator.pop(ctx),
          child: const Text('取消'),
        ),
      ),
    );
    if (!mounted) return;
    if (result == 'clear') _clearFinishedTasks();
    if (result == 'retry') _retryAllFailedTasks();
  }

  Widget _paramRow(
    String label,
    List<String> choices,
    String current,
    ValueChanged<String> change,
  ) {
    final p = DawnPalette.of(context);
    return Padding(
      padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 8),
      child: Row(
        children: [
          SizedBox(
            width: 63,
            child: Text(label, style: TextStyle(fontSize: 14.5, color: p.ink)),
          ),
          Expanded(
            child: Wrap(
              spacing: 4,
              runSpacing: 2,
              children: [
                for (final value in choices)
                  WorkbenchButton(
                    label: '$label $value',
                    selected: current == value,
                    onTap: () => change(value),
                    child: AnimatedContainer(
                      duration: workbenchMotion(context, 170),
                      constraints: const BoxConstraints(minWidth: 40),
                      padding: const EdgeInsets.symmetric(
                        horizontal: 8,
                        vertical: 7,
                      ),
                      decoration: BoxDecoration(
                        color: current == value
                            ? p.indigo.withValues(alpha: .125)
                            : p.ink.withValues(alpha: .038),
                        borderRadius: BorderRadius.circular(11),
                      ),
                      child: Text(
                        label == '质量'
                            ? _qualityLabel(value)
                            : value.toUpperCase(),
                        textAlign: TextAlign.center,
                        style: TextStyle(
                          fontSize: 13,
                          fontWeight: current == value
                              ? FontWeight.w600
                              : FontWeight.w400,
                          color: current == value ? p.indigo : p.ink2,
                        ),
                      ),
                    ),
                  ),
              ],
            ),
          ),
        ],
      ),
    );
  }
}

class _ImageCard extends StatelessWidget {
  const _ImageCard({
    required this.entry,
    required this.onOpen,
    required this.onDelete,
  });

  final ImageEntry entry;
  final VoidCallback onOpen;
  final VoidCallback onDelete;

  @override
  Widget build(BuildContext context) {
    final p = DawnPalette.of(context);
    return GestureDetector(
      onTap: onOpen,
      child: Container(
        decoration: BoxDecoration(
          color: p.cardBg,
          borderRadius: BorderRadius.circular(14),
          border: Border.all(color: p.separator),
          boxShadow: [
            BoxShadow(
              color: p.ink.withValues(alpha: .06),
              blurRadius: 10,
              offset: Offset(0, 3),
            ),
          ],
        ),
        clipBehavior: Clip.antiAlias,
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Expanded(
              child: Stack(
                fit: StackFit.expand,
                children: [
                  ColoredBox(
                    color: p.groupedBg,
                    child: Image.network(
                      HarnessClient.instance
                          .resourceUri('/studio/${entry.id}')
                          .toString(),
                      fit: BoxFit.cover,
                      errorBuilder: (ctx, e, _) => const Center(
                        child: Icon(
                          CupertinoIcons.photo,
                          size: 30,
                          color: Color(0xFFC7C7CC),
                        ),
                      ),
                    ),
                  ),
                  Positioned(
                    top: 8,
                    right: 8,
                    child: GestureDetector(
                      onTap: onDelete,
                      child: Container(
                        width: 28,
                        height: 28,
                        decoration: BoxDecoration(
                          color: const Color(0xCC000000),
                          borderRadius: BorderRadius.circular(9),
                        ),
                        child: const Icon(
                          CupertinoIcons.trash,
                          size: 14,
                          color: Color(0xFFFFFFFF),
                        ),
                      ),
                    ),
                  ),
                ],
              ),
            ),
            Padding(
              padding: const EdgeInsets.fromLTRB(10, 8, 8, 9),
              child: Row(
                crossAxisAlignment: CrossAxisAlignment.end,
                children: [
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(
                          entry.prompt,
                          maxLines: 2,
                          overflow: TextOverflow.ellipsis,
                          style: const TextStyle(
                            fontSize: 12,
                            fontWeight: FontWeight.w600,
                            height: 1.2,
                          ),
                        ),
                        const SizedBox(height: 5),
                        Row(
                          children: [
                            Icon(
                              CupertinoIcons.folder,
                              size: 11,
                              color: p.ink3,
                            ),
                            const SizedBox(width: 3),
                            Expanded(
                              child: Text(
                                entry.folder.isEmpty ? '未分类' : entry.folder,
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                                style: TextStyle(fontSize: 10, color: p.ink2),
                              ),
                            ),
                            if (entry.tags.isNotEmpty) ...[
                              const SizedBox(width: 6),
                              Icon(CupertinoIcons.tag, size: 11, color: p.ink3),
                              const SizedBox(width: 2),
                              Flexible(
                                child: Text(
                                  entry.tags.first,
                                  maxLines: 1,
                                  overflow: TextOverflow.ellipsis,
                                  style: TextStyle(fontSize: 10, color: p.ink2),
                                ),
                              ),
                            ],
                          ],
                        ),
                      ],
                    ),
                  ),
                  const SizedBox(width: 4),
                  Icon(CupertinoIcons.chevron_right, size: 14, color: p.ink3),
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }
}
