import 'package:flutter/cupertino.dart';

import '../../core/glass.dart';
import '../../core/harness_client.dart';
import '../../core/ios_ui.dart';

const _key = 'privacy.redactionEnabled';
const _labels = {
  'apiKey': 'API 密钥',
  'privateKey': '私钥',
  'token': '访问令牌',
  'password': '密码',
  'email': '邮箱',
  'phone': '手机号（中国大陆）',
  'idCard': '身份证号（中国大陆）',
  'bankCard': '银行卡号',
};

class RedactionSection extends StatefulWidget {
  const RedactionSection({required this.client, super.key});

  final HarnessClient client;

  @override
  State<RedactionSection> createState() => _RedactionSectionState();
}

class _RedactionSectionState extends State<RedactionSection> {
  bool _busy = false;
  bool _failed = false;
  bool? _enabled;
  List<String> _fields = const [];

  @override
  void initState() {
    super.initState();
    _sync();
  }

  Future<void> _sync([bool? requested]) async {
    if (_busy) return;
    setState(() => _busy = true);
    try {
      final client = widget.client;
      if (requested != null) await client.setSetting(_key, requested);
      final result = await client.getSetting(_key);
      if (!mounted) return;
      // Older engines accept arbitrary settings without enforcing redaction.
      // Only expose the switch when the engine advertises its actual fields.
      final fields = (result['fields'] as List? ?? const [])
          .cast<String>()
          .toList();
      final enabled = result['value'];
      if (result['key'] != _key ||
          (fields.isNotEmpty && enabled is! bool) ||
          (requested != null && enabled != requested)) {
        throw const FormatException('未能确认脱敏设置');
      }
      setState(() {
        _fields = fields;
        _enabled = fields.isEmpty ? null : enabled;
        _failed = false;
        _busy = false;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _enabled = null;
        _failed = true;
        _busy = false;
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final palette = DawnPalette.of(context);
    final enabled = _enabled;
    String? subtitle;
    Widget? trailing;
    VoidCallback? onTap;
    if (_busy) {
      trailing = const CupertinoActivityIndicator();
    } else if (_failed) {
      subtitle = '未能确认设置，点按重试';
      onTap = _sync;
    } else if (enabled == null) {
      subtitle = '当前引擎不支持，请更新应用';
    } else {
      trailing = CupertinoSwitch(
        activeTrackColor: iosGreen,
        value: enabled,
        onChanged: _sync,
      );
      onTap = () => _sync(!enabled);
    }
    final privacy = IosSection(
      header: '隐私',
      footer:
          '开启后，本机会在发送聊天内容前替换识别出的敏感信息。关闭后，向量请求仍会脱敏。同一会话中相同内容的占位符保持不变，重启后也能沿用。只有本次请求中的占位符能在回复正文和内置工具的本地路径中还原。记忆搜索只在本机核对邮箱、手机号等标识。'
          '若路径含有无法识别的占位符，本机会在执行前拦截该调用。链接地址、命令文本和外部工具参数不会自动填入原值。'
          '\n脱敏按常见格式识别，可能遗漏敏感信息。图片内容不做脱敏处理。',
      children: [
        IosRow(
          icon: CupertinoIcons.lock_shield_fill,
          iconColor: iosTeal,
          title: '自动脱敏',
          subtitle: subtitle,
          trailing: trailing,
          onTap: onTap,
        ),
        if (enabled == true)
          Padding(
            padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 12),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                Text(
                  '脱敏字段',
                  style: TextStyle(fontSize: 14, color: palette.ink),
                ),
                const SizedBox(height: 6),
                Text(
                  _fields.map((id) => _labels[id] ?? id).join('、'),
                  style: TextStyle(
                    fontSize: 13,
                    color: palette.ink2,
                    height: 1.5,
                  ),
                ),
              ],
            ),
          ),
      ],
    );
    return Column(
      children: [
        privacy,
        if (enabled == true && !_busy) ...[
          const SizedBox(height: 12),
          _RecentRedactions(client: widget.client),
        ],
      ],
    );
  }
}

typedef _Hit = ({
  String id,
  String label,
  String preview,
  String replacement,
  String detail,
});

_Hit _readHit(Map item) {
  final field = item['field'] as String;
  final source = switch (item['source']) {
    'chat' => '对话',
    'image' => '绘图',
    'embedding' => '向量嵌入',
    'media' => '音视频生成',
    _ => '其他',
  };
  final time = DateTime.parse(item['updatedAt'] as String).toLocal();
  return (
    id: item['id'] as String,
    label: _labels[field] ?? field,
    preview: item['preview'] as String,
    replacement: item['replacement'] as String,
    detail:
        '$source · ${item['count']} 次请求 · ${time.toString().substring(5, 16)}',
  );
}

class _RecentRedactions extends StatefulWidget {
  const _RecentRedactions({required this.client});

  final HarnessClient client;

  @override
  State<_RecentRedactions> createState() => _RecentRedactionsState();
}

class _RecentRedactionsState extends State<_RecentRedactions>
    with WidgetsBindingObserver {
  List<_Hit> _items = const [];
  bool _loading = false;
  bool _expanded = false;
  String? _error;
  String? _selected;
  String? _value;
  int _generation = 0;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _refresh();
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _hide();
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state != AppLifecycleState.resumed && _selected != null) {
      setState(_hide);
    }
  }

  void _hide() {
    // Ignore a late reveal response even if the same row is opened again.
    _generation++;
    _selected = null;
    _value = null;
  }

  Future<void> _refresh({bool clear = false}) async {
    if (_loading) return;
    setState(() {
      _hide();
      _loading = true;
      _expanded = false;
      _error = null;
    });
    try {
      if (clear) {
        final result = await widget.client.call('privacy.redactions.clear', {});
        if (!mounted) return;
        if (result['ok'] != true) throw const FormatException();
      }
      final result = await widget.client.call('privacy.redactions.list', {});
      if (!mounted) return;
      final items = (result['items'] as List)
          .cast<Map>()
          .map(_readHit)
          .toList();
      setState(() => _items = items);
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _items = const [];
        _error = clear ? '未能确认已清空，请刷新。' : '无法读取最近脱敏记录，请刷新。';
      });
    } finally {
      if (mounted) setState(() => _loading = false);
    }
  }

  Future<void> _toggle(_Hit hit) async {
    if (_loading) return;
    if (_selected == hit.id) {
      setState(_hide);
      return;
    }
    setState(() {
      _hide();
      _selected = hit.id;
      _error = null;
    });
    final generation = _generation;
    try {
      final result = await widget.client.call('privacy.redactions.reveal', {
        'id': hit.id,
      });
      if (!mounted || generation != _generation) return;
      final value = result['value'] as String;
      setState(() => _value = value);
    } catch (_) {
      if (!mounted || generation != _generation) return;
      setState(() {
        _hide();
        _error = '无法查看这条记录，请刷新。';
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final palette = DawnPalette.of(context);
    const limit = 5;
    final muted = TextStyle(fontSize: 12.5, color: palette.ink2);
    return IosSection(
      footer:
          '最近 50 条记录仅保存在本机内存中。同一来源的相同内容按请求次数合并，超过 16 KiB 的原文仍会脱敏，但不记录。'
          '重启应用、关闭脱敏或手动清空后，记录会消失。',
      children: [
        Padding(
          padding: const EdgeInsets.only(left: 16, right: 6),
          child: Row(
            children: [
              Expanded(
                child: Text(
                  '最近脱敏',
                  style: TextStyle(
                    fontSize: 15,
                    fontWeight: FontWeight.w600,
                    color: palette.ink,
                  ),
                ),
              ),
              if (_loading)
                const Padding(
                  padding: EdgeInsets.all(14),
                  child: CupertinoActivityIndicator(),
                )
              else ...[
                CupertinoButton(
                  padding: const EdgeInsets.all(10),
                  onPressed: _refresh,
                  child: const Text('刷新', style: TextStyle(fontSize: 14)),
                ),
                CupertinoButton(
                  padding: const EdgeInsets.all(10),
                  onPressed: _items.isEmpty
                      ? null
                      : () => _refresh(clear: true),
                  child: const Text('清空', style: TextStyle(fontSize: 14)),
                ),
              ],
            ],
          ),
        ),
        if (_error != null || (!_loading && _items.isEmpty))
          Padding(
            padding: const EdgeInsets.all(16),
            child: Text(_error ?? '暂无脱敏记录', style: muted),
          ),
        if (!_loading)
          for (final hit in _items.take(_expanded ? _items.length : limit))
            _row(hit, palette, muted),
        if (!_loading && _items.length > limit)
          CupertinoButton(
            padding: EdgeInsets.zero,
            onPressed: () => setState(() {
              _hide();
              _expanded = !_expanded;
            }),
            child: Text(
              _expanded ? '收起' : '查看全部 ${_items.length} 条',
              style: const TextStyle(fontSize: 14),
            ),
          ),
      ],
    );
  }

  Widget _row(_Hit hit, DawnPalette palette, TextStyle muted) {
    final selected = _selected == hit.id;
    final body = TextStyle(fontSize: 14, color: palette.ink);
    return CupertinoButton(
      padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 12),
      onPressed: () => _toggle(hit),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Row(
            children: [
              Expanded(
                child: Text(
                  hit.label,
                  style: body.copyWith(fontWeight: FontWeight.w600),
                ),
              ),
              Text(
                selected ? '隐藏原文' : '查看原文',
                style: TextStyle(fontSize: 13, color: palette.indigo),
              ),
            ],
          ),
          const SizedBox(height: 4),
          Text(hit.detail, style: muted),
          const SizedBox(height: 6),
          if (!selected)
            Text(hit.preview, style: body)
          else if (_value == null)
            const CupertinoActivityIndicator()
          else ...[
            Text('本机原文', style: muted),
            ConstrainedBox(
              constraints: const BoxConstraints(maxHeight: 160),
              child: SingleChildScrollView(child: Text(_value!, style: body)),
            ),
            const SizedBox(height: 6),
            Text('最近替换为', style: muted),
            Text(hit.replacement, style: body),
          ],
        ],
      ),
    );
  }
}
