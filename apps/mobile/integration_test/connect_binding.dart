import 'dart:io';

import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:integration_test/integration_test.dart';

void prepareConnectDevice() {
  final binding = IntegrationTestWidgetsFlutterBinding.ensureInitialized();
  binding.framePolicy = LiveTestWidgetsFlutterBindingFramePolicy.fullyLive;
  // Initialize the iOS accessibility pipeline before the test takes its
  // baseline. Its platform handle lives through the lifetime of the engine.
  setUpAll(() async {
    runApp(const SizedBox.shrink());
    await binding.endOfFrame.timeout(const Duration(seconds: 10));
    if (Platform.isIOS) {
      for (
        var i = 0;
        i < 25 && !binding.platformDispatcher.semanticsEnabled;
        i++
      ) {
        await Future<void>.delayed(const Duration(milliseconds: 100));
      }
    }
  });
}
