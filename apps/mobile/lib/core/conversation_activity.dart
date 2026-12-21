import 'dart:async';

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'harness_client.dart';

enum ConversationActivity {
  approval,
  question,
  reviewing,
  generating,
  unread,
  failed,
  stopped;

  static ConversationActivity terminal(EventFrame frame) {
    final reason = frame.data['stopReason'] ?? frame.data['stop_reason'];
    return switch (reason) {
      'aborted' ||
      'cancelled' ||
      'max_duration' ||
      'budget_exceeded' ||
      'reasoning_deadline_exceeded' ||
      'length' ||
      'max_tokens' => stopped,
      'group_error' || 'content_filter' => failed,
      _ when frame.kind == 'error' =>
        frame.data['message'] == 'aborted' ? stopped : failed,
      _ => unread,
    };
  }
}

/// Live turns only. Historical tool calls cannot tell us if a decision is
/// still actionable. Keep this separate from the token-by-token message list.
class ConversationActivities
    extends Notifier<Map<String, ConversationActivity>> {
  static const _unreadKey = 'chat.unreadReplies';
  final _pending = <(String, String), (String, ConversationActivity)>{};
  SharedPreferences? _prefs;
  Set<String>? _changedDuringRestore = {};

  @override
  Map<String, ConversationActivity> build() {
    unawaited(_restore());
    return const {};
  }

  // Never restore live requests after a restart. A conversation may already
  // have been opened, deleted or restarted while preferences were loading.
  Future<void> _restore() async {
    try {
      final prefs = await SharedPreferences.getInstance();
      if (!ref.mounted) return;
      _prefs = prefs;
      final ids = prefs.getStringList(_unreadKey) ?? const [];
      final changed = _changedDuringRestore!;
      if (ids.isNotEmpty) {
        state = {
          for (final id in ids)
            if (!changed.contains(id)) id: ConversationActivity.unread,
          ...state,
        };
      }
      if (changed.isNotEmpty) unawaited(_saveUnread());
    } catch (_) {
      // Missing preferences should not affect in-memory activity.
    } finally {
      _changedDuringRestore = null;
    }
  }

  Future<void> _saveUnread() async {
    try {
      await _prefs?.setStringList(_unreadKey, [
        for (final entry in state.entries)
          if (entry.value == ConversationActivity.unread) entry.key,
      ]);
    } catch (_) {
      // Keep the in-memory result even if local storage is unavailable.
    }
  }

  void _show(String id, ConversationActivity? activity) {
    _changedDuringRestore?.add(id);
    if (id.isEmpty || state[id] == activity) return;
    final wasUnread = state[id] == ConversationActivity.unread;
    state = activity == null
        ? ({...state}..remove(id))
        : {...state, id: activity};
    if (wasUnread || activity == ConversationActivity.unread) {
      unawaited(_saveUnread());
    }
  }

  void setTurn(String id, ConversationActivity? activity) {
    _pending.removeWhere((_, entry) => entry.$1 == id);
    _show(id, activity);
  }

  void markRead(String id) {
    _changedDuringRestore?.add(id);
    if (state[id] == ConversationActivity.unread) _show(id, null);
  }

  void handleRequest(String conversationId, EventFrame frame) {
    final requestId = frame.data['requestId'];
    if (requestId is! String || requestId.isEmpty || conversationId.isEmpty) {
      return;
    }
    if (frame.kind == 'permission_resolved') {
      resolve(frame.streamId, requestId);
      return;
    }
    final activity = switch (frame.kind) {
      'host_request' when frame.data['requestKind'] == 'ask_user' =>
        ConversationActivity.question,
      'permission_request' =>
        frame.data['managed'] == true &&
                frame.data['reviewStatus'] == 'reviewing'
            ? ConversationActivity.reviewing
            : ConversationActivity.approval,
      _ => null,
    };
    if (activity == null) return;
    // A manual handoff replaces the model review with the same request ID.
    _pending[(frame.streamId, requestId)] = (conversationId, activity);
    _showPending(conversationId);
  }

  void resolve(String streamId, String requestId) {
    final removed = _pending.remove((streamId, requestId));
    if (removed != null) _showPending(removed.$1);
  }

  void _showPending(String id) {
    var activity = ConversationActivity.generating;
    // Enum order is the priority of active states. Manual prompts come
    // before automatic reviews, which can complete without user input.
    for (final (owner, pending) in _pending.values) {
      if (owner == id && pending.index < activity.index) activity = pending;
    }
    _show(id, activity);
  }
}

final conversationActivitiesProvider =
    NotifierProvider<ConversationActivities, Map<String, ConversationActivity>>(
      ConversationActivities.new,
    );
