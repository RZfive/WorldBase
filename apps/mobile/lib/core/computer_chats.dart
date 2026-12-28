import 'dart:async';

import 'package:flutter/widgets.dart';

import 'connect.dart';

/// Drafts never enter the phone's local conversation store. Each instance
/// belongs to one exact account, device, certificate and desktop grant.
class ComputerDrafts {
  final text = <String, String>{};
  final models = <String, GroupJson>{};
  GroupJson? project, filter;
  String? thread;
  bool detail = false;
  String get key => thread ?? '';
  void clear() {
    text.clear();
    models.clear();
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
    required this.control,
    required this.visible,
    required this.onExpire,
  }) {
    if (!control && drafts.thread == null) drafts.detail = false;
    _restoreDraft();
  }

  final ConnectClient client;
  final ConnectTarget target;
  final ComputerDrafts drafts;
  final bool control;
  final bool Function() visible;
  final VoidCallback onExpire;
  final input = TextEditingController();
  final search = TextEditingController();
  Timer? _poll, _debounce;
  int _view = 0, _idleChecks = 0;
  bool _closed = false;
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
  bool get canSend =>
      control && detail && _ticket != null && !sending && !choosing;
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

  bool _current(int generation) => !_closed && generation == _view;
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
      return client.task(target, {'op': 'phoneChat', 'query': query});
    });
    _tail = operation.then<void>((_) {}, onError: (Object _) {});
    return operation;
  }

  void _fail(Object failure) {
    final message = connectError(failure);
    if (message.startsWith('授权已失效')) {
      _view++;
      _poll?.cancel();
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
    if (_closed ||
        sending ||
        choosing ||
        reading ||
        fresh ||
        error != null ||
        !visible()) {
      return;
    }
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
    _saveDraft();
    _view++;
    _poll?.cancel();
    _debounce?.cancel();
    _page = null;
    messages = const [];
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
    if (row != null || _create == null) unawaited(refresh());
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

  Future<void> refresh({bool more = false, bool quiet = false}) async {
    if (_closed || sending || choosing || (more && reading)) return;
    _poll?.cancel();
    _debounce?.cancel();
    final generation = ++_view;
    if (!quiet) _idleChecks = 0;
    reading = true;
    error = null;
    if (!quiet) _notify();
    try {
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
      if (_current(generation)) _fail(e);
    } finally {
      if (_current(generation)) {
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
      final result = await _request({
        'op': active ? 'interrupt' : 'prompt',
        'ticket': token,
        'threadId': ?id,
        if (!stop) 'text': text,
        if (!active) 'model': ?drafts.models[oldKey]?['key'],
        if (fresh) 'project': ?drafts.project?['key'],
      }, generation);
      if (!_current(generation)) return;
      if (result['ok'] != true) {
        notice = switch (result['reason']) {
          'provider' => '模型已不可用，请重新选择供应商和模型。',
          'project' => '项目已变化，请重新选择项目。',
          'busy' => '这条对话正在运行，请稍后再试。',
          _ => '对话已更新，请核对后再发送。',
        };
      } else {
        if (!stop) {
          input.clear();
          drafts.text.remove(oldKey);
        }
        if (!active) {
          final row = groupMap(result['chat']);
          drafts.models.remove(oldKey);
          if (fresh) drafts.project = null;
          drafts.thread = row['threadId'] as String;
          title = row['title'] as String?;
          messages = [
            ...messages,
            {'role': 'user', 'text': text},
          ];
          _page = {'status': row['status'], 'before': _page?['before']};
          _create = null;
        } else {
          notice = stop ? '已请求停止。' : '电脑已收到补充要求。';
        }
      }
    } catch (e) {
      if (_current(generation)) {
        _fail(e);
        if (_current(generation)) {
          notice = error;
          error = null;
        }
      }
    } finally {
      if (_current(generation)) {
        sending = false;
        await refresh();
      }
    }
  }
}
