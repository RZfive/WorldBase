import 'package:flutter/cupertino.dart';
import 'package:flutter/services.dart';

import '../../core/glass.dart';
import '../../core/providers.dart';
import '../../core/workbench.dart';

/// Chats, the model picker and settings all edit the same Harness record.
Future<ProviderEntry?> showProviderEditor(
  BuildContext context, {
  ProviderEntry? existing,
}) => Navigator.of(context).push<ProviderEntry>(
  CupertinoPageRoute(
    builder: (_) => _ProviderEditor(existing: existing),
    fullscreenDialog: true,
  ),
);

class _ProviderEditor extends StatefulWidget {
  const _ProviderEditor({this.existing});
  final ProviderEntry? existing;
  @override
  State<_ProviderEditor> createState() => _ProviderEditorState();
}

class _ProviderEditorState extends State<_ProviderEditor> {
  ProviderEntry? get existing => widget.existing;
  late final _name = TextEditingController(text: existing?.name);
  late final _url = TextEditingController(text: existing?.baseUrl);
  late final _secret = TextEditingController(text: existing?.apiKey);
  late String _protocol = providerProtocol(existing?.apiProtocol);
  late bool _thinking = existing?.enableThinking ?? false;
  bool _reveal = false;
  final _models = <ModelInfo>[];
  late ModelInfo _default;
  bool _saving = false;
  String? _error;
  bool _fetching = false;
  final _scroll = ScrollController();
  final _modelAnchor = GlobalKey();

  @override
  void initState() {
    super.initState();
    for (final m in existing?.models ?? const <ModelInfo>[]) {
      _models.add(ModelInfo.fromJson(m.toJson()));
    }
    if (_models.isEmpty) _models.add(_blank());
    _default =
        _models.where((m) => m.id == existing?.activeModel).firstOrNull ??
        _models.first;
  }

  ModelInfo _blank() => ModelInfo(id: '', contextWindowK: 128);

  @override
  void dispose() {
    _name.dispose();
    _url.dispose();
    _secret.dispose();
    _scroll.dispose();
    super.dispose();
  }

  Uri? _validateAddress() {
    final base = Uri.tryParse(_url.text.trim());
    if (base == null ||
        !base.hasAuthority ||
        base.host.isEmpty ||
        !const ['https', 'http'].contains(base.scheme) ||
        base.userInfo.isNotEmpty ||
        base.hasFragment ||
        base.hasQuery ||
        base.host.contains('%')) {
      setState(() => _error = '请填写有效的 Base URL。');
      return null;
    }
    return base;
  }

  void _clearError([String? _]) {
    if (_error != null) setState(() => _error = null);
  }

  /// A changed destination never silently receives the retained credential.
  Future<bool> _confirmDestination(Uri url) async {
    final old = Uri.tryParse(existing?.baseUrl ?? '');
    if (_secret.text.isEmpty ||
        _secret.text != existing?.apiKey ||
        (old != null &&
            old.scheme == url.scheme &&
            old.host == url.host &&
            old.port == url.port)) {
      return true;
    }
    return await showCupertinoDialog<bool>(
          context: context,
          builder: (ctx) => CupertinoAlertDialog(
            title: const Text('继续使用已有密钥？'),
            content: Text('服务地址已更改。继续后，已有 API Key 会用于 ${url.origin}。'),
            actions: [
              CupertinoDialogAction(
                onPressed: () => Navigator.pop(ctx, false),
                child: const Text('取消'),
              ),
              CupertinoDialogAction(
                onPressed: () => Navigator.pop(ctx, true),
                child: const Text('继续'),
              ),
            ],
          ),
        ) ??
        false;
  }

  Future<void> _save() async {
    if (_saving || _fetching) return;
    FocusScope.of(context).unfocus();
    final url = _validateAddress();
    if (url == null) return;
    if (_protocol.isEmpty && _secret.text.trim().isEmpty) {
      setState(() => _error = '自动检测需要 API Key。无密钥服务可手动选择接口。');
      return;
    }
    final valid = _models.where((m) => m.id.trim().isNotEmpty).toList();
    if (valid.isEmpty) {
      setState(() => _error = '请填写模型 ID，或从服务获取模型。');
      _revealModels();
      return;
    }
    final ids = valid.map((m) => m.id.trim()).toSet();
    if (ids.length != valid.length) {
      setState(() => _error = '模型 ID 重复，请检查模型列表。');
      _revealModels();
      return;
    }
    if (!await _confirmDestination(url) || !mounted) return;
    final entry = ProviderEntry(
      id: existing?.id ?? 'p-${DateTime.now().millisecondsSinceEpoch}',
      name: _name.text.trim().isEmpty ? url.host : _name.text.trim(),
      baseUrl: _url.text.trim(),
      apiKey: _secret.text.trim(),
      apiProtocol: _protocol,
      models: [
        for (final m in valid) ModelInfo.fromJson(m.toJson())..id = m.id.trim(),
      ],
      activeModel: valid.contains(_default)
          ? _default.id.trim()
          : valid.first.id.trim(),
      temperature: existing?.temperature,
      enableThinking: _thinking,
      imageGeneration: valid.any((m) => m.imageGeneration),
    );
    setState(() {
      _saving = true;
      _error = null;
    });
    try {
      if (_protocol.isEmpty) {
        final detected = await HarnessClient.instance.detectProviderProtocol(
          baseUrl: entry.baseUrl,
          apiKey: entry.apiKey,
          model: entry.activeModel,
        );
        if (!mounted) return;
        if (detected == null) {
          setState(() => _error = '未检测到可用接口，请核对地址、密钥和模型，或手动选择接口。');
          return;
        }
        entry.apiProtocol = detected;
      }
      for (final model in entry.models) {
        if (!model.supportsPersistentReasoning(entry.apiProtocol)) {
          model.persistentReasoning = false;
        }
      }
      await HarnessClient.instance.saveProvider(entry);
      if (mounted) Navigator.of(context).pop(entry);
    } catch (_) {
      if (mounted) setState(() => _error = '保存失败，请检查模型配置和本机引擎。');
    } finally {
      if (mounted) setState(() => _saving = false);
    }
  }

  Future<void> _fetch() async {
    if (_saving || _fetching) return;
    FocusScope.of(context).unfocus();
    final uri = _validateAddress();
    if (uri == null || !await _confirmDestination(uri) || !mounted) return;
    final address = _url.text.trim();
    final key = _secret.text.trim();
    final protocol = _protocol;
    setState(() {
      _fetching = true;
      _error = null;
    });
    try {
      final results = await HarnessClient.instance.fetchProviderModels(
        baseUrl: address,
        apiKey: key,
        apiProtocol: protocol,
      );
      if (!mounted ||
          _url.text.trim() != address ||
          _secret.text.trim() != key ||
          _protocol != protocol) {
        return;
      }
      final existingIds = _models.map((m) => m.id.trim()).toSet();
      final available = results
          .where((id) => !existingIds.contains(id))
          .toList();
      if (available.isEmpty) {
        setState(
          () =>
              _error = results.isEmpty ? '未获取到模型，可以手动输入模型 ID。' : '该服务的模型已全部添加。',
        );
        return;
      }
      final selected = await showCupertinoModalPopup<List<String>>(
        context: context,
        builder: (_) => _ModelSelector(ids: available),
      );
      if (!mounted || selected == null || selected.isEmpty) return;
      setState(() {
        _models.removeWhere((m) => m.id.trim().isEmpty);
        _models.addAll(
          selected.map((id) => ModelInfo(id: id, contextWindowK: 128)),
        );
        if (!_models.contains(_default)) _default = _models.first;
        _error = null;
      });
    } catch (_) {
      if (mounted) setState(() => _error = '获取失败，请核对地址与密钥，或手动填写模型 ID。');
    } finally {
      if (mounted) setState(() => _fetching = false);
    }
  }

  void _revealModels() {
    final section = _modelAnchor.currentContext;
    if (section != null) {
      Scrollable.ensureVisible(
        section,
        duration: workbenchMotion(context, 240),
        curve: Curves.easeOutCubic,
        alignment: .1,
      );
    }
  }

  Future<void> _chooseProtocol() async {
    FocusScope.of(context).unfocus();
    final selected = await showCupertinoModalPopup<String>(
      context: context,
      builder: (_) => _ProtocolOptions(current: _protocol),
    );
    if (selected != null && mounted) {
      setState(() {
        _protocol = selected;
        _error = null;
      });
    }
  }

  Future<void> _details(ModelInfo? model) async {
    FocusScope.of(context).unfocus();
    final result = await Navigator.of(context).push<_ModelEdit>(
      CupertinoPageRoute(
        builder: (_) => _ModelDetails(
          source: model ?? _blank(),
          adding: model == null,
          protocol: _protocol,
          isDefault: model == _default || _default.id.trim().isEmpty,
          existingIds: _models
              .where((m) => m != model)
              .map((m) => m.id.trim())
              .toSet(),
        ),
      ),
    );
    if (!mounted || result == null) return;
    setState(() {
      if (result.remove) {
        _models.remove(model);
        if (_models.isEmpty) _models.add(_blank());
        if (_default == model) _default = _models.first;
      } else {
        final updated = result.value;
        if (model != null) {
          _models[_models.indexOf(model)] = updated;
        } else {
          _models.removeWhere((m) => m.id.trim().isEmpty);
          _models.add(updated);
        }
        if (result.makeDefault ||
            _default == model ||
            !_models.contains(_default)) {
          _default = updated;
        }
      }
      _error = null;
    });
  }

  @override
  Widget build(BuildContext context) {
    final p = DawnPalette.of(context);
    final connection = Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        const WorkbenchCaption('服务连接'),
        WorkbenchPanel(
          child: Column(
            children: [
              _InputRow(
                label: '名称',
                hint: '选填，默认使用域名',
                controller: _name,
                onChanged: _clearError,
              ),
              const WorkbenchDivider(),
              _InputRow(
                label: 'Base URL',
                hint: 'https://api.example.com/v1',
                controller: _url,
                keyboard: TextInputType.url,
                onChanged: _clearError,
                fieldKey: 'provider-url',
              ),
              const WorkbenchDivider(),
              _InputRow(
                label: 'API Key',
                hint: '输入密钥',
                controller: _secret,
                secret: !_reveal,
                onChanged: _clearError,
                fieldKey: 'provider-key',
                action: WorkbenchButton(
                  label: _reveal ? '隐藏密钥' : '显示密钥',
                  onTap: () => setState(() => _reveal = !_reveal),
                  child: Icon(
                    _reveal ? CupertinoIcons.eye_slash : CupertinoIcons.eye,
                    size: 18,
                    color: p.ink2,
                  ),
                ),
              ),
              const WorkbenchDivider(),
              CupertinoButton(
                key: const ValueKey('provider-protocol'),
                padding: const EdgeInsets.symmetric(
                  horizontal: 16,
                  vertical: 14,
                ),
                onPressed: _chooseProtocol,
                child: Row(
                  children: [
                    Text('接口类型', style: TextStyle(fontSize: 15, color: p.ink)),
                    const SizedBox(width: 12),
                    Expanded(
                      child: Text(
                        protocolLabel(_protocol),
                        textAlign: TextAlign.right,
                        style: TextStyle(
                          fontSize: 14,
                          color: p.indigo,
                          fontWeight: FontWeight.w500,
                        ),
                      ),
                    ),
                    const SizedBox(width: 6),
                    Icon(
                      CupertinoIcons.chevron_up_chevron_down,
                      size: 13,
                      color: p.ink2,
                    ),
                  ],
                ),
              ),
            ],
          ),
        ),
        AnimatedSize(
          duration: workbenchMotion(context, 175),
          alignment: Alignment.topLeft,
          child: _protocol.isEmpty
              ? Padding(
                  padding: const EdgeInsets.fromLTRB(6, 9, 6, 0),
                  child: Text(
                    '保存时会向默认模型发送简短请求，检测可用接口。',
                    style: TextStyle(
                      fontSize: 12.5,
                      height: 1.5,
                      color: p.ink2,
                    ),
                  ),
                )
              : const SizedBox.shrink(),
        ),
      ],
    );
    final models = Column(
      key: _modelAnchor,
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        WorkbenchCaption(
          '模型',
          action: WorkbenchButton(
            label: '获取模型',
            onTap: _fetching ? null : _fetch,
            child: Row(
              mainAxisSize: MainAxisSize.min,
              children: [
                if (_fetching)
                  const CupertinoActivityIndicator(radius: 7)
                else
                  Icon(
                    CupertinoIcons.arrow_down_circle,
                    size: 16,
                    color: p.indigo,
                  ),
                const SizedBox(width: 5),
                Text(
                  _fetching ? '获取中' : '获取模型',
                  style: TextStyle(
                    fontSize: 14,
                    fontWeight: FontWeight.w500,
                    color: p.indigo,
                  ),
                ),
              ],
            ),
          ),
        ),
        WorkbenchPanel(
          child: Column(
            children: [
              for (final model in _models) ...[
                if (_models.length == 1)
                  _InputRow(
                    key: ObjectKey(model),
                    label: '模型 ID',
                    hint: '手动输入',
                    initial: model.id,
                    fieldKey: 'provider-model',
                    onChanged: (value) {
                      model.id = value;
                      _clearError();
                    },
                    action: WorkbenchButton(
                      label: '模型设置',
                      onTap: () => _details(model),
                      child: Icon(
                        CupertinoIcons.slider_horizontal_3,
                        color: p.ink2,
                        size: 18,
                      ),
                    ),
                  )
                else
                  Row(
                    children: [
                      WorkbenchButton(
                        label: '设为默认模型 ${model.id}',
                        selected: model == _default,
                        onTap: () => setState(() => _default = model),
                        child: Icon(
                          model == _default
                              ? CupertinoIcons.check_mark_circled_solid
                              : CupertinoIcons.circle,
                          size: 19,
                          color: model == _default ? p.indigo : p.ink3,
                        ),
                      ),
                      Expanded(
                        child: CupertinoButton(
                          onPressed: () => _details(model),
                          padding: const EdgeInsets.symmetric(vertical: 12),
                          child: Row(
                            children: [
                              Expanded(
                                child: Text(
                                  model.id,
                                  maxLines: 1,
                                  overflow: TextOverflow.ellipsis,
                                  style: TextStyle(fontSize: 15, color: p.ink),
                                ),
                              ),
                              if (model == _default)
                                Text(
                                  '默认',
                                  style: TextStyle(
                                    fontSize: 12,
                                    color: p.indigo,
                                  ),
                                ),
                              const SizedBox(width: 8),
                              Icon(
                                CupertinoIcons.chevron_forward,
                                color: p.ink3,
                                size: 14,
                              ),
                              const SizedBox(width: 14),
                            ],
                          ),
                        ),
                      ),
                    ],
                  ),
                const WorkbenchDivider(),
              ],
              CupertinoButton(
                padding: const EdgeInsets.symmetric(
                  horizontal: 16,
                  vertical: 12,
                ),
                onPressed: () => _details(null),
                child: Row(
                  children: [
                    Icon(CupertinoIcons.add, size: 17, color: p.indigo),
                    const SizedBox(width: 7),
                    Text(
                      '添加模型',
                      style: TextStyle(fontSize: 15, color: p.indigo),
                    ),
                  ],
                ),
              ),
            ],
          ),
        ),
        const SizedBox(height: 16),
        WorkbenchPanel(
          child: _Toggle(
            '默认启用深度思考',
            _thinking,
            (v) => setState(() => _thinking = v),
          ),
        ),
      ],
    );
    return PopScope(
      canPop: !_saving,
      child: AbsorbPointer(
        absorbing: _saving,
        child: WorkbenchPage(
          title: existing == null ? '添加供应商' : '编辑供应商',
          close: true,
          maxWidth: 960,
          footer: WorkbenchSubmit(
            title: _protocol.isEmpty ? '检测并保存' : '保存',
            busy: _saving,
            error: _error,
            onTap: _fetching ? null : _save,
          ),
          child: LayoutBuilder(
            builder: (context, box) {
              final wide = box.maxWidth >= 740;
              return SingleChildScrollView(
                controller: _scroll,
                keyboardDismissBehavior:
                    ScrollViewKeyboardDismissBehavior.onDrag,
                padding: EdgeInsets.fromLTRB(
                  wide ? 24 : 16,
                  6,
                  wide ? 24 : 16,
                  24,
                ),
                child: Center(
                  child: ConstrainedBox(
                    constraints: BoxConstraints(maxWidth: wide ? 920 : 540),
                    child: Flex(
                      direction: wide ? Axis.horizontal : Axis.vertical,
                      mainAxisSize: MainAxisSize.min,
                      crossAxisAlignment: wide
                          ? CrossAxisAlignment.start
                          : CrossAxisAlignment.center,
                      children: [
                        Flexible(flex: wide ? 1 : 0, child: connection),
                        SizedBox(height: wide ? 0 : 12, width: wide ? 22 : 0),
                        Flexible(flex: wide ? 1 : 0, child: models),
                      ],
                    ),
                  ),
                ),
              );
            },
          ),
        ),
      ),
    );
  }
}

class _ProtocolOptions extends StatelessWidget {
  const _ProtocolOptions({required this.current});
  final String current;
  @override
  Widget build(BuildContext context) {
    final p = DawnPalette.of(context);
    return WorkbenchSheet(
      title: '接口类型',
      shrink: true,
      child: SingleChildScrollView(
        padding: const EdgeInsets.fromLTRB(16, 8, 16, 20),
        child: WorkbenchPanel(
          child: Column(
            children: [
              for (final (wire, detail, icon) in const [
                ('', '保存时测试接口', CupertinoIcons.wand_stars),
                (
                  'openai-responses',
                  '/v1/responses',
                  CupertinoIcons.bubble_left_bubble_right,
                ),
                (
                  'openai-chat',
                  '/v1/chat/completions',
                  CupertinoIcons.chat_bubble,
                ),
                ('anthropic', '/v1/messages', CupertinoIcons.text_bubble),
              ]) ...[
                if (wire.isNotEmpty) const WorkbenchDivider(inset: 52),
                CupertinoButton(
                  onPressed: () => Navigator.pop(context, wire),
                  padding: const EdgeInsets.symmetric(
                    horizontal: 16,
                    vertical: 13,
                  ),
                  child: Row(
                    children: [
                      Icon(
                        icon,
                        color: current == wire ? p.indigo : p.ink2,
                        size: 18,
                      ),
                      const SizedBox(width: 14),
                      Expanded(
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            Text(
                              protocolLabel(wire),
                              style: TextStyle(
                                fontSize: 15.5,
                                color: p.ink,
                                fontWeight: FontWeight.w500,
                              ),
                            ),
                            const SizedBox(height: 3),
                            Text(
                              detail,
                              style: TextStyle(fontSize: 12.5, color: p.ink2),
                            ),
                          ],
                        ),
                      ),
                      if (current == wire)
                        Icon(
                          CupertinoIcons.check_mark,
                          size: 18,
                          color: p.indigo,
                        ),
                    ],
                  ),
                ),
              ],
            ],
          ),
        ),
      ),
    );
  }
}

class _InputRow extends StatefulWidget {
  const _InputRow({
    super.key,
    required this.label,
    required this.hint,
    this.controller,
    this.initial,
    this.secret = false,
    this.numeric = false,
    this.fieldKey,
    this.action,
    this.onChanged,
    this.keyboard = TextInputType.text,
  });
  final String label;
  final String hint;
  final String? fieldKey;
  final TextEditingController? controller;
  final String? initial;
  final Widget? action;
  final bool secret;
  final bool numeric;
  final TextInputType keyboard;
  final ValueChanged<String>? onChanged;
  @override
  State<_InputRow> createState() => _InputRowState();
}

class _InputRowState extends State<_InputRow> {
  late final _owned = TextEditingController(text: widget.initial);
  @override
  void dispose() {
    if (widget.controller == null) _owned.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final p = DawnPalette.of(context);
    final large = MediaQuery.textScalerOf(context).scale(15) > 19;
    final control = CupertinoTextField(
      key: widget.fieldKey == null ? null : ValueKey(widget.fieldKey!),
      controller: widget.controller ?? _owned,
      placeholder: widget.hint,
      placeholderStyle: TextStyle(
        fontSize: 14.5,
        color: p.ink2.withValues(alpha: .8),
      ),
      style: TextStyle(fontSize: 15.5, color: p.ink),
      keyboardType: widget.keyboard,
      padding: EdgeInsets.symmetric(vertical: large ? 10 : 14),
      decoration: const BoxDecoration(),
      obscureText: widget.secret,
      autocorrect: false,
      enableSuggestions: false,
      smartDashesType: SmartDashesType.disabled,
      smartQuotesType: SmartQuotesType.disabled,
      onChanged: widget.onChanged,
      textInputAction: TextInputAction.next,
      inputFormatters: widget.numeric
          ? [FilteringTextInputFormatter.allow(RegExp(r'[0-9.,]'))]
          : null,
      onTapOutside: (_) => FocusScope.of(context).unfocus(),
    );
    final label = Text(
      widget.label,
      style: TextStyle(fontSize: 15, color: p.ink),
    );
    final field = Row(
      children: [
        Expanded(
          child: Semantics(label: widget.label, child: control),
        ),
        ?widget.action,
      ],
    );
    return Container(
      constraints: const BoxConstraints(minHeight: 51),
      alignment: Alignment.center,
      padding: EdgeInsets.fromLTRB(
        16,
        large ? 12 : 0,
        widget.action == null ? 16 : 6,
        0,
      ),
      child: large
          ? Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [label, field],
            )
          : Row(
              children: [
                SizedBox(width: widget.numeric ? 116 : 84, child: label),
                Expanded(child: field),
              ],
            ),
    );
  }
}

class _Toggle extends StatelessWidget {
  const _Toggle(this.label, this.value, this.onChange);
  final String label;
  final bool value;
  final ValueChanged<bool> onChange;
  @override
  Widget build(BuildContext context) => Padding(
    padding: const EdgeInsets.fromLTRB(16, 10, 12, 10),
    child: Row(
      children: [
        Expanded(
          child: Text(
            label,
            style: TextStyle(color: DawnPalette.of(context).ink, fontSize: 15),
          ),
        ),
        CupertinoSwitch(
          value: value,
          onChanged: onChange,
          activeTrackColor: DawnPalette.of(context).indigo,
        ),
      ],
    ),
  );
}

typedef _ModelEdit = ({ModelInfo value, bool makeDefault, bool remove});

class _ModelDetails extends StatefulWidget {
  const _ModelDetails({
    required this.source,
    required this.adding,
    required this.protocol,
    required this.isDefault,
    required this.existingIds,
  });
  final ModelInfo source;
  final bool adding;
  final String protocol;
  final bool isDefault;
  final Set<String> existingIds;
  @override
  State<_ModelDetails> createState() => _ModelDetailsState();
}

class _ModelDetailsState extends State<_ModelDetails> {
  late final _model = ModelInfo.fromJson(widget.source.toJson());
  late bool _primary = widget.isDefault;
  late final _id = TextEditingController(text: _model.id);
  late final _contextK = TextEditingController(
    text: _model.contextWindowK == 0 ? '' : '${_model.contextWindowK}',
  );
  late final _input = TextEditingController(
    text: _model.inputPrice == 0 ? '' : '${_model.inputPrice}',
  );
  late final _output = TextEditingController(
    text: _model.outputPrice == 0 ? '' : '${_model.outputPrice}',
  );
  String? _error;

  @override
  void dispose() {
    for (final c in [_id, _contextK, _input, _output]) {
      c.dispose();
    }
    super.dispose();
  }

  void _finish({bool remove = false}) {
    if (!remove) {
      final id = _id.text.trim();
      if (id.isEmpty || widget.existingIds.contains(id)) {
        setState(() => _error = id.isEmpty ? '请输入模型 ID。' : '这个模型已添加。');
        return;
      }
      double? price(String value) =>
          value.isEmpty ? 0 : double.tryParse(value.replaceAll(',', '.'));
      final k = _contextK.text.isEmpty ? 0 : int.tryParse(_contextK.text);
      final input = price(_input.text);
      final output = price(_output.text);
      if (k == null ||
          k < 0 ||
          input == null ||
          output == null ||
          input < 0 ||
          output < 0 ||
          !input.isFinite ||
          !output.isFinite) {
        setState(() => _error = '上下文需为整数，价格需为有效数字。');
        return;
      }
      _model
        ..id = id
        ..contextWindowK = k
        ..inputPrice = input
        ..outputPrice = output;
    }
    Navigator.of(
      context,
    ).pop<_ModelEdit>((value: _model, makeDefault: _primary, remove: remove));
  }

  @override
  Widget build(BuildContext context) {
    const number = TextInputType.numberWithOptions(decimal: true);
    return WorkbenchPage(
      title: widget.adding ? '添加模型' : '模型设置',
      maxWidth: 580,
      footer: WorkbenchSubmit(title: '完成', onTap: _finish, error: _error),
      child: ListView(
        padding: const EdgeInsets.fromLTRB(16, 8, 16, 24),
        children: [
          WorkbenchPanel(
            child: Column(
              children: [
                _InputRow(
                  label: '模型 ID',
                  hint: '输入服务提供的模型 ID',
                  controller: _id,
                  onChanged: (value) => setState(() {
                    _model.id = value;
                    _error = null;
                  }),
                ),
                if (!widget.isDefault) ...[
                  const WorkbenchDivider(),
                  _Toggle(
                    '设为默认模型',
                    _primary,
                    (v) => setState(() => _primary = v),
                  ),
                ],
              ],
            ),
          ),
          const WorkbenchCaption('模型能力'),
          WorkbenchPanel(
            child: Column(
              children: [
                _Toggle(
                  '图片生成',
                  _model.imageGeneration,
                  (v) => setState(() => _model.imageGeneration = v),
                ),
                const WorkbenchDivider(),
                _Toggle(
                  '图片编辑',
                  _model.imageEditing,
                  (v) => setState(() => _model.imageEditing = v),
                ),
                if (_model.supportsPersistentReasoning(
                  widget.protocol.isEmpty
                      ? 'openai-responses'
                      : widget.protocol,
                )) ...[
                  const WorkbenchDivider(),
                  _Toggle(
                    '保留推理上下文',
                    _model.persistentReasoning,
                    (v) => setState(() => _model.persistentReasoning = v),
                  ),
                ],
              ],
            ),
          ),
          const WorkbenchCaption('上下文和每百万 Token 单价'),
          WorkbenchPanel(
            child: Column(
              children: [
                _InputRow(
                  label: '上下文（K）',
                  hint: '未指定',
                  controller: _contextK,
                  keyboard: TextInputType.number,
                  numeric: true,
                ),
                const WorkbenchDivider(),
                _InputRow(
                  label: '输入价格',
                  hint: '0',
                  controller: _input,
                  keyboard: number,
                  numeric: true,
                ),
                const WorkbenchDivider(),
                _InputRow(
                  label: '输出价格',
                  hint: '0',
                  controller: _output,
                  keyboard: number,
                  numeric: true,
                ),
              ],
            ),
          ),
          if (!widget.adding)
            CupertinoButton(
              onPressed: () => _finish(remove: true),
              child: Text(
                '从列表移除',
                style: TextStyle(
                  fontSize: 15,
                  color: CupertinoColors.systemRed.resolveFrom(context),
                ),
              ),
            ),
        ],
      ),
    );
  }
}

class _ModelSelector extends StatefulWidget {
  const _ModelSelector({required this.ids});
  final List<String> ids;
  @override
  State<_ModelSelector> createState() => _ModelSelectorState();
}

class _ModelSelectorState extends State<_ModelSelector> {
  String _search = '';
  final _selected = <String>{};
  @override
  Widget build(BuildContext context) {
    final p = DawnPalette.of(context);
    final matches = widget.ids
        .where((id) => id.toLowerCase().contains(_search))
        .toList();
    return WorkbenchSheet(
      title: '选择模型',
      footer: WorkbenchSubmit(
        title: _selected.isEmpty ? '添加模型' : '添加 ${_selected.length} 个模型',
        onTap: _selected.isEmpty
            ? null
            : () => Navigator.pop(context, _selected.toList()),
      ),
      child: Column(
        children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(16, 5, 16, 12),
            child: CupertinoSearchTextField(
              placeholder: '搜索模型 ID',
              onChanged: (v) =>
                  setState(() => _search = v.trim().toLowerCase()),
            ),
          ),
          Expanded(
            child: matches.isEmpty
                ? Center(
                    child: Text(
                      '没有找到模型',
                      style: TextStyle(color: p.ink2, fontSize: 14),
                    ),
                  )
                : ListView.builder(
                    keyboardDismissBehavior:
                        ScrollViewKeyboardDismissBehavior.onDrag,
                    itemCount: matches.length,
                    itemBuilder: (ctx, index) {
                      final id = matches[index];
                      final active = _selected.contains(id);
                      return CupertinoButton(
                        onPressed: () => setState(() {
                          if (!_selected.remove(id)) _selected.add(id);
                        }),
                        padding: const EdgeInsets.symmetric(
                          horizontal: 18,
                          vertical: 12,
                        ),
                        child: Row(
                          children: [
                            Icon(
                              active
                                  ? CupertinoIcons.check_mark_circled_solid
                                  : CupertinoIcons.circle,
                              size: 20,
                              color: active ? p.indigo : p.ink3,
                            ),
                            const SizedBox(width: 12),
                            Expanded(
                              child: Text(
                                id,
                                style: TextStyle(fontSize: 15, color: p.ink),
                              ),
                            ),
                          ],
                        ),
                      );
                    },
                  ),
          ),
        ],
      ),
    );
  }
}
