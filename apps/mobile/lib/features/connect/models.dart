import 'package:flutter/cupertino.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:url_launcher/url_launcher.dart';

import '../../core/connect.dart';
import '../../core/ios_ui.dart';
import '../../core/workbench.dart';
import 'controls.dart';

// Keep cloud preferences off the account screen until the service opens.
const connectPlansEnabled = bool.fromEnvironment('WORLDBASE_CONNECT_PLANS');

class ConnectModelsPage extends ConsumerStatefulWidget {
  const ConnectModelsPage(this.account, this.directory, {super.key});
  final ConnectAccount account;
  final GroupJson directory;
  @override
  ConsumerState<ConnectModelsPage> createState() => _ModelsState();
}

class _ModelsState extends ConsumerState<ConnectModelsPage> {
  static const modes = {
    'local': '沿用本机设置',
    'byok': '使用本机密钥',
    'worldbase_cloud': 'WorldBase 云模型（预留）',
  };
  final _day = TextEditingController(), _run = TextEditingController();
  final _selected = <String>{};
  bool _busy = false;
  GroupJson? _catalog;
  String _mode = 'local';
  int _revision = 0;
  String? _error, _model, _notice;
  List<GroupJson> get _hosts => groupRows(widget.directory['devices'])
      .where(
        (h) => h['kind'] == 'desktop' && h['accountId'] == widget.account.id,
      )
      .toList();
  GroupJson get _plan => groupMap(_catalog?['entitlements']);
  String _tokens(int count) => count.toString().replaceAllMapped(
    RegExp(r'([0-9])(?=(?:[0-9]{3})+$)'),
    (match) => '${match[0]},',
  );
  Map<String, String> get _models => {
    for (final m in groupRows(_catalog?['models']))
      m['id'] as String: '${m['provider']} · ${m['label']}',
  };
  @override
  void initState() {
    super.initState();
    _sync();
  }

  @override
  void dispose() {
    _day.dispose();
    _run.dispose();
    super.dispose();
  }

  Future<void> _sync({bool save = false}) async {
    if (_busy) return;
    setState(() {
      _busy = true;
      _error = null;
      _notice = null;
    });
    try {
      final client = ref.read(connectClientProvider);
      final GroupJson profile;
      if (save) {
        final daily = int.tryParse(_day.text), single = int.tryParse(_run.text);
        if (daily == null ||
            single == null ||
            single < 0 ||
            daily < single ||
            daily > 100000000) {
          throw StateError('请检查每日与单次上限，单次上限不能超过每日上限。');
        }
        if (_mode != 'local' && !_models.containsKey(_model)) {
          throw StateError('请从当前目录选择模型。');
        }
        if (_mode == 'worldbase_cloud' &&
            (_plan['cloud'] != true || daily > (_plan['dailyTokens'] as int))) {
          throw StateError('超出当前订阅的云模型范围。');
        }
        profile = await client.call(
          'saveProfile',
          widget.account.input({
            'profile': {
              'revision': _revision,
              'mode': _mode,
              'modelId': _mode == 'local' ? null : _model,
              'allowedHostIds': _selected.toList(),
              'dailyTokens': daily,
              'perRunTokens': single,
            },
          }),
        );
      } else {
        final response = await client.call('models', widget.account.input());
        profile = groupMap(response['profile']);
        if (profile['accountId'] != widget.account.id) {
          throw StateError('账号已变化，请返回重试。');
        }
        _catalog = response;
      }
      if (!mounted) return;
      if (profile['accountId'] != widget.account.id) {
        throw StateError('账号已变化，请返回重试。');
      }
      _revision = profile['revision'];
      _mode = profile['mode'];
      _model = profile['modelId'];
      _day.text = '${profile['dailyTokens']}';
      _run.text = '${profile['perRunTokens']}';
      _selected.clear();
      _selected.addAll(
        (profile['allowedHostIds'] as List).whereType<String>().where(
          (id) => _hosts.any((h) => h['id'] == id),
        ),
      );
      if (save) _notice = '已同步到 ${widget.account.label}。';
    } catch (e) {
      _error = connectError(e);
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _managePlan() async {
    try {
      if (await launchUrl(
        Uri.https('worldbase.world', '/account'),
        mode: LaunchMode.externalApplication,
      )) {
        return;
      }
    } catch (_) {
      // A platform may not have an external browser configured.
    }
    if (mounted) {
      setState(() => _error = '请在浏览器中打开 worldbase.world/account。');
    }
  }

  Future<void> _choose(bool mode) async {
    final options = mode
        ? {
            'local': modes['local']!,
            if (_models.isNotEmpty) 'byok': modes['byok']!,
            if (_models.isNotEmpty && _plan['cloud'] == true)
              'worldbase_cloud': modes['worldbase_cloud']!,
          }
        : _models;
    final result = await chooseConnectOption(
      context,
      mode ? '模型来源' : '模型目录',
      options,
    );
    if (result != null && mounted) {
      setState(() {
        if (mode) {
          _mode = result;
        } else {
          _model = result;
        }
        _notice = null;
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final plan = _plan;
    return WorkbenchPage(
      title: '模型与订阅',
      action: _busy
          ? const CupertinoActivityIndicator()
          : WorkbenchIcon(
              label: '重新读取配置',
              icon: CupertinoIcons.arrow_clockwise,
              onTap: _sync,
            ),
      child: ListView(
        keyboardDismissBehavior: ScrollViewKeyboardDismissBehavior.onDrag,
        padding: const EdgeInsets.symmetric(vertical: 10),
        children: [
          if (_error != null) ConnectText(_error!, error: true),
          if (_catalog != null) ...[
            IosSection(
              header: widget.account.label,
              footer: '此处只同步模型偏好和额度。备份 API Key 请在账号页单独选择“密钥同步”。云端推理与扣费尚未开启。',
              children: [
                IosRow(
                  icon: CupertinoIcons.creditcard,
                  iconColor: iosBlue,
                  title: plan['plan'] == 'pro'
                      ? '专业版'
                      : plan['label'] ??
                            (plan['plan'] == 'trial' ? '体验版' : '基础版'),
                  subtitle:
                      '${plan['deviceLimit']} 台设备 · ${plan['groupLimit']} 个群 · 每日上限 ${_tokens(plan['dailyTokens'] ?? 0)} Token',
                ),
                if (plan['tokenBalance'] case final int balance
                    when balance >= 0)
                  IosRow(
                    icon: CupertinoIcons.money_dollar_circle,
                    iconColor: iosTeal,
                    title: '账号 Token 余额',
                    subtitle: '${_tokens(balance)} Token',
                  ),
                if (plan['validUntil'] != null && plan['plan'] != 'free')
                  IosRow(
                    icon: CupertinoIcons.calendar,
                    iconColor: iosOrange,
                    title: '到期时间',
                    subtitle: displayTime(plan['validUntil'], date: true),
                  ),
                IosRow(
                  icon: CupertinoIcons.globe,
                  iconColor: iosBlue,
                  title: '官网管理订阅',
                  subtitle: '在浏览器中管理当前账号',
                  onTap: _managePlan,
                ),
              ],
            ),
            IosSection(
              header: '云配置',
              children: [
                IosRow(
                  icon: CupertinoIcons.cloud,
                  iconColor: iosIndigo,
                  title: '模型来源',
                  subtitle: modes[_mode],
                  onTap: _busy ? null : () => _choose(true),
                ),
                if (_mode != 'local')
                  IosRow(
                    icon: CupertinoIcons.cube,
                    iconColor: iosTeal,
                    title: '模型目录',
                    subtitle: _models[_model] ?? '选择可用模型',
                    onTap: _busy || _models.isEmpty
                        ? null
                        : () => _choose(false),
                  ),
                for (final pair in [
                  ('每日 Token 上限', _day),
                  ('单次 Token 上限', _run),
                ])
                  Row(
                    children: [
                      Padding(
                        padding: const EdgeInsets.only(left: 16),
                        child: Text(
                          pair.$1,
                          style: const TextStyle(fontSize: 14),
                        ),
                      ),
                      Expanded(
                        child: ConnectField(
                          pair.$2,
                          '0',
                          numeric: true,
                          enabled: !_busy,
                          maxLength: 9,
                        ),
                      ),
                    ],
                  ),
              ],
            ),
            IosSection(
              header: '允许使用配置的主机',
              footer: '只能选择本账号绑定的电脑。共享主机不会获得你的配置。',
              children: [
                for (final h in _hosts)
                  IosRow(
                    icon: CupertinoIcons.device_laptop,
                    iconColor: iosIndigo,
                    title: h['name'],
                    subtitle: h['safetyCode'],
                    trailing: CupertinoSwitch(
                      value: _selected.contains(h['id']),
                      onChanged: _busy
                          ? null
                          : (enabled) => setState(() {
                              if (enabled) {
                                _selected.add(h['id']);
                              } else {
                                _selected.remove(h['id']);
                              }
                              _notice = null;
                            }),
                    ),
                  ),
              ],
            ),
            if (_notice != null) ConnectText(_notice!),
            Padding(
              padding: const EdgeInsets.all(18),
              child: IosPrimaryButton(
                label: '保存账号配置',
                onPressed: _busy ? null : () => _sync(save: true),
              ),
            ),
          ],
        ],
      ),
    );
  }
}
