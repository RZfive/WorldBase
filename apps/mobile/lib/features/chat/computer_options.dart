import 'package:flutter/cupertino.dart';

import '../../core/connect.dart';
import '../../core/glass.dart';
import '../../core/workbench.dart';

/// One searchable sheet for native desktop choices. Row keys, not display
/// names, identify providers with identical model labels or duplicate folders.
class ComputerOptions extends StatefulWidget {
  const ComputerOptions({
    super.key,
    required this.projects,
    required this.filter,
    required this.choices,
    this.current,
    this.model,
    this.provider,
  });
  final bool projects, filter;
  final Future<List<GroupJson>> choices;
  final String? current, model, provider;
  @override
  State<ComputerOptions> createState() => _ComputerOptionsState();
}

class _ComputerOptionsState extends State<ComputerOptions> {
  String _query = '';
  String? _provider;
  @override
  Widget build(BuildContext context) {
    final p = DawnPalette.of(context);
    final projects = widget.projects;
    final media = MediaQuery.of(context);
    return Padding(
      padding: EdgeInsets.only(bottom: media.viewInsets.bottom),
      child: CupertinoPopupSurface(
        isSurfacePainted: false,
        child: ColoredBox(
          color: p.cardBg,
          child: DefaultTextStyle(
            style: CupertinoTheme.of(context).textTheme.textStyle
                .copyWith(decoration: TextDecoration.none, color: p.ink),
            child: SafeArea(
              top: false,
              child: SizedBox(
                height: media.size.height * .68,
                child: Column(
                  children: [
                    Padding(
                      padding: const EdgeInsets.fromLTRB(18, 7, 10, 6),
                      child: Row(
                        children: [
                          Expanded(
                            child: Text(
                              projects ? '选择项目' : '供应商与模型',
                              style: TextStyle(
                                color: p.ink,
                                fontSize: 18,
                                fontWeight: FontWeight.w600,
                              ),
                            ),
                          ),
                          WorkbenchIcon(
                            label: '关闭',
                            icon: CupertinoIcons.xmark,
                            onTap: () => Navigator.pop(context),
                          ),
                        ],
                      ),
                    ),
                    Expanded(
                      child: FutureBuilder<List<GroupJson>>(
                        future: widget.choices,
                        builder: (context, snapshot) {
                          if (snapshot.hasError) {
                            return Center(
                              child: Padding(
                                padding: const EdgeInsets.all(18),
                                child: Text(
                                  connectError(snapshot.error!),
                                  style: TextStyle(color: p.ink2, fontSize: 14),
                                ),
                              ),
                            );
                          }
                          final rows = snapshot.data;
                          if (rows == null) {
                            return const Center(
                              child: CupertinoActivityIndicator(),
                            );
                          }
                          final providers = rows
                              .map((row) => row['provider'])
                              .whereType<String>()
                              .toSet();
                          final items = rows
                              .where(
                                (row) =>
                                    (_provider == null ||
                                        row['provider'] == _provider) &&
                                    [
                                      row['title'],
                                      row['provider'],
                                    ].join(' ').toLowerCase().contains(_query),
                              )
                              .toList();
                          final defaultLabel = widget.filter ? '全部项目' : '不指定项目';
                          return ListView(
                            keyboardDismissBehavior:
                                ScrollViewKeyboardDismissBehavior.onDrag,
                            padding: const EdgeInsets.fromLTRB(18, 2, 18, 20),
                            children: [
                              if (rows.length > 5)
                                CupertinoSearchTextField(
                                  placeholder: projects ? '搜索项目' : '搜索供应商或模型',
                                  onChanged: (value) => setState(
                                    () => _query = value.trim().toLowerCase(),
                                  ),
                                ),
                              if (providers.length > 1)
                                SingleChildScrollView(
                                  scrollDirection: Axis.horizontal,
                                  padding: const EdgeInsets.symmetric(
                                    vertical: 7,
                                  ),
                                  child: Row(
                                    children: [
                                      for (final name in [null, ...providers])
                                        Padding(
                                          padding: const EdgeInsets.only(
                                            right: 8,
                                          ),
                                          child: WorkbenchButton(
                                            label: name ?? '全部',
                                            selected: _provider == name,
                                            onTap: () => setState(
                                              () => _provider = name,
                                            ),
                                            child: Container(
                                              padding:
                                                  const EdgeInsets.symmetric(
                                                    horizontal: 13,
                                                    vertical: 7,
                                                  ),
                                              decoration: BoxDecoration(
                                                color: _provider == name
                                                    ? p.indigo
                                                    : p.glassFill1,
                                                borderRadius:
                                                    BorderRadius.circular(20),
                                              ),
                                              child: Text(
                                                name ?? '全部',
                                                style: TextStyle(
                                                  color: _provider == name
                                                      ? CupertinoColors.white
                                                      : p.ink,
                                                  fontSize: 14,
                                                ),
                                              ),
                                            ),
                                          ),
                                        ),
                                    ],
                                  ),
                                ),
                              if (projects && _query.isEmpty)
                                _row(
                                  p,
                                  const {},
                                  defaultLabel,
                                  widget.current == null,
                                ),
                              for (final row in items)
                                _row(
                                  p,
                                  row,
                                  row['title'] as String,
                                  widget.current != null
                                      ? row['key'] == widget.current
                                      : !projects &&
                                            (widget.model != null
                                                ? row['title'] ==
                                                          widget.model &&
                                                      row['provider'] ==
                                                          widget.provider
                                                : row['selected'] == true),
                                ),
                              if (items.isEmpty)
                                Padding(
                                  padding: const EdgeInsets.all(20),
                                  child: Text(
                                    _query.isNotEmpty
                                        ? '没有匹配的选项'
                                        : projects
                                        ? '电脑上还没有可选项目。'
                                        : '请先在电脑上启用对话模型。',
                                    textAlign: TextAlign.center,
                                    style: TextStyle(
                                      color: p.ink2,
                                      fontSize: 14,
                                    ),
                                  ),
                                ),
                            ],
                          );
                        },
                      ),
                    ),
                  ],
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }

  Widget _row(DawnPalette p, GroupJson row, String title, bool selected) {
    final provider = row['provider'] as String?;
    return CupertinoButton(
      key: ValueKey(('computer-choice', row['key'])),
      padding: EdgeInsets.zero,
      onPressed: () => Navigator.of(context).pop(row),
      child: Column(
        children: [
          Padding(
            padding: const EdgeInsets.symmetric(vertical: 15, horizontal: 3),
            child: Row(
              children: [
                Icon(
                  widget.projects ? CupertinoIcons.folder : CupertinoIcons.cube,
                  size: 19,
                  color: selected ? p.indigo : p.ink2,
                ),
                const SizedBox(width: 12),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        title,
                        style: TextStyle(
                          color: selected ? p.indigo : p.ink,
                          fontSize: 16,
                        ),
                        maxLines: 2,
                        overflow: TextOverflow.ellipsis,
                      ),
                      if (provider != null)
                        Text(
                          provider,
                          style: TextStyle(color: p.ink2, fontSize: 13),
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                        ),
                    ],
                  ),
                ),
                if (selected)
                  Icon(CupertinoIcons.check_mark, size: 20, color: p.indigo),
              ],
            ),
          ),
          const WorkbenchDivider(inset: 34),
        ],
      ),
    );
  }
}
