import 'dart:async';

import 'package:flutter/cupertino.dart';
import 'package:flutter/material.dart' show Scaffold;
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../core/computer_chats.dart';
import '../../core/connect.dart';
import '../../core/glass.dart';
import '../../core/ios_ui.dart';
import '../../core/markdown_renderer.dart';
import '../../core/remote_receipts.dart';
import 'computer_options.dart';
import 'desktop_tasks.dart';
import 'workbench_chrome.dart';

typedef ComputerPicker = Future<ConnectTarget?> Function(BuildContext context);
typedef _Identity = ({
  String space,
  String account,
  String phone,
  String phoneCode,
  String owner,
  String host,
  String code,
  String grant,
  String? trust,
  String? scope,
  int expiresAt,
});

// Leaving and reopening the workspace must not turn an uncertain write
// into a new prompt. Keep pending drafts in this client only, never on disk.
final _unconfirmed = Provider((ref) {
  ref.watch(connectClientProvider);
  return <_Identity, ComputerDrafts>{};
});

/// Replace one computer in place. Each grant gets its own monitor, timers,
/// roster checks and in-memory drafts. No reply can retarget an existing pane.
class ComputerWorkspace extends ConsumerStatefulWidget {
  const ComputerWorkspace({
    super.key,
    required this.target,
    required this.chooseComputer,
    this.startNew = false,
  });
  final ConnectTarget target;
  final ComputerPicker chooseComputer;
  final bool startNew;
  @override
  ConsumerState<ComputerWorkspace> createState() => _WorkspaceState();
}

class _WorkspaceState extends ConsumerState<ComputerWorkspace> {
  late ConnectTarget target = widget.target;
  final _drafts = <_Identity, ComputerDrafts>{};
  late final _held = ref.read(_unconfirmed);
  bool _picking = false;
  _Identity get _key => (
    space: target.account.spaceId,
    account: target.account.id,
    phone: target.account.deviceId,
    phoneCode: target.account.safetyCode,
    owner: target.owner,
    host: target.id,
    code: target.safetyCode,
    grant: target.version,
    trust: target.trustVersion,
    scope: target.project,
    expiresAt: target.expiresAt,
  );

  @override
  void dispose() {
    final now = DateTime.now().millisecondsSinceEpoch ~/ 1000;
    for (final entry in _drafts.entries) {
      if (entry.key.expiresAt > now && entry.value.retainPending()) {
        _held[entry.key] = entry.value;
      }
    }
    super.dispose();
  }

  Future<void> _switch() async {
    if (_picking) return;
    FocusManager.instance.primaryFocus?.unfocus();
    _picking = true;
    try {
      final next = await widget.chooseComputer(context);
      if (mounted && next != null) setState(() => target = next);
    } finally {
      _picking = false;
    }
  }

  @override
  Widget build(BuildContext context) {
    final key = _key;
    final memory = _drafts.putIfAbsent(key, () {
      final now = DateTime.now().millisecondsSinceEpoch ~/ 1000;
      _held.removeWhere((key, _) => key.expiresAt <= now);
      return _held.remove(key) ??
          (ComputerDrafts()..detail = widget.startNew && _drafts.isEmpty);
    });
    return DesktopTasksPage(
      key: ValueKey(key),
      target: target,
      onSwitchHost: _switch,
      conversationBuilder: (control, expire) => _ChatPanel(
        key: ValueKey(key),
        target: target,
        control: control,
        memory: memory,
        onSwitch: _switch,
        onExpire: expire,
      ),
    );
  }
}

class _ChatPanel extends ConsumerStatefulWidget {
  const _ChatPanel({
    super.key,
    required this.target,
    required this.control,
    required this.memory,
    required this.onSwitch,
    required this.onExpire,
  });
  final ConnectTarget target;
  final bool control;
  final ComputerDrafts memory;
  final Future<void> Function() onSwitch;
  final VoidCallback onExpire;
  @override
  ConsumerState<_ChatPanel> createState() => _ChatPanelState();
}

class _ChatPanelState extends ConsumerState<_ChatPanel> {
  late final ComputerChats chat;
  final _focus = FocusNode();
  final _scroll = ScrollController();
  Route<dynamic>? _options;
  bool _opening = false;
  bool get _visible =>
      mounted && !_opening && ModalRoute.of(context)?.isCurrent == true;
  bool get _blocked => _opening || chat.sending || chat.choosing;
  @override
  void initState() {
    super.initState();
    chat = ComputerChats(
      ref.read(connectClientProvider),
      widget.target,
      widget.memory,
      receipts: ref.read(remoteReceiptsProvider),
      control: widget.control,
      visible: () => _visible,
      onExpire: widget.onExpire,
    );
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) unawaited(chat.refresh());
    });
  }

  @override
  void dispose() {
    final sheet = _options;
    if (sheet != null && sheet.isActive) {
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (sheet.isActive) sheet.navigator?.removeRoute(sheet);
      });
    }
    chat.dispose();
    _focus.dispose();
    _scroll.dispose();
    super.dispose();
  }

  Future<void> _outside(Future<void> Function() action) async {
    if (_blocked) return;
    FocusManager.instance.primaryFocus?.unfocus();
    chat.pause();
    setState(() => _opening = true);
    try {
      await action();
    } finally {
      if (mounted) {
        setState(() => _opening = false);
        // Switching computers replaces this state on the next frame.
        WidgetsBinding.instance.addPostFrameCallback((_) {
          if (_visible) unawaited(chat.refresh(quiet: true));
        });
      }
    }
  }

  Future<void> _tasks() => _outside(() async {
    final switchHost = await Navigator.of(context).push(
      cupertinoRoute(
        Builder(
          builder: (route) => DesktopTasksPage(
            target: widget.target,
            onSwitchHost: () => Navigator.of(route).pop(true),
          ),
        ),
      ),
    );
    if (mounted && switchHost == true) await widget.onSwitch();
  });
  void _open(GroupJson? row) {
    if (_blocked) return;
    FocusManager.instance.primaryFocus?.unfocus();
    chat.open(row);
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted) return;
      if (_scroll.hasClients) _scroll.jumpTo(0);
      if (row == null && chat.fresh) _focus.requestFocus();
    });
  }

  void _back() {
    if (_blocked) return;
    FocusManager.instance.primaryFocus?.unfocus();
    if (chat.detail) {
      chat.back();
    } else {
      Navigator.of(context).maybePop();
    }
  }

  Future<void> _pick(bool projects) async {
    if (_blocked) return;
    FocusManager.instance.primaryFocus?.unfocus();
    await chat.pick(projects, (choices) async {
      final route = CupertinoModalPopupRoute<GroupJson>(
        builder: (_) => ComputerOptions(
          projects: projects,
          filter: !chat.detail,
          choices: choices,
          current: (projects
              ? (chat.detail ? chat.drafts.project : chat.drafts.filter)
              : chat.drafts.models[chat.drafts.key])?['key'],
          model: chat.model,
          provider: chat.provider,
        ),
      );
      _options = route;
      try {
        return await Navigator.of(context).push(route);
      } finally {
        _options = null;
      }
    });
  }

  Future<void> _submit() async {
    _focus.unfocus();
    if (_scroll.hasClients) _scroll.jumpTo(0);
    await chat.submit();
  }

  Future<void> _confirmReceipt() async {
    final ticket = chat.pendingTicket;
    if (_blocked || !chat.canConfirmReceipt || ticket == null) return;
    _focus.unfocus();
    chat.pause();
    setState(() => _opening = true);
    final route = CupertinoDialogRoute<bool>(
      context: context,
      builder: (dialog) => CupertinoAlertDialog(
        title: const Text('已在电脑上核实了吗？'),
        content: const Text('请先检查电脑上的对话或任务记录。选择已收到会清除已发消息的草稿。两种选择都不会重新发送。'),
        actions: [
          CupertinoDialogAction(
            onPressed: () => Navigator.pop(dialog),
            isDefaultAction: true,
            child: const Text('继续等回执'),
          ),
          CupertinoDialogAction(
            onPressed: () => Navigator.pop(dialog, true),
            child: const Text('已核实，电脑已收到'),
          ),
          CupertinoDialogAction(
            onPressed: () => Navigator.pop(dialog, false),
            child: const Text('已核实，电脑未收到'),
          ),
        ],
      ),
    );
    _options = route;
    final received = await Navigator.of(context).push(route);
    if (!mounted) return;
    _options = null;
    setState(() => _opening = false);
    if (received == null || ticket != chat.pendingTicket) {
      await chat.refresh();
    } else {
      await chat.confirmOnComputer(ticket, received: received);
    }
  }

  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: chat,
    builder: (context, _) {
      final p = DawnPalette.of(context);
      return PopScope(
        canPop: !chat.detail && !_blocked,
        onPopInvokedWithResult: (popped, _) {
          if (!popped && chat.detail) _back();
        },
        child: Scaffold(
          backgroundColor: p.cardBg,
          body: WorkbenchBackground(
            child: SafeArea(
              child: Center(
                child: ConstrainedBox(
                  constraints: const BoxConstraints(maxWidth: 820),
                  child: LayoutBuilder(
                    builder: (context, size) {
                      final short = size.maxHeight < 280;
                      return Column(
                        children: [
                          if (size.maxHeight >= 155) _bar(p),
                          if (chat.awaitingReceipt && size.maxHeight > 185 ||
                              (chat.error != null || chat.notice != null) &&
                                  size.maxHeight > 236)
                            _notice(p),
                          Expanded(
                            child: chat.detail
                                ? _detail(p, short)
                                : _catalog(p),
                          ),
                          if (chat.detail && size.maxHeight > 70)
                            if (chat.control)
                              _composer(
                                p,
                                short,
                                size.maxHeight >= 202 && !chat.awaitingReceipt,
                              )
                            else
                              _readOnly(p),
                        ],
                      );
                    },
                  ),
                ),
              ),
            ),
          ),
        ),
      );
    },
  );

  Widget _bar(DawnPalette p) {
    final target = widget.target;
    return Padding(
      padding: const EdgeInsets.fromLTRB(8, 3, 8, 4),
      child: Row(
        children: [
          WorkbenchIcon(
            label: chat.detail ? '返回对话列表' : '返回',
            icon: CupertinoIcons.chevron_left,
            onTap: _back,
          ),
          const SizedBox(width: 4),
          Expanded(
            child: Align(
              alignment: Alignment.centerLeft,
              child: WorkbenchButton(
                key: const ValueKey('computer-switch'),
                label: '切换电脑，当前 ${target.label}',
                onTap: _blocked ? null : () => _outside(widget.onSwitch),
                child: Container(
                  padding: const EdgeInsets.symmetric(
                    horizontal: 9,
                    vertical: 6,
                  ),
                  decoration: BoxDecoration(
                    color: p.glassFill2,
                    borderRadius: BorderRadius.circular(18),
                  ),
                  child: Row(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      Icon(
                        CupertinoIcons.device_laptop,
                        size: 17,
                        color: p.ink,
                      ),
                      const SizedBox(width: 6),
                      Flexible(
                        child: Column(
                          mainAxisSize: MainAxisSize.min,
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            Text(
                              target.name,
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: TextStyle(
                                fontWeight: FontWeight.w600,
                                fontSize: 15,
                                color: p.ink,
                              ),
                            ),
                            Text(
                              '${suffix(target.id)} · ${target.account.name}',
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: TextStyle(fontSize: 11, color: p.ink2),
                            ),
                          ],
                        ),
                      ),
                      const SizedBox(width: 5),
                      Icon(
                        CupertinoIcons.chevron_down,
                        size: 12,
                        color: p.ink2,
                      ),
                    ],
                  ),
                ),
              ),
            ),
          ),
          WorkbenchIcon(
            key: const ValueKey('computer-tasks'),
            label: '查看电脑任务',
            icon: CupertinoIcons.checkmark_square,
            onTap: _tasks,
          ),
          if (chat.control)
            WorkbenchIcon(
              key: const ValueKey('computer-new'),
              label: '在电脑上新建对话',
              icon: CupertinoIcons.square_pencil,
              onTap: () => _open(null),
            ),
        ],
      ),
    );
  }

  Widget _notice(DawnPalette p) => Container(
    margin: const EdgeInsets.symmetric(horizontal: 15, vertical: 3),
    padding: const EdgeInsets.symmetric(horizontal: 12),
    decoration: BoxDecoration(
      color: (chat.error == null ? p.indigo : iosRed).withValues(alpha: .08),
      borderRadius: BorderRadius.circular(13),
    ),
    child: Row(
      children: [
        Expanded(
          child: Text(
            chat.awaitingReceipt
                ? chat.notice ?? '尚未确认电脑是否收到，请先核实。'
                : chat.error ?? chat.notice!,
            maxLines: 3,
            overflow: TextOverflow.ellipsis,
            style: TextStyle(
              color: chat.error == null ? p.ink : iosRed,
              fontSize: 13,
            ),
          ),
        ),
        if (chat.canConfirmReceipt)
          WorkbenchButton(
            key: const ValueKey('computer-confirm'),
            label: '在电脑上核实结果',
            onTap: _blocked ? null : _confirmReceipt,
            child: Text('核实', style: TextStyle(color: p.indigo, fontSize: 14)),
          ),
        WorkbenchButton(
          key: const ValueKey('computer-refresh'),
          label: chat.awaitingReceipt ? '查询回执' : '刷新对话',
          onTap: _blocked || chat.reading ? null : () => chat.refresh(),
          child: Icon(CupertinoIcons.arrow_clockwise, color: p.ink2, size: 17),
        ),
      ],
    ),
  );

  Widget _catalog(DawnPalette p) {
    final filter = chat.drafts.filter;
    final scoped = chat.target.project != null;
    return CustomScrollView(
      key: PageStorageKey(('desktop-catalog', widget.target.version)),
      keyboardDismissBehavior: ScrollViewKeyboardDismissBehavior.onDrag,
      physics: const AlwaysScrollableScrollPhysics(
        parent: BouncingScrollPhysics(),
      ),
      slivers: [
        CupertinoSliverRefreshControl(onRefresh: chat.refresh),
        SliverPadding(
          padding: const EdgeInsets.fromLTRB(18, 12, 18, 4),
          sliver: SliverList.list(
            children: [
              Row(
                children: [
                  Expanded(
                    child: Text(
                      '电脑对话',
                      style: TextStyle(
                        color: p.ink,
                        fontSize: 25,
                        fontWeight: FontWeight.w700,
                        letterSpacing: -.7,
                      ),
                    ),
                  ),
                  if (chat.reading)
                    const CupertinoActivityIndicator(radius: 8)
                  else
                    WorkbenchButton(
                      label: '刷新电脑对话',
                      onTap: () => chat.refresh(),
                      child: Icon(
                        CupertinoIcons.arrow_clockwise,
                        size: 18,
                        color: p.ink2,
                      ),
                    ),
                ],
              ),
              Text(
                '${widget.target.account.label}  ·  ${chat.control ? '可操作' : '仅查看'}',
                style: TextStyle(color: p.ink2, fontSize: 12.5),
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
              ),
              const SizedBox(height: 14),
              CupertinoSearchTextField(
                key: const ValueKey('computer-search'),
                controller: chat.search,
                placeholder: '搜索这台电脑上的对话',
                onChanged: chat.searchChanged,
                style: TextStyle(color: p.ink, fontSize: 15),
                padding: const EdgeInsets.symmetric(
                  vertical: 10,
                  horizontal: 6,
                ),
              ),
              const SizedBox(height: 8),
              Row(
                children: [
                  Flexible(
                    child: _choice(
                      p,
                      'computer-filter',
                      CupertinoIcons.folder,
                      scoped
                          ? chat.scopeName ?? '授权项目'
                          : filter?['title'] ?? '全部项目',
                      scoped ? null : () => _pick(true),
                      accent: filter != null,
                    ),
                  ),
                  const SizedBox(width: 10),
                  Text(
                    '${chat.total} 条',
                    style: TextStyle(color: p.ink2, fontSize: 13),
                  ),
                ],
              ),
            ],
          ),
        ),
        if (chat.rows.isEmpty)
          SliverFillRemaining(
            hasScrollBody: false,
            child: Center(
              child: Padding(
                padding: const EdgeInsets.all(28),
                child: chat.reading
                    ? const CupertinoActivityIndicator()
                    : Column(
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          Icon(
                            CupertinoIcons.bubble_left_bubble_right,
                            size: 36,
                            color: p.ink3,
                          ),
                          const SizedBox(height: 12),
                          Text(
                            chat.error != null
                                ? '暂时无法读取对话'
                                : chat.search.text.isEmpty
                                ? '还没有对话'
                                : '没有匹配的对话',
                            style: TextStyle(color: p.ink2, fontSize: 15),
                          ),
                          if (chat.control && chat.error == null)
                            CupertinoButton(
                              onPressed: () => _open(null),
                              child: const Text(
                                '新建对话',
                                style: TextStyle(fontSize: 15),
                              ),
                            ),
                        ],
                      ),
              ),
            ),
          )
        else
          SliverList.builder(
            itemCount: chat.rows.length,
            itemBuilder: (_, i) => _row(p, chat.rows[i]),
          ),
        if (chat.next != null)
          SliverToBoxAdapter(
            child: CupertinoButton(
              key: const ValueKey('computer-more'),
              onPressed: chat.reading ? null : () => chat.refresh(more: true),
              child: chat.reading
                  ? const CupertinoActivityIndicator()
                  : const Text('加载更多对话', style: TextStyle(fontSize: 14)),
            ),
          ),
        const SliverToBoxAdapter(child: SizedBox(height: 18)),
      ],
    );
  }

  String _time(DateTime updated) {
    if (updated.millisecondsSinceEpoch == 0) return '';
    final now = DateTime.now();
    final day = DateTime(now.year, now.month, now.day);
    if (!updated.isBefore(day)) {
      return displayTime(updated.millisecondsSinceEpoch ~/ 1000);
    }
    if (!updated.isBefore(day.subtract(const Duration(days: 1)))) return '昨天';
    return '${updated.year == now.year ? '' : '${updated.year}/'}${updated.month}/${updated.day}';
  }

  Widget _row(DawnPalette p, GroupJson row) {
    final active = row['status'] == 'running';
    final draft = chat.drafts.text.containsKey(row['threadId']);
    final time = _time(
      DateTime.fromMillisecondsSinceEpoch(row['updatedAt'] as int? ?? 0),
    );
    return CupertinoButton(
      key: ValueKey(('desktop-thread', row['threadId'])),
      padding: EdgeInsets.zero,
      onPressed: () => _open(row),
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 18),
        child: Column(
          children: [
            Padding(
              padding: const EdgeInsets.symmetric(vertical: 15),
              child: Row(
                children: [
                  Container(
                    height: 36,
                    width: 36,
                    decoration: BoxDecoration(
                      borderRadius: BorderRadius.circular(12),
                      color: (active ? p.indigo : p.ink3).withValues(
                        alpha: .11,
                      ),
                    ),
                    child: Icon(
                      active
                          ? CupertinoIcons.waveform
                          : CupertinoIcons.chat_bubble,
                      size: 18,
                      color: active ? p.indigo : p.ink2,
                    ),
                  ),
                  const SizedBox(width: 12),
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(
                          row['title'] as String? ?? '未命名对话',
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: TextStyle(
                            color: p.ink,
                            fontSize: 16,
                            fontWeight: FontWeight.w600,
                          ),
                        ),
                        const SizedBox(height: 4),
                        Text(
                          [
                            if (chat.hasPending(row['threadId']))
                              '待核实'
                            else if (draft)
                              '草稿',
                            row['projectName'] ?? '普通对话',
                            if (active) '正在回复',
                            if (row['status'] == 'failed') '上次运行失败',
                          ].join(' · '),
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: TextStyle(
                            color: active ? p.indigo : p.ink2,
                            fontSize: 12.5,
                          ),
                        ),
                      ],
                    ),
                  ),
                  const SizedBox(width: 6),
                  Text(time, style: TextStyle(fontSize: 12, color: p.ink3)),
                ],
              ),
            ),
            const WorkbenchDivider(inset: 48),
          ],
        ),
      ),
    );
  }

  Widget _detail(DawnPalette p, bool short) {
    final messages = chat.messages;
    if (chat.fresh) {
      return GestureDetector(
        behavior: HitTestBehavior.opaque,
        onTap: _focus.unfocus,
        child: const WorkbenchWelcome(title: '在电脑上开始新对话'),
      );
    }
    if (chat.reading && messages.isEmpty) {
      return const Center(child: CupertinoActivityIndicator());
    }
    return Column(
      children: [
        if (!short)
          Padding(
            padding: const EdgeInsets.fromLTRB(20, 5, 20, 8),
            child: Row(
              children: [
                Expanded(
                  child: Text(
                    chat.title ?? '电脑对话',
                    overflow: TextOverflow.ellipsis,
                    maxLines: 1,
                    style: TextStyle(
                      color: p.ink,
                      fontWeight: FontWeight.w600,
                      fontSize: 16,
                    ),
                  ),
                ),
                const SizedBox(width: 8),
                if (chat.running) ...[
                  const CupertinoActivityIndicator(radius: 6),
                  const SizedBox(width: 6),
                ],
                Text(
                  switch (chat.status) {
                    'running' => '运行中',
                    'stopped' => '已停止',
                    'completed' => '已完成',
                    'failed' => '运行失败',
                    _ => '',
                  },
                  style: TextStyle(
                    color: chat.status == 'failed' ? iosRed : p.ink2,
                    fontSize: 12,
                  ),
                ),
              ],
            ),
          ),
        Expanded(
          child: ListView.builder(
            controller: _scroll,
            reverse: true,
            keyboardDismissBehavior: ScrollViewKeyboardDismissBehavior.onDrag,
            padding: const EdgeInsets.fromLTRB(18, 8, 18, 12),
            itemCount: messages.length + 1,
            itemBuilder: (context, i) {
              if (i == messages.length) {
                if (chat.hasOlder) {
                  return CupertinoButton(
                    key: const ValueKey('computer-older'),
                    onPressed: chat.reading
                        ? null
                        : () => chat.refresh(more: true),
                    child: Text(
                      chat.reading ? '读取中…' : '查看更早消息',
                      style: const TextStyle(fontSize: 13),
                    ),
                  );
                }
                if (messages.isEmpty) {
                  return Center(
                    child: Text(
                      chat.running ? '正在生成回复…' : '还没有文字消息',
                      style: TextStyle(color: p.ink2, fontSize: 14),
                    ),
                  );
                }
                return const SizedBox(height: 12);
              }
              final line = messages[messages.length - i - 1];
              final user = line['role'] == 'user';
              final text = line['text'] as String;
              if (!user) {
                return Padding(
                  padding: const EdgeInsets.only(bottom: 18, top: 3),
                  child: MarkdownMessage(
                    data: text,
                    isUser: false,
                    isStreaming: i == 0 && chat.running,
                    allowNetworkImages: false,
                  ),
                );
              }
              return Align(
                alignment: Alignment.centerRight,
                child: Container(
                  constraints: BoxConstraints(
                    maxWidth: MediaQuery.sizeOf(context).width * .79,
                  ),
                  margin: const EdgeInsets.only(top: 9, bottom: 15),
                  padding: const EdgeInsets.symmetric(
                    horizontal: 15,
                    vertical: 11,
                  ),
                  decoration: BoxDecoration(
                    color: p.indigo.withValues(alpha: .10),
                    borderRadius: BorderRadius.circular(19),
                  ),
                  child: Text(
                    text,
                    style: TextStyle(color: p.ink, fontSize: 16, height: 1.43),
                  ),
                ),
              );
            },
          ),
        ),
      ],
    );
  }

  Widget _choice(
    DawnPalette p,
    String key,
    IconData icon,
    String label,
    VoidCallback? action, {
    bool accent = false,
  }) {
    final color = accent ? p.indigo : p.ink2;
    return WorkbenchButton(
      key: ValueKey(key),
      label: label,
      onTap: _blocked ? null : action,
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 9, vertical: 6),
        decoration: BoxDecoration(
          borderRadius: BorderRadius.circular(15),
          color: color.withValues(alpha: .075),
        ),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            Icon(icon, size: 15, color: color),
            const SizedBox(width: 5),
            Flexible(
              child: Text(
                label,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: TextStyle(
                  color: color,
                  fontSize: 13,
                  fontWeight: FontWeight.w500,
                ),
              ),
            ),
            if (action != null) ...[
              const SizedBox(width: 5),
              Icon(CupertinoIcons.chevron_down, size: 10, color: color),
            ],
          ],
        ),
      ),
    );
  }

  Widget _composer(DawnPalette p, bool short, bool showChoices) {
    final project = chat.projectName;
    final model = [
      chat.model,
      chat.provider,
    ].whereType<String>().where((s) => s.isNotEmpty).join(' · ');
    return Padding(
      padding: EdgeInsets.fromLTRB(12, 5, 12, short ? 4 : 10),
      child: WorkbenchGlass(
        radius: 24,
        child: Padding(
          padding: const EdgeInsets.fromLTRB(12, 4, 9, 4),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              if (showChoices)
                Row(
                  children: [
                    if (chat.fresh || project != null) ...[
                      Flexible(
                        flex: 4,
                        child: _choice(
                          p,
                          'computer-project',
                          CupertinoIcons.folder,
                          project ?? '选择项目',
                          chat.fresh && widget.target.project == null
                              ? () => _pick(true)
                              : null,
                          accent: project != null,
                        ),
                      ),
                      const SizedBox(width: 6),
                    ],
                    Flexible(
                      flex: 6,
                      child: _choice(
                        p,
                        'computer-model',
                        CupertinoIcons.cube,
                        model.isEmpty ? '供应商与模型' : model,
                        chat.running ? null : () => _pick(false),
                      ),
                    ),
                  ],
                ),
              Row(
                crossAxisAlignment: CrossAxisAlignment.end,
                children: [
                  Expanded(
                    child: CupertinoTextField(
                      key: const ValueKey('computer-input'),
                      controller: chat.input,
                      focusNode: _focus,
                      minLines: 1,
                      maxLines: short ? 1 : 4,
                      readOnly:
                          chat.sending ||
                          chat.awaitingReceipt ||
                          chat.restoring,
                      placeholder: chat.running
                          ? '补充要求…'
                          : chat.fresh
                          ? '发消息给这台电脑…'
                          : '继续对话…',
                      textInputAction: TextInputAction.newline,
                      keyboardType: TextInputType.multiline,
                      decoration: null,
                      padding: const EdgeInsets.fromLTRB(4, 10, 4, 12),
                      style: TextStyle(color: p.ink, fontSize: 16),
                    ),
                  ),
                  if (chat.sending)
                    const SizedBox.square(
                      dimension: 44,
                      child: CupertinoActivityIndicator(),
                    )
                  else ...[
                    if (chat.running)
                      WorkbenchButton(
                        key: const ValueKey('computer-stop'),
                        label: '停止运行',
                        onTap: chat.canSend
                            ? () => chat.submit(stop: true)
                            : null,
                        child: const Icon(
                          CupertinoIcons.stop_circle,
                          color: iosRed,
                          size: 25,
                        ),
                      ),
                    ValueListenableBuilder<TextEditingValue>(
                      valueListenable: chat.input,
                      builder: (_, value, _) => DawnSendButton(
                        key: const ValueKey('computer-send'),
                        onTap: chat.canSend && value.text.trim().isNotEmpty
                            ? _submit
                            : null,
                      ),
                    ),
                  ],
                ],
              ),
            ],
          ),
        ),
      ),
    );
  }

  Widget _readOnly(DawnPalette p) => Padding(
    padding: const EdgeInsets.all(16),
    child: Text(
      '仅查看 · 发送消息需要电脑允许操作',
      style: TextStyle(color: p.ink2, fontSize: 13),
    ),
  );
}
