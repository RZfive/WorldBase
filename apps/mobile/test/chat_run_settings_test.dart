import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:worldbase_mobile/core/providers.dart';

void main() {
  test('chat run settings match Electron defaults and bounds', () {
    final container = ProviderContainer();
    addTearDown(container.dispose);

    expect(container.read(chatSwitchesProvider).enableThinking, isFalse);
    expect(container.read(chatSwitchesProvider).reasoningStrength, 'max');
    expect(container.read(chatSwitchesProvider).temperature, isNull);
    expect(container.read(chatSwitchesProvider).reviewApprovals, isFalse);

    final notifier = container.read(chatSwitchesProvider.notifier);
    notifier.setReviewApprovals(true);
    notifier.setEnableThinking(true);
    notifier.setReasoningStrength('low');
    notifier.setTemperature(3);

    expect(container.read(chatSwitchesProvider).enableThinking, isTrue);
    expect(container.read(chatSwitchesProvider).reasoningStrength, 'low');
    expect(container.read(chatSwitchesProvider).temperature, 2);

    notifier.setReasoningStrength('unsupported');
    notifier.setTemperature(-1);
    notifier.setBudgetLimit(1);

    expect(container.read(chatSwitchesProvider).reasoningStrength, 'low');
    expect(container.read(chatSwitchesProvider).temperature, 0);
    expect(container.read(chatSwitchesProvider).reviewApprovals, isTrue);
    expect(container.read(chatSwitchesProvider).planMode, isFalse);
  });
}
