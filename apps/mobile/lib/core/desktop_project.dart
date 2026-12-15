import 'dart:async';

import 'harness_client.dart';

class DesktopStatus {
  DesktopStatus.fromJson(Map<String, dynamic> row)
    : id = row['id'] as String,
      name = row['name'] as String,
      status = row['status'] as String,
      running = row['running'] as bool;
  final String id, name, status;
  final bool running;

  String get description => switch (status) {
    'running' => '运行中',
    'starting' => '启动中',
    'stopping' => '正在停止',
    'not_started' => '尚未启动',
    'stopped' || 'not_running' || 'exited' => '已停止',
    'failed' || 'error' => '运行失败',
    _ => '状态待核实',
  };
}

class DesktopFailure implements Exception {
  const DesktopFailure(this.message, {this.disconnected = false});
  final String message;
  final bool disconnected;
  @override
  String toString() => message;
}

/// UI handle for a single authenticated Rust LAN API client. Credentials
/// only cross the private loopback transport once, when opening the handle.
class DesktopProject {
  String? _session;
  String _host = '';
  String _id = '';
  bool _closed = false;
  String get host => _host;
  String get id => _id;

  Future<Map<String, dynamic>> _call(
    String action, [
    Map<String, dynamic> args = const {},
  ]) async {
    try {
      final result =
          await HarnessClient.instance.call('mobile.desktop', {
                'action': action,
                'session': ?_session,
                ...args,
              })
              as Map<String, dynamic>;
      final failure = result['failure'];
      if (failure is Map) {
        throw DesktopFailure(
          failure['message'],
          disconnected: failure['disconnected'] == true,
        );
      }
      return result;
    } on DesktopFailure {
      rethrow;
    } catch (_) {
      final write = const {'start', 'stop', 'send'}.contains(action);
      throw DesktopFailure(
        write ? '未收到回执，请先在电脑核对执行结果。' : '电脑连接已中断，请重新连接。',
        disconnected: true,
      );
    }
  }

  Future<void> open(String link, String credential) async {
    final info = await _call('open', {'link': link, 'credential': credential});
    _session = info['session'] as String;
    _host = info['host'] as String;
    _id = info['projectId'] as String;
    if (_closed) {
      close();
      throw const DesktopFailure('连接已取消。', disconnected: true);
    }
  }

  void close() {
    _closed = true;
    if (_session != null) {
      unawaited(_call('close').then<void>((_) {}, onError: (_) {}));
      _session = null;
    }
  }

  Future<DesktopStatus> sync() async =>
      DesktopStatus.fromJson(await _call('sync'));
  Future<List<DesktopStatus>> projects() async {
    final response = await _call('projects');
    return (response['projects'] as List)
        .cast<Map<String, dynamic>>()
        .map(DesktopStatus.fromJson)
        .toList();
  }

  Future<void> setRunning(bool running, {String? projectId}) async {
    await _call(running ? 'start' : 'stop', {'projectId': ?projectId});
  }

  Future<String> logs(String projectId) async =>
      (await _call('logs', {'projectId': projectId}))['content'] as String;
  Future<String> send(List<({bool user, String text})> messages) async =>
      (await _call('send', {
            'messages': [
              for (final message in messages)
                {
                  'role': message.user ? 'user' : 'assistant',
                  'content': message.text,
                },
            ],
          }))['content']
          as String;
  Future<List<String>> documents() async =>
      ((await _call('documents'))['paths'] as List).cast<String>();
  Future<String> read(String path) async =>
      (await _call('read', {'path': path}))['content'] as String;
}
