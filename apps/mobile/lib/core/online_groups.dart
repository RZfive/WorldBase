import 'dart:async';

import 'package:flutter_riverpod/flutter_riverpod.dart';

import 'connect.dart';
import 'harness_client.dart';

export 'group_json.dart';

/// Read-only projections of the desktop OnlineGroups view. The embedded
/// harness owns membership, certificates, receipts, history and reconciliation.
class OnlineGroup {
  OnlineGroup(GroupJson data)
    : id = data['id'] as String,
      name = data['name'] as String? ?? '群聊',
      members = groupRows(data['members']),
      messages = groupRows(data['messages']),
      delegations = groupRows(data['delegations']),
      description = data['description'] as String? ?? '',
      updatedAt = data['updatedAt'] as String? ?? '',
      owner = data['ownerName'] as String? ?? '',
      hosted = data['hosted'] == true,
      canInvite =
          data['hosted'] != true &&
          ['owner', 'admin'].contains(data['accessRole']);

  final String id, name, description, updatedAt, owner;
  final bool hosted, canInvite;
  final List<GroupJson> members, messages, delegations;

  static String displayName(GroupJson m) {
    final agent = m['kind'] == 'agent';
    return [
          if (agent) m['agentName'],
          if (agent) m['role'],
          m['peerName'],
        ].whereType<String>().where((s) => s.trim().isNotEmpty).firstOrNull ??
        (agent ? '助手' : '成员');
  }
}

class OnlineGroupIndex {
  OnlineGroupIndex.fromJson(GroupJson data)
    : identity = groupMap(data['identity']),
      relay = groupMap(data['relay']),
      peers = groupRows(groupMap(data['discovery'])['peers']),
      reactionEmoji = (data['reactionEmoji'] as List? ?? const [])
          .whereType<String>()
          .toList(growable: false),
      groups = groupRows(data['groups'])
          .map(OnlineGroup.new)
          .toList(growable: false),
      inbox = groupRows(data['inbox'])
          .where((i) => i['status'] == 'pending')
          .toList(growable: false),
      mentions = (data['mentionGroupIds'] as List? ?? const [])
          .whereType<String>()
          .toSet();

  final GroupJson identity, relay;
  final List<GroupJson> peers, inbox;
  final List<OnlineGroup> groups;
  final List<String> reactionEmoji;
  final Set<String> mentions;
  String get selfId => identity['instanceId'] as String? ?? '';
  String get nickname => identity['displayName'] as String? ?? '';
  bool get connected => relay['connected'] == true;
  bool get configured => relay['configured'] == true;
  OnlineGroup? room(String id) =>
      groups.where((group) => group.id == id).firstOrNull;
}

/// The event stream is an invalidation signal. Read the authoritative state
/// again after a burst, without replaying a send or merging divergent copies.
class OnlineGroupsController extends AsyncNotifier<OnlineGroupIndex> {
  OnlineGroupsController({this.spaceId});
  final String? spaceId;
  ConnectClient? _connect;
  Timer? _debounce;
  int _revision = 0;
  StreamSubscription<dynamic>? _events;
  bool _reading = false;
  bool _dirty = false;

  @override
  Future<OnlineGroupIndex> build() async {
    final client = HarnessClient.instance;
    if (spaceId != null) _connect = ref.read(connectClientProvider);
    final Stream<dynamic> changes = spaceId == null
        ? client.events.where(
            (f) =>
                f.kind == 'host_event' &&
                f.data['event'] == 'onlineGroups.changed',
          )
        : _connect!.events.where((payload) => payload['spaceId'] == spaceId);
    _events = changes.listen((_) {
      _debounce ??= Timer(const Duration(milliseconds: 120), () {
        _debounce = null;
        if (ref.mounted) unawaited(refresh());
      });
    });
    final connections = client.stateStream.listen((status) {
      if (status == HarnessState.connected && ref.mounted) unawaited(refresh());
    });
    ref.onDispose(() {
      _revision++;
      _debounce?.cancel();
      _events?.cancel();
      connections.cancel();
    });
    return _read();
  }

  Future<dynamic> call(String action, [List<dynamic> args = const []]) =>
      spaceId == null
      ? HarnessClient.instance.onlineGroups(action, args)
      : _connect!.group(spaceId!, action, args);

  Future<OnlineGroupIndex> _read() async =>
      OnlineGroupIndex.fromJson(groupMap(await call('state')));

  Future<void> refresh() async {
    if (_reading) {
      _dirty = true;
      return;
    }
    final revision = _revision;
    _reading = true;
    try {
      do {
        _dirty = false;
        final snapshot = await AsyncValue.guard(_read);
        if (!ref.mounted || revision != _revision) return;
        if (spaceId != null || snapshot.hasValue || !state.hasValue) {
          state = snapshot;
        }
      } while (_dirty);
    } finally {
      _reading = false;
    }
  }

  Future<dynamic> change(String action, [List<dynamic> args = const []]) async {
    final result = await call(action, args);
    if (ref.mounted) await refresh();
    return result;
  }
}

final onlineGroupsProvider =
    AsyncNotifierProvider<OnlineGroupsController, OnlineGroupIndex>(
      OnlineGroupsController.new,
    );
