// Run only with scripts/connect-phone-fixture.mjs on an isolated simulator.
import 'package:flutter/foundation.dart' show debugPrintSynchronously;
import 'package:flutter/material.dart' show MaterialApp;
import 'package:flutter/widgets.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:worldbase_mobile/core/connect.dart';
import 'package:worldbase_mobile/core/ios_ui.dart';
import 'package:worldbase_mobile/features/connect/dashboard.dart';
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
        exerciseWorkspace: (client, mac, pc) =>
            _workspace(tester, client, mac, pc),
      );
    },
    timeout: const Timeout(Duration(minutes: 5)),
  );
}

Future<void> _workspace(
  WidgetTester tester,
  ConnectClient client,
  ConnectTarget mac,
  ConnectTarget pc,
) async {
  Future<void> until(Finder target) async {
    for (var attempt = 0; attempt < 160; attempt++) {
      await tester.pump(const Duration(milliseconds: 100));
      if (target.evaluate().isNotEmpty) return;
    }
    fail('Did not find $target');
  }

  Future<void> tap(Finder target) async {
    await until(target);
    await tester.ensureVisible(target);
    await tester.pump(const Duration(milliseconds: 350));
    await tester.tap(target);
    await tester.pump(const Duration(milliseconds: 480));
  }

  Future<void> view(String name) async {
    if (const bool.fromEnvironment('CONNECT_TEST_VIEWS')) {
      await tester.pump(const Duration(milliseconds: 350));
      debugPrintSynchronously('WorldBase test view $name');
      await Future<void>.delayed(const Duration(seconds: 4));
    }
  }

  Finder key(String name) => find.byKey(ValueKey('computer-$name'));
  Finder host(ConnectTarget desktop) =>
      find.text('${desktop.name} · ${suffix(desktop.id)}');
  await tester.pumpWidget(
    ProviderScope(
      overrides: [connectClientProvider.overrideWithValue(client)],
      child: MaterialApp(
        debugShowCheckedModeBanner: false,
        theme: buildIosTheme(),
        home: const ConnectDashboard(),
      ),
    ),
  );
  try {
    await tap(host(mac));
    await until(find.text('手机发起的对话'));
    await view('directory');
    await tap(find.text('手机发起的对话'));
    await until(find.textContaining('保留在同一段对话里', findRichText: true));
    await view('history');
    await tap(key('switch'));
    await until(host(pc));
    await view('computers');
    await tap(host(pc));
    await until(find.text('48 条'));
    expect(find.text('手机发起的对话'), findsNothing);
    await tap(key('new'));
    await tap(key('project'));
    await until(find.text('验收清单'));
    await view('projects');
    await tap(find.text('验收清单'));
    await tap(key('model'));
    await until(find.text('fixture-fast'));
    await view('models');
    await tap(find.text('fixture-fast'));
    const text = '帮我检查跨设备的对话记录';
    await tester.enterText(key('input'), text);
    await tester.pump(const Duration(milliseconds: 160));
    await view('composer');
    await tap(key('send'));
    await until(find.text('已完成'));
    await until(find.textContaining('验证结果', findRichText: true));
    await view('result');
  } finally {
    await tester.pumpWidget(const SizedBox.shrink());
    await tester.pump(const Duration(milliseconds: 350));
  }
}
