import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:shared_preferences/shared_preferences.dart';

const themeNames = {
  ThemeMode.system: '跟随系统',
  ThemeMode.light: '浅色',
  ThemeMode.dark: '深色',
};

/// Only the two explicitly supported display fields can cross devices.
typedef DisplayPreferences = ({ThemeMode theme, int chatFontSize});
const defaultDisplayPreferences = (theme: ThemeMode.system, chatFontSize: 16);

DisplayPreferences parseDisplayPreferences(Object? data) {
  if (data case {'theme': final String name, 'chatFontSize': final int size}) {
    final theme = themeNames.keys
        .where((mode) => mode.name == name)
        .firstOrNull;
    if (theme != null && size >= 12 && size <= 24) {
      return (theme: theme, chatFontSize: size);
    }
  }
  throw const FormatException('无法识别界面设置');
}

extension DisplayPreferenceValues on DisplayPreferences {
  Map<String, Object> toJson() => {
    'theme': theme.name,
    'chatFontSize': chatFontSize,
  };
  String get summary => '${themeNames[theme]} · 字号 $chatFontSize';
}

final displayPreferencesProvider =
    AsyncNotifierProvider<DisplayPreferencesNotifier, DisplayPreferences>(
      DisplayPreferencesNotifier.new,
    );

/// Local appearance is device-wide. No account, cloud revision or credentials
/// are kept in these preferences, even after a manual import.
class DisplayPreferencesNotifier extends AsyncNotifier<DisplayPreferences> {
  static const _key = 'worldbase.display.v1';

  @override
  Future<DisplayPreferences> build() async {
    final prefs = await SharedPreferences.getInstance();
    final raw = prefs.get(_key);
    if (raw is String) {
      try {
        return parseDisplayPreferences(jsonDecode(raw));
      } on FormatException {
        // Ignore an unsupported local version until the next explicit save.
      }
    }
    return defaultDisplayPreferences;
  }

  Future<void> save(DisplayPreferences value) async {
    final prefs = await SharedPreferences.getInstance();
    if (!await prefs.setString(_key, jsonEncode(value.toJson()))) {
      throw StateError('本机设置写入失败，请重试。');
    }
    if (ref.mounted) state = AsyncData(value);
  }
}

/// Message bodies opt in. Toolbars, forms and document viewers keep their own
/// text styles, and the platform's (possibly nonlinear) TextScaler is intact.
class ChatFontSize extends InheritedWidget {
  const ChatFontSize({required this.size, required super.child, super.key});
  final int size;

  static double of(BuildContext context) =>
      (context.dependOnInheritedWidgetOfExactType<ChatFontSize>()?.size ??
              defaultDisplayPreferences.chatFontSize)
          .toDouble();

  @override
  bool updateShouldNotify(ChatFontSize oldWidget) => size != oldWidget.size;
}
