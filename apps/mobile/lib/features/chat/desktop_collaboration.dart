import 'dart:async';

import 'package:flutter/cupertino.dart';

import '../../core/desktop_project.dart';
import '../../core/display_preferences.dart';
import '../../core/glass.dart';
import '../../core/ios_ui.dart';
import '../../core/markdown_renderer.dart';
import '../connect/dashboard.dart';
import 'desktop_tasks.dart';
import 'group_page.dart';
import 'workbench_chrome.dart';
import 'workbench_tools.dart';

class _Thread {
  final input = TextEditingController();
  final turns = <({bool user, String text})>[];
  bool pending = false;
  String? failure;
  String get title => turns.firstOrNull?.text ?? input.text.trim();
}

class DesktopCollaboration extends StatefulWidget {
  const DesktopCollaboration({
    super.key,
    required this.visible,
    required this.onCanPop,
    required this.onTakeLocal,
  });

  final bool visible;
  final ValueChanged<bool> onCanPop;
  final ValueChanged<String> onTakeLocal;

  @override
  State<DesktopCollaboration> createState() => DesktopCollaborationState();
}

class DesktopCollaborationState extends State<DesktopCollaboration>
    with WidgetsBindingObserver {
  final _focus = FocusNode();
  final _dashboard = GlobalKey<ConnectDashboardState>();
  bool? _signedIn;
  final _threads = <_Thread>[];
  _Thread? _current;
  DesktopProject? _client;
  DesktopStatus? _status;
  List<DesktopStatus>? _projects;
  bool _allProjects = false;
  String? _expanded;
  Timer? _poll;
  DateTime? _synced;
  List<String>? _docs;
  int _tab = 0;
  bool _syncing = false;
  bool _online = false;
  String? _error;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
  }

  @override
  void didUpdateWidget(DesktopCollaboration oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.visible != widget.visible) {
      if (!widget.visible) {
        _poll?.cancel();
        _focus.unfocus();
      } else if (_client != null) {
        WidgetsBinding.instance.addPostFrameCallback((_) {
          if (mounted && widget.visible) _sync();
        });
      }
    }
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed && widget.visible) {
      _sync();
    } else {
      _poll?.cancel();
    }
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _poll?.cancel();
    _client?.close();
    _focus.dispose();
    for (final t in _threads) {
      t.input.dispose();
    }
    super.dispose();
  }

  void newConversation() {
    if (_client == null && _dashboard.currentState?.openComposer() == true) {
      return;
    }
    final thread =
        _threads
            .where((item) => !item.pending && item.title.isEmpty)
            .firstOrNull ??
        _Thread();
    _threads.remove(thread);
    _threads.insert(0, thread);
    _open(thread);
  }

  void _open(_Thread thread) {
    _poll?.cancel();
    setState(() {
      _tab = 0;
      _current = thread;
    });
    widget.onCanPop(true);
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted && widget.visible && _current == thread) {
        _focus.requestFocus();
      }
    });
  }

  void back() {
    _focus.unfocus();
    setState(() => _current = null);
    widget.onCanPop(false);
  }

  Future<void> _connect() async {
    _focus.unfocus();
    final connection = await Navigator.of(context)
        .push<({DesktopProject client, DesktopStatus status})>(
          CupertinoPageRoute(builder: (_) => const _ConnectPage()),
        );
    if (connection == null) return;
    if (!mounted) {
      connection.client.close();
      return;
    }
    setState(() {
      _client = connection.client;
      _status = connection.status;
      _online = true;
      _synced = DateTime.now();
      _error = null;
    });
    if (_tab != 0) await _sync();
  }

  Future<void> _disconnect() async {
    final confirmed = await _confirm(
      '断开电脑连接？',
      '将清除这次连接的授权、对话和文件列表。电脑上已经开始的任务不会停止。',
      '断开',
    );
    if (confirmed != true || !mounted) return;
    _poll?.cancel();
    _client?.close();
    final old = [..._threads];
    setState(() {
      _client = null;
      _online = false;
      _status = null;
      _synced = null;
      _error = null;
      _syncing = false;
      _docs = null;
      _projects = null;
      _allProjects = false;
      _expanded = null;
      _threads.clear();
      _tab = 0;
      _current = null;
    });
    widget.onCanPop(false);
    for (final thread in old) {
      thread.input.dispose();
    }
  }

  Future<bool?> _confirm(String title, String text, String action) =>
      showCupertinoDialog<bool>(
        context: context,
        builder: (ctx) => CupertinoAlertDialog(
          title: Text(title),
          content: Text(text),
          actions: [
            CupertinoDialogAction(
              onPressed: () => Navigator.pop(ctx),
              child: const Text('取消'),
            ),
            CupertinoDialogAction(
              isDestructiveAction: true,
              onPressed: () => Navigator.pop(ctx, true),
              child: Text(action),
            ),
          ],
        ),
      );

  void _fail(DesktopFailure error) {
    if (error.disconnected) _online = false;
    _error = error.message;
  }

  Future<void> _sync() async {
    final client = _client;
    if (client == null || _syncing) return;
    _poll?.cancel();
    setState(() {
      _syncing = true;
      _error = null;
    });
    try {
      final status = await client.sync();
      if (!mounted || _client != client) return;
      setState(() {
        _status = status;
        _online = true;
        _synced = DateTime.now();
      });
      if (_tab == 1 && _allProjects) {
        final projects = await client.projects();
        if (mounted && _client == client) {
          _projects = projects;
          if (!projects.any((p) => p.id == _expanded)) _expanded = null;
        }
      }
      if (_tab == 2) {
        final docs = await client.documents();
        if (mounted && _client == client) _docs = docs;
      }
    } on DesktopFailure catch (e) {
      if (mounted && _client == client) _fail(e);
    } finally {
      if (mounted && _client == client) {
        setState(() => _syncing = false);
        if (widget.visible &&
            _tab == 1 &&
            _online &&
            WidgetsBinding.instance.lifecycleState ==
                AppLifecycleState.resumed) {
          _poll = Timer(const Duration(seconds: 15), _sync);
        }
      }
    }
  }

  Future<void> _command(DesktopStatus project) async {
    final client = _client;
    if (client == null || !_online || _status == null || _syncing) return;
    final start = !project.running;
    final action = start ? '启动' : '停止';
    final ok = await _confirm(
      '$action项目「${project.name}」？',
      '目标电脑 ${client.host}，项目 ${project.id}。${start ? '桌面端可能会安装项目依赖并运行开发服务。' : '其他正在使用这个项目的人会受到影响。'}',
      action,
    );
    if (!mounted || ok != true || client != _client || !_online || _syncing) {
      return;
    }
    _poll?.cancel();
    setState(() => _syncing = true);
    try {
      await client.setRunning(start, projectId: project.id);
    } on DesktopFailure catch (e) {
      if (mounted && _client == client) _fail(e);
      return;
    } finally {
      if (mounted && _client == client) setState(() => _syncing = false);
    }
    await _sync();
  }

  Future<void> _read(String path, {DesktopStatus? logFor}) async {
    final client = _client;
    if (client == null || !_online || _syncing) return;
    setState(() => _syncing = true);
    try {
      final data = logFor == null
          ? await client.read(path)
          : await client.logs(logFor.id);
      if (!mounted || client != _client) return;
      if (!widget.visible || _current != null) return;
      await Navigator.of(context).push(
        cupertinoRoute(
          WorkbenchReader(
            title: logFor == null
                ? path.split('/').last
                : '${logFor.name} · 运行日志',
            markdown: logFor != null && data.trim().isEmpty ? '暂无日志。' : data,
            fromDesktop: true,
            startInSource:
                logFor != null || path.toLowerCase().endsWith('.txt'),
            allowNetworkImages: false,
            onInsert: widget.onTakeLocal,
          ),
        ),
      );
    } on DesktopFailure catch (e) {
      if (mounted && _client == client) _fail(e);
    } finally {
      if (mounted && _client == client) {
        setState(() => _syncing = false);
        if (widget.visible && _tab == 1) unawaited(_sync());
      }
    }
  }

  Future<void> _send(_Thread thread) async {
    final client = _client;
    if (client == null || !_online || thread.pending) return;
    final original = thread.input.text;
    if (original.trim().isEmpty) return;
    final prompt = (user: true, text: original.trim());
    setState(() {
      thread.pending = true;
      thread.failure = null;
    });
    try {
      final answer = await client.send([...thread.turns, prompt]);
      if (!mounted || _client != client) return;
      thread.turns
        ..add(prompt)
        ..add((user: false, text: answer));
      if (thread.input.text == original) thread.input.clear();
    } on DesktopFailure catch (e) {
      if (!mounted || _client != client) return;
      thread.failure = e.message;
      _fail(e);
    } finally {
      if (mounted && _client == client) setState(() => thread.pending = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final p = DawnPalette.of(context);
    final thread = _current;
    if (thread != null) return _chat(p, thread);
    final last = _synced;
    final syncLabel = last == null
        ? '未同步'
        : '${last.hour.toString().padLeft(2, '0')}:${last.minute.toString().padLeft(2, '0')} 同步';
    final name = _status?.name ?? _client?.host ?? '桌面项目';
    return SingleChildScrollView(
      padding: const EdgeInsets.only(bottom: 18),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          if (widget.visible)
            ConnectDashboard.inline(
              key: _dashboard,
              onAccounts: (value) {
                if (mounted && value != _signedIn) {
                  setState(() => _signedIn = value);
                }
              },
            ),
          Padding(
            padding: const EdgeInsets.symmetric(horizontal: 16),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                const WorkbenchCaption('其他协作方式'),
                WorkbenchPanel(
                  radius: 16,
                  child: Column(
                    children: [
                      IosRow(
                        icon: CupertinoIcons.person_2_fill,
                        iconColor: iosIndigo,
                        title: '群聊',
                        subtitle: '本机助手群和在线群聊',
                        onTap: () =>
                            Navigator.of(context)
                                .push(cupertinoRoute(const GroupPage())),
                      ),
                      const WorkbenchDivider(inset: 58),
                      IosRow(
                        icon: CupertinoIcons.bolt,
                        iconColor: iosTeal,
                        title: '电脑任务',
                        subtitle: '通过自建服务查看与管理任务',
                        onTap: () =>
                            Navigator.of(context)
                                .push(cupertinoRoute(const DesktopTasksPage())),
                      ),
                      if (_signedIn == true && _client == null) ...[
                        const WorkbenchDivider(inset: 58),
                        IosRow(
                          icon: CupertinoIcons.link,
                          iconColor: p.ink2,
                          title: '自建项目服务',
                          subtitle: '使用独立的 HTTPS 地址',
                          onTap: _connect,
                        ),
                      ],
                    ],
                  ),
                ),
                const SizedBox(height: 18),
                if (_signedIn == false || _client != null)
                  Row(
                    children: [
                      Icon(
                        CupertinoIcons.device_laptop,
                        size: 25,
                        color: p.ink,
                      ),
                      const SizedBox(width: 11),
                      Expanded(
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            Text(
                              name,
                              style: TextStyle(
                                fontSize: 16,
                                fontWeight: FontWeight.w600,
                                color: p.ink,
                              ),
                              overflow: TextOverflow.ellipsis,
                              maxLines: 1,
                            ),
                            const SizedBox(height: 4),
                            Text(
                              _client == null
                                  ? '使用项目链接查看对话、进程与文件'
                                  : '${_online ? '在线' : '离线'} · $syncLabel',
                              style: TextStyle(color: p.ink2, fontSize: 12),
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                            ),
                          ],
                        ),
                      ),
                      if (_client == null)
                        CupertinoButton(
                          padding: const EdgeInsets.symmetric(horizontal: 5),
                          onPressed: _connect,
                          child: const Text(
                            '连接项目',
                            style: TextStyle(fontSize: 14),
                          ),
                        )
                      else ...[
                        WorkbenchButton(
                          label: '同步',
                          onTap: _syncing ? null : _sync,
                          child: _syncing
                              ? const CupertinoActivityIndicator()
                              : Icon(
                                  CupertinoIcons.arrow_clockwise,
                                  size: 18,
                                  color: p.ink2,
                                ),
                        ),
                        WorkbenchButton(
                          label: '断开项目',
                          onTap: _disconnect,
                          child: Icon(
                            CupertinoIcons.ellipsis_circle,
                            size: 19,
                            color: p.ink2,
                          ),
                        ),
                      ],
                    ],
                  ),
                if (_client != null ||
                    _threads.any((t) => t.title.isNotEmpty)) ...[
                  const SizedBox(height: 14),
                  CupertinoSlidingSegmentedControl<int>(
                    groupValue: _tab,
                    children: const {
                      0: Text('对话'),
                      1: Text('进程'),
                      2: Text('文件'),
                    },
                    onValueChanged: (value) {
                      if (value == null || value == _tab) return;
                      setState(() => _tab = value);
                      _poll?.cancel();
                      if (_online) _sync();
                    },
                  ),
                  if (_error != null)
                    Padding(
                      padding: const EdgeInsets.symmetric(vertical: 10),
                      child: Text(
                        _error!,
                        style: const TextStyle(color: iosRed, fontSize: 13),
                      ),
                    ),
                  const SizedBox(height: 14),
                  ..._tabContent(p),
                ],
              ],
            ),
          ),
        ],
      ),
    );
  }

  List<Widget> _tabContent(DawnPalette p) {
    Widget hint(String text) => Padding(
      padding: const EdgeInsets.fromLTRB(12, 21, 12, 12),
      child: Text(
        text,
        textAlign: TextAlign.center,
        style: TextStyle(fontSize: 14, height: 1.6, color: p.ink2),
      ),
    );
    if (_tab == 0) {
      final threads = _threads.where((t) => t.pending || t.title.isNotEmpty);
      return [
        if (threads.isEmpty)
          hint(_online ? '可使用电脑上的 AI 继续工作。' : '可以先写好任务，连接后再发送。'),
        for (final t in threads)
          CupertinoButton(
            padding: const EdgeInsets.symmetric(horizontal: 3),
            onPressed: () => _open(t),
            child: Row(
              children: [
                Expanded(
                  child: Text(
                    t.title,
                    overflow: TextOverflow.ellipsis,
                    maxLines: 1,
                    style: TextStyle(fontSize: 15, color: p.ink),
                  ),
                ),
                const SizedBox(width: 8),
                if (t.pending)
                  const CupertinoActivityIndicator(radius: 6)
                else if (t.input.text.isNotEmpty)
                  const Text('草稿', style: TextStyle(fontSize: 12))
                else
                  Icon(CupertinoIcons.chevron_right, size: 13, color: p.ink3),
              ],
            ),
          ),
        CupertinoButton(
          onPressed: newConversation,
          child: const Text('新建协作对话', style: TextStyle(fontSize: 15)),
        ),
        if (_client != null) hint('仅显示本次连接中从手机发起的对话。'),
      ];
    }
    if (_tab == 1) {
      final status = _status;
      if (status == null) return [hint('连接后可监看项目运行状态。')];
      final projects = _allProjects ? _projects ?? [status] : [status];
      return [
        Row(
          children: [
            Expanded(
              child: Text(
                _allProjects ? '项目运行 · ${projects.length}' : '项目运行',
                style: TextStyle(fontSize: 13, color: p.ink2),
              ),
            ),
            CupertinoButton(
              padding: EdgeInsets.zero,
              onPressed: !_online || _syncing
                  ? null
                  : () {
                      setState(() {
                        _allProjects = !_allProjects;
                        _expanded = null;
                      });
                      unawaited(_sync());
                    },
              child: Text(
                _allProjects ? '仅当前项目' : '查看全部项目',
                style: const TextStyle(fontSize: 13.5),
              ),
            ),
          ],
        ),
        if (projects.isNotEmpty)
          WorkbenchPanel(
            child: Column(
              children: [
                for (final (i, project) in projects.indexed) ...[
                  if (i != 0) const WorkbenchDivider(inset: 16),
                  _runtimeRow(p, project),
                ],
              ],
            ),
          ),
        if (projects.isEmpty)
          hint('这台电脑还没有可查看的项目。')
        else if (_allProjects)
          hint('每 15 秒更新运行状态。点按项目可查看日志与操作。'),
      ];
    }
    if (_docs == null || _docs!.isEmpty) {
      return [
        if (!_syncing)
          hint(
            _online ? '项目内没有 Markdown 或文本文件。' : '连接后可阅读项目中的 Markdown 和文本文件。',
          ),
      ];
    }
    return [
      for (final path in _docs!)
        CupertinoButton(
          onPressed: _online && !_syncing ? () => _read(path) : null,
          padding: EdgeInsets.zero,
          child: Row(
            children: [
              Icon(CupertinoIcons.doc_text, size: 16, color: p.ink2),
              const SizedBox(width: 8),
              Expanded(
                child: Text(
                  path,
                  style: TextStyle(fontSize: 14, color: p.ink),
                  overflow: TextOverflow.ellipsis,
                  maxLines: 1,
                ),
              ),
              Icon(CupertinoIcons.chevron_right, size: 14, color: p.ink3),
            ],
          ),
        ),
    ];
  }

  Widget _runtimeRow(DawnPalette p, DesktopStatus project) {
    final busy = !_online || _syncing;
    final expanded = !_allProjects || project.id == _expanded;
    final canChange = const [
      'running',
      'not_started',
      'stopped',
      'not_running',
      'exited',
      'failed',
      'error',
    ].contains(project.status);
    final tone = !_online
        ? p.ink3
        : project.running
        ? iosTeal
        : project.status == 'failed' || project.status == 'error'
        ? iosRed
        : p.ink2;
    final row = Row(
      children: [
        Container(
          width: 8,
          height: 8,
          decoration: BoxDecoration(shape: BoxShape.circle, color: tone),
        ),
        const SizedBox(width: 10),
        Expanded(
          child: Text(
            project.name,
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: TextStyle(
              fontSize: 15.5,
              color: p.ink,
              fontWeight: FontWeight.w500,
            ),
          ),
        ),
        const SizedBox(width: 6),
        Text(
          _online ? project.description : '离线',
          style: TextStyle(color: tone, fontSize: 13),
        ),
        if (_allProjects)
          Padding(
            padding: const EdgeInsets.only(left: 8),
            child: Icon(
              expanded
                  ? CupertinoIcons.chevron_up
                  : CupertinoIcons.chevron_down,
              size: 12,
              color: p.ink2,
            ),
          ),
      ],
    );
    return Padding(
      padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 3),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          if (_allProjects)
            CupertinoButton(
              key: ValueKey('project-${project.id}'),
              padding: const EdgeInsets.symmetric(vertical: 12),
              onPressed: () => setState(() {
                _expanded = expanded ? null : project.id;
              }),
              child: row,
            )
          else
            Padding(
              padding: const EdgeInsets.only(top: 13, bottom: 6),
              child: row,
            ),
          if (expanded) ...[
            if (project.id != project.name)
              Text(
                project.id,
                style: TextStyle(color: p.ink2, fontSize: 12),
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
              ),
            Wrap(
              alignment: WrapAlignment.end,
              spacing: 22,
              children: [
                CupertinoButton(
                  padding: EdgeInsets.zero,
                  onPressed: busy ? null : () => _read('', logFor: project),
                  child: const Text('查看日志', style: TextStyle(fontSize: 14)),
                ),
                if (canChange)
                  CupertinoButton(
                    padding: EdgeInsets.zero,
                    onPressed: busy ? null : () => _command(project),
                    child: Text(
                      project.running ? '停止项目' : '启动项目',
                      style: TextStyle(
                        fontSize: 14,
                        color: busy
                            ? p.ink3
                            : project.running
                            ? iosRed
                            : p.indigo,
                      ),
                    ),
                  ),
              ],
            ),
          ],
        ],
      ),
    );
  }

  Widget _chat(DawnPalette p, _Thread thread) {
    return LayoutBuilder(
      builder: (context, box) {
        final compact = box.maxHeight < 210;
        return Column(
          children: [
            Expanded(
              child: thread.turns.isEmpty && !thread.pending
                  ? const WorkbenchWelcome(title: '新对话')
                  : ListView.builder(
                      reverse: true,
                      key: ObjectKey(thread),
                      keyboardDismissBehavior:
                          ScrollViewKeyboardDismissBehavior.onDrag,
                      padding: const EdgeInsets.all(16),
                      itemCount: thread.turns.length + (thread.pending ? 2 : 0),
                      itemBuilder: (context, i) {
                        if (thread.pending && i == 0) {
                          return const CupertinoActivityIndicator();
                        }
                        final turn = thread.pending && i == 1
                            ? (user: true, text: thread.input.text)
                            : thread.turns[thread.turns.length -
                                  1 -
                                  i +
                                  (thread.pending ? 2 : 0)];
                        return Padding(
                          padding: const EdgeInsets.symmetric(vertical: 9),
                          child: turn.user
                              ? Text(
                                  turn.text,
                                  textAlign: TextAlign.right,
                                  style: TextStyle(
                                    color: p.ink,
                                    fontSize: ChatFontSize.of(context),
                                  ),
                                )
                              : MarkdownMessage(
                                  data: turn.text,
                                  bodyFontSize: ChatFontSize.of(context),
                                  isUser: false,
                                  allowNetworkImages: false,
                                ),
                        );
                      },
                    ),
            ),
            ConstrainedBox(
              constraints: BoxConstraints(
                maxWidth: 720,
                maxHeight: box.maxHeight * (compact ? .92 : .65),
              ),
              child: SingleChildScrollView(
                reverse: true,
                padding: const EdgeInsets.fromLTRB(14, 0, 14, 5),
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    if (thread.failure != null || _error != null)
                      Text(
                        thread.failure ?? _error!,
                        style: const TextStyle(fontSize: 12, color: iosRed),
                      ),
                    Row(
                      children: [
                        Expanded(
                          child: Text(
                            _online
                                ? '由 ${_client!.host} 的桌面 AI 回复'
                                : '未连接，草稿保留在手机',
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: TextStyle(fontSize: 12, color: p.ink2),
                          ),
                        ),
                        if (!_online)
                          CupertinoButton(
                            padding: const EdgeInsets.only(left: 8),
                            onPressed: _syncing
                                ? null
                                : _client == null
                                ? _connect
                                : _sync,
                            child: Text(
                              _client == null ? '连接项目' : '重连',
                              style: const TextStyle(fontSize: 14),
                            ),
                          ),
                      ],
                    ),
                    WorkbenchGlass(
                      radius: 26,
                      child: Padding(
                        padding: const EdgeInsets.fromLTRB(14, 5, 5, 5),
                        child: Row(
                          crossAxisAlignment: CrossAxisAlignment.end,
                          children: [
                            Expanded(
                              child: CupertinoTextField(
                                key: const ValueKey('desktop-input'),
                                controller: thread.input,
                                focusNode: _focus,
                                placeholder: '让电脑完成什么任务？',
                                style: TextStyle(fontSize: 16, color: p.ink),
                                placeholderStyle: TextStyle(
                                  fontSize: 16,
                                  color: p.ink2,
                                ),
                                decoration: const BoxDecoration(),
                                padding: const EdgeInsets.symmetric(
                                  vertical: 11,
                                ),
                                minLines: 1,
                                maxLines: compact ? 1 : 4,
                                readOnly: thread.pending,
                                textInputAction: TextInputAction.newline,
                                keyboardType: TextInputType.multiline,
                              ),
                            ),
                            ValueListenableBuilder(
                              valueListenable: thread.input,
                              builder: (_, value, _) => Semantics(
                                label: '发送到电脑',
                                child: DawnSendButton(
                                  onTap:
                                      _online &&
                                          !thread.pending &&
                                          value.text.trim().isNotEmpty
                                      ? () => _send(thread)
                                      : null,
                                ),
                              ),
                            ),
                          ],
                        ),
                      ),
                    ),
                  ],
                ),
              ),
            ),
          ],
        );
      },
    );
  }
}

class _ConnectPage extends StatefulWidget {
  const _ConnectPage();

  @override
  State<_ConnectPage> createState() => _ConnectPageState();
}

class _ConnectPageState extends State<_ConnectPage> {
  final _link = TextEditingController();
  final _token = TextEditingController();
  bool _show = false;
  String? _error;

  @override
  void dispose() {
    _testing?.close();
    _link.dispose();
    _token.dispose();
    super.dispose();
  }

  DesktopProject? _testing;

  Future<void> _connect() async {
    if (_testing != null) return;
    FocusScope.of(context).unfocus();
    try {
      final client = DesktopProject();
      setState(() {
        _testing = client;
        _error = null;
      });
      await client.open(_link.text, _token.text);
      if (!mounted || _testing != client) return;
      final status = await client.sync();
      if (!mounted || _testing != client) return;
      if (ModalRoute.of(context)?.isCurrent != true) {
        client.close();
        setState(() => _testing = null);
        return;
      }
      _testing = null;
      Navigator.pop(context, (client: client, status: status));
    } on DesktopFailure catch (e) {
      _testing?.close();
      if (mounted) {
        setState(() {
          _testing = null;
          _error = e.message;
        });
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    final p = DawnPalette.of(context);
    return WorkbenchPage(
      title: '连接项目',
      maxWidth: 580,
      footer: WorkbenchSubmit(
        title: '连接',
        icon: CupertinoIcons.device_laptop,
        error: _error,
        busy: _testing != null,
        onTap: _connect,
      ),
      child: ListView(
        padding: const EdgeInsets.fromLTRB(20, 18, 20, 20),
        children: [
          const WorkbenchCaption('桌面项目地址'),
          WorkbenchPanel(
            child: CupertinoTextField(
              decoration: const BoxDecoration(),
              readOnly: _testing != null,
              controller: _link,
              keyboardType: TextInputType.url,
              autocorrect: false,
              enableSuggestions: false,
              placeholder: 'https://主机/tool/项目ID',
              padding: const EdgeInsets.all(15),
            ),
          ),
          const SizedBox(height: 10),
          const WorkbenchCaption('访问令牌'),
          WorkbenchPanel(
            child: CupertinoTextField(
              decoration: const BoxDecoration(),
              readOnly: _testing != null,
              controller: _token,
              obscureText: !_show,
              autocorrect: false,
              enableSuggestions: false,
              placeholder: '仅用于本次连接',
              padding: const EdgeInsets.all(12),
              suffix: WorkbenchButton(
                label: _show ? '隐藏令牌' : '显示令牌',
                onTap: () => setState(() => _show = !_show),
                child: Icon(
                  _show ? CupertinoIcons.eye_slash : CupertinoIcons.eye,
                  size: 18,
                  color: p.ink2,
                ),
              ),
            ),
          ),
          const SizedBox(height: 16),
          Text(
            '仅适用于已配置 HTTPS 访问的 WorldBase 桌面服务。请核对主机地址，只连接自己的电脑。普通项目预览链接无法授权协作。',
            style: TextStyle(color: p.ink2, fontSize: 13, height: 1.55),
          ),
          const SizedBox(height: 10),
          Text(
            '桌面 AI 使用电脑上的模型和权限。连接不会上传本机对话、供应商密钥或附件。',
            style: TextStyle(color: p.ink2, fontSize: 13, height: 1.55),
          ),
        ],
      ),
    );
  }
}
