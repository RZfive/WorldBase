import 'dart:async';

import 'package:flutter/cupertino.dart';
import 'package:flutter/material.dart' show ThemeMode;
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../core/connect.dart';
import '../../core/display_preferences.dart';
import '../../core/ios_ui.dart';
import '../../core/workbench.dart';
import 'controls.dart';

class _AccountPreferences {
  _AccountPreferences(GroupJson data)
    : revision = data['revision'] as int,
      updated = data['updatedAt'] as int?,
      display = parseDisplayPreferences(data) {
    if (revision < 0 ||
        (updated != null && (updated! < 0 || updated! > 8640000000000))) {
      throw const FormatException('无效的设置版本');
    }
  }
  final int revision;
  final int? updated;
  final DisplayPreferences display;
}

/// The local editor never loads a directory or chooses a default account.
/// Switching spaces replaces the entire state, including pending reads.
class ConnectPreferencesPage extends ConsumerStatefulWidget {
  const ConnectPreferencesPage.local({super.key}) : account = null;
  ConnectPreferencesPage(ConnectAccount owner)
    : account = owner,
      super(key: ValueKey((owner.spaceId, owner.id, owner.deviceId)));
  final ConnectAccount? account;

  @override
  ConsumerState<ConnectPreferencesPage> createState() => _PreferencesState();
}

class _PreferencesState extends ConsumerState<ConnectPreferencesPage> {
  _AccountPreferences? _cloud;
  DisplayPreferences? _draft;
  String? _error, _notice;
  bool _busy = false;

  @override
  void initState() {
    super.initState();
    if (widget.account != null) unawaited(_load());
  }

  Future<_AccountPreferences> _read() async {
    final result = await ref
        .read(connectClientProvider)
        .call('preferences', widget.account!.input());
    return _AccountPreferences(result);
  }

  Future<void> _load() async {
    if (_busy) return;
    setState(() {
      _busy = true;
      _error = _notice = null;
    });
    try {
      _cloud = await _read();
    } catch (_) {
      _cloud = null;
      _error = '无法读取账号设置，请刷新重试。';
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _saveLocal(DisplayPreferences display) async {
    if (_busy) return;
    setState(() {
      _busy = true;
      _error = _notice = null;
    });
    try {
      await ref.read(displayPreferencesProvider.notifier).save(display);
      _draft = null;
      _notice = '本机已应用${display.summary}。';
    } catch (_) {
      _error = '无法保存到本机，请重试。';
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _sync(DisplayPreferences current, {required bool upload}) async {
    final account = widget.account;
    final cloud = _cloud;
    if (account == null ||
        cloud == null ||
        _busy ||
        (!upload && cloud.revision == 0)) {
      return;
    }
    final confirmed = await connectConfirm(
      context,
      upload ? '上传本机设置？' : '应用账号设置？',
      upload
          ? '将「${current.summary}」上传到「${account.label}」。${cloud.revision == 0 ? '' : '会替换账号中的「${cloud.display.summary}」。'}'
          : '使用「${account.label}」的「${cloud.display.summary}」替换本机的「${current.summary}」。这部手机的所有账号都会使用新外观。',
      upload ? '确认上传' : '应用到本机',
    );
    if (!confirmed || !mounted || _cloud != cloud) return;
    if (!upload) {
      await _saveLocal(cloud.display);
      return;
    }
    setState(() {
      _busy = true;
      _error = _notice = null;
    });
    try {
      final result = await ref
          .read(connectClientProvider)
          .call(
            'savePreferences',
            account.input({
              'preferences': {'revision': cloud.revision, ...current.toJson()},
            }),
          );
      final saved = _AccountPreferences(result);
      if (saved.revision <= cloud.revision || saved.display != current) {
        throw const FormatException('设置版本已更改');
      }
      _cloud = saved;
      _notice = '已上传到「${account.label}」。';
    } catch (_) {
      // A conflict or a lost response must never replay a write.
      if (!mounted) return;
      try {
        _cloud = await _read();
        _error = '未能确认上传。已刷新账号设置，请核对后再操作。';
      } catch (_) {
        _cloud = null;
        _error = '未能确认上传。请刷新账号设置后再操作。';
      }
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Widget _local(DisplayPreferences local) {
    final value = _draft ?? local;
    final size = value.chatFontSize;
    final dark = switch (value.theme) {
      ThemeMode.dark => true,
      ThemeMode.light => false,
      ThemeMode.system =>
        MediaQuery.platformBrightnessOf(context) == Brightness.dark,
    };
    void change({ThemeMode? theme, int? fontSize}) {
      if (_busy) return;
      setState(() {
        _draft = (theme: theme ?? value.theme, chatFontSize: fontSize ?? size);
        _notice = null;
      });
    }

    return IosSection(
      header: '这部手机',
      footer: '聊天字号只影响消息正文，并保留系统文字缩放。更改后请保存到本机。',
      children: [
        Padding(
          padding: const EdgeInsets.all(14),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              CupertinoSlidingSegmentedControl<ThemeMode>(
                groupValue: value.theme,
                children: {
                  for (final mode in themeNames.entries)
                    mode.key: Padding(
                      padding: const EdgeInsets.symmetric(vertical: 6),
                      child: Text(
                        mode.value,
                        style: const TextStyle(fontSize: 13),
                      ),
                    ),
                },
                onValueChanged: (mode) => change(theme: mode),
              ),
              const SizedBox(height: 14),
              Container(
                padding: const EdgeInsets.symmetric(
                  vertical: 14,
                  horizontal: 16,
                ),
                decoration: BoxDecoration(
                  color: dark
                      ? const Color(0xff233857)
                      : const Color(0xffe5efff),
                  borderRadius: BorderRadius.circular(16),
                ),
                child: Text(
                  '聊天消息预览',
                  style: TextStyle(
                    color: dark ? CupertinoColors.white : iosLabel,
                    fontSize: size.toDouble(),
                    height: 1.45,
                  ),
                ),
              ),
            ],
          ),
        ),
        IosRow(
          icon: CupertinoIcons.textformat_size,
          iconColor: iosIndigo,
          title: '聊天字号',
          trailing: Row(
            mainAxisSize: MainAxisSize.min,
            children: [
              IosIconButton(
                icon: CupertinoIcons.minus,
                tooltip: '减小字号',
                onPressed: _busy || size <= 12
                    ? null
                    : () => change(fontSize: size - 1),
              ),
              Text('$size'),
              IosIconButton(
                icon: CupertinoIcons.plus,
                tooltip: '增大字号',
                onPressed: _busy || size >= 24
                    ? null
                    : () => change(fontSize: size + 1),
              ),
            ],
          ),
        ),
        if (local != value)
          CupertinoButton(
            onPressed: _busy ? null : () => _saveLocal(value),
            child: const Text('保存到本机'),
          ),
      ],
    );
  }

  Widget _account(ConnectAccount account, DisplayPreferences local) {
    final cloud = _cloud;
    final unsaved = _draft != null && _draft != local;
    final enabled = !_busy && !unsaved && cloud != null;
    return IosSection(
      header: account.label,
      footer: unsaved ? '请先保存本机改动，再同步账号设置。' : '仅同步界面主题和聊天字号。上传后，其他设备需手动应用。',
      children: [
        IosRow(
          icon: CupertinoIcons.cloud,
          iconColor: iosBlue,
          title: cloud == null
              ? (_busy ? '正在读取…' : '无法读取账号设置')
              : cloud.revision == 0
              ? '账号尚未保存设置'
              : cloud.display.summary,
          subtitle: cloud?.updated == null || cloud?.revision == 0
              ? null
              : '更新于 ${displayTime(cloud!.updated!, date: true)}',
        ),
        IosRow(
          icon: CupertinoIcons.cloud_upload,
          iconColor: iosIndigo,
          title: '上传本机设置',
          subtitle: local.summary,
          onTap: enabled ? () => _sync(local, upload: true) : null,
        ),
        if (cloud != null && cloud.revision > 0)
          IosRow(
            icon: CupertinoIcons.cloud_download,
            iconColor: iosTeal,
            title: '应用账号设置',
            onTap: enabled ? () => _sync(local, upload: false) : null,
          ),
      ],
    );
  }

  @override
  Widget build(BuildContext context) {
    final local = ref.watch(displayPreferencesProvider);
    final account = widget.account;
    return WorkbenchPage(
      title: account == null ? '外观与字号' : '设置同步',
      action: _busy
          ? const CupertinoActivityIndicator()
          : account == null
          ? null
          : WorkbenchIcon(
              label: '刷新账号设置',
              icon: CupertinoIcons.arrow_clockwise,
              onTap: _load,
            ),
      footer: connectFeedback(
        _error,
        _notice,
        () => setState(() => _error = _notice = null),
      ),
      child: ListView(
        padding: const EdgeInsets.symmetric(vertical: 8),
        children: [
          if (local.value case final value?) ...[
            _local(value),
            if (account != null) _account(account, value),
          ] else if (local.hasError)
            CupertinoButton(
              onPressed: () => ref.invalidate(displayPreferencesProvider),
              child: const Text('重新读取本机设置'),
            )
          else
            const CupertinoActivityIndicator(),
        ],
      ),
    );
  }
}
