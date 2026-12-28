import 'package:flutter_riverpod/flutter_riverpod.dart';

import 'group_json.dart';
import 'harness_client.dart';

export 'group_json.dart';

typedef ConnectTransport = Future<dynamic> Function(GroupJson request);
final connectClientProvider = Provider<ConnectClient>((ref) {
  final harness = HarnessClient.instance;
  return ConnectClient(
    (request) => harness.onlineGroups('connect', [request]),
    harness.events
        .where(
          (frame) =>
              frame.kind == 'host_event' &&
              frame.data['event'] == 'connect.changed',
        )
        .map((frame) => groupMap(frame.data['payload'])),
  );
});

String connectError(Object e) {
  final reason = e.toString().replaceFirst(
    RegExp(r'^(Exception|Bad state): '),
    '',
  );
  if (reason.length <= 180 &&
      !reason.contains('中继') &&
      RegExp(r'^[\u4e00-\u9fff]').hasMatch(reason)) {
    return reason;
  }
  return '暂时无法连接 WorldBase，请检查网络后重试。';
}

String suffix(String id) => id.length > 6 ? id.substring(id.length - 6) : id;
String displayTime(int seconds, {bool date = false}) {
  final when = DateTime.fromMillisecondsSinceEpoch(seconds * 1000);
  String pad(int n) => n.toString().padLeft(2, '0');
  final day = date ? '${when.year}/${pad(when.month)}/${pad(when.day)} ' : '';
  return '$day${pad(when.hour)}:${pad(when.minute)}';
}

bool unexpired(GroupJson object) =>
    object['expiresAt'] is int &&
    (object['expiresAt'] as int) >
        DateTime.now().millisecondsSinceEpoch ~/ 1000;
const connectDesktopSettings = '左下角用户头像 → 用户设置';

/// Use the current offset first, then the system region to distinguish
/// places that share a time zone. Only the resulting routing hint is sent.
String connectRegionFor(String? countryCode, Duration offset) {
  final country = countryCode?.toUpperCase();
  final hours = offset.inMinutes / 60;
  if (hours <= -2) {
    if (const {
      'AR',
      'BO',
      'BR',
      'CL',
      'CO',
      'EC',
      'GF',
      'GY',
      'PE',
      'PY',
      'SR',
      'UY',
      'VE',
    }.contains(country)) {
      return 'sam';
    }
    return hours <= -6 ? 'wnam' : 'enam';
  }
  if (hours >= 4.5) {
    if (hours >= 11 || (hours >= 8 && (country == 'AU' || country == 'NZ'))) {
      return 'oc';
    }
    return 'apac';
  }
  if (const {
    'AE',
    'BH',
    'IL',
    'IQ',
    'IR',
    'JO',
    'KW',
    'LB',
    'OM',
    'PS',
    'QA',
    'SA',
    'SY',
    'YE',
  }.contains(country)) {
    return 'me';
  }
  if (const {
    'AO',
    'BW',
    'CI',
    'CM',
    'DZ',
    'EG',
    'ET',
    'GH',
    'KE',
    'MA',
    'NG',
    'RW',
    'SN',
    'TN',
    'TZ',
    'UG',
    'ZA',
    'ZM',
    'ZW',
  }.contains(country)) {
    return 'afr';
  }
  if (hours == 2 &&
      const {
        'AT',
        'BE',
        'CH',
        'DE',
        'DK',
        'ES',
        'FR',
        'IT',
        'NL',
        'NO',
        'SE',
      }.contains(country)) {
    return 'weur';
  }
  return hours < 2 ? 'weur' : 'eeur';
}

const linkPurposes = {
  'web': '官网登录',
  'device': '绑定新设备',
  'host': '共享主机',
  'group': '邀请入群',
};

class ConnectClient {
  const ConnectClient(this.transport, this.events);
  final ConnectTransport transport;
  final Stream<GroupJson> events;

  Future<GroupJson> call(String op, [GroupJson input = const {}]) async =>
      groupMap(await transport({...input, 'op': op}));
  Future<ConnectIndex> accounts() async => ConnectIndex(await call('accounts'));

  // The native account manager starts lazily on its first request. Restore
  // presence without waiting for the user to open the computer dashboard.
  Future<void> restoreEmbeddedAccounts({
    required String host,
    required int port,
    required int? embeddedPort,
  }) async {
    if (host != '127.0.0.1' || port != embeddedPort || port <= 0) return;
    try {
      await accounts();
    } catch (_) {
      // The dashboard retries and reports failures when opened. Local chat
      // must still start if an account cannot be restored.
    }
  }

  Future<GroupJson> directory(ConnectAccount account) async {
    final result = await call('directory', {'spaceId': account.spaceId});
    if (result['spaceId'] != account.spaceId ||
        groupMap(result['account'])['id'] != account.id ||
        groupMap(result['device'])['id'] != account.deviceId) {
      throw StateError('设备身份已变化，请重新登录。');
    }
    return result;
  }

  Future<dynamic> group(String spaceId, String action, List<dynamic> args) =>
      transport({
        'op': 'groups',
        'spaceId': spaceId,
        'action': action,
        'args': args,
      });

  /// Only a deliberate tap on an online, trusted computer opens a session.
  /// Access flags, project scope and lifetime all come from the desktop.
  Future<ConnectTarget> openTrustedSession(
    ConnectAccount account,
    GroupJson device,
  ) async {
    if (device['online'] != true || !ConnectTarget.trusted(account, device)) {
      throw StateError('电脑离线或尚未信任这部手机。');
    }
    final trust = groupMap(device['trust']);
    final grant = await call(
      'openTrustedSession',
      account.input({
        'peerId': device['id'],
        'safetyCode': device['safetyCode'],
        'trustVersion': trust['version'],
      }),
    );
    final updated = {...device, 'grant': grant};
    if (grant['trustVersion'] != trust['version'] ||
        !ConnectTarget.available(account, updated)) {
      throw StateError('电脑授权已变化，请刷新主机列表。');
    }
    return ConnectTarget(account, updated);
  }

  Future<GroupJson> task(ConnectTarget target, GroupJson request) =>
      call('task', {
        'spaceId': target.account.spaceId,
        'peerId': target.id,
        'safetyCode': target.safetyCode,
        'version': target.version,
        'request': request,
      });

  Future<void> release(ConnectTarget target) async {
    try {
      await call('releaseTask', {
        'spaceId': target.account.spaceId,
        'peerId': target.id,
        'version': target.version,
      });
    } catch (_) {
      // The native manager also tears down the tunnel on logout or shutdown.
    }
  }
}

class ConnectIndex {
  ConnectIndex(GroupJson data)
    : accounts = groupRows(data['accounts'])
          .map(ConnectAccount.new)
          .toList(growable: false),
      origin = Uri.parse(data['origin'] as String? ?? ''),
      pending = groupMap(data['pending']);
  final List<ConnectAccount> accounts;
  final Uri origin;
  final GroupJson pending;
}

class ConnectAccount {
  ConnectAccount(GroupJson data)
    : spaceId = data['spaceId'] as String,
      id = groupMap(data['account'])['id'] as String,
      name = groupMap(data['account'])['name'] as String,
      deviceId = groupMap(data['device'])['id'] as String,
      deviceName = groupMap(data['device'])['name'] as String,
      safetyCode = groupMap(data['device'])['safetyCode'] as String;
  final String spaceId, id, name, deviceId, deviceName, safetyCode;
  String get label => '$name · ${suffix(id)}';
  GroupJson input([GroupJson value = const {}]) => {
    ...value,
    'spaceId': spaceId,
  };
}

/// A task page can never retarget itself after a refresh or account switch.
/// This snapshot contains no bearer, project path or billing credential.
class ConnectTarget {
  static bool trusted(ConnectAccount account, GroupJson device) {
    final trust = groupMap(device['trust']);
    final project = trust['project'];
    return device['kind'] == 'desktop' &&
        device['accountId'] == account.id &&
        device['id'] is String &&
        (device['id'] as String).isNotEmpty &&
        device['name'] is String &&
        device['id'] != account.deviceId &&
        device['safetyCode'] is String &&
        RegExp(r'^[0-9A-F]{4} [0-9A-F]{4} [0-9A-F]{4}$')
            .hasMatch(device['safetyCode']) &&
        trust['host'] == device['id'] &&
        trust['phone'] == account.deviceId &&
        trust['version'] is String &&
        (trust['version'] as String).isNotEmpty &&
        trust['control'] is bool &&
        trust['shareTeam'] is bool &&
        trust['shareRooms'] is bool &&
        (trust['shareTeam'] != true || trust['control'] == true) &&
        (project == null ||
            (project is String &&
                RegExp(r'^[a-f0-9]{64}$').hasMatch(project) &&
                trust['shareTeam'] == false &&
                trust['shareRooms'] == false));
  }

  /// A directory may list a computer while its grant belongs to a different
  /// phone. Only show actions for the exact pair the user will operate.
  static bool available(ConnectAccount account, GroupJson device) {
    final grant = groupMap(device['grant']);
    final trust = groupMap(device['trust']);
    if (grant['trustVersion'] != null || trust.isNotEmpty) {
      if (!trusted(account, device) ||
          grant['trustVersion'] != trust['version'] ||
          grant['control'] != trust['control'] ||
          grant['shareTeam'] != trust['shareTeam'] ||
          grant['shareRooms'] != trust['shareRooms'] ||
          grant['project'] != trust['project'] ||
          grant['expiresAt'] is! int ||
          grant['expiresAt'] >
              DateTime.now().millisecondsSinceEpoch ~/ 1000 + 930) {
        return false;
      }
    }
    return device['kind'] == 'desktop' &&
        device['online'] == true &&
        grant['host'] == device['id'] &&
        grant['phone'] == account.deviceId &&
        grant['version'] is String &&
        (grant['version'] as String).isNotEmpty &&
        unexpired(grant);
  }

  ConnectTarget(this.account, GroupJson device)
    : id = device['id'] as String,
      owner = device['accountId'] as String,
      name = device['name'] as String,
      safetyCode = device['safetyCode'] as String,
      version = groupMap(device['grant'])['version'] as String,
      trustVersion = groupMap(device['grant'])['trustVersion'] as String?,
      control = groupMap(device['grant'])['control'] == true,
      shareTeam = groupMap(device['grant'])['shareTeam'] == true,
      shareRooms = groupMap(device['grant'])['shareRooms'] == true,
      project = groupMap(device['grant'])['project'] as String?,
      expiresAt = groupMap(device['grant'])['expiresAt'] as int {
    if (!available(account, device)) {
      throw StateError('主机未连接或授权已变化，请刷新列表。');
    }
  }
  final ConnectAccount account;
  final String id, owner, name, safetyCode, version;
  final String? project, trustVersion;
  bool get isTrusted => trustVersion != null;
  final bool control, shareTeam, shareRooms;
  final int expiresAt;
  bool matches(GroupJson device) {
    final grant = groupMap(device['grant']);
    return available(account, device) &&
        device['id'] == id &&
        device['accountId'] == owner &&
        device['safetyCode'] == safetyCode &&
        grant['version'] == version &&
        grant['trustVersion'] == trustVersion &&
        grant['project'] == project &&
        (grant['control'] == true) == control &&
        (grant['shareTeam'] == true) == shareTeam &&
        (grant['shareRooms'] == true) == shareRooms &&
        grant['expiresAt'] == expiresAt;
  }

  String get label => '${account.label} → $name · ${suffix(id)}';
  String get modelSource =>
      '由${owner == account.id ? '本账号' : '主机所有者 · ${suffix(owner)}'}的电脑执行，沿用该电脑的模型与费用设置。';
  GroupJson get device => {
    'peerId': id,
    'safetyCode': safetyCode,
    'name': name,
  };
}
