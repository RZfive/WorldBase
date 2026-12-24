import 'package:flutter/cupertino.dart';

import '../../core/glass.dart';
import '../../core/harness_client.dart';
import '../../core/ios_ui.dart';

String _tokens(int value) {
  if (value >= 1000000000) return '${(value / 1000000000).toStringAsFixed(1)}B';
  if (value >= 1000000) return '${(value / 1000000).toStringAsFixed(1)}M';
  if (value >= 1000) return '${(value / 1000).toStringAsFixed(1)}K';
  return value.toString();
}

String _cost(double cost) =>
    cost > 0 && cost < .0001 ? '<0.0001' : cost.toStringAsFixed(4);

String _rate(int read, int tracked) {
  if (tracked <= 0) return '—';
  final fraction = read / tracked;
  if (fraction > 0 && fraction < .001) return '<0.1%';
  if (fraction > .999 && fraction < 1) return '>99.9%';
  return '${(fraction * 100).toStringAsFixed(1)}%';
}

extension _UsageRow on Map<String, dynamic> {
  int get input => (this['inputTokens'] as num?)?.toInt() ?? 0;
  int get output => (this['outputTokens'] as num?)?.toInt() ?? 0;
  int get total => input + output;
  String get rate => _rate(
    (this['cacheReadTokens'] as num?)?.toInt() ?? 0,
    (this['cacheTrackedInputTokens'] as num?)?.toInt() ?? 0,
  );
}

class UsagePage extends StatefulWidget {
  const UsagePage({super.key, this.client});

  final HarnessClient? client;

  @override
  State<UsagePage> createState() => _UsagePageState();
}

class _UsagePageState extends State<UsagePage> {
  int _days = 30;
  late Future<UsageSummary> _summary;

  @override
  void initState() {
    super.initState();
    _summary = _fetch();
  }

  Future<UsageSummary> _fetch() =>
      (widget.client ?? HarnessClient.instance).usageSummary(days: _days);

  void _reload([int? days]) => setState(() {
    _days = days ?? _days;
    _summary = _fetch();
  });

  @override
  Widget build(BuildContext context) {
    return IosScreen(
      navBar: IosNavBar(
        title: '用量统计',
        actions: [
          IosIconButton(icon: CupertinoIcons.refresh, onPressed: _reload),
        ],
        bottom: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 6),
          child: SizedBox(
            width: double.infinity,
            child: CupertinoSlidingSegmentedControl<int>(
              groupValue: _days,
              children: const {
                1: Text('今天'),
                7: Text('7 天'),
                30: Text('30 天'),
                90: Text('90 天'),
              },
              onValueChanged: (days) {
                if (days != null && days != _days) _reload(days);
              },
            ),
          ),
        ),
      ),
      child: FutureBuilder<UsageSummary>(
        future: _summary,
        builder: (context, snapshot) {
          if (snapshot.connectionState != ConnectionState.done) {
            return const Center(child: CupertinoActivityIndicator());
          }
          final s = snapshot.data;
          if (s == null) {
            return ListView(
              children: [
                IosSection(
                  children: [
                    IosRow(
                      icon: CupertinoIcons.arrow_clockwise,
                      iconColor: iosBlue,
                      title: '无法读取用量，点按重试',
                      subtitle: '请检查本机引擎是否已连接。',
                      onTap: _reload,
                    ),
                  ],
                ),
              ],
            );
          }
          if (s.totalInputTokens + s.totalOutputTokens == 0 &&
              s.totalCost == 0) {
            return const Center(child: Text('这段时间暂无用量记录'));
          }
          final models = [...s.byModel]
            ..sort((a, b) => b.total.compareTo(a.total));
          return ListView(
            key: ValueKey(_days),
            padding: const EdgeInsets.only(bottom: 20),
            children: [
              _Overview(s),
              if (_days > 1 && s.daily.isNotEmpty)
                IosSection(
                  header: '每日 Token 用量',
                  children: [_UsageHeatmap(days: _days, daily: s.daily)],
                ),
              if (models.isNotEmpty)
                IosSection(
                  header: '按模型统计 · ${models.length}',
                  children: [for (final model in models) _ModelRow(model)],
                ),
              const IosSection(
                footer: '费用按模型设置的单价估算，币种与单价一致。未设置单价的部分按 0 计算。',
                children: [],
              ),
            ],
          );
        },
      ),
    );
  }
}

class _Overview extends StatelessWidget {
  const _Overview(this.summary);
  final UsageSummary summary;

  @override
  Widget build(BuildContext context) {
    final p = DawnPalette.of(context);
    final s = summary;
    final tracked = s.cacheTrackedInputTokens;
    final read = s.cacheReadTokens;
    Widget metric(String label, String value, {bool primary = false}) =>
        Expanded(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(label, style: TextStyle(fontSize: 13, color: p.ink2)),
              const SizedBox(height: 3),
              FittedBox(
                fit: BoxFit.scaleDown,
                child: Text(
                  value,
                  style: TextStyle(
                    fontSize: primary ? 28 : 18,
                    fontWeight: FontWeight.w600,
                    color: p.ink,
                  ),
                ),
              ),
            ],
          ),
        );

    return IosSection(
      footer: tracked == 0
          ? '这段时间没有可用于计算命中率的缓存记录。'
          : '命中率按缓存读取占输入的比例计算。未返回缓存明细时，结果可能偏低。'
                '${tracked < s.totalInputTokens ? "旧版记录仅计入总用量。" : ""}',
      children: [
        Padding(
          padding: const EdgeInsets.all(16),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Row(
                children: [
                  metric(
                    '总 Token',
                    _tokens(s.totalInputTokens + s.totalOutputTokens),
                    primary: true,
                  ),
                  metric('缓存命中率', _rate(read, tracked), primary: true),
                ],
              ),
              if (tracked > 0) ...[
                const SizedBox(height: 14),
                ClipRRect(
                  borderRadius: BorderRadius.circular(8),
                  child: ColoredBox(
                    color: p.indigo.withValues(alpha: .15),
                    child: FractionallySizedBox(
                      widthFactor: (read / tracked).clamp(0, 1),
                      alignment: Alignment.centerLeft,
                      child: Container(height: 7, color: p.indigo),
                    ),
                  ),
                ),
                const SizedBox(height: 7),
                Text(
                  '缓存读取 $read / $tracked 输入 Token',
                  style: TextStyle(fontSize: 13, color: p.ink2),
                ),
              ],
            ],
          ),
        ),
        Padding(
          padding: const EdgeInsets.all(16),
          child: Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              metric('输入', _tokens(s.totalInputTokens)),
              metric('输出', _tokens(s.totalOutputTokens)),
              metric('预估费用', _cost(s.totalCost)),
            ],
          ),
        ),
      ],
    );
  }
}

class _ModelRow extends StatelessWidget {
  const _ModelRow(this.row);
  final Map<String, dynamic> row;

  @override
  Widget build(BuildContext context) {
    final p = DawnPalette.of(context);
    final name = row['model']?.toString().trim() ?? '';
    final cost = (row['cost'] as num?)?.toDouble() ?? 0;
    return Padding(
      padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 13),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Expanded(
                child: Text(
                  name.isEmpty ? '未知模型' : name,
                  style: TextStyle(
                    color: p.ink,
                    fontSize: 15,
                    fontWeight: FontWeight.w600,
                  ),
                ),
              ),
              const SizedBox(width: 8),
              Text(
                '命中 ${row.rate}',
                style: TextStyle(
                  color: p.indigo,
                  fontSize: 13,
                  fontWeight: FontWeight.w600,
                ),
              ),
            ],
          ),
          const SizedBox(height: 6),
          DefaultTextStyle(
            style: TextStyle(color: p.ink2, fontSize: 13),
            child: Wrap(
              spacing: 12,
              runSpacing: 4,
              children: [
                Text('输入 ${_tokens(row.input)}'),
                Text('输出 ${_tokens(row.output)}'),
                Text('费用 ${_cost(cost)}'),
              ],
            ),
          ),
        ],
      ),
    );
  }
}

/// Align sparse engine rows to local calendar days, including zero-usage gaps.
class _UsageHeatmap extends StatefulWidget {
  const _UsageHeatmap({required this.days, required this.daily});
  final int days;
  final List<Map<String, dynamic>> daily;

  @override
  State<_UsageHeatmap> createState() => _UsageHeatmapState();
}

class _UsageHeatmapState extends State<_UsageHeatmap> {
  int? _selected;

  @override
  Widget build(BuildContext context) {
    final p = DawnPalette.of(context);
    final today = DateTime.now();
    final byDay = {for (final row in widget.daily) row['day']: row};
    final dates = List.generate(
      widget.days,
      (i) => DateTime(today.year, today.month, today.day - widget.days + 1 + i),
    );
    final rows = [
      for (final d in dates)
        byDay[d.toIso8601String().split('T').first] ??
            const <String, dynamic>{},
    ];
    // Match desktop. A single unusually long conversation should not
    // flatten every other active day into the lightest shade.
    final activeTotals =
        rows.map((row) => row.total).where((n) => n > 0).toList()..sort();
    final cuts = [
      if (activeTotals.isNotEmpty)
        for (var q = 1; q <= 3; q++) activeTotals[activeTotals.length * q ~/ 4],
    ];
    final latest = rows.lastIndexWhere((r) => r.total > 0);
    final selected = _selected ?? (latest < 0 ? rows.length - 1 : latest);
    final current = rows[selected];
    String label(int i) => '${dates[i].month}/${dates[i].day}';
    final axis = TextStyle(fontSize: 12, color: p.ink2);
    final colors = [
      p.ink.withValues(alpha: .07),
      for (final alpha in [.22, .44, .7, 1.0])
        p.indigo.withValues(alpha: alpha),
    ];

    // A long range uses one column per week. Compact ranges put weekdays
    // across the top like a calendar, keeping day numbers legible on phones.
    final compact = widget.days <= 30;
    final leading = widget.days == 7 ? 0 : dates.first.weekday - 1;
    final weeks = (leading + widget.days + 6) ~/ 7;
    const weekdays = '一二三四五六日';
    Widget tile(int index, double size) {
      if (index < 0 || index >= rows.length) {
        return SizedBox.square(dimension: size);
      }
      final row = rows[index];
      final level = row.total == 0
          ? 0
          : 1 + cuts.where((cut) => row.total >= cut).length;
      final active = index == selected;
      void choose() => setState(() => _selected = index);
      return Semantics(
        label: '${label(index)}，${row.total} Token，命中率 ${row.rate}',
        button: true,
        selected: active,
        excludeSemantics: true,
        onTap: choose,
        child: GestureDetector(
          behavior: HitTestBehavior.opaque,
          onTap: choose,
          child: Container(
            width: size,
            height: size,
            padding: EdgeInsets.all(compact ? 3 : 2),
            decoration: BoxDecoration(
              borderRadius: BorderRadius.circular(compact ? 8 : 5),
              border: active ? Border.all(color: p.indigo, width: 1.5) : null,
            ),
            child: Container(
              alignment: Alignment.center,
              decoration: BoxDecoration(
                color: colors[level],
                borderRadius: BorderRadius.circular(compact ? 5 : 3),
              ),
              child: compact
                  ? FittedBox(
                      fit: BoxFit.scaleDown,
                      child: Text(
                        '${dates[index].day}',
                        style: TextStyle(
                          fontSize: 12,
                          fontWeight: FontWeight.w500,
                          color: level >= (p.isDark ? 3 : 4)
                              ? (p.isDark ? p.cardBg : CupertinoColors.white)
                              : p.ink,
                        ),
                      ),
                    )
                  : null,
            ),
          ),
        ),
      );
    }

    return Padding(
      padding: const EdgeInsets.all(16),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Wrap(
            spacing: 10,
            runSpacing: 4,
            children: [
              Text(
                label(selected),
                style: TextStyle(color: p.ink2, fontSize: 14),
              ),
              Text(
                '${current.total} Token',
                style: TextStyle(
                  color: p.ink,
                  fontWeight: FontWeight.w600,
                  fontSize: 14,
                ),
              ),
              Text(
                '缓存命中率 ${current.rate}',
                style: TextStyle(color: p.indigo, fontSize: 14),
              ),
            ],
          ),
          const SizedBox(height: 14),
          LayoutBuilder(
            builder: (context, box) {
              final size = compact
                  ? (box.maxWidth / 7).clamp(0.0, 42.0)
                  : ((box.maxWidth - 22) / weeks).clamp(0.0, 26.0);
              return Column(
                children: [
                  if (compact)
                    Row(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        for (var i = 0; i < 7; i++)
                          SizedBox(
                            width: size,
                            child: Text(
                              weekdays[(dates.first.weekday - 1 + i - leading) %
                                  7],
                              textAlign: TextAlign.center,
                              style: axis,
                            ),
                          ),
                      ],
                    ),
                  for (var y = 0; y < (compact ? weeks : 7); y++)
                    Row(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        if (!compact)
                          SizedBox(
                            width: 22,
                            child: y.isEven
                                ? Text(weekdays[y], style: axis)
                                : null,
                          ),
                        for (var x = 0; x < (compact ? 7 : weeks); x++)
                          tile(
                            (compact ? y * 7 + x : x * 7 + y) - leading,
                            size,
                          ),
                      ],
                    ),
                ],
              );
            },
          ),
          const SizedBox(height: 10),
          Wrap(
            alignment: WrapAlignment.spaceBetween,
            spacing: 10,
            runSpacing: 6,
            children: [
              Text('${label(0)} – ${label(rows.length - 1)}', style: axis),
              Row(
                mainAxisSize: MainAxisSize.min,
                children: [
                  Text('少', style: axis),
                  for (final color in colors)
                    Container(
                      margin: const EdgeInsets.symmetric(horizontal: 2),
                      width: 10,
                      height: 10,
                      decoration: BoxDecoration(
                        color: color,
                        borderRadius: BorderRadius.circular(2),
                      ),
                    ),
                  Text('多', style: axis),
                ],
              ),
            ],
          ),
        ],
      ),
    );
  }
}
