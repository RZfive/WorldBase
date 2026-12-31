import 'dart:convert';
import 'dart:io';

import 'package:crypto/crypto.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:path_provider/path_provider.dart';

import 'connect.dart';

final remoteReceiptsProvider = Provider((ref) => RemoteReceipts());

/// The only information needed to query a host after a process restart.
/// Do not include the prompt, draft, model, command arguments or target path.
class RemoteReceipt {
  const RemoteReceipt({
    required this.kind,
    required this.ticket,
    this.thread = '',
    this.action = '',
  });

  final String kind, ticket, thread, action;

  bool get _valid =>
      ticket.isNotEmpty &&
      ticket.length <= 128 &&
      thread.length <= 128 &&
      switch (kind) {
        'chat' =>
          action == 'prompt' ||
              (thread.isNotEmpty && (action == 'steer' || action == 'stop')),
        'task' => thread.isEmpty && action.isEmpty,
        _ => false,
      };
}

typedef _Record = ({String grant, int expiresAt, RemoteReceipt receipt});

String _scope(ConnectTarget target) => sha256
    .convert(
      utf8.encode(
        jsonEncode([
          target.account.spaceId,
          target.account.id,
          target.account.deviceId,
          target.account.safetyCode,
          target.owner,
          target.id,
          target.safetyCode,
          target.version,
          target.trustVersion,
          target.project,
          target.control,
          target.shareTeam,
          target.shareRooms,
          target.expiresAt,
        ]),
      ),
    )
    .toString();

class _Queue {
  Future<void>? _tail;

  Future<T> run<T>(Future<T> Function() action) {
    final result = (_tail ?? Future<void>.value()).then((_) => action());
    _tail = result.then<void>((_) {}, onError: (Object _) {});
    return result;
  }
}

/// Serialize read/modify/rename in this isolate. A file lock also covers a
/// second process. Never treat an unreadable ledger as an empty ledger.
class RemoteReceipts {
  RemoteReceipts() : _file = null, _memory = null;
  RemoteReceipts.file(File file) : _file = file, _memory = null;
  RemoteReceipts.memory() : _file = null, _memory = [];

  final File? _file;
  final List<_Record>? _memory;
  static final _diskQueue = _Queue();
  final _memoryQueue = _Queue();

  Future<List<RemoteReceipt>> read(ConnectTarget target, String kind) {
    final scope = _scope(target);
    return _transaction(
      (rows) => [
        for (final row in rows)
          if (row.grant == scope && row.receipt.kind == kind) row.receipt,
      ],
    );
  }

  /// Claims an empty slot before dispatch. A collision requires the caller
  /// to query the existing ticket, even if a new catalog supplied a new one.
  Future<bool> begin(ConnectTarget target, RemoteReceipt receipt) {
    final scope = _scope(target);
    return _transaction((rows) {
      if (!target.control || target.expiresAt <= _now) {
        throw StateError('授权已失效。');
      }
      if (!receipt._valid) throw const FormatException('Invalid receipt');
      for (final row in rows) {
        if (row.grant != scope) continue;
        final other = row.receipt;
        if (other.ticket == receipt.ticket ||
            (other.kind == receipt.kind && other.thread == receipt.thread)) {
          return false;
        }
      }
      if (rows.length >= 512) throw StateError('请先核实尚未确认的操作。');
      rows.add((grant: scope, expiresAt: target.expiresAt, receipt: receipt));
      return true;
    });
  }

  Future<void> finish(ConnectTarget target, String ticket) {
    final scope = _scope(target);
    return _transaction(
      (rows) => rows.removeWhere(
        (r) => r.grant == scope && r.receipt.ticket == ticket,
      ),
    );
  }

  Future<void> revoke(ConnectTarget target) {
    final scope = _scope(target);
    return _transaction((rows) => rows.removeWhere((r) => r.grant == scope));
  }

  static int get _now => DateTime.now().millisecondsSinceEpoch ~/ 1000;

  Future<T> _transaction<T>(T Function(List<_Record>) apply) {
    final memory = _memory;
    if (memory != null) {
      return _memoryQueue.run(() async {
        memory.removeWhere((r) => r.expiresAt <= _now);
        return apply(memory);
      });
    }
    return _diskQueue.run(() async {
      // This device-only Connect directory is already excluded from iOS
      // and Android backup. Restoring a phone must not transfer its tickets.
      final file =
          _file ??
          File(
            '${(await getApplicationSupportDirectory()).path}/online-groups/connect/remote-receipts.json',
          );
      await file.parent.create(recursive: true);
      final lock = await File('${file.path}.lock').open(mode: FileMode.append);
      try {
        await lock.lock(FileLock.blockingExclusive);
        final rows = await _read(file);
        final now = _now;
        final changed = rows.any((r) => r.expiresAt <= now);
        if (changed) rows.removeWhere((r) => r.expiresAt <= now);
        final count = rows.length;
        final result = apply(rows);
        if (changed || count != rows.length) {
          final tmp = File('${file.path}.tmp');
          final entries = [
            for (final row in rows)
              {
                'grant': row.grant,
                'expiresAt': row.expiresAt,
                'kind': row.receipt.kind,
                'ticket': row.receipt.ticket,
                'thread': row.receipt.thread,
                'action': row.receipt.action,
              },
          ];
          final body = jsonEncode(entries);
          await tmp.writeAsString(
            jsonEncode({
              'v': 1,
              'rows': entries,
              'checksum': sha256.convert(utf8.encode(body)).toString(),
            }),
            flush: true,
          );
          await tmp.rename(file.path);
        }
        return result;
      } finally {
        await lock.close();
      }
    });
  }

  Future<List<_Record>> _read(File file) async {
    String raw;
    try {
      raw = await file.readAsString();
    } on PathNotFoundException {
      return [];
    }
    final value = jsonDecode(raw) as Map<String, dynamic>;
    if (value['v'] != 1) throw const FormatException('Unknown receipt version');
    final checksum = sha256.convert(utf8.encode(jsonEncode(value['rows'])));
    if (value['checksum'] != checksum.toString()) {
      throw const FormatException('Damaged receipt file');
    }
    final records = <_Record>[];
    final slots = <(String, String, String)>{};
    final tickets = <(String, String)>{};
    for (final row in value['rows'] as List) {
      final grant = row['grant'] as String;
      final receipt = RemoteReceipt(
        kind: row['kind'] as String,
        ticket: row['ticket'] as String,
        thread: row['thread'] as String,
        action: row['action'] as String,
      );
      if (!receipt._valid ||
          !RegExp('^[a-f0-9]{64}\$').hasMatch(grant) ||
          !slots.add((grant, receipt.kind, receipt.thread)) ||
          !tickets.add((grant, receipt.ticket))) {
        throw const FormatException('Invalid receipt record');
      }
      records.add((
        grant: grant,
        expiresAt: row['expiresAt'] as int,
        receipt: receipt,
      ));
    }
    return records;
  }
}
