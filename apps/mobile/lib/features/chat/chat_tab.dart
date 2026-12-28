import 'dart:async';
import 'dart:io';
import 'dart:math' as math;

import 'package:file_picker/file_picker.dart';
import 'package:flutter/cupertino.dart';
import 'package:flutter/material.dart' show Drawer, Scaffold, ScaffoldState;
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:path_provider/path_provider.dart';

import '../../core/display_preferences.dart';
import '../../core/glass.dart';
import '../../core/ios_ui.dart';
import '../../core/markdown_renderer.dart';
import '../../core/providers.dart';
import '../launchpad/launchpad_tab.dart';
import '../settings/settings_tab.dart';
import '../studio/studio_tab.dart';
import 'group_page.dart';
import 'subagent_workspace.dart';
import 'task_execution.dart';
import 'chat_composer.dart';
import 'chat_transcript.dart';
import 'conversation_index.dart';
import 'desktop_collaboration.dart';
import 'workbench_chrome.dart';
import 'workbench_tools.dart';

/// Each draft owns its attachments and submission status. In-flight picker and
/// send callbacks must never mutate whichever pane happens to be visible later.
class _Draft {
  _Draft([this.conversation]) : id = conversation?.id ?? 'draft:${_next++}';

  static int _next = 0;
  String id;
  ConversationMeta? conversation;
  AgentDefinition? agent;
  final input = TextEditingController();
  final attachments = <ChatAttachment>[];
  final position = ReadingPosition();
  bool importing = false;
  bool submitting = false;
  bool loading = false;
  String? error;
  bool get hasContent => input.text.trim().isNotEmpty || attachments.isNotEmpty;

  ConversationMeta get preview =>
      conversation ??
      ConversationMeta(
        id: id,
        title: input.text.trim().isNotEmpty
            ? input.text.trim().split('\n').first
            : attachments.firstOrNull?.name ?? '新对话',
        updatedAt: DateTime.now().toIso8601String(),
      );
}

class ChatTab extends ConsumerStatefulWidget {
  const ChatTab({super.key});

  @override
  ConsumerState<ChatTab> createState() => _ChatTabState();
}

class _ChatTabState extends ConsumerState<ChatTab> {
  final _scaffold = GlobalKey<ScaffoldState>();
  final _inputFocus = FocusNode();
  final _history = HistoryViewState();
  final _desktop = GlobalKey<DesktopCollaborationState>();
  final _drafts = <String, _Draft>{};
  late _Draft _draft;
  _Draft? _previous;
  bool _remote = false;
  bool _collapsed = false;
  bool _desktopCanPop = false;
  int _generation = 0;
  List<ChatAttachment> get _pendingAttachments => _draft.attachments;

  @override
  void initState() {
    super.initState();
    _draft = _Draft(ref.read(currentConversationProvider));
    _drafts[_draft.id] = _draft;
  }

  @override
  void dispose() {
    for (final draft in _drafts.values) {
      draft.input.dispose();
    }
    _inputFocus.dispose();
    _history.dispose();
    super.dispose();
  }

  void _selectSpace(bool remote) {
    _closeDrawer();
    if (_remote == remote) return;
    FocusManager.instance.primaryFocus?.unfocus();
    setState(() => _remote = remote);
  }

  void _closeDrawer() {
    if (_scaffold.currentState?.isDrawerOpen == true) {
      _scaffold.currentState!.closeDrawer();
    }
  }

  void _openPage(Widget page) {
    _closeDrawer();
    FocusManager.instance.primaryFocus?.unfocus();
    Navigator.of(context).push(cupertinoRoute(page));
  }

  void _tools({String initialRequest = ''}) {
    _openPage(
      WorkbenchTools(
        onInsert: _insert,
        onStudio: () => _openPage(const StudioTab()),
        initialRequest: initialRequest,
        onGenerate: _generateTool,
      ),
    );
  }

  void _generateTool(String request) {
    // Never attach files from another draft or steer an unrelated running chat.
    _newLocal(focus: false);
    _draft.input.text = '$request\n\n请按上面的需求创建一个可直接在手机上使用的轻应用，保存到工具库。';
    _send();
  }

  void _shortcut(HistoryShortcut entry) {
    switch (entry) {
      case HistoryShortcut.groups:
        _openPage(const GroupPage());
      case HistoryShortcut.tools:
        _tools();
      case HistoryShortcut.tasks:
        _openPage(
          WorkbenchTasks(
            onConversation: _select,
            onStudio: () => _openPage(const StudioTab(showQueue: true)),
          ),
        );
      case HistoryShortcut.settings:
        _openPage(const SettingsTab());
    }
  }

  void _insert(String text) {
    _selectSpace(false);
    final ctrl = _draft.input;
    final prefix = ctrl.text.trimRight();
    ctrl.value = TextEditingValue(
      text: prefix.isEmpty ? text : '$prefix\n$text',
      selection: TextSelection.collapsed(
        offset: prefix.isEmpty ? text.length : prefix.length + 1 + text.length,
      ),
    );
    setState(() {});
    _focus();
  }

  void _focus() {
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted && !_remote) _inputFocus.requestFocus();
    });
  }

  void _newLocal({bool focus = true}) {
    _selectSpace(false);
    if (_previous != null &&
        _draft.conversation == null &&
        !_draft.hasContent &&
        !_draft.submitting &&
        !_draft.importing &&
        ref.read(selectedAgentProvider) == null) {
      if (focus) _focus();
      return;
    }
    final next = _Draft();
    _previous = _draft;
    _activate(next);
    if (focus) _focus();
  }

  void _newChat() {
    if (_remote) {
      _desktop.currentState?.newConversation();
    } else {
      _newLocal();
    }
  }

  void _back() {
    if (_remote) {
      _desktop.currentState?.back();
    } else if (_previous != null) {
      final previous = _previous!;
      _previous = null;
      _activate(previous);
    }
  }

  void _select(ConversationMeta c) {
    _selectSpace(false);
    if (c.groupId != null) {
      _openPage(GroupPage(initialGroupId: c.groupId, initialConversation: c));
      return;
    }
    if (_draft.id == c.id && (_draft.error == null || _draft.loading)) return;
    _previous = null;
    final next = _drafts[c.id] ?? _Draft(c);
    if (next.conversation != null) next.conversation = c;
    _activate(next);
  }

  Future<void> _activate(_Draft next, {bool force = false}) async {
    _inputFocus.unfocus();
    final previous = _draft;
    previous.agent = ref.read(selectedAgentProvider);
    final generation = ++_generation;
    setState(() {
      _draft = next;
      _drafts[next.id] = next;
    });
    // Drop unused blank chats after their text field has detached. Saved
    // conversations keep their scroll position while referenced by the user.
    final unused = _drafts.values
        .where(
          (d) =>
              d != next &&
              d != _previous &&
              !d.hasContent &&
              d.conversation == null &&
              !d.importing &&
              !d.submitting,
        )
        .toList();
    for (final draft in unused) {
      _drafts.remove(draft.id);
      WidgetsBinding.instance.addPostFrameCallback(
        (_) => draft.input.dispose(),
      );
    }
    final c = next.conversation;
    ref
        .read(selectedAgentProvider.notifier)
        .set(
          next.agent ??
              ref
                  .read(agentsProvider)
                  .value
                  ?.where((a) => a.id == c?.agentId)
                  .firstOrNull,
        );
    final chat = ref.read(chatProvider.notifier);
    if (c == null) {
      chat.startNewConversation();
    } else {
      next.loading = true;
      next.error = null;
      try {
        await chat.loadHistory(c, force: force);
      } catch (_) {
        if (mounted && generation == _generation) {
          next.error = '读取对话失败，请稍后重新打开。';
        }
      } finally {
        if (_draft != next || generation == _generation) next.loading = false;
        if (mounted && generation == _generation) setState(() {});
      }
    }
  }

  void _deleted(String id) {
    final old = _drafts.remove(id);
    if (old == null) return;
    if (_previous == old) _previous = null;
    if (_draft == old) _activate(_Draft());
    WidgetsBinding.instance.addPostFrameCallback((_) => old.input.dispose());
    setState(() {});
  }

  Future<void> _stop() async {
    final draft = _draft;
    try {
      await ref.read(chatProvider.notifier).abort();
    } catch (_) {
      if (mounted && _draft == draft) {
        setState(() => draft.error = '未能停止本轮，请检查连接后重试。');
      }
    }
  }

  Future<void> _send() async {
    final draft = _draft;
    if (draft.submitting || draft.importing || draft.loading) return;
    final original = draft.input.text;
    final text = original.trim();
    if (!draft.hasContent) return;
    final chat = ref.read(chatProvider.notifier);
    final steering = chat.busy;
    final config = ref.read(providersProvider).value;
    if (!steering &&
        config != null &&
        (config['providers'] as List? ?? const []).isEmpty) {
      _inputFocus.unfocus();
      await addChatProvider(context, ref);
      // The user decides whether to send this draft to the newly selected provider.
      return;
    }
    if (steering &&
        (chat.activeStreamId == null || draft.attachments.isNotEmpty)) {
      return;
    }
    final attachments = [...draft.attachments];
    setState(() {
      draft.submitting = true;
      draft.error = null;
    });
    try {
      final sent = steering
          ? await chat.steer(text)
          : await chat.send(
              text,
              attachments: attachments,
              onCreated: (conversation) {
                if (!mounted || !_drafts.containsKey(draft.id)) return false;
                _drafts.remove(draft.id);
                draft.id = conversation.id;
                draft.conversation = conversation;
                _drafts[draft.id] = draft;
                return _draft == draft;
              },
            );
      if (!mounted || !_drafts.containsValue(draft)) return;
      if (!sent) {
        draft.error = steering ? '补充说明未发送，内容已保留。' : '发送失败，内容已保留。请检查模型配置。';
        return;
      }
      if (draft.input.text == original) draft.input.clear();
      draft.attachments.removeWhere(attachments.contains);
      if (_draft == draft) _previous = null;
    } finally {
      draft.submitting = false;
      if (mounted) setState(() {});
    }
  }

  Future<void> _pickAttachments() async {
    final draft = _draft;
    if (draft.importing || ref.read(chatProvider.notifier).busy) return;
    setState(() {
      draft.importing = true;
      draft.error = null;
    });
    final imported = <ChatAttachment>[];
    final errors = <String>[];
    try {
      final result = await FilePicker.platform.pickFiles(
        allowMultiple: true,
        withData: true,
      );
      if (result == null) return;
      for (final file in result.files) {
        try {
          imported.add(await _importAttachment(file));
        } catch (error) {
          errors.add('${file.name}：$error');
        }
      }
    } catch (error) {
      errors.add('打开文件选择器失败：$error');
    } finally {
      if (mounted) {
        setState(() {
          draft.attachments.addAll(imported);
          draft.error = errors.isEmpty ? null : errors.join('\n');
          draft.importing = false;
        });
      }
    }
  }

  Future<ChatAttachment> _importAttachment(PlatformFile file) async {
    final size = file.size;
    final isImage = isChatImageAttachment(file.name);
    final limit = isImage
        ? maxChatImageAttachmentBytes
        : maxChatFileAttachmentBytes;
    if (size > limit) {
      throw FormatException(
        '${isImage ? '图片' : '文件'}不能超过 ${limit ~/ 1024 ~/ 1024}MB',
      );
    }

    final bytes = await _readPickedFile(file);
    final id =
        'attachment-${DateTime.now().microsecondsSinceEpoch}-${_pendingAttachments.length}';
    if (isImage) {
      return ChatAttachment(
        id: id,
        name: file.name,
        fileType: chatAttachmentExtension(file.name),
        size: size,
        imageData: bytes,
      );
    }

    String content;
    String fileType;
    if (isChatDocumentAttachment(file.name)) {
      final path = await _attachmentPath(file, bytes);
      try {
        final parsed = await HarnessClient.instance.parseDocumentFile(path);
        content = trimChatAttachmentContent(parsed['text'] as String? ?? '');
        fileType =
            parsed['kind'] as String? ?? chatAttachmentFileType(file.name);
      } finally {
        try {
          await File(path).delete();
        } catch (_) {}
      }
    } else if (isSupportedChatTextAttachment(file.name) ||
        looksLikeChatText(bytes)) {
      content = decodeChatTextAttachment(bytes);
      fileType = chatAttachmentFileType(file.name);
    } else {
      final extension = chatAttachmentExtension(file.name);
      throw FormatException(
        '暂不支持的附件格式：${extension.isEmpty ? '未知' : extension}',
      );
    }
    return ChatAttachment(
      id: id,
      name: file.name,
      fileType: fileType,
      size: size,
      promptContent: content,
    );
  }

  Future<Uint8List> _readPickedFile(PlatformFile file) async {
    if (file.bytes != null) return file.bytes!;
    final path = file.path;
    if (path == null || path.isEmpty) throw const FileSystemException('无法读取文件');
    return File(path).readAsBytes();
  }

  Future<String> _attachmentPath(PlatformFile file, Uint8List bytes) async {
    final temp = await getTemporaryDirectory();
    final safeName = file.name.replaceAll(RegExp(r'[^A-Za-z0-9._-]'), '_');
    final target = File(
      '${temp.path}${Platform.pathSeparator}worldbase-attachment-${DateTime.now().microsecondsSinceEpoch}-$safeName',
    );
    await target.writeAsBytes(bytes, flush: true);
    return target.path;
  }

  void _removeAttachment(String id) {
    setState(() {
      _pendingAttachments.removeWhere((item) => item.id == id);
      if (_pendingAttachments.isEmpty) _draft.error = null;
    });
  }

  Widget _index(WorkbenchLayout layout) =>
      ValueListenableBuilder<TextEditingValue>(
        valueListenable: _draft.input,
        builder: (_, _, _) => ConversationIndex(
          view: _history,
          activeId: _remote ? null : _draft.id,
          persistent: layout.split,
          drafts: {
            for (final draft in _drafts.values)
              if (draft.hasContent) draft.id: draft.preview,
          },
          onSelect: _select,
          onNew: _newLocal,
          onClose: layout.separated
              ? null
              : layout.split
              ? () => setState(() => _collapsed = true)
              : _closeDrawer,
          onShortcut: _shortcut,
          onDeleted: _deleted,
        ),
      );

  @override
  Widget build(BuildContext context) {
    final p = DawnPalette.of(context);
    final media = MediaQuery.of(context);
    final local = Consumer(builder: (context, ref, _) => _local(ref));
    return LayoutBuilder(
      builder: (context, constraints) {
        final safe = media.padding.deflateSize(constraints.biggest);
        final layout = WorkbenchLayout.resolve(
          safe,
          insets: media.padding,
          features: media.displayFeatures,
          collapsed: _collapsed,
        );
        // Scaffold remembers the drawer's open state even when its widget is
        // removed. Close it before detaching so folding back shows the chat.
        final drawerOpen = _scaffold.currentState?.isDrawerOpen ?? false;
        if (layout.split && drawerOpen) {
          WidgetsBinding.instance.addPostFrameCallback((_) {
            if (mounted) _closeDrawer();
          });
        }
        final canGoBack = _remote ? _desktopCanPop : _previous != null;
        final leading = canGoBack
            ? WorkbenchIcon(
                label: '返回',
                icon: CupertinoIcons.chevron_left,
                onTap: _back,
              )
            : layout.split
            ? const SizedBox.shrink()
            : WorkbenchIcon(
                label: '我的对话',
                icon: CupertinoIcons.sidebar_left,
                onTap: () {
                  _inputFocus.unfocus();
                  if (safe.width >= WorkbenchLayout.splitAt) {
                    setState(() => _collapsed = !_collapsed);
                  } else {
                    _scaffold.currentState?.openDrawer();
                  }
                },
              );
        return PopScope(
          canPop: !canGoBack || drawerOpen,
          onPopInvokedWithResult: (popped, _) {
            if (!popped && canGoBack) _back();
          },
          child: Scaffold(
            key: _scaffold,
            backgroundColor: p.isDark
                ? const Color(0xff151619)
                : const Color(0xfffafbfc),
            drawerScrimColor: const Color(0x290c1022),
            onDrawerChanged: (open) {
              if (open) FocusManager.instance.primaryFocus?.unfocus();
              setState(() {});
            },
            drawerEnableOpenDragGesture: !layout.split,
            drawer: layout.split
                ? (drawerOpen ? const SizedBox.shrink() : null)
                : Drawer(
                    elevation: 0,
                    width: constraints.maxWidth,
                    shape: const RoundedRectangleBorder(),
                    backgroundColor: p.isDark
                        ? const Color(0xff191a1e)
                        : const Color(0xfffafbfc),
                    child: SafeArea(child: _index(layout)),
                  ),
            body: WorkbenchBackground(
              child: Stack(
                fit: StackFit.expand,
                children: [
                  if (layout.split)
                    Positioned(
                      left: 0,
                      top: 0,
                      bottom: 0,
                      width: layout.sidebar + media.padding.left,
                      child: ColoredBox(
                        color: p.isDark
                            ? const Color(0xff191a1e)
                            : const Color(0xfffafbfc),
                      ),
                    ),
                  SafeArea(
                    child: Row(
                      crossAxisAlignment: CrossAxisAlignment.stretch,
                      children: [
                        if (layout.split) ...[
                          SizedBox(
                            key: const ValueKey('wide-history'),
                            width: layout.sidebar,
                            child: _index(layout),
                          ),
                          Container(width: layout.gutter, color: p.separator),
                        ],
                        Expanded(
                          key: const ValueKey('conversation-pane'),
                          child: LayoutBuilder(
                            builder: (context, pane) {
                              return Column(
                                children: [
                                  if (pane.maxHeight >= 142)
                                    WorkbenchBar(
                                      leading: leading,
                                      remote: _remote,
                                      onChange: _selectSpace,
                                      onNew: _newChat,
                                      activity: _remote
                                          ? null
                                          : SubagentWorkspaceLink(
                                              onInsert: _insert,
                                            ),
                                    ),
                                  Expanded(
                                    child: Center(
                                      child: ConstrainedBox(
                                        constraints: const BoxConstraints(
                                          maxWidth: 820,
                                        ),
                                        child: Stack(
                                          fit: StackFit.expand,
                                          children: [
                                            _space(!_remote, local),
                                            _space(
                                              _remote,
                                              DesktopCollaboration(
                                                key: _desktop,
                                                visible: _remote,
                                                onCanPop: (value) => setState(
                                                  () => _desktopCanPop = value,
                                                ),
                                                onTakeLocal: (text) {
                                                  _newLocal();
                                                  _insert(text);
                                                },
                                              ),
                                            ),
                                          ],
                                        ),
                                      ),
                                    ),
                                  ),
                                ],
                              );
                            },
                          ),
                        ),
                      ],
                    ),
                  ),
                ],
              ),
            ),
          ),
        );
      },
    );
  }

  Widget _space(bool active, Widget child) => ExcludeFocus(
    excluding: !active,
    child: IgnorePointer(
      ignoring: !active,
      child: ExcludeSemantics(
        excluding: !active,
        child: AnimatedOpacity(
          opacity: active ? 1 : 0,
          duration: workbenchMotion(context, 185),
          curve: Curves.easeInOut,
          child: Offstage(
            offstage: !active,
            child: TickerMode(enabled: active, child: child),
          ),
        ),
      ),
    ),
  );

  Widget _local(WidgetRef ref) {
    final messages = ref
        .watch(chatProvider)
        .where((message) => !message.isSubagentCall)
        .toList(growable: false);
    final chat = ref.read(chatProvider.notifier);
    return LayoutBuilder(
      builder: (context, pane) {
        final height = pane.maxHeight;
        final maxDock = math.min(height, math.max(106.0, height * .64));
        return Column(
          children: [
            Expanded(
              child: AnimatedSwitcher(
                duration: workbenchMotion(context, 205),
                transitionBuilder: (child, animation) => FadeTransition(
                  opacity: animation,
                  child: SlideTransition(
                    position:
                        Tween(
                          begin: const Offset(.04, 0),
                          end: Offset.zero,
                        ).animate(
                          CurvedAnimation(
                            parent: animation,
                            curve: Curves.easeOutCubic,
                          ),
                        ),
                    child: child,
                  ),
                ),
                child: KeyedSubtree(
                  key: ValueKey((_draft.id, messages.isEmpty)),
                  child: messages.isNotEmpty
                      ? _buildMessageList(messages)
                      : _draft.loading
                      ? const Center(child: CupertinoActivityIndicator())
                      : WorkbenchWelcome(
                          title: _previous == null ? '今天想做点什么？' : '新对话',
                        ),
                ),
              ),
            ),
            if (height > 2)
              ConstrainedBox(
                constraints: BoxConstraints(maxHeight: maxDock, maxWidth: 720),
                child: ChatComposer(
                  controller: _draft.input,
                  focusNode: _inputFocus,
                  empty: messages.isEmpty,
                  onSend: _send,
                  onStop: chat.busy ? _stop : null,
                  onAttach: _pickAttachments,
                  onTools: _tools,
                  importing: _draft.importing,
                  submitting: _draft.submitting || _draft.loading,
                  reasoningFallback: chat.activeReasoningFallback,
                  error: _draft.error,
                  attachments: _pendingAttachments.isEmpty
                      ? null
                      : _PendingAttachmentStrip(
                          attachments: _pendingAttachments,
                          onRemove: _removeAttachment,
                        ),
                ),
              ),
          ],
        );
      },
    );
  }

  Widget _buildMessageList(List<UiMessage> messages) {
    final owner = _draft;
    return ChatTranscript(
      position: _draft.position,
      onReachedEnd: () {
        if (!mounted ||
            _draft != owner ||
            owner.loading ||
            _remote ||
            _scaffold.currentState?.isDrawerOpen == true) {
          return;
        }
        ref.read(conversationActivitiesProvider.notifier).markRead(owner.id);
      },
      lastUserMessage: messages.reversed
          .where((m) => m.role == 'user')
          .firstOrNull
          ?.id,
      itemCount: messages.length,
      itemBuilder: (ctx, i) {
        final m = messages[i];
        if (m.isTool) {
          return TaskExecution(
            key: ValueKey(m.toolCallId ?? m.id),
            message: m,
            onOpenApp: (app) =>
                app == null ? _tools() : _openPage(LightAppPage(app: app)),
            onRead: (data, raw) => _openPage(
              WorkbenchReader(
                title: operationLabel(m.toolName),
                markdown: data,
                onInsert: _insert,
                startInSource: raw,
                allowNetworkImages: false,
              ),
            ),
            onWaitForImages: m.imageStatus == 'queued'
                ? () => ref.read(chatProvider.notifier).waitForImages(m.id)
                : null,
          );
        }
        if (m.streaming &&
            m.text.isEmpty &&
            i > 0 &&
            messages[i - 1].toolPhase == ToolPhase.running) {
          return const SizedBox.shrink();
        }
        final bubble = _DawnBubble(
          text: m.text,
          isUser: m.role == 'user',
          error: m.isError,
          isStreaming: m.streaming,
          attachments: m.attachments,

          onLongPress: !m.streaming ? () => _showMessageActions(m) : null,
        );
        if (m.role != 'assistant' ||
            m.streaming ||
            m.text.trim().isEmpty ||
            (i + 1 < messages.length && messages[i + 1].isTool)) {
          return bubble;
        }
        final p = DawnPalette.of(ctx);
        final lastReply =
            i == messages.length - 1 && !ref.read(chatProvider.notifier).busy;
        final question = lastReply
            ? messages.reversed.where((item) => item.role == 'user').firstOrNull
            : null;
        Widget action(IconData icon, String label, VoidCallback onTap) =>
            WorkbenchButton(
              label: label,
              onTap: onTap,
              child: Icon(icon, color: p.ink2, size: 16),
            );
        return Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            bubble,
            Padding(
              padding: const EdgeInsets.only(left: 5, right: 10),
              child: Wrap(
                crossAxisAlignment: WrapCrossAlignment.center,
                children: [
                  action(
                    CupertinoIcons.arrowshape_turn_up_left,
                    '引用这条回复',
                    () => _quote(m.text),
                  ),
                  if (question != null)
                    action(
                      CupertinoIcons.arrow_2_circlepath,
                      '重新生成',
                      () => _retry(question),
                    ),
                  action(
                    CupertinoIcons.ellipsis,
                    '消息操作',
                    () => _showMessageActions(m),
                  ),
                ],
              ),
            ),
          ],
        );
      },
    );
  }

  void _quote(String text) => _insert('> ${text.replaceAll('\n', '\n> ')}\n\n');

  Future<void> _retry(UiMessage question) async {
    final draft = _draft;
    final confirmed = await showCupertinoDialog<bool>(
      context: context,
      builder: (ctx) => CupertinoAlertDialog(
        title: const Text('重新生成这条回复？'),
        content: const Text('将再次发送原消息和附件。涉及工具的操作可能会重复执行。'),
        actions: [
          CupertinoDialogAction(
            onPressed: () => Navigator.pop(ctx),
            child: const Text('取消'),
          ),
          CupertinoDialogAction(
            onPressed: () => Navigator.pop(ctx, true),
            child: const Text('重新生成'),
          ),
        ],
      ),
    );
    if (!mounted || confirmed != true || draft != _draft) return;
    final chat = ref.read(chatProvider.notifier);
    if (chat.busy) return;
    final ok = await chat.send(
      question.text,
      attachments: question.attachments,
    );
    if (!ok && mounted && draft == _draft) {
      setState(() => draft.error = '重新生成失败，请检查模型配置。');
    }
  }

  void _showMessageActions(UiMessage message) {
    final conversation = ref.read(currentConversationProvider);
    if (conversation == null) return;
    showCupertinoModalPopup<void>(
      context: context,
      builder: (ctx) => CupertinoActionSheet(
        title: Text(
          message.text,
          maxLines: 2,
          overflow: TextOverflow.ellipsis,
          style: const TextStyle(fontSize: 13),
        ),
        actions: [
          CupertinoActionSheetAction(
            onPressed: () {
              Navigator.pop(ctx);
              Clipboard.setData(ClipboardData(text: message.text));
            },
            child: const Text('复制'),
          ),

          if (message.text.isNotEmpty) ...[
            CupertinoActionSheetAction(
              onPressed: () {
                Navigator.pop(ctx);
                _quote(message.text);
              },
              child: const Text('引用并追问'),
            ),
            if (message.role == 'assistant')
              CupertinoActionSheetAction(
                onPressed: () {
                  Navigator.pop(ctx);
                  _tools(initialRequest: message.text);
                },
                child: const Text('做成小工具'),
              ),
            CupertinoActionSheetAction(
              onPressed: () {
                Navigator.pop(ctx);
                _openPage(
                  WorkbenchReader(
                    title: conversation.title,
                    markdown: message.text,
                    onInsert: _insert,
                  ),
                );
              },
              child: const Text('全文阅读与源码'),
            ),
          ],
          if (message.role == 'user' && !ref.read(chatProvider.notifier).busy)
            CupertinoActionSheetAction(
              onPressed: () {
                Navigator.pop(ctx);
                _insert(message.text);
                setState(() {
                  for (final file in message.attachments) {
                    if (!_pendingAttachments.contains(file)) {
                      _pendingAttachments.add(file);
                    }
                  }
                });
              },
              child: const Text('重新编辑'),
            ),
          if (message.role == 'user' &&
              message.dbId > 0 &&
              !ref.read(chatProvider.notifier).busy) ...[
            CupertinoActionSheetAction(
              onPressed: () {
                Navigator.pop(ctx);
                _editTurn(conversation, message);
              },
              child: const Text('在新分支编辑并重发'),
            ),
            CupertinoActionSheetAction(
              onPressed: () {
                Navigator.pop(ctx);
                _branch(conversation, message);
              },
              child: const Text('从这里新建分支'),
            ),
            CupertinoActionSheetAction(
              isDestructiveAction: true,
              onPressed: () {
                Navigator.pop(ctx);
                _editTurn(conversation, message, overwrite: true);
              },
              child: const Text('编辑并覆盖后续消息'),
            ),
          ],
        ],
        cancelButton: CupertinoActionSheetAction(
          onPressed: () => Navigator.pop(ctx),
          child: const Text('取消'),
        ),
      ),
    );
  }

  Future<void> _editTurn(
    ConversationMeta conversation,
    UiMessage message, {
    bool overwrite = false,
  }) async {
    final input = TextEditingController(text: message.text);
    final p = DawnPalette.of(context);
    final edited = await showWorkbenchForm<String>(
      context: context,
      builder: (ctx) => WorkbenchSheet(
        title: overwrite ? '编辑原对话' : '编辑为新分支',
        shrink: true,
        footer: ValueListenableBuilder(
          valueListenable: input,
          builder: (_, value, child) => WorkbenchSubmit(
            title: overwrite ? '确认覆盖并重发' : '在新分支发送',
            onTap: value.text.trim().isEmpty
                ? null
                : () => Navigator.pop(ctx, value.text.trim()),
          ),
        ),
        child: SingleChildScrollView(
          padding: const EdgeInsets.fromLTRB(16, 8, 16, 12),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              WorkbenchPanel(
                child: CupertinoTextField(
                  controller: input,
                  autofocus: true,
                  decoration: null,
                  minLines: 3,
                  maxLines: 10,
                  padding: const EdgeInsets.all(14),
                  style: TextStyle(color: p.ink, fontSize: 16, height: 1.4),
                ),
              ),
              Padding(
                padding: const EdgeInsets.fromLTRB(4, 10, 4, 0),
                child: Text(
                  [
                    overwrite ? '重发后将删除这条消息及后续内容，无法恢复。' : '原对话会保留，回复将在新分支中生成。',
                    if (message.attachments.isNotEmpty) '原有附件会一起发送。',
                  ].join(),
                  style: TextStyle(
                    color: overwrite
                        ? CupertinoColors.systemRed.resolveFrom(ctx)
                        : p.ink2,
                    fontSize: 13,
                    height: 1.4,
                  ),
                ),
              ),
            ],
          ),
        ),
      ),
    );
    input.dispose();
    if (edited == null || !mounted || _draft.id != conversation.id) return;
    final config = ref.read(providersProvider).value;
    if (config != null && (config['providers'] as List? ?? const []).isEmpty) {
      _insert(edited);
      for (final file in message.attachments) {
        if (!_pendingAttachments.contains(file)) _pendingAttachments.add(file);
      }
      await addChatProvider(context, ref);
      return;
    }
    await _branch(conversation, message, edited: edited, overwrite: overwrite);
  }

  Future<void> _branch(
    ConversationMeta conversation,
    UiMessage message, {
    String? edited,
    bool overwrite = false,
  }) async {
    final original = _draft;
    final chat = ref.read(chatProvider.notifier);
    if (chat.busy ||
        original.id != conversation.id ||
        original.loading ||
        original.submitting) {
      return;
    }
    setState(() {
      original.loading = true;
      original.error = null;
    });
    var active = original;
    try {
      final result = await HarnessClient.instance.forkConversation(
        conversation.id,
        message.dbId,
        mode: overwrite ? 'inplace' : 'fork',
        beforeAnchor: edited != null,
      );
      if (!mounted) return;
      final id = result['conversationId'] as String;
      final source = ref.read(conversationsProvider.notifier);
      unawaited(source.refresh());
      final target = (await source.lookup([id])).single;
      if (!mounted || _draft != original) return;
      active = _drafts[id] ?? _Draft(target);
      await _activate(active, force: true);
      if (!mounted ||
          _draft != active ||
          edited == null ||
          active.error != null) {
        return;
      }
      final sent = await chat.send(edited, attachments: message.attachments);
      if (!sent && mounted && _draft == active) {
        _insert(edited);
        for (final file in message.attachments) {
          if (!_pendingAttachments.contains(file)) {
            _pendingAttachments.add(file);
          }
        }
        active.error = '消息未发送，内容已放回输入框。';
      }
    } catch (_) {
      if (mounted && _draft == active) {
        active.error = '无法打开对话，请重新加载历史。';
        if (edited != null) _insert(edited);
      }
    } finally {
      if (mounted) setState(() => original.loading = false);
    }
  }
}

class _PendingAttachmentStrip extends StatelessWidget {
  const _PendingAttachmentStrip({
    required this.attachments,
    required this.onRemove,
  });

  final List<ChatAttachment> attachments;
  final ValueChanged<String> onRemove;

  @override
  Widget build(BuildContext context) {
    return SizedBox(
      height: 62,
      child: ListView.separated(
        scrollDirection: Axis.horizontal,
        padding: const EdgeInsets.symmetric(horizontal: 4),
        itemCount: attachments.length,
        separatorBuilder: (_, _) => const SizedBox(width: 6),
        itemBuilder: (_, index) => _ChatAttachmentTile(
          attachment: attachments[index],
          onRemove: () => onRemove(attachments[index].id),
        ),
      ),
    );
  }
}

class _ChatAttachmentTile extends StatelessWidget {
  const _ChatAttachmentTile({required this.attachment, this.onRemove});

  final ChatAttachment attachment;
  final VoidCallback? onRemove;

  @override
  Widget build(BuildContext context) {
    final p = DawnPalette.of(context);
    final foreground = p.ink;
    final secondary = p.ink2;
    final fill = p.glassFill2;
    final border = p.separator;
    final imageBytes = attachment.imageBytes;

    return Container(
      width: attachment.isImage ? 92 : 184,
      height: 58,
      clipBehavior: Clip.antiAlias,
      decoration: BoxDecoration(
        color: fill,
        borderRadius: BorderRadius.circular(7),
        border: Border.all(color: border),
      ),
      child: Stack(
        children: [
          if (attachment.isImage && imageBytes != null)
            Positioned.fill(
              child: Image.memory(
                imageBytes,
                fit: BoxFit.cover,
                errorBuilder: (_, _, _) => Center(
                  child: Icon(CupertinoIcons.photo, color: foreground),
                ),
              ),
            )
          else if (attachment.isImage &&
              attachment.dataUrl != null &&
              (attachment.dataUrl!.startsWith('https://') ||
                  attachment.dataUrl!.startsWith('http://')))
            Positioned.fill(
              child: Image.network(
                attachment.dataUrl!,
                fit: BoxFit.cover,
                errorBuilder: (_, _, _) => Center(
                  child: Icon(CupertinoIcons.photo, color: foreground),
                ),
              ),
            )
          else
            Positioned.fill(
              child: Padding(
                padding: const EdgeInsets.fromLTRB(9, 7, 26, 7),
                child: Row(
                  children: [
                    Icon(CupertinoIcons.doc_fill, size: 19, color: foreground),
                    const SizedBox(width: 8),
                    Expanded(
                      child: Column(
                        mainAxisAlignment: MainAxisAlignment.center,
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Text(
                            attachment.name,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: TextStyle(
                              fontSize: 11.5,
                              fontWeight: FontWeight.w600,
                              color: foreground,
                            ),
                          ),
                          const SizedBox(height: 2),
                          Text(
                            attachment.size > 0
                                ? '${attachment.fileType.toUpperCase()} · ${attachment.sizeLabel}'
                                : attachment.fileType.toUpperCase(),
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: TextStyle(fontSize: 9.5, color: secondary),
                          ),
                        ],
                      ),
                    ),
                  ],
                ),
              ),
            ),
          if (onRemove != null)
            Positioned(
              top: 3,
              right: 3,
              child: GestureDetector(
                onTap: onRemove,
                child: Container(
                  width: 20,
                  height: 20,
                  decoration: BoxDecoration(
                    shape: BoxShape.circle,
                    color: CupertinoColors.black.withValues(alpha: 0.58),
                  ),
                  child: const Icon(
                    CupertinoIcons.xmark,
                    size: 10,
                    color: CupertinoColors.white,
                  ),
                ),
              ),
            ),
        ],
      ),
    );
  }
}

class _DawnBubble extends StatelessWidget {
  const _DawnBubble({
    required this.text,
    required this.isUser,
    this.error = false,
    this.isStreaming = false,
    this.attachments = const [],
    this.onLongPress,
  });

  final String text;
  final bool isUser;
  final bool error;
  final bool isStreaming;
  final List<ChatAttachment> attachments;
  final VoidCallback? onLongPress;

  @override
  Widget build(BuildContext context) {
    final p = DawnPalette.of(context);
    return Align(
      alignment: isUser ? Alignment.centerRight : Alignment.centerLeft,
      child: GestureDetector(
        onLongPress: onLongPress,
        child: Container(
          margin: EdgeInsets.only(
            top: 5,
            bottom: 5,
            left: isUser ? 54 : 17,
            right: 16,
          ),
          padding: isUser
              ? const EdgeInsets.symmetric(horizontal: 14, vertical: 10)
              : const EdgeInsets.symmetric(vertical: 6),
          decoration: !isUser
              ? null
              : BoxDecoration(
                  color: p.isDark
                      ? const Color(0xff233857)
                      : const Color(0xffe5efff),
                  borderRadius: const BorderRadius.only(
                    topLeft: Radius.circular(19),
                    topRight: Radius.circular(19),
                    bottomLeft: Radius.circular(19),
                    bottomRight: Radius.circular(6),
                  ),
                ),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              if (attachments.isNotEmpty) ...[
                Wrap(
                  spacing: 6,
                  runSpacing: 6,
                  children: [
                    for (final attachment in attachments)
                      _ChatAttachmentTile(attachment: attachment),
                  ],
                ),
                if (text.isNotEmpty) const SizedBox(height: 7),
              ],
              if (error)
                Container(
                  padding: const EdgeInsets.all(13),
                  decoration: BoxDecoration(
                    color: iosRed.withValues(alpha: .065),
                    borderRadius: BorderRadius.circular(14),
                  ),
                  child: Row(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      const Icon(
                        CupertinoIcons.exclamationmark_circle,
                        size: 18,
                        color: iosRed,
                      ),
                      const SizedBox(width: 8),
                      Expanded(
                        child: Text(
                          text.replaceFirst(RegExp(r'^⚠️\s*'), ''),
                          style: TextStyle(
                            color: p.ink,
                            fontSize: 14,
                            height: 1.5,
                          ),
                        ),
                      ),
                    ],
                  ),
                )
              else if (text.isNotEmpty &&
                  isUser &&
                  !text.contains(RegExp(r'(^#|\*\*|\n|\x60|\]\()')))
                Text(
                  text,
                  style: TextStyle(
                    color: p.ink,
                    fontSize: ChatFontSize.of(context),
                    height: 1.45,
                  ),
                )
              else if (text.isNotEmpty)
                MarkdownMessage(
                  data: text,
                  bodyFontSize: ChatFontSize.of(context),
                  isUser: false,
                  isStreaming: isStreaming,
                ),
              if (isStreaming && text.isEmpty)
                Row(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    CupertinoActivityIndicator(color: p.indigo, radius: 7),
                    const SizedBox(width: 7),
                    Text(
                      '正在思考…',
                      style: TextStyle(fontSize: 13.5, color: p.ink2),
                    ),
                  ],
                ),
            ],
          ),
        ),
      ),
    );
  }
}
