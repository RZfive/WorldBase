// This helper runs as the confined child. Only translate the two ephemeral
// SDK/package URIs in a Pub-generated file; never import its contents into
// the host. A command that did not regenerate metadata is a no-op.
import 'dart:convert';
import 'dart:io';

void main(List<String> args) {
  final file = File('.dart_tool/package_config.json');
  if (FileSystemEntity.typeSync(file.path, followLinks: false) !=
          FileSystemEntityType.file ||
      file.lengthSync() > 8 * 1024 * 1024) {
    return;
  }
  final env = Platform.environment;
  final mappings = {
    if (args.single.isNotEmpty) args.single: env['FLUTTER_ROOT'],
    if (env['PUB_CACHE'] != null)
      env['PUB_CACHE']!: env['WORLDBASE_PUB_SOURCE'],
  };
  final replacements = {
    for (final entry in mappings.entries)
      if (entry.value != null && entry.key != entry.value)
        Uri.file(entry.key).toString(): Uri.file(entry.value!).toString(),
  };
  if (replacements.isEmpty) return;
  final body = file.readAsStringSync();
  if (!replacements.keys.any(body.contains)) return;
  final data = jsonDecode(body) as Map<String, dynamic>;
  if (data['configVersion'] != 2 || data['generator'] != 'pub') return;
  var changed = false;
  for (final MapEntry(key: from, value: to) in replacements.entries) {
    for (final key in ['flutterRoot', 'pubCache']) {
      if (data[key] == from) {
        data[key] = to;
        changed = true;
      }
    }
    for (final pkg in data['packages'] as List) {
      final uri = pkg['rootUri'] as String;
      if (uri.startsWith('$from/')) {
        pkg['rootUri'] = uri.replaceFirst(from, to);
        changed = true;
      }
    }
  }
  if (!changed) return;
  final directory = file.parent.createTempSync('.wb-pub-');
  try {
    File('${directory.path}/package_config.json')
      ..writeAsStringSync(
        '${const JsonEncoder.withIndent('  ').convert(data)}\n',
      )
      ..renameSync(file.path);
  } finally {
    directory.deleteSync(recursive: true);
  }
}
