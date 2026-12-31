import 'dart:async';

import 'package:flutter/widgets.dart';

import 'connect.dart';
import 'remote_receipts.dart';

extension on RemoteReceipt {
  bool get interrupt => action != 'prompt';
  bool get stop => action == 'stop';
}

/// Drafts never enter the phone's local conversation store. Each instance
/// belongs to one exact account, device, certificate and desktop grant.
class ComputerDrafts {
  final text = <String, String>{};
  final models = <String, GroupJson>{};
  // Keyed like text so opening a different conversation cannot consume the
  // receipt or unlock a second prompt for an unconfirmed new conversation.
  final _pending = <String, RemoteReceipt>{};
  GroupJson? project, filter;
  String? thread;
  bool detail = false;
  String get key => thread ?? '';

  // When the entire workspace closes, retain only unresolved writes in
  // memory. Ordinary drafts still disappear with the route.
  bool retainPending() {
    if (_pending.isEmpty) return false;
    text.removeWhere((key, _) => !_pending.containsKey(key));
    models.removeWhere((key, _) => !_pending.containsKey(key));
    if (!_pending.containsKey('')) project = null;
    filter = null;
    final selected = _pending.containsKey(key) ? key : _pending.keys.first;
    thread = selected.isEmpty ? null : selected;
    detail = true;
    return true;
  }

  void clear() {
    text.clear();
    models.clear();
    _pending.clear();
    project = filter = null;
    thread = null;
    detail = false;
  }
}

/// A single long Markdown answer can cross several transport frames. Cursor
/// offsets are UTF-16 offsets on both Electron and Dart.
List<GroupJson> prependComputerMessages(
  List<GroupJson> older,
  List<GroupJson> current,
) {
  if (older.isEmpty) return current;
  if (current.isEmpty) return older;
  final a = older.last, b = current.first;
  if (a['index'] != b['index']) return [...older, ...current];
  final text = a['text'] as String;
  if (a['role'] != b['role'] || a['offset'] + text.length != b['offset']) {
    throw StateError('电脑上的消息已更新，请刷新后再查看。');
  }
  return [
    ...older.take(older.length - 1),
    {...a, 'text': text + (b['text'] as String)},
    ...current.skip(1),
  ];
}

// Keep already-read pages only if the first fresh slice overlaps the same
// text. Edits and completely new windows must discard the old cursor.
List<GroupJson>? retainComputerHistory(
  List<GroupJson> previous,
  List<GroupJson> latest,
) {
  if (latest.isEmpty || previous.isEmpty) return null;
  final first = latest.first;
  final index = first['index'], offset = first['offset'];
  if (index is! int || offset is! int) return null;
  final i = previous.indexWhere(
    (row) => row['index'] == index && row['role'] == first['role'],
  );
  if (i < 0) return null;
  final old = previous[i], oldOffset = old['offset'];
  if (oldOffset is! int || oldOffset > offset) return null;
  final text = old['text'] as String, fresh = first['text'] as String;
  final start = offset - oldOffset;
  if (start >= text.length || fresh.isEmpty) return null;
  final shared = (text.length - start).clamp(0, fresh.length);
  if (!fresh.startsWith(text.substring(start, start + shared))) return null;
  return [
    ...previous.take(i),
    if (start == 0)
      first
    else
      {...first, 'offset': oldOffset, 'text': text.substring(0, start) + fresh},
    ...latest.skip(1),
  ];
}

class ComputerChats extends ChangeNotifier {
  ComputerChats(
    this.client,
    this.target,
    this.drafts, {
    required this.receipts,
    required this.control,
    required this.visible,
    required this.onExpire,
  }) {
    if (!control && drafts.thread == null) drafts.detail = false;
    _restoreDraft();
  }

  final ConnectClient client;
  final ConnectTarget target;
  final RemoteReceipts receipts;
  final ComputerDrafts drafts;
  final bool control;
  final bool Function() visible;
  final VoidCallback onExpire;
  final input = TextEditingController();
  final search = TextEditingController();
  Timer? _poll, _debounce;
  int _view = 0, _idleChecks = 0, _retries = 0;
  static const _retrySeconds = [2, 5, 12, 30];
  bool _closed = false, _expired = false, _retryRead = false;
  bool _serverPending = false;
  bool _loaded = false, _selectRestored = true;
  bool get restoring => control && !_loaded;
  Future<void> _tail = Future.value();
  List<GroupJson> rows = const [], messages = const [];
  GroupJson? _page;
  int? next;
  int total = 0;
  String? _create,
      error,
      notice,
      title,
      defaultModel,
      defaultProvider,
      scopeName;
  bool reading = false, sending = false, choosing = false;
  bool get detail => drafts.detail;
  String? get id => drafts.thread;
  bool get fresh => detail && id == null;
  String? get status => _page?['status'] as String?;
  bool get running => status == 'running';
  bool get hasOlder => _page?['before'] != null;
  String? get _ticket => fresh ? _create : _page?['ticket'] as String?;
  RemoteReceipt? get _pending =>
      control && detail ? drafts._pending[drafts.key] : null;
  bool hasPending(String thread) =>
      control && drafts._pending.containsKey(thread);
  String? get pendingTicket => _pending?.ticket;
  bool get awaitingReceipt => _pending != null && !sending;
  bool get canConfirmReceipt =>
      awaitingReceipt &&
      !reading &&
      (!_serverPending || _retries >= _retrySeconds.length);
  bool get canSend =>
      control &&
      _loaded &&
      detail &&
      _pending == null &&
      _ticket != null &&
      !sending &&
      !choosing;
  String? get projectName => fresh
      ? (drafts.project?['title'] as String?) ?? scopeName
      : (_page?['projectName'] as String?);
  String? get model =>
      drafts.models[drafts.key]?['title'] as String? ??
      _page?['model'] as String? ??
      defaultModel;
  String? get provider =>
      drafts.models[drafts.key]?['provider'] as String? ??
      _page?['provider'] as String? ??
      defaultProvider;

  void _restoreDraft() {
    final text = drafts.text[drafts.key] ?? '';
    input.value = TextEditingValue(
      text: text,
      selection: TextSelection.collapsed(offset: text.length),
    );
  }

  void _saveDraft() {
    if (!detail) return;
    if (input.text.isEmpty) {
      drafts.text.remove(drafts.key);
    } else {
      drafts.text[drafts.key] = input.text;
    }
  }

  @override
  void dispose() {
    _saveDraft();
    _closed = true;
    _view++;
    _poll?.cancel();
    _debounce?.cancel();
    input.dispose();
    search.dispose();
    super.dispose();
  }

  bool _current(int generation) => !_closed && !_expired && generation == _view;
  void _notify() {
    if (!_closed) notifyListeners();
  }

  // Serialize snapshots so a late list cannot replace a newer transcript.
  // Writes are never scheduled by a timer or retried after an ambiguous ack.
  Future<GroupJson> _request(GroupJson query, int generation) {
    final operation = _tail.then((_) async {
      if (!_current(generation)) throw StateError('连接已切换。');
      if (target.expiresAt * 1000 <= DateTime.now().millisecondsSinceEpoch) {
        throw StateError('授权已失效。');
      }
      final envelope = {'op': 'phoneChat', 'query': query};
      try {
        return await client.task(target, envelope);
      } catch (e) {
        // A restarted computer needs the same trusted grant reactivated.
        // Retry a read once; never resubmit a prompt or interrupt.
        if (!_current(generation) ||
            !_canReactivate ||
            !const {
              'receipt',
              'catalog',
              'messages',
              'choices',
            }.contains(query['op']) ||
            !connectError(e).startsWith('授权已失效')) {
          rethrow;
        }
        final grant = await client.task(target, {'op': 'list'});
        if (!_current(generation)) throw StateError('连接已切换。');
        if (!_canReactivate ||
            (control && grant['control'] != true) ||
            grant['shareChats'] != true) {
          throw StateError('授权已失效。');
        }
        return client.task(target, envelope);
      }
    });
    _tail = operation.then<void>((_) {}, onError: (Object _) {});
    return operation;
  }

  void _fail(Object failure) {
    final message = connectError(failure);
    if (message.startsWith('授权已失效')) {
      _view++;
      _expired = true;
      _poll?.cancel();
      // A failed online grant check can also produce a denial during a
      // restart. Retire the UI immediately, but keep the on-disk lock until
      // the exact grant is revoked, expires or can be checked again.
      drafts.clear();
      input.clear();
      rows = messages = const [];
      _page = null;
      _create = null;
      _debounce?.cancel();
      onExpire();
      return;
    }
    error = message;
  }

  void _schedule() {
    _poll?.cancel();
    if (_closed || _expired || sending || choosing || reading || !visible()) {
      return;
    }
    if (awaitingReceipt || _retryRead) {
      if (_retries < _retrySeconds.length) {
        _poll = Timer(Duration(seconds: _retrySeconds[_retries++]), () {
          if (!_closed && visible()) unawaited(refresh(quiet: true));
        });
      }
      return;
    }
    if (fresh || error != null) return;
    final active = detail
        ? running
        : rows.any((row) => row['status'] == 'running');
    if (!detail && (rows.length > 30 || search.text.isNotEmpty)) return;
    // A second device may continue the conversation just after we open it.
    // Reserve faster checks for that handoff, then return to the idle budget.
    const delays = [5, 8, 14, 22];
    if (active) _idleChecks = 0;
    final idle = _idleChecks < delays.length
        ? delays[_idleChecks] + (detail ? 0 : 1)
        : (detail ? 25 : 45);
    _poll = Timer(Duration(seconds: active ? (detail ? 2 : 9) : idle), () {
      if (_closed || !visible()) return;
      if (!active && _idleChecks < delays.length) _idleChecks++;
      unawaited(refresh(quiet: true));
    });
  }

  void pause() => _poll?.cancel();
  void resume() {
    if (!_closed) _schedule();
  }

  void _change() {
    _selectRestored = false;
    _saveDraft();
    _view++;
    _poll?.cancel();
    _debounce?.cancel();
    _page = null;
    messages = const [];
    _retries = 0;
    _retryRead = _serverPending = false;
    reading = false;
    error = notice = null;
  }

  void open(GroupJson? row) {
    if (_closed || sending || choosing || (row == null && !control)) return;
    _change();
    drafts.detail = true;
    drafts.thread = row?['threadId'] as String?;
    title = row?['title'] as String?;
    if (row == null && drafts.text[''] == null) drafts.project = drafts.filter;
    _restoreDraft();
    _notify();
    if (row != null || _create == null || awaitingReceipt || restoring) {
      unawaited(refresh());
    }
  }

  void back() {
    if (sending || choosing || _closed) return;
    _change();
    drafts.detail = false;
    drafts.thread = null;
    title = null;
    _notify();
    unawaited(refresh());
  }

  void searchChanged(String text) {
    if (detail || _closed) return;
    _change();
    rows = const [];
    next = null;
    total = 0;
    reading = true;
    _notify();
    _debounce = Timer(const Duration(milliseconds: 280), refresh);
  }

  Future<void> _restorePending(int generation) async {
    final List<RemoteReceipt> pending;
    try {
      pending = await receipts.read(target, 'chat');
    } catch (_) {
      throw StateError('暂时无法读取手机上的操作回执。为避免重复执行，已暂停发送。');
    }
    if (!_current(generation)) return;
    for (final entry in pending) {
      drafts._pending[entry.thread] = entry;
    }
    // Recover before requesting a catalog or allowing another create ticket.
    // Never redirect an explicit navigation that raced the initial read.
    if (_selectRestored &&
        pending.isNotEmpty &&
        _pending == null &&
        (!detail || (fresh && input.text.isEmpty))) {
      final key = pending.first.thread;
      drafts.detail = true;
      drafts.thread = key.isEmpty ? null : key;
      _restoreDraft();
    }
    _selectRestored = false;
    _loaded = true;
  }

  Future<void> refresh({bool more = false, bool quiet = false}) async {
    if (_closed || _expired || sending || choosing || (more && reading)) return;
    _poll?.cancel();
    _debounce?.cancel();
    final generation = ++_view;
    if (!quiet) _idleChecks = _retries = 0;
    _retryRead = false;
    reading = true;
    error = null;
    if (!quiet) _notify();
    try {
      if (restoring) {
        await _restorePending(generation);
        if (!_current(generation)) return;
      }
      final pending = _pending;
      if (pending != null && !more) {
        if (!await _checkReceipt(pending, generation)) return;
        if (!_current(generation)) return;
        // A new catalog could grant another create ticket, but cannot
        // establish whether the original write succeeded.
        if (fresh && awaitingReceipt) return;
      }
      if (detail && id != null) {
        final page = await _request({
          'op': 'messages',
          'threadId': id,
          'known': ?_page?['stamp'],
          if (more) 'before': _page?['before'],
        }, generation);
        if (!_current(generation)) return;
        if (page['unchanged'] != true) {
          if (_page?['stamp'] != page['stamp']) _idleChecks = 0;
          final lines = groupRows(page['messages']);
          if (more) {
            messages = prependComputerMessages(lines, messages);
            _page = {...?_page, 'before': page['before']};
          } else {
            final retained = retainComputerHistory(messages, lines);
            _page = retained == null
                ? page
                : {...page, 'before': _page?['before']};
            messages = retained ?? lines;
            title = page['title'] as String? ?? title;
          }
        }
      } else {
        final term = search.text.trim();
        final result = await _request({
          'op': 'catalog',
          if (more) 'offset': next,
          if (!fresh && term.isNotEmpty) 'search': term,
          if (!fresh) 'project': ?drafts.filter?['key'],
        }, generation);
        if (!_current(generation)) return;
        final items = groupRows(result['chats']);
        if (!fresh) {
          rows = {
            for (final row in [...(more ? rows : <GroupJson>[]), ...items])
              row['threadId']: row,
          }.values.toList();
          total = result['total'] as int? ?? rows.length;
          next = result['next'] as int?;
        }
        _create = result['createTicket'] as String?;
        defaultModel = result['defaultModel'] as String?;
        defaultProvider = result['defaultProvider'] as String?;
        if (target.project != null) {
          scopeName = result['projectName'] as String? ?? '授权项目';
        }
      }
    } catch (e) {
      if (_current(generation)) {
        _fail(e);
        _retryRead = !more && error?.contains('暂时无法') == true;
      }
    } finally {
      if (_current(generation)) {
        if (!awaitingReceipt && !_retryRead) _retries = 0;
        reading = false;
        _notify();
        _schedule();
      }
    }
  }

  Future<List<GroupJson>> choices(bool projects) async {
    final generation = _view;
    final all = <GroupJson>[];
    int? offset = 0;
    while (offset != null && _current(generation)) {
      final result = await _request({
        'op': 'choices',
        'kind': projects ? 'projects' : 'models',
        'offset': offset,
      }, generation);
      final choices = groupRows(result['choices']);
      all.addAll(choices);
      final following = result['next'] as int?;
      if (following != null &&
          (choices.isEmpty || following != offset + choices.length)) {
        throw StateError('选项已经更新，请重试。');
      }
      offset = following;
    }
    return all;
  }

  Future<void> pick(
    bool projects,
    Future<GroupJson?> Function(Future<List<GroupJson>>) sheet,
  ) async {
    if (sending ||
        restoring ||
        awaitingReceipt ||
        choosing ||
        _closed ||
        (projects && target.project != null)) {
      return;
    }
    if (detail && (!control || running || (projects && !fresh))) return;
    final pendingSearch = _debounce?.isActive == true;
    _poll?.cancel();
    _debounce?.cancel();
    final generation = _view;
    choosing = true;
    _notify();
    try {
      final future = choices(projects);
      // The response can arrive before the popup's first frame. React to
      // revocation even if the sheet was just dismissed or not built yet.
      unawaited(
        future.then<void>(
          (_) {},
          onError: (Object error) {
            if (_current(generation) &&
                connectError(error).startsWith('授权已失效')) {
              _fail(error);
            }
          },
        ),
      );
      final result = await sheet(future);
      if (!_current(generation) || result == null) return;
      if (!detail) {
        drafts.filter = result.isEmpty ? null : result;
        rows = const [];
        next = null;
        choosing = false;
        await refresh();
      } else if (projects) {
        drafts.project = result.isEmpty ? null : result;
      } else {
        drafts.models[drafts.key] = result;
      }
    } catch (e) {
      if (_current(generation)) _fail(e);
    } finally {
      if (_current(generation)) {
        choosing = false;
        _notify();
        if (pendingSearch && !detail) {
          await refresh();
        } else {
          _schedule();
        }
      }
    }
  }

  void _forgetTicket() {
    if (fresh) {
      _create = null;
    } else if (_page != null) {
      // Force a full snapshot, even if the host kept the same revision.
      _page = {...?_page}
        ..remove('ticket')
        ..remove('stamp');
    }
  }

  Future<bool> _releaseWrite({required bool accepted}) async {
    final generation = _view;
    final pending = _pending!;
    try {
      await receipts.finish(target, pending.ticket);
    } catch (_) {
      if (_current(generation)) {
        notice = '手机无法更新操作回执，已暂停发送。请刷新后再核对。';
      }
      return false;
    }
    if (!_current(generation) || _pending != pending) return false;
    final key = drafts.key;
    drafts._pending.remove(key);
    _forgetTicket();
    _serverPending = false;
    if (accepted && !pending.stop) {
      input.clear();
      drafts.text.remove(key);
      if (!pending.interrupt) {
        drafts.models.remove(key);
        if (fresh) drafts.project = null;
      }
    }
    _retries = 0;
    return true;
  }

  // A user can check an older desktop directly if it cannot supply a
  // receipt. This action only unlocks the composer; it never replays a write.
  Future<void> confirmOnComputer(
    String ticket, {
    required bool received,
  }) async {
    if (_closed || _expired || !canConfirmReceipt || pendingTicket != ticket) {
      return;
    }
    _poll?.cancel();
    reading = true;
    _notify();
    final generation = _view;
    final released = await _releaseWrite(accepted: received);
    if (!_current(generation)) return;
    reading = false;
    if (released) {
      notice = received ? '已确认电脑收到操作。' : '已解除发送限制，未重新发送。';
      await refresh();
    } else {
      _notify();
      _schedule();
    }
  }

  Future<void> _accept(
    RemoteReceipt pending,
    GroupJson result, {
    required bool recovered,
  }) async {
    if (pending.interrupt) {
      if (!await _releaseWrite(accepted: true)) return;
      notice = pending.stop ? '已请求停止。' : '电脑已收到补充要求。';
      return;
    }
    final row = groupMap(result['chat']);
    final thread = row['threadId'];
    if (thread is! String || thread.isEmpty || (!fresh && thread != id)) return;
    final text = input.text.trim();
    if (!await _releaseWrite(accepted: true)) return;
    drafts.thread = thread;
    if (row['title'] case final String name) title = name;
    // Receipt polling may already have read the delivered message.
    if (!recovered) {
      messages = [
        ...messages,
        {'role': 'user', 'text': text},
      ];
    }
    _page = {'status': row['status'], 'before': _page?['before']};
    if (recovered) notice = '已核对回执，电脑已收到消息。';
  }

  bool get _canReactivate =>
      target.isTrusted &&
      target.expiresAt * 1000 > DateTime.now().millisecondsSinceEpoch;

  Future<bool> _checkReceipt(RemoteReceipt pending, int generation) async {
    final GroupJson result;
    try {
      result = await _request({
        'op': 'receipt',
        'ticket': pending.ticket,
      }, generation);
    } catch (e) {
      if (!_current(generation)) return false;
      if (connectError(e).startsWith('授权已失效')) rethrow;
      // Host offline, unknown ticket or unsupported protocol. Keep the lock.
      _serverPending = false;
      notice = null;
      return false;
    }
    if (!_current(generation) || _pending != pending) return false;
    _serverPending = result['status'] == 'pending';
    switch (result['status']) {
      case 'accepted':
        await _accept(pending, result, recovered: true);
      case 'rejected':
        if (!await _releaseWrite(accepted: false)) return false;
        notice = '电脑未接受此次操作，请核对后再试。';
      case 'pending':
        notice = '电脑正在处理，请勿重复发送。';
      default:
        notice = null;
    }
    return true;
  }

  Future<void> submit({bool stop = false}) async {
    final token = _ticket;
    final text = input.text.trim();
    if (!canSend ||
        token == null ||
        (!stop && text.isEmpty) ||
        (stop && !running) ||
        !visible()) {
      return;
    }
    if (!stop && text.runes.length > (running ? 3000 : 4000)) {
      error = running ? '补充要求最多 3000 字。' : '消息最多 4000 字。';
      _notify();
      return;
    }
    final active = running;
    final oldKey = drafts.key;
    final generation = _view;
    _poll?.cancel();
    sending = true;
    error = notice = null;
    _notify();
    try {
      await _tail;
      if (!_current(generation) || !visible()) return;
      if (token != _ticket || active != running) {
        notice = '电脑上的对话已经更新，请核对后再发送。';
        return;
      }
      // Record the ticket *before* crossing the transport. The route may
      // disappear while the computer is already executing the operation.
      final pending = RemoteReceipt(
        kind: 'chat',
        ticket: token,
        thread: oldKey,
        action: stop
            ? 'stop'
            : active
            ? 'steer'
            : 'prompt',
      );
      _saveDraft();
      _forgetTicket();
      try {
        if (!await receipts.begin(target, pending)) {
          if (_current(generation)) _loaded = false;
          return;
        }
      } catch (_) {
        if (_current(generation)) {
          _loaded = false;
          notice = '手机无法保存操作回执，本次操作未发送。';
        }
        return;
      }
      if (!_current(generation) || !visible()) {
        // The transport has not run. Remove only our own reservation.
        await receipts.finish(target, token).catchError((Object _) {});
        return;
      }
      drafts._pending[oldKey] = pending;
      final result = await _request({
        'op': active ? 'interrupt' : 'prompt',
        'ticket': token,
        'threadId': ?id,
        if (!stop) 'text': text,
        if (!active) 'model': ?drafts.models[oldKey]?['key'],
        if (fresh) 'project': ?drafts.project?['key'],
      }, generation);
      if (!_current(generation)) return;
      if (result['ok'] == true) {
        await _accept(pending, result, recovered: false);
      } else if (result['ok'] == false) {
        if (!await _releaseWrite(accepted: false)) return;
        notice = switch (result['reason']) {
          'provider' => '模型已不可用，请重新选择供应商和模型。',
          'project' => '项目已变化，请重新选择项目。',
          'busy' => '这条对话正在运行，请稍后再试。',
          _ => '对话已更新，请核对后再发送。',
        };
      }
    } catch (e) {
      if (_current(generation) &&
          !_canReactivate &&
          connectError(e).startsWith('授权已失效')) {
        _fail(e);
      }
    } finally {
      if (_current(generation)) {
        sending = false;
        await refresh();
      }
    }
  }
}
