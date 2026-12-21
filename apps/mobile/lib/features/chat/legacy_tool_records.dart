import 'dart:convert';

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:shared_preferences/shared_preferences.dart';

/// Keep existing records readable without installing any starter tools or
/// sending personal entries to a model during an upgrade.
final legacyToolRecordsProvider = FutureProvider.autoDispose<String>((
  ref,
) async {
  final prefs = await SharedPreferences.getInstance();
  final sections = <String>[];
  for (final (key, title) in const [
    ('checklist', '清单'),
    ('ledger', '记账本'),
    ('split', 'AA 分账'),
  ]) {
    final raw = prefs.getString('workbench.tool.$key.v1');
    if (raw == null) continue;
    try {
      final data = jsonDecode(raw) as Map;
      final limit = data['limit'] as String? ?? '';
      final amount = data['amount'] as String? ?? '';
      final lines = <String>[
        if (key == 'ledger' && limit.isNotEmpty) '预算（元） $limit',
        if (key == 'split' && limit.isNotEmpty) '参与人数 $limit',
        if (key == 'split' && amount.isNotEmpty) '总金额（元） $amount',
      ];
      for (final row in data['rows'] as List) {
        final name = row['title'] as String;
        if (key == 'ledger') {
          final cents = row['cents'] as int;
          lines.add(
            '- $name · ¥${cents ~/ 100}.${(cents % 100).toString().padLeft(2, '0')}',
          );
        } else {
          lines.add('- [${row['done'] == true ? 'x' : ' '}] $name');
        }
      }
      if (lines.isNotEmpty) sections.add(['## $title', ...lines].join('\n'));
    } catch (_) {
      // Preserve access to the original data even if one section is damaged.
      sections.add('## $title\n$raw');
    }
  }
  return sections.join('\n\n');
});
