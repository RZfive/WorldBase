import 'dart:convert';

import 'package:flutter/cupertino.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../../core/glass.dart';
import '../../core/ios_ui.dart';
import 'workbench_chrome.dart';

enum LocalTool {
  checklist('清单', '添加待办，勾选完成', CupertinoIcons.checkmark_square, iosTeal),
  ledger('记账本', '记录开销，查看剩余预算', CupertinoIcons.money_dollar_circle, iosOrange),
  split('AA 分账', '按人数分摊，余数精确到分', CupertinoIcons.divide_circle, iosBlue);

  const LocalTool(this.title, this.description, this.icon, this.color);
  final String title;
  final String description;
  final IconData icon;
  final Color color;
}

int? amountInCents(String value) {
  final text = value.trim();
  if (!RegExp(r'^[0-9]{1,9}(\.[0-9]{1,2})?$').hasMatch(text)) return null;
  final parts = text.split('.');
  return int.parse(parts.first) * 100 +
      (parts.length == 1 ? 0 : int.parse(parts[1].padRight(2, '0')));
}

String _money(int cents) {
  final amount = cents.abs();
  return '${cents < 0 ? '−' : ''}¥${amount ~/ 100}.${(amount % 100).toString().padLeft(2, '0')}';
}

String splitBill(int cents, int people) {
  if (people < 1 || cents < 0) throw ArgumentError('请输入有效的人数和金额');
  final base = cents ~/ people;
  final extra = cents % people;
  if (extra == 0) return '每人 ${_money(base)}';
  return '$extra 人各付 ${_money(base + 1)}，${people - extra} 人各付 ${_money(base)}';
}

typedef ChecklistItem = ({String title, bool done});

/// Only explicit GFM tasks outside code fences can become interactive rows.
List<ChecklistItem> markdownTasks(String text) {
  final tasks = <ChecklistItem>[];
  final pattern = RegExp(r'^\s*[-*+] +\[([ xX])\]\s+(.+)$');
  String? fence;
  for (final line in const LineSplitter().convert(text)) {
    final marker = RegExp(r'^\s*(\x60{3,}|~{3,})').firstMatch(line)?.group(1);
    if (marker != null) {
      if (fence == null) {
        fence = marker;
      } else if (marker.startsWith(fence)) {
        fence = null;
      }
      continue;
    }
    if (fence != null) continue;
    final match = pattern.firstMatch(line);
    if (match != null && match[2]!.trim().isNotEmpty) {
      tasks.add((title: match[2]!.trim(), done: match[1] != ' '));
    }
  }
  return tasks;
}

class LocalToolPage extends StatefulWidget {
  const LocalToolPage({
    super.key,
    required this.tool,
    this.additions = const [],
  });
  final List<ChecklistItem> additions;
  final LocalTool tool;

  @override
  State<LocalToolPage> createState() => _LocalToolPageState();
}

class _LocalToolPageState extends State<LocalToolPage> {
  final _name = TextEditingController();
  final _amount = TextEditingController();
  final _limit = TextEditingController();
  final _rows = <({String title, int cents, bool done})>[];
  SharedPreferences? _prefs;
  String? _error;
  bool _loading = true;
  bool get _split => widget.tool == LocalTool.split;
  bool get _ledger => widget.tool == LocalTool.ledger;
  String get _key => 'workbench.tool.${widget.tool.name}.v1';
  int get _spent => _rows.fold(0, (sum, r) => sum + r.cents);

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    try {
      final prefs = await SharedPreferences.getInstance();
      if (!mounted) return;
      _prefs = prefs;
      final raw = prefs.getString(_key);
      if (raw != null) {
        final value = jsonDecode(raw) as Map;
        _limit.text = value['limit'] as String? ?? '';
        if (_split) _amount.text = value['amount'] as String? ?? '';
        for (final row in value['rows'] as List) {
          _rows.add((
            title: row['title'] as String,
            cents: row['cents'] as int,
            done: row['done'] as bool,
          ));
        }
      }
      if (widget.tool == LocalTool.checklist && widget.additions.isNotEmpty) {
        final seen = _rows.map((item) => item.title).toSet();
        _rows.insertAll(0, [
          for (final item in widget.additions)
            if (seen.add(item.title))
              (title: item.title, cents: 0, done: item.done),
        ]);
        await _save();
      }
    } catch (_) {
      _error = '暂时无法读取已保存的内容。';
      _prefs = null;
    } finally {
      if (mounted) setState(() => _loading = false);
    }
  }

  Future<void> _save() async {
    setState(() => _error = null);
    final value = jsonEncode({
      'limit': _limit.text,
      if (_split) 'amount': _amount.text,
      'rows': [
        for (final r in _rows)
          {'title': r.title, 'done': r.done, 'cents': r.cents},
      ],
    });
    try {
      if (await _prefs?.setString(_key, value) != true) {
        throw StateError('storage unavailable');
      }
    } catch (_) {
      if (mounted) setState(() => _error = '暂时无法保存，内容仅在本页保留。');
    }
  }

  @override
  void dispose() {
    _name.dispose();
    _amount.dispose();
    _limit.dispose();
    super.dispose();
  }

  void _add() {
    final name = _name.text.trim();
    final cents = _ledger ? amountInCents(_amount.text) : 0;
    if (name.isEmpty || cents == null || (_ledger && cents < 1)) {
      setState(() => _error = name.isEmpty ? '请填写内容' : '请输入正数金额，最多两位小数');
      return;
    }
    _rows.insert(0, (title: name, cents: cents, done: false));
    _name.clear();
    _amount.clear();
    _save();
  }

  String? get _result {
    if (_split) {
      final people = int.tryParse(_limit.text);
      final amount = amountInCents(_amount.text);
      if (people == null ||
          people < 1 ||
          people > 9999 ||
          amount == null ||
          amount <= 0) {
        return null;
      }
      return '${_money(amount)} · $people 人\n${splitBill(amount, people)}';
    }
    if (_ledger) {
      final limit = amountInCents(_limit.text);
      if (limit == null && _limit.text.isNotEmpty) return null;
      final balance = limit == null
          ? ''
          : limit >= _spent
          ? ' · 剩余 ${_money(limit - _spent)}'
          : ' · 超出 ${_money(_spent - limit)}';
      return '已支出 ${_money(_spent)}$balance';
    }
    return '已完成 ${_rows.where((r) => r.done).length} / ${_rows.length} 项';
  }

  String get _markdown => [
    '## ${widget.tool.title}',
    _result!,
    '',
    for (final row in _rows)
      _ledger
          ? '- ${row.title} · ${_money(row.cents)}'
          : '- [${row.done ? 'x' : ' '}] ${row.title}',
  ].join('\n');

  Widget _field(
    TextEditingController controller,
    String label, {
    bool number = false,
    bool live = false,
  }) => CupertinoTextField(
    placeholder: label,
    controller: controller,
    keyboardType: number
        ? const TextInputType.numberWithOptions(decimal: true)
        : TextInputType.text,
    padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 12),
    onChanged: live ? (_) => _save() : null,
    onSubmitted: live ? null : (_) => _add(),
    onTapOutside: (_) => FocusManager.instance.primaryFocus?.unfocus(),
  );

  @override
  Widget build(BuildContext context) {
    final p = DawnPalette.of(context);
    final result = _result;
    return WorkbenchPage(
      title: widget.tool.title,
      child: _loading
          ? const Center(child: CupertinoActivityIndicator())
          : ListView.builder(
              keyboardDismissBehavior: ScrollViewKeyboardDismissBehavior.onDrag,
              padding: const EdgeInsets.fromLTRB(16, 12, 16, 24),
              itemCount: _rows.length + 1,
              itemBuilder: (context, index) {
                if (index == 0) {
                  return Column(
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    children: [
                      if (_split || _ledger) ...[
                        _field(
                          _limit,
                          _split ? '参与人数' : '预算（元，可留空）',
                          number: true,
                          live: true,
                        ),
                        const SizedBox(height: 10),
                      ],
                      if (!_split) ...[
                        _field(_name, _ledger ? '支出项目' : '添加待办'),
                        const SizedBox(height: 10),
                      ],
                      if (_split || _ledger) ...[
                        _field(
                          _amount,
                          _split ? '总金额（元）' : '支出金额（元）',
                          number: true,
                          live: _split,
                        ),
                        const SizedBox(height: 10),
                      ],
                      if (!_split)
                        CupertinoButton.filled(
                          onPressed: _add,
                          child: Text(_ledger ? '记一笔' : '添加'),
                        ),
                      if (_error != null)
                        Padding(
                          padding: const EdgeInsets.symmetric(vertical: 6),
                          child: Text(
                            _error!,
                            style: const TextStyle(color: iosRed, fontSize: 13),
                          ),
                        ),
                      Padding(
                        padding: const EdgeInsets.symmetric(vertical: 15),
                        child: Text(
                          result ??
                              (_split ? '输入总金额和人数，自动计算每人的份额。' : '预算格式有误。'),
                          style: TextStyle(
                            color: p.ink,
                            fontWeight: FontWeight.w500,
                            fontSize: 16,
                            height: 1.55,
                          ),
                        ),
                      ),
                      if (result != null && (_split || _rows.isNotEmpty))
                        CupertinoButton(
                          padding: EdgeInsets.zero,
                          alignment: Alignment.centerLeft,
                          onPressed: () => Navigator.pop(context, _markdown),
                          child: const Text(
                            '带到本机对话',
                            style: TextStyle(fontSize: 15),
                          ),
                        ),
                    ],
                  );
                }
                final i = index - 1;
                final row = _rows[i];
                return Container(
                  decoration: BoxDecoration(
                    border: Border(
                      bottom: BorderSide(width: .5, color: p.separator),
                    ),
                  ),
                  child: Row(
                    children: [
                      if (!_ledger)
                        WorkbenchButton(
                          label: row.done ? '标为待办' : '标为完成',
                          onTap: () {
                            _rows[i] = (
                              title: row.title,
                              cents: 0,
                              done: !row.done,
                            );
                            _save();
                          },
                          child: Icon(
                            row.done
                                ? CupertinoIcons.checkmark_circle_fill
                                : CupertinoIcons.circle,
                            color: row.done ? iosTeal : p.ink2,
                            size: 21,
                          ),
                        ),
                      Expanded(
                        child: Text(
                          row.title,
                          style: TextStyle(
                            color: row.done ? p.ink2 : p.ink,
                            fontSize: 15,
                            decoration: row.done
                                ? TextDecoration.lineThrough
                                : null,
                          ),
                        ),
                      ),
                      if (_ledger)
                        Text(
                          _money(row.cents),
                          style: TextStyle(color: p.ink, fontSize: 15),
                        ),
                      WorkbenchButton(
                        label: '移除${row.title}',
                        onTap: () {
                          _rows.removeAt(i);
                          _save();
                        },
                        child: Icon(
                          CupertinoIcons.minus_circle,
                          color: p.ink2,
                          size: 17,
                        ),
                      ),
                    ],
                  ),
                );
              },
            ),
    );
  }
}
