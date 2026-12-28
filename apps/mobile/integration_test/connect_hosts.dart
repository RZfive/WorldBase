// Run only with scripts/connect-phone-fixture.mjs on an isolated simulator.
import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';

import '../test/support/connect_hosts.dart';
import 'connect_binding.dart';

void main() {
  prepareConnectDevice();
  testWidgets(
    'phone controls three desktops and a fourth shared project across accounts',
    (tester) async {
      await tester.pumpWidget(const SizedBox.shrink());
      await checkConnectHosts(
        origin: 'http://127.0.0.1:18791',
        deviceProof: const String.fromEnvironment('CONNECT_DEVICE_TEST'),
      );
    },
    timeout: const Timeout(Duration(minutes: 3)),
  );
}
