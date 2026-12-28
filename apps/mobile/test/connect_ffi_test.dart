// Opt in with WORLDBASE_CONNECT_ORIGIN=http://127.0.0.1:18791 and run the
// admin repository's scripts/connect-fixture.mjs on that port. No live data.
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';

import 'support/connect_hosts.dart';

void main() {
  final origin = Platform.environment['WORLDBASE_CONNECT_ORIGIN'];
  test(
    'phone FFI and four Electron harnesses use account, project and group scopes',
    () => checkConnectHosts(origin: origin!),
    skip: origin == null
        ? 'Requires the local Connect fixture and debug app-server'
        : false,
    timeout: const Timeout(Duration(minutes: 3)),
  );
}
