import 'dart:async';

import 'package:flutter/cupertino.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../core/daily_suggestions_provider.dart';
import '../../core/glass.dart';
import '../../core/ios_ui.dart';
import '../../core/providers.dart';
import '../common/model_picker.dart';
import 'settings_tab.dart';

class DailySuggestionsPage extends ConsumerStatefulWidget {
  const DailySuggestionsPage({super.key});

  @override
  ConsumerState<DailySuggestionsPage> createState() => _DailySuggestionsPageState();
}

class _DailySuggestionsPageState extends ConsumerState<DailySuggestionsPage> {
  bool _generating = false;
  bool _shuffling = false;
  bool _replenishing = false;
  String? _feedback;
  Timer? _feedbackTimer;
  final _interestCtrl = TextEditingController();
  final _professionCtrl = TextEditingController();
  final _professionFocus = FocusNode();
  final _interestFocus = FocusNode();
  bool _professionSeeded = false;

  @override
  void initState() {
    super.initState();
    _interestFocus.addListener(() {
      if (!_interestFocus.hasFocus) _addInterest();
    });
    _professionFocus.addListener(() {
      if (!_professionFocus.hasFocus) _commitProfession();
    });
  }

  @override
  void dispose() {
    _feedbackTimer?.cancel();
    _interestFocus.dispose();
    _interestCtrl.dispose();
    _professionCtrl.dispose();
    _professionFocus.dispose();
    super.dispose();
  }

  DailySuggestionsNotifier get _notifier => ref.read(dailySuggestionsProvider.notifier);

  // A field can commit on blur in the same frame as a switch or picker. Read
  // the latest preferences for every patch instead of replaying a build's copy.
  DailySuggestionPreferences get _prefs => ref.read(dailySuggestionsProvider).preferences;

  void _setFeedback(String message) {
    if (!mounted) return;
    _feedbackTimer?.cancel();
    setState(() => _feedback = message);
    _feedbackTimer = Timer(const Duration(milliseconds: 2400), () {
      if (mounted) setState(() => _feedback = null);
    });
  }

  Future<void> _update(DailySuggestionPreferences next) => _notifier.setPreferences(next);

  Future<void> _updateKnowledge(KnowledgePreferences next) => _notifier.setKnowledgePreferences(next);

  void _toggleType(SuggestionType type) {
    final prefs = _prefs;
    final current = prefs.types.toList();
    if (current.contains(type)) {
      if (current.length == 1) {
        _setFeedback('至少保留一种推荐类型');
        return;
      }
      current.remove(type);
    } else {
      current.add(type);
    }
    // Keep the canonical enum order so generation and display agree.
    final ordered = SuggestionType.values.where(current.contains).toList();
    unawaited(_update(prefs.copyWith(types: ordered)));
  }

  // ---------------------------------------------------------------- knowledge

  void _toggleSource(KnowledgeSource source) {
    final knowledge = _prefs.knowledge;
    final current = knowledge.sources.toList();
    if (current.contains(source)) {
      if (current.length == 1) {
        _setFeedback('至少保留一种知识来源');
        return;
      }
      current.remove(source);
    } else {
      current.add(source);
    }
    final ordered = KnowledgeSource.values.where(current.contains).toList();
    unawaited(_updateKnowledge(knowledge.copyWith(sources: ordered)));
  }

  void _addInterest() {
    if (!mounted || !_interestCtrl.value.composing.isCollapsed) return;
    final knowledge = _prefs.knowledge;
    final value = _interestCtrl.text.trim().replaceAll(RegExp(r'\s+'), ' ');
    if (value.isEmpty) return;
    if (knowledge.interests.length >= knowledgeMaxInterests) {
      _setFeedback('最多只能添加 $knowledgeMaxInterests 条主题');
      return;
    }
    final next = value.length > knowledgeInterestMaxLength
        ? value.substring(0, knowledgeInterestMaxLength)
        : value;
    _interestCtrl.clear();
    if (knowledge.interests.any((item) => item.toLowerCase() == next.toLowerCase())) return;
    unawaited(_updateKnowledge(knowledge.copyWith(interests: [...knowledge.interests, next])));
  }

  void _removeInterest(String interest) {
    final knowledge = _prefs.knowledge;
    unawaited(
      _updateKnowledge(
        knowledge.copyWith(interests: knowledge.interests.where((item) => item != interest).toList()),
      ),
    );
  }

  void _commitProfession() {
    if (!mounted || !_professionCtrl.value.composing.isCollapsed) return;
    final knowledge = _prefs.knowledge;
    var next = _professionCtrl.text.trim().replaceAll(RegExp(r'\s+'), ' ');
    if (next.length > knowledgeProfessionMaxLength) next = next.substring(0, knowledgeProfessionMaxLength);
    if (_professionCtrl.text != next) _professionCtrl.text = next;
    if (next == knowledge.profession) return;
    unawaited(_updateKnowledge(knowledge.copyWith(profession: next)));
  }

  Future<void> _shuffle() async {
    if (_shuffling) return;
    setState(() => _shuffling = true);
    try {
      await _notifier.shuffleKnowledge();
    } on StateError catch (error) {
      _setFeedback(error.message == 'KNOWLEDGE_SHUFFLE_LIMIT' ? '今天的换卡次数已用完' : '暂时没有其他题目可换');
    } finally {
      if (mounted) setState(() => _shuffling = false);
    }
  }

  Future<void> _replenishPool() async {
    if (_replenishing) return;
    setState(() => _replenishing = true);
    try {
      final added = await _notifier.replenishKnowledgePoolNow();
      _setFeedback('新增 $added 条题目');
    } on StateError catch (error) {
      _setFeedback(error.message == 'PROVIDER_MISSING' ? '没有可用的模型服务' : '暂时无法补充题库');
    } catch (error) {
      _setFeedback('补充失败，${_replenishReason(error.toString())}');
    } finally {
      if (mounted) setState(() => _replenishing = false);
    }
  }

  String _replenishReason(String error) {
    if (error.contains('PROVIDER_MISSING')) return '没有可用的模型服务';
    if (error.contains('MODEL_OUTPUT_NOT_JSON') || error.contains('MODEL_OUTPUT_EMPTY')) return '模型返回的内容无法解析';
    if (error.contains('MODEL_TIMEOUT')) return '模型响应超时';
    return error;
  }

  String _poolStatusLabel(KnowledgePoolState pool, {required bool hasProviders}) {
    final error = pool.lastReplenishError;
    if (error != null) return '上次补充失败，${_replenishReason(error)}';
    final at = pool.lastReplenishAt == null ? null : DateTime.tryParse(pool.lastReplenishAt!);
    if (at == null) {
      return hasProviders ? '还没有补充过。题库变少或超过一周时会自动补充一批。' : '添加模型供应商后可自动补充新题。';
    }
    final when =
        '${at.month}/${at.day} ${at.hour.toString().padLeft(2, '0')}:${at.minute.toString().padLeft(2, '0')}';
    return '上次补充于 $when。题库不足或超过一周时会自动补充。';
  }

  Future<void> _pickTime() async {
    final p = DawnPalette.of(context);
    final parts = _prefs.trigger.timeOfDay.split(':').map(int.parse).toList();
    var picked = DateTime(2000, 1, 1, parts[0], parts[1]);
    var confirmed = false;
    await showCupertinoModalPopup<void>(
      context: context,
      builder: (ctx) => Container(
        height: 300,
        decoration: BoxDecoration(
          color: p.cardBg,
          borderRadius: const BorderRadius.vertical(top: Radius.circular(14)),
        ),
        child: SafeArea(
          top: false,
          child: Column(
            children: [
              Row(
                mainAxisAlignment: MainAxisAlignment.spaceBetween,
                children: [
                  CupertinoButton(onPressed: () => Navigator.pop(ctx), child: const Text('取消')),
                  CupertinoButton(
                    onPressed: () {
                      confirmed = true;
                      Navigator.pop(ctx);
                    },
                    child: const Text('完成'),
                  ),
                ],
              ),
              Expanded(
                child: CupertinoDatePicker(
                  mode: CupertinoDatePickerMode.time,
                  use24hFormat: true,
                  initialDateTime: picked,
                  onDateTimeChanged: (value) => picked = value,
                ),
              ),
            ],
          ),
        ),
      ),
    );
    if (!confirmed || !mounted) return;
    final timeOfDay = '${picked.hour.toString().padLeft(2, '0')}:${picked.minute.toString().padLeft(2, '0')}';
    await _update(_prefs.copyWith(trigger: DailySuggestionTrigger.time(timeOfDay)));
  }

  void _useFirstOpen() {
    final prefs = _prefs;
    if (prefs.trigger.kind == DailySuggestionTriggerKind.firstOpen) return;
    final trigger = DailySuggestionTrigger.firstOpen(timeOfDay: prefs.trigger.timeOfDay);
    unawaited(_update(prefs.copyWith(trigger: trigger)));
  }

  Future<void> _pickModel() async {
    final prefs = _prefs;
    await showModelPickerSheet(
      context,
      title: '选择生成模型',
      cachedConfig: ref.read(providersProvider).value,
      onAddProvider: () => Navigator.of(context).push(cupertinoRoute(const ProvidersPage())),
      selectedProviderId: prefs.providerId,
      selectedModel: prefs.modelId,
      onSelected: (providerId, model, _) {
        unawaited(_update(_prefs.copyWith(providerId: providerId, modelId: model)));
      },
    );
  }

  Future<void> _generateNow() async {
    if (_generating) return;
    setState(() => _generating = true);
    try {
      await _notifier.generateNow();
      if (!mounted) return;
      final state = ref.read(dailySuggestionsProvider);
      // 今日随机卡可能是生成题;只统计本次请求产出的条目。
      final count =
          state.daily.length +
          state.knowledge.where((item) => item.source == 'llm' && !item.isRandomKnowledge).length;
      _setFeedback(state.lastGeneration?.status == 'failed' ? '生成失败，请查看生成状态' : '已生成 $count 条推荐');
    } on StateError catch (error) {
      _setFeedback(
        error.message == 'DAILY_SUGGESTIONS_REFRESH_LIMIT' ? '今天的手动生成次数已用完' : '生成失败，${error.message}',
      );
    } catch (error) {
      _setFeedback('生成失败，$error');
    } finally {
      if (mounted) setState(() => _generating = false);
    }
  }

  String _statusLabel(DailySuggestionState state) {
    final last = state.lastGeneration;
    if (last == null) return '尚未生成';
    final at = DateTime.tryParse(last.at);
    final when = at == null
        ? last.date
        : '${at.month}/${at.day} ${at.hour.toString().padLeft(2, '0')}:${at.minute.toString().padLeft(2, '0')}';
    switch (last.status) {
      case 'ok':
        return '上次生成于 $when';
      case 'partial':
        return '$when 仅生成部分推荐';
      default:
        final reason = switch (last.error) {
          'PROVIDER_MISSING' => '没有可用的模型服务',
          _ when (last.error ?? '').contains('MODEL_OUTPUT_NOT_JSON') => '模型返回的内容无法解析',
          _ when (last.error ?? '').contains('MODEL_TIMEOUT') => '模型响应超时',
          _ => last.error ?? '未知错误',
        };
        return '$when 生成失败，$reason';
    }
  }

  String _modelLabel(DailySuggestionPreferences prefs) {
    if (prefs.providerId == null) return '跟随默认';
    final config = ref.watch(providersProvider).value;
    var providerName = prefs.providerId!;
    if (config != null) {
      for (final raw in (config['providers'] as List? ?? const []).whereType<Map>()) {
        if (raw['id'] == prefs.providerId && raw['name'] is String) {
          providerName = raw['name'] as String;
          break;
        }
      }
    }
    return '$providerName · ${prefs.modelId ?? '默认模型'}';
  }

  @override
  Widget build(BuildContext context) {
    final p = DawnPalette.of(context);
    final state = ref.watch(dailySuggestionsProvider);
    final prefs = state.preferences;
    final config = ref.watch(providersProvider).value;
    final hasProviders = config == null || (config['providers'] as List? ?? const []).isNotEmpty;
    if (!_professionSeeded && state.loaded) {
      _professionSeeded = true;
      _professionCtrl.text = prefs.knowledge.profession;
    }

    return SettingsSubPage(
      title: '每日推荐',
      child: !state.loaded
          ? const Center(child: CupertinoActivityIndicator())
          : Stack(
              children: [
                SingleChildScrollView(
                  keyboardDismissBehavior: ScrollViewKeyboardDismissBehavior.onDrag,
                  padding: const EdgeInsets.only(top: 10, bottom: 32),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    spacing: 14,
                    children: [
                      _dailySection(prefs),
                      _knowledgeSection(state, hasProviders),
                      if (prefs.needsModel) _generationSection(state, hasProviders),
                      Padding(
                        padding: const EdgeInsets.symmetric(horizontal: 21),
                        child: Text(
                          '在「工具库 → 每日推荐」查看卡片。关闭后保留你的设置。',
                          style: TextStyle(fontSize: 12.5, color: p.ink2),
                        ),
                      ),
                    ],
                  ),
                ),
                if (_feedback != null)
                  Positioned(
                    bottom: 12,
                    left: 20,
                    right: 20,
                    child: IgnorePointer(
                      child: Center(
                        child: Container(
                          padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 10),
                          decoration: BoxDecoration(color: p.ink, borderRadius: BorderRadius.circular(16)),
                          child: Semantics(
                            liveRegion: true,
                            child: Text(_feedback!, style: TextStyle(fontSize: 13, color: p.cardBg)),
                          ),
                        ),
                      ),
                    ),
                  ),
              ],
            ),
    );
  }

  Widget _dailySection(DailySuggestionPreferences prefs) {
    return _AnimatedSection(
      footer: '开启后每天调用一次模型，约消耗 2,000 至 4,000 个词元。',
      children: [
        _SwitchRow(
          icon: CupertinoIcons.lightbulb_fill,
          iconColor: iosIndigo,
          title: '个性化推荐',
          subtitle: prefs.enabled
              ? '已选 ${prefs.types.length} 类 · 每类 ${prefs.countPerType} 条'
              : '根据近期会话和应用推荐新想法',
          value: prefs.enabled,
          onChanged: _notifier.setEnabled,
        ),
        if (prefs.enabled) ...[
          _Disclosure(
            title: '推荐类型',
            summary: prefs.types.map((t) => suggestionTypeCopy[t]!.label).join('、'),
            children: [
              for (final type in SuggestionType.values)
                _Choice(
                  title: suggestionTypeCopy[type]!.label,
                  detail: suggestionTypeCopy[type]!.description.replaceAll(',', '，'),
                  selected: prefs.types.contains(type),
                  onTap: () => _toggleType(type),
                ),
            ],
          ),
          _CountRow(
            title: '每类条数',
            value: prefs.countPerType,
            options: DailySuggestionPreferences.countOptions,
            onChanged: (n) => _update(_prefs.copyWith(countPerType: n)),
          ),
        ],
      ],
    );
  }

  Color get _knowledgeColor =>
      DawnPalette.of(context).isDark ? const Color(0xff76dbca) : const Color(0xff087366);

  Widget _knowledgeSection(DailySuggestionState state, bool hasProviders) {
    final prefs = state.preferences;
    final knowledge = prefs.knowledge;
    final count = knowledge.sources.fold(
      0,
      (n, source) => n + (source.needsModel ? knowledge.countPerSource : 1),
    );
    final hasRandom = knowledge.sources.contains(KnowledgeSource.random);
    final pool = state.knowledgePool;
    final replenishing = _replenishing || pool.replenishing;
    return _AnimatedSection(
      footer: knowledge.needsModel ? '每天调用一次模型，发送已填写的兴趣与职业。' : null,
      children: [
        _SwitchRow(
          icon: CupertinoIcons.book_fill,
          iconColor: _knowledgeColor,
          title: '知识探索',
          subtitle: knowledge.enabled
              ? (knowledge.needsModel ? '已选 ${knowledge.sources.length} 个来源 · 每天 $count 条' : '每天从本地题库抽取 1 条')
              : '每天了解一个新话题',
          value: knowledge.enabled,
          onChanged: (value) => _updateKnowledge(_prefs.knowledge.copyWith(enabled: value)),
        ),
        if (knowledge.enabled) ...[
          _Disclosure(
            title: '知识来源',
            summary: knowledge.sources.map((source) => source.label).join('、'),
            children: [
              for (final source in KnowledgeSource.values)
                _Choice(
                  title: source.label,
                  detail: switch (source) {
                    KnowledgeSource.random => '每天从本地题库抽取 1 条，无需模型。',
                    KnowledgeSource.crossDiscipline => '了解工作之外的学科与故事。',
                    KnowledgeSource.workDomain => '深挖本领域的原理与冷知识。',
                    KnowledgeSource.interest => '围绕你填写的主题推荐。',
                  },
                  selected: knowledge.sources.contains(source),
                  onTap: !source.needsModel || hasProviders || knowledge.sources.contains(source)
                      ? () => _toggleSource(source)
                      : null,
                ),
              if (!hasProviders)
                _modelRow(prefs, false)
              else if (!knowledge.needsModel)
                const _Note('其他来源会将已填写的兴趣与职业发送给模型。'),
            ],
          ),
          if (knowledge.needsModel) ...[
            _CountRow(
              title: '每个来源生成条数',
              value: knowledge.countPerSource,
              options: const [1, 2],
              onChanged: (n) => _updateKnowledge(_prefs.knowledge.copyWith(countPerSource: n)),
            ),
            _profile(knowledge),
          ],
          if (hasRandom) ...[
            if (state.randomKnowledge case final item?) _preview(item, state.knowledgeShuffleRemaining),
            _Disclosure(
              key: const ValueKey('pool'),
              title: '随机题库',
              summary: '${pool.builtin + pool.generated} 条 · 近 30 天未看 ${pool.unseen} 条',
              children: [
                _Note(
                  '内置 ${pool.builtin} 条，模型补充 ${pool.generated} 条。'
                  '${_poolStatusLabel(pool, hasProviders: hasProviders)}',
                  warning: pool.lastReplenishError != null,
                ),
                // Random draws work offline. Replenishment alone uses this model
                // when both scheduled model-backed features are off.
                if (!prefs.needsModel) _modelRow(prefs, hasProviders),
                if (hasProviders)
                  CupertinoButton(
                    onPressed: replenishing ? null : _replenishPool,
                    child: Text(replenishing ? '补充中…' : '补充题库'),
                  ),
              ],
            ),
          ],
        ],
      ],
    );
  }

  Widget _profile(KnowledgePreferences knowledge) {
    final p = DawnPalette.of(context);
    final needsInterests =
        knowledge.sources.contains(KnowledgeSource.interest) && knowledge.interests.isEmpty;
    final fieldStyle = TextStyle(color: p.ink, fontSize: 14);
    final fill = BoxDecoration(color: p.groupedBg, borderRadius: BorderRadius.circular(11));
    return Padding(
      padding: const EdgeInsets.all(14),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        spacing: 9,
        children: [
          Text('我想学的主题 · ${knowledge.interests.length}/$knowledgeMaxInterests', style: fieldStyle),
          if (knowledge.interests.isNotEmpty)
            Wrap(
              spacing: 6,
              runSpacing: 6,
              children: [
                for (final interest in knowledge.interests)
                  CupertinoButton(
                    padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
                    minimumSize: const Size(0, 32),
                    color: p.indigo.withValues(alpha: .12),
                    borderRadius: BorderRadius.circular(14),
                    onPressed: () => _removeInterest(interest),
                    child: Row(
                      mainAxisSize: MainAxisSize.min,
                      spacing: 6,
                      children: [
                        Flexible(
                          child: Text(interest, style: TextStyle(color: p.indigo, fontSize: 13)),
                        ),
                        Icon(CupertinoIcons.xmark, size: 12, color: p.indigo, semanticLabel: '移除'),
                      ],
                    ),
                  ),
              ],
            ),
          if (knowledge.interests.length < knowledgeMaxInterests)
            CupertinoTextField(
              controller: _interestCtrl,
              focusNode: _interestFocus,
              placeholder: '例如天文学',
              style: fieldStyle,
              maxLength: knowledgeInterestMaxLength,
              textInputAction: TextInputAction.done,
              onSubmitted: (_) => _addInterest(),
              onTapOutside: (_) => _interestFocus.unfocus(),
              padding: const EdgeInsets.all(12),
              decoration: fill,
              suffix: CupertinoButton(
                padding: const EdgeInsets.symmetric(horizontal: 12),
                onPressed: _addInterest,
                child: Text('添加', style: TextStyle(fontSize: 14, color: p.indigo)),
              ),
            ),
          if (needsInterests)
            Text('请添加一个主题，以便生成「我想学的」卡片。', style: TextStyle(fontSize: 12.5, color: p.indigo)),
          Text('职业 / 领域（选填）', style: fieldStyle),
          CupertinoTextField(
            controller: _professionCtrl,
            focusNode: _professionFocus,
            placeholder: '例如独立开发者',
            style: fieldStyle,
            maxLength: knowledgeProfessionMaxLength,
            textInputAction: TextInputAction.done,
            onSubmitted: (_) => _commitProfession(),
            onTapOutside: (_) => _professionFocus.unfocus(),
            padding: const EdgeInsets.all(12),
            decoration: fill,
          ),
        ],
      ),
    );
  }

  Widget _preview(WorkSuggestion item, int remaining) {
    final p = DawnPalette.of(context);
    final accent = _knowledgeColor;
    final discipline = item.knowledge?.disciplineLabel;
    return Container(
      padding: const EdgeInsets.fromLTRB(15, 3, 15, 14),
      color: accent.withValues(alpha: .06),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        spacing: 4,
        children: [
          Row(
            children: [
              Expanded(
                child: Text(
                  ['今日知识', if (discipline != null && discipline.isNotEmpty) discipline].join(' · '),
                  style: TextStyle(fontSize: 12.5, color: accent, fontWeight: FontWeight.w600),
                ),
              ),
              CupertinoButton(
                padding: const EdgeInsets.only(left: 8),
                onPressed: remaining > 0 && !_shuffling ? _shuffle : null,
                child: Row(
                  mainAxisSize: MainAxisSize.min,
                  spacing: 5,
                  children: [
                    if (_shuffling)
                      const CupertinoActivityIndicator(radius: 7)
                    else if (remaining > 0)
                      Icon(CupertinoIcons.arrow_2_circlepath, size: 15, color: accent),
                    Text(
                      remaining > 0 ? '换一张 · 余 $remaining 次' : '明天再换',
                      semanticsLabel: remaining > 0 ? '换一张，今天还可换 $remaining 次' : null,
                      style: TextStyle(fontSize: 12.5, color: remaining > 0 ? accent : p.ink2),
                    ),
                  ],
                ),
              ),
            ],
          ),
          Text(
            item.title,
            style: TextStyle(fontSize: 15, fontWeight: FontWeight.w600, height: 1.35, color: p.ink),
          ),
          if (item.description.isNotEmpty)
            Text(item.description, style: TextStyle(fontSize: 13, height: 1.4, color: p.ink2)),
        ],
      ),
    );
  }

  Widget _modelRow(DailySuggestionPreferences prefs, bool hasProviders) => IosRow(
    icon: CupertinoIcons.cloud_fill,
    iconColor: iosIndigo,
    title: hasProviders ? '生成模型' : '添加模型供应商',
    subtitle: hasProviders ? _modelLabel(prefs) : '添加后即可生成推荐或补充题库',
    onTap: hasProviders
        ? _pickModel
        : () => Navigator.of(context).push(cupertinoRoute(const ProvidersPage())),
  );

  Widget _generationSection(DailySuggestionState state, bool hasProviders) {
    final p = DawnPalette.of(context);
    final prefs = state.preferences;
    final scope = prefs.context;
    final scheduled = prefs.trigger.kind == DailySuggestionTriggerKind.time;
    final sharing = [
      if (scope.lightApps) '轻应用',
      if (scope.conversationTitles) '会话标题',
      if (prefs.enabled && scope.documents) '文档名',
    ];
    final generating = _generating || state.generating;
    // Until today's first generation, a recent batch can still be displayed.
    final now = ref.read(dailySuggestionDepsProvider).now?.call() ?? DateTime.now();
    final last = state.lastGeneration;
    final remaining = last?.date == formatLocalDate(now) ? last?.manualRefreshRemaining : null;
    return _AnimatedSection(
      header: '生成设置',
      children: [
        _modelRow(prefs, hasProviders),
        _Disclosure(
          title: '生成时间',
          summary: scheduled ? '每天 ${prefs.trigger.timeOfDay}' : '每天首次打开',
          children: [
            _Choice(title: '每天首次打开', selected: !scheduled, onTap: _useFirstOpen),
            _Choice(
              title: scheduled ? '固定时间 · ${prefs.trigger.timeOfDay}' : '固定时间',
              selected: scheduled,
              onTap: _pickTime,
            ),
            const _Note('错过固定时间后，下次打开应用时补生成。'),
          ],
        ),
        _Disclosure(
          title: '共享信息',
          summary: sharing.isEmpty ? '均未选择' : sharing.join('、'),
          children: [
            _SwitchRow(
              icon: CupertinoIcons.square_grid_2x2_fill,
              iconColor: iosBlue,
              title: '轻应用列表',
              subtitle: '仅应用名称，不含代码',
              value: scope.lightApps,
              onChanged: (value) =>
                  _update(_prefs.copyWith(context: _prefs.context.copyWith(lightApps: value))),
            ),
            _SwitchRow(
              icon: CupertinoIcons.chat_bubble_2_fill,
              iconColor: iosTeal,
              title: '会话标题',
              subtitle: '最近 20 条，不含消息内容',
              value: scope.conversationTitles,
              onChanged: (value) =>
                  _update(_prefs.copyWith(context: _prefs.context.copyWith(conversationTitles: value))),
            ),
            if (prefs.enabled)
              _SwitchRow(
                icon: CupertinoIcons.doc_text_fill,
                iconColor: iosOrange,
                title: '已导入文档',
                subtitle: '仅文件名，不含正文',
                value: scope.documents,
                onChanged: (value) =>
                    _update(_prefs.copyWith(context: _prefs.context.copyWith(documents: value))),
              ),
            _Note(prefs.enabled ? '勾选的信息会发送给模型。个性化推荐还会参考技能、MCP 服务名称和定时任务、群组数量。' : '勾选的信息会随知识探索请求发送给模型。'),
          ],
        ),
        Padding(
          padding: const EdgeInsets.all(14),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            spacing: 10,
            children: [
              Text(
                _statusLabel(state),
                style: TextStyle(
                  fontSize: 13,
                  height: 1.4,
                  color: state.lastGeneration?.status == 'failed' ? iosRed : p.ink2,
                ),
              ),
              CupertinoButton.filled(
                padding: const EdgeInsets.symmetric(vertical: 10),
                onPressed: generating || remaining == 0 || !hasProviders ? null : _generateNow,
                child: Text(
                  generating
                      ? '生成中…'
                      : remaining == 0
                      ? '今日次数已用完'
                      : '立即生成',
                ),
              ),
              if (remaining != null && remaining > 0)
                Text(
                  '今天还可手动生成 $remaining 次',
                  textAlign: TextAlign.center,
                  style: TextStyle(fontSize: 12.5, color: p.ink2),
                ),
            ],
          ),
        ),
      ],
    );
  }
}

class _AnimatedSection extends StatelessWidget {
  const _AnimatedSection({required this.children, this.header, this.footer});

  final String? header;
  final String? footer;
  final List<Widget> children;

  @override
  Widget build(BuildContext context) => AnimatedSize(
    duration: MediaQuery.disableAnimationsOf(context) ? Duration.zero : const Duration(milliseconds: 240),
    curve: Curves.easeOutCubic,
    alignment: Alignment.topCenter,
    child: IosSection(header: header, footer: footer, children: children),
  );
}

class _Disclosure extends StatefulWidget {
  const _Disclosure({super.key, required this.title, required this.summary, required this.children});

  final String title;
  final String summary;
  final List<Widget> children;

  @override
  State<_Disclosure> createState() => _DisclosureState();
}

class _DisclosureState extends State<_Disclosure> {
  bool _expanded = false;

  @override
  Widget build(BuildContext context) {
    final p = DawnPalette.of(context);
    return Column(
      children: [
        Semantics(
          expanded: _expanded,
          child: CupertinoButton(
            padding: const EdgeInsets.symmetric(horizontal: 15, vertical: 12),
            onPressed: () => setState(() => _expanded = !_expanded),
            child: Row(
              spacing: 8,
              children: [
                Text(widget.title, style: TextStyle(fontSize: 14.5, color: p.ink)),
                Expanded(
                  child: Text(
                    widget.summary,
                    textAlign: TextAlign.end,
                    maxLines: 2,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(fontSize: 13, color: p.ink2),
                  ),
                ),
                AnimatedRotation(
                  turns: _expanded ? .5 : 0,
                  duration: MediaQuery.disableAnimationsOf(context)
                      ? Duration.zero
                      : const Duration(milliseconds: 200),
                  child: Icon(CupertinoIcons.chevron_down, size: 14, color: p.ink2),
                ),
              ],
            ),
          ),
        ),
        if (_expanded) ...widget.children,
      ],
    );
  }
}

class _Choice extends StatelessWidget {
  const _Choice({required this.title, this.detail, required this.selected, required this.onTap});

  final String title;
  final String? detail;
  final bool selected;
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) {
    final p = DawnPalette.of(context);
    return Semantics(
      checked: selected,
      child: CupertinoButton(
        onPressed: onTap,
        padding: const EdgeInsets.symmetric(horizontal: 15, vertical: 9),
        child: Row(
          spacing: 12,
          children: [
            Icon(
              selected ? CupertinoIcons.checkmark_circle_fill : CupertinoIcons.circle,
              size: 21,
              color: selected ? p.indigo : p.ink3,
            ),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                spacing: 3,
                children: [
                  Text(title, style: TextStyle(fontSize: 14.5, color: onTap == null ? p.ink3 : p.ink)),
                  if (detail != null)
                    Text(detail!, style: TextStyle(fontSize: 12.5, height: 1.4, color: p.ink2)),
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }
}

class _CountRow extends StatelessWidget {
  const _CountRow({required this.title, required this.value, required this.options, required this.onChanged});

  final String title;
  final int value;
  final List<int> options;
  final ValueChanged<int> onChanged;

  @override
  Widget build(BuildContext context) {
    final p = DawnPalette.of(context);
    return Padding(
      padding: const EdgeInsets.symmetric(horizontal: 15, vertical: 9),
      child: Row(
        spacing: 8,
        children: [
          Expanded(
            child: Text(title, style: TextStyle(fontSize: 14.5, color: p.ink)),
          ),
          CupertinoSlidingSegmentedControl<int>(
            groupValue: value,
            children: {
              for (final n in options)
                n: SizedBox(
                  width: 30,
                  child: Text(
                    '$n',
                    semanticsLabel: '$n 条',
                    textAlign: TextAlign.center,
                    style: TextStyle(fontSize: 14, color: p.ink),
                  ),
                ),
            },
            onValueChanged: (n) {
              if (n != null && n != value) onChanged(n);
            },
          ),
        ],
      ),
    );
  }
}

class _Note extends StatelessWidget {
  const _Note(this.text, {this.warning = false});
  final String text;
  final bool warning;

  @override
  Widget build(BuildContext context) => Padding(
    padding: const EdgeInsets.fromLTRB(15, 4, 15, 12),
    child: Text(
      text,
      style: TextStyle(fontSize: 12.5, height: 1.45, color: warning ? iosRed : DawnPalette.of(context).ink2),
    ),
  );
}

class _SwitchRow extends StatelessWidget {
  const _SwitchRow({
    required this.icon,
    required this.iconColor,
    required this.title,
    required this.value,
    required this.onChanged,
    this.subtitle,
  });

  final IconData icon;
  final Color iconColor;
  final String title;
  final String? subtitle;
  final bool value;
  final ValueChanged<bool> onChanged;

  @override
  Widget build(BuildContext context) {
    return IosRow(
      icon: icon,
      iconColor: iconColor,
      title: title,
      subtitle: subtitle,
      trailing: CupertinoSwitch(activeTrackColor: iosGreen, value: value, onChanged: onChanged),
      onTap: () => onChanged(!value),
    );
  }
}
