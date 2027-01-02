/// WorldBase 进程内 Harness 客户端（WebSocket JSON-RPC）——完整协议面。
///
/// 对接 mobile FFI 在同一应用进程内开放的 loopback WS/HTTP transport：
/// - initialize 握手 + 移动端 capabilities（排除 subprocess/port_binding/webhook）
/// - 会话/消息/分叉编辑、供应商、Agent、本机助手群聊、在线群聊和桌面协作、
///   Studio 生图、技能、定时任务、记忆、MCP、设置
/// - 流式事件（seq 排序）+ 断线重连 chat.resume 续传
/// - 权限询问（permission_request → chat.respond）
/// - 宿主反向请求（host_request：ask_user / page_automation / scheduler.report → host.respond）
library;

import 'dart:async';
import 'dart:collection';
import 'dart:convert';
import 'dart:io' show HttpClient, HttpStatus;
import 'dart:typed_data';

import 'package:web_socket_channel/web_socket_channel.dart';

/// Replaces malformed UTF-16 before a Dart string crosses the JSON-RPC wire.
/// Valid surrogate pairs are preserved as their Unicode scalar value.
String sanitizeUtf16ForTransport(String value) {
  final output = StringBuffer();
  final units = value.codeUnits;
  for (var index = 0; index < units.length; index++) {
    final unit = units[index];
    if (unit >= 0xD800 && unit <= 0xDBFF) {
      if (index + 1 < units.length) {
        final low = units[index + 1];
        if (low >= 0xDC00 && low <= 0xDFFF) {
          final scalar = 0x10000 + ((unit - 0xD800) << 10) + (low - 0xDC00);
          output.writeCharCode(scalar);
          index++;
          continue;
        }
      }
      output.writeCharCode(0xFFFD);
    } else if (unit >= 0xDC00 && unit <= 0xDFFF) {
      output.writeCharCode(0xFFFD);
    } else {
      output.writeCharCode(unit);
    }
  }
  return output.toString();
}

/// Recursively sanitizes every string value and map key in an RPC payload.
Object? sanitizeJsonForTransport(Object? value) {
  if (value is String) return sanitizeUtf16ForTransport(value);
  if (value is List) {
    return value.map<Object?>(sanitizeJsonForTransport).toList();
  }
  if (value is Map) {
    final output = <Object?, Object?>{};
    for (final entry in value.entries) {
      final key = entry.key is String
          ? sanitizeUtf16ForTransport(entry.key as String)
          : entry.key;
      output[key] = sanitizeJsonForTransport(entry.value);
    }
    return output;
  }
  return value;
}

/// Builds the flattened `chat.send` contract shared by the UI and tests.
Map<String, dynamic> buildChatSendParams({
  required String conversationId,
  required String text,
  String? providerId,
  String? model,
  bool enableThinking = false,
  String? reasoningEffort,
  double? temperature,
  bool? webSearch,
  List<Map<String, dynamic>> contentParts = const [],
  String? approvalIntent,
  double? budgetLimit,
  List<Map<String, String>> memoryScopes = const [],
  String? localMemoryText,
  List<String>? systemPromptSections,
  List<String> allowedToolNames = const [],
}) {
  final params = <String, dynamic>{
    'conversationId': conversationId,
    'text': text,
    'providerId': ?providerId,
    if (model != null && model.isNotEmpty) 'model': model,
    'enableThinking': enableThinking,
    if (enableThinking &&
        reasoningEffort != null &&
        reasoningEffort.trim().isNotEmpty)
      'reasoningEffort': reasoningEffort.trim(),
    if (temperature != null) 'temperature': temperature.clamp(0, 2),
    if (contentParts.isNotEmpty) 'contentParts': contentParts,
    // Empty intent is intentional for an attachment-only message. Null means
    // the user did not opt in to model review for this turn.
    if (approvalIntent != null) ...{
      'authMode': 'review',
      'approvalIntent': approvalIntent,
    },
    'budgetLimit': ?budgetLimit,
    // 本机对话只传用户原文，由 Rust 决定记忆范围。一次性调用默认不启用记忆。
    if (localMemoryText == null) 'memoryScopes': memoryScopes,
    'localMemoryText': ?localMemoryText,
    // allowedToolNames 为空时采用 Harness 的默认工具策略。
    if (allowedToolNames.isNotEmpty) 'allowedToolNames': allowedToolNames,
  };
  final sections = <String>[
    if (webSearch == true)
      '联网搜索已开启：涉及外部信息时优先调用 web_search；必要时再调用 fetch_webpage。',
    ...?systemPromptSections,
  ];
  if (sections.isNotEmpty) {
    params['systemPromptSections'] = sections;
  } else if (webSearch == false) {
    params['deniedToolNames'] = <String>[
      'web_search',
      'fetch_webpage',
      'web_fetch',
    ];
  }
  return params;
}

/// 事件帧（对齐 protocol::event::EventFrame，camelCase）。
class EventFrame {
  EventFrame({
    required this.streamId,
    required this.seq,
    required this.ts,
    required this.kind,
    required this.data,
  });

  final String streamId;
  final int seq;
  final String ts;
  final String kind;
  final Map<String, dynamic> data;

  static EventFrame fromJson(Map<String, dynamic> json) => EventFrame(
    // Accept snake_case aliases while talking to an older app-server
    // build; current Rust emits camelCase via serde(rename_all).
    streamId: (json['streamId'] ?? json['stream_id']) as String? ?? '',
    seq: (json['seq'] as num?)?.toInt() ?? 0,
    ts: json['ts'] as String? ?? '',
    kind: (json['kind'] ?? json['type']) as String? ?? 'notice',
    data: json,
  );
}

Map<String, dynamic> _readObject(Object? value) {
  if (value is Map) return value.cast<String, dynamic>();
  return const <String, dynamic>{};
}

class ToolDescriptor {
  ToolDescriptor({
    required this.name,
    required this.description,
    required this.domain,
    this.inputSchema = const <String, dynamic>{},
    this.permission = 'allow',
  });
  final String name;
  final String description;
  final String domain;

  /// JSON Schema advertised by Rust for direct tool callers and UI tooling.
  /// Keep this instead of projecting descriptors down to name/description;
  /// otherwise Flutter cannot construct valid `tool.call` arguments from the
  /// same contract Electron presents to the model.
  final Map<String, dynamic> inputSchema;
  final String permission;

  static ToolDescriptor fromJson(Map<String, dynamic> j) => ToolDescriptor(
    name: j['name'] as String,
    description: j['description'] as String? ?? '',
    domain: j['domain'] as String? ?? 'core',
    inputSchema: _readObject(j['inputSchema'] ?? j['input_schema']),
    permission: j['permission'] as String? ?? 'allow',
  );

  Map<String, dynamic> toJson() => {
    'name': name,
    'description': description,
    'domain': domain,
    'inputSchema': inputSchema,
    'permission': permission,
  };
}

/// A structured preview descriptor shared by Electron's document workbench
/// and the Rust JSON-RPC document APIs.
///
/// These fields intentionally remain strings instead of Dart enums.  The
/// renderer currently advertises `pdf`, `html`, and `structured`, but keeping
/// an unknown future value lossless lets an older Flutter build continue to
/// display the artifact's text fallback.
class DocumentRenderPreview {
  const DocumentRenderPreview({
    required this.kind,
    required this.source,
    required this.status,
    required this.generatedAt,
    this.mimeType,
    this.assetPath,
    this.error,
  });

  final String kind;
  final String source;
  final String status;
  final String? mimeType;
  final String? assetPath;
  final String? error;
  final String generatedAt;

  bool get isReady => status == 'ready';

  static DocumentRenderPreview fromJson(
    Map<String, dynamic> json,
  ) => DocumentRenderPreview(
    kind: json['kind'] as String? ?? 'structured',
    source: json['source'] as String? ?? 'fallback',
    status: json['status'] as String? ?? 'unavailable',
    mimeType: json['mimeType'] as String? ?? json['mime_type'] as String?,
    assetPath: json['assetPath'] as String? ?? json['asset_path'] as String?,
    error: json['error'] as String?,
    generatedAt: (json['generatedAt'] ?? json['generated_at']) as String? ?? '',
  );

  Map<String, dynamic> toJson() => {
    'kind': kind,
    'source': source,
    'status': status,
    'mimeType': ?mimeType,
    'assetPath': ?assetPath,
    'error': ?error,
    'generatedAt': generatedAt,
  };
}

/// One logical unit in a parsed document (paragraph, table row, slide, etc.).
class DocumentNode {
  const DocumentNode({
    required this.id,
    required this.type,
    required this.text,
    required this.level,
    required this.pageIndex,
    this.children = const [],
    this.meta = const <String, dynamic>{},
  });

  final String id;
  final String type;
  final String text;
  final int level;
  final int pageIndex;
  final List<DocumentNode> children;
  final Map<String, dynamic> meta;

  static DocumentNode fromJson(Map<String, dynamic> json) => DocumentNode(
    id: json['id'] as String? ?? '',
    type: json['type'] as String? ?? 'paragraph',
    text: json['text'] as String? ?? '',
    level: ((json['level'] ?? 0) as num?)?.toInt() ?? 0,
    pageIndex:
        ((json['pageIndex'] ?? json['page_index'] ?? 0) as num?)?.toInt() ?? 0,
    children:
        (json['children'] as List?)
            ?.whereType<Map>()
            .map((child) => fromJson(child.cast<String, dynamic>()))
            .toList() ??
        const [],
    meta: (json['meta'] as Map?)?.cast<String, dynamic>() ?? const {},
  );

  Map<String, dynamic> toJson() => {
    'id': id,
    'type': type,
    'text': text,
    'level': level,
    'pageIndex': pageIndex,
    if (children.isNotEmpty)
      'children': children.map((child) => child.toJson()).toList(),
    if (meta.isNotEmpty) 'meta': meta,
  };
}

/// A complete imported document artifact.
class DocumentArtifact {
  const DocumentArtifact({
    required this.id,
    required this.filePath,
    required this.fileName,
    required this.fileSize,
    required this.fileType,
    required this.plainText,
    required this.nodes,
    required this.importedAt,
    this.render,
    this.parsed,
  });

  final String id;
  final String filePath;
  final String fileName;
  final int fileSize;
  final String fileType;
  final String plainText;
  final List<DocumentNode> nodes;
  final DocumentRenderPreview? render;
  final String importedAt;

  /// Rust keeps the parser-native payload here.  Electron's DTO does not
  /// expose it, so this remains optional for cross-client compatibility.
  final Object? parsed;

  static DocumentArtifact fromJson(Map<String, dynamic> json) {
    final parsed = json['parsed'];
    final rawNodes =
        json['nodes'] ??
        (parsed is Map ? parsed['nodes'] ?? parsed['items'] : null);
    return DocumentArtifact(
      id:
          (json['id'] ?? json['artifactId'] ?? json['artifact_id'])
              as String? ??
          '',
      filePath:
          (json['filePath'] ?? json['file_path'] ?? json['path']) as String? ??
          '',
      fileName:
          (json['fileName'] ?? json['file_name']) as String? ?? 'document',
      fileSize:
          ((json['fileSize'] ?? json['file_size'] ?? 0) as num?)?.toInt() ?? 0,
      fileType:
          (json['fileType'] ?? json['file_type'] ?? json['kind']) as String? ??
          'unknown',
      plainText:
          (json['plainText'] ?? json['plain_text'] ?? json['text'])
              as String? ??
          '',
      nodes:
          (rawNodes as List?)
              ?.whereType<Map>()
              .map(
                (node) => DocumentNode.fromJson(node.cast<String, dynamic>()),
              )
              .toList() ??
          const [],
      render: json['render'] is Map
          ? DocumentRenderPreview.fromJson(
              (json['render'] as Map).cast<String, dynamic>(),
            )
          : null,
      importedAt: (json['importedAt'] ?? json['imported_at']) as String? ?? '',
      parsed: parsed,
    );
  }

  Map<String, dynamic> toJson() => {
    'id': id,
    'filePath': filePath,
    'fileName': fileName,
    'fileSize': fileSize,
    'fileType': fileType,
    'plainText': plainText,
    'nodes': nodes.map((node) => node.toJson()).toList(),
    'render': ?render?.toJson(),
    'importedAt': importedAt,
    'parsed': ?parsed,
  };
}

/// Lightweight document entry returned by `doc.list`.
class DocumentSummary {
  const DocumentSummary({
    required this.id,
    required this.filePath,
    required this.fileName,
    required this.fileType,
    required this.fileSize,
    required this.nodeCount,
    required this.selectionCount,
    required this.importedAt,
  });

  final String id;
  final String filePath;
  final String fileName;
  final String fileType;
  final int fileSize;
  final int nodeCount;
  final int selectionCount;
  final String importedAt;

  static DocumentSummary fromJson(Map<String, dynamic> json) => DocumentSummary(
    id:
        (json['id'] ?? json['artifactId'] ?? json['artifact_id']) as String? ??
        '',
    filePath:
        (json['filePath'] ?? json['file_path'] ?? json['path']) as String? ??
        '',
    fileName: (json['fileName'] ?? json['file_name']) as String? ?? 'document',
    fileType:
        (json['fileType'] ?? json['file_type'] ?? json['kind']) as String? ??
        'unknown',
    fileSize:
        ((json['fileSize'] ?? json['file_size'] ?? 0) as num?)?.toInt() ?? 0,
    nodeCount:
        ((json['nodeCount'] ?? json['node_count'] ?? 0) as num?)?.toInt() ?? 0,
    selectionCount:
        ((json['selectionCount'] ?? json['selection_count'] ?? 0) as num?)
            ?.toInt() ??
        0,
    importedAt: (json['importedAt'] ?? json['imported_at']) as String? ?? '',
  );

  Map<String, dynamic> toJson() => {
    'id': id,
    'filePath': filePath,
    'fileName': fileName,
    'fileType': fileType,
    'fileSize': fileSize,
    'nodeCount': nodeCount,
    'selectionCount': selectionCount,
    'importedAt': importedAt,
  };
}

/// Binary render asset returned by `doc.preview.read`.
class DocumentRenderAsset {
  const DocumentRenderAsset({required this.mimeType, required this.bytes});

  final String mimeType;
  final Uint8List bytes;

  static DocumentRenderAsset fromJson(Map<String, dynamic> json) {
    final bytes = _decodeDocumentBytes(json['bytes'] ?? json['data']);
    if (bytes == null) {
      throw const FormatException('doc.preview.read returned invalid bytes');
    }
    return DocumentRenderAsset(
      mimeType:
          (json['mimeType'] ?? json['mime_type']) as String? ??
          'application/octet-stream',
      bytes: bytes,
    );
  }
}

/// Source fingerprint used to prevent edits against a changed source file.
class DocumentEditSourceState {
  const DocumentEditSourceState({
    required this.sha256,
    required this.size,
    required this.mtimeMs,
  });

  final String sha256;
  final int size;
  final double mtimeMs;

  static DocumentEditSourceState fromJson(Map<String, dynamic> json) =>
      DocumentEditSourceState(
        sha256: json['sha256'] as String? ?? '',
        size: ((json['size'] ?? 0) as num?)?.toInt() ?? 0,
        mtimeMs:
            ((json['mtimeMs'] ?? json['mtime_ms'] ?? 0) as num?)?.toDouble() ??
            0,
      );

  Map<String, dynamic> toJson() => {
    'sha256': sha256,
    'size': size,
    'mtimeMs': mtimeMs,
  };
}

/// Structured result for opening an original file.  Mobile hosts do not have
/// Electron's `shell.openPath`, so Rust/Flutter may report `supported: false`
/// while still returning a stable result instead of throwing a platform error.
class DocumentOpenResult {
  const DocumentOpenResult({
    required this.success,
    this.supported = true,
    this.error,
  });

  final bool success;
  final bool supported;
  final String? error;

  static DocumentOpenResult fromJson(Object? value) {
    if (value is bool) return DocumentOpenResult(success: value);
    if (value is! Map) {
      throw const FormatException('doc.openOriginal returned invalid data');
    }
    final json = value.cast<String, dynamic>();
    return DocumentOpenResult(
      success: json['success'] == true || json['ok'] == true,
      supported: json['supported'] as bool? ?? true,
      error: json['error'] as String?,
    );
  }

  Map<String, dynamic> toJson() => {
    'success': success,
    'supported': supported,
    'error': ?error,
  };
}

Uint8List? _decodeDocumentBytes(Object? value) {
  if (value is Uint8List) return value;
  if (value is List) {
    final ints = <int>[];
    for (final item in value) {
      if (item is! num || item < 0 || item > 255) return null;
      ints.add(item.toInt());
    }
    return Uint8List.fromList(ints);
  }
  if (value is String) {
    var encoded = value;
    final comma = encoded.indexOf(',');
    if (encoded.startsWith('data:') && comma >= 0) {
      encoded = encoded.substring(comma + 1);
    }
    try {
      return base64Decode(encoded);
    } on FormatException {
      return null;
    }
  }
  return null;
}

/// A document preview selection shared by Electron's document workbench and
/// the Rust-backed Flutter client.
///
/// Rust persists these regions beside the imported artifact so a mobile
/// reconnect does not lose the labels or excerpts that the user attached to a
/// document.  Accept both camelCase (current protocol) and snake_case keys so
/// this model remains usable with an older harness build during an upgrade.
class DocumentSelection {
  const DocumentSelection({
    required this.id,
    required this.artifactId,
    required this.nodeIds,
    required this.label,
    required this.color,
    this.excerpt,
    this.createdAt = '',
  });

  final String id;
  final String artifactId;
  final List<String> nodeIds;
  final String label;
  final String color;
  final String? excerpt;
  final String createdAt;

  static DocumentSelection fromJson(Map<String, dynamic> json) {
    final nodeIds = (json['nodeIds'] ?? json['node_ids']) as List?;
    return DocumentSelection(
      id:
          (json['id'] ?? json['regionId'] ?? json['region_id']) as String? ??
          '',
      artifactId: (json['artifactId'] ?? json['artifact_id']) as String? ?? '',
      nodeIds: nodeIds?.whereType<String>().toList() ?? const [],
      label: json['label'] as String? ?? '',
      color: json['color'] as String? ?? '',
      excerpt: json['excerpt'] as String?,
      createdAt: (json['createdAt'] ?? json['created_at']) as String? ?? '',
    );
  }

  Map<String, dynamic> toJson() => {
    'id': id,
    'artifactId': artifactId,
    'nodeIds': nodeIds,
    'label': label,
    'color': color,
    'excerpt': ?excerpt,
    'createdAt': createdAt,
  };
}

class ConversationMeta {
  ConversationMeta({
    required this.id,
    required this.title,
    required this.updatedAt,
    this.messageCount = 0,
    this.agentId,
    this.forkedFrom,
    this.forkDepth = 0,
  });
  final String id;
  final String title;
  final String updatedAt;
  final int messageCount;
  final String? agentId;
  final String? forkedFrom;
  final int forkDepth;

  /// Rust-native group transcripts use one stable parent conversation. Member
  /// execution conversations carry an Agent ID and are filtered server-side.
  String? get groupId =>
      id.startsWith('group-') && agentId == null ? id.substring(6) : null;
  bool get isGroup => groupId != null;

  static ConversationMeta fromJson(Map<String, dynamic> j) => ConversationMeta(
    id: j['id'] as String,
    title: j['title'] as String? ?? '',
    updatedAt: j['updatedAt'] as String? ?? '',
    messageCount: (j['messageCount'] as num?)?.toInt() ?? 0,
    agentId: j['agentId'] as String?,
    forkedFrom: j['forkedFromConversationId'] as String?,
    forkDepth: (j['forkDepth'] as num?)?.toInt() ?? 0,
  );
}

/// 会话消息（harness 落库行，含分叉锚点 id）。
class ChatMessage {
  ChatMessage({
    required this.id,
    required this.role,
    required this.content,
    this.member,
    this.parts = const [],
    this.toolCalls = const [],
    this.toolResults = const [],
  });
  final int id;
  final String role;
  final String content;
  final String? member;
  final List<Map<String, dynamic>> parts;
  final List<dynamic> toolCalls;
  final List<dynamic> toolResults;
  bool get isTool => toolCalls.isNotEmpty || toolResults.isNotEmpty;

  static ChatMessage fromJson(Map<String, dynamic> j) => ChatMessage(
    id: (j['id'] as num?)?.toInt() ?? 0,
    role: j['role'] as String? ?? 'user',
    content: j['content'] as String? ?? '',
    member: j['member'] as String?,
    parts: (j['parts'] as List? ?? const [])
        .whereType<Map>()
        .map((part) => part.cast<String, dynamic>())
        .toList(),
    toolCalls: j['toolCalls'] as List? ?? const [],
    toolResults: j['toolResults'] as List? ?? const [],
  );
}

/// 模型信息：上下文窗口(K) + 单价（/1M tokens）+ 生图/编辑能力。
class ModelInfo {
  ModelInfo({
    required this.id,
    this.contextWindowK = 0,
    this.inputPrice = 0,
    this.outputPrice = 0,
    this.imageGeneration = false,
    this.imageEditing = false,
    this.persistentReasoning = false,
  });
  String id;
  int contextWindowK;
  double inputPrice;
  double outputPrice;
  bool imageGeneration;
  bool imageEditing;
  bool persistentReasoning;

  bool supportsPersistentReasoning(String protocol) =>
      protocol == 'openai-responses' &&
      id.trim().toLowerCase() == 'gpt-6.3-astra';

  Map<String, dynamic> toJson() => {
    'id': id,
    'contextWindowK': contextWindowK,
    'inputPrice': inputPrice,
    'outputPrice': outputPrice,
    'imageGeneration': imageGeneration,
    'imageEditing': imageEditing,
    if (persistentReasoning) 'persistentReasoning': true,
  };

  static ModelInfo fromJson(Map<String, dynamic> j) => ModelInfo(
    id: j['id'] as String,
    contextWindowK: (j['contextWindowK'] as num?)?.toInt() ?? 0,
    inputPrice: (j['inputPrice'] as num?)?.toDouble() ?? 0,
    outputPrice: (j['outputPrice'] as num?)?.toDouble() ?? 0,
    imageGeneration: j['imageGeneration'] as bool? ?? false,
    imageEditing: j['imageEditing'] as bool? ?? false,
    persistentReasoning: j['persistentReasoning'] == true,
  );
}

/// Wire values shared with the Rust provider factory. An empty value in
/// the editor means "probe on save", never an implicit fallback to Chat.
String providerProtocol(String? value) => switch (value?.trim().toLowerCase()) {
  'openai' || 'openai-chat' || 'chat' => 'openai-chat',
  'openai-responses' ||
  'openai_responses' ||
  'responses' ||
  'response' => 'openai-responses',
  'anthropic' => 'anthropic',
  _ => '',
};

String protocolLabel(String? value) => switch (providerProtocol(value)) {
  'openai-chat' => 'OpenAI Chat Completions',
  'openai-responses' => 'OpenAI Responses',
  'anthropic' => 'Anthropic Messages',
  _ => '自动检测',
};

class ProviderEntry {
  ProviderEntry({
    required this.id,
    required this.name,
    this.baseUrl = '',
    this.apiKey = '',
    this.apiProtocol = '',
    this.models = const [],
    this.activeModel = '',
    this.temperature,
    this.enableThinking = false,
    this.imageGeneration = false,
  });
  String id;
  String name;
  String baseUrl;
  String apiKey;
  String apiProtocol;
  List<ModelInfo> models;
  String activeModel;
  double? temperature;
  bool enableThinking;
  bool imageGeneration;

  Map<String, dynamic> toJson() => {
    'id': id,
    'name': name,
    'baseUrl': baseUrl,
    'apiKey': apiKey,
    'apiProtocol': apiProtocol,
    'models': models.map((m) => m.toJson()).toList(),
    'activeModel': activeModel,
    'temperature': temperature,
    'enableThinking': enableThinking,
    'imageGeneration': imageGeneration,
  };

  static ProviderEntry fromJson(Map<String, dynamic> j) => ProviderEntry(
    id: j['id'] as String,
    name: j['name'] as String? ?? '',
    baseUrl: j['baseUrl'] as String? ?? '',
    apiKey: j['apiKey'] as String? ?? '',
    apiProtocol: providerProtocol(j['apiProtocol'] as String?),
    models:
        (j['models'] as List?)
            ?.map((e) => ModelInfo.fromJson((e as Map).cast<String, dynamic>()))
            .toList() ??
        [],
    activeModel: j['activeModel'] as String? ?? '',
    temperature: (j['temperature'] as num?)?.toDouble(),
    enableThinking: j['enableThinking'] as bool? ?? false,
    imageGeneration: j['imageGeneration'] as bool? ?? false,
  );
}

class AgentDefinition {
  AgentDefinition({
    required this.id,
    required this.name,
    this.icon = '',
    this.description = '',
    this.systemPrompt = '',
    this.providerId,
    this.modelId,
    this.reasoningStrength = 'medium',
    this.skillIds = const [],
    this.allowedTools = const [],
    this.deniedTools = const [],
    this.memoryScopes = const ['user', 'agent', 'project'],
    this.memoryWritePolicy = const {
      'allowUserTraits': true,
      'allowAgentSkills': true,
      'allowSteps': true,
      'allowKnowledge': true,
    },
    this.autoReplyPolicy = const {'enabled': false, 'requireMention': true},
    this.createdAt = '',
    this.updatedAt = '',
  });
  String id;
  String name;
  String icon;
  String description;
  String systemPrompt;
  String? providerId;
  String? modelId;
  String reasoningStrength;
  List<String> skillIds;
  List<String> allowedTools;
  List<String> deniedTools;
  List<String> memoryScopes;
  Map<String, dynamic> memoryWritePolicy;
  Map<String, dynamic> autoReplyPolicy;
  String createdAt;
  String updatedAt;

  Map<String, dynamic> toJson() => {
    'id': id,
    'name': name,
    'icon': icon,
    'description': description,
    'systemPrompt': systemPrompt,
    'providerId': providerId,
    'modelId': modelId,
    'reasoningStrength': reasoningStrength,
    'skillIds': skillIds,
    'allowedTools': allowedTools,
    'deniedTools': deniedTools,
    'memoryScopes': memoryScopes,
    'memoryWritePolicy': memoryWritePolicy,
    'autoReplyPolicy': autoReplyPolicy,
    if (createdAt.isNotEmpty) 'createdAt': createdAt,
    if (updatedAt.isNotEmpty) 'updatedAt': updatedAt,
  };

  static AgentDefinition fromJson(Map<String, dynamic> j) => AgentDefinition(
    id: j['id'] as String,
    name: j['name'] as String? ?? '',
    icon: j['icon'] as String? ?? '',
    description: j['description'] as String? ?? '',
    systemPrompt: j['systemPrompt'] as String? ?? '',
    providerId: j['providerId'] as String?,
    modelId: j['modelId'] as String?,
    reasoningStrength: j['reasoningStrength'] as String? ?? 'medium',
    skillIds: (j['skillIds'] as List?)?.whereType<String>().toList() ?? [],
    allowedTools:
        (j['allowedTools'] as List?)?.whereType<String>().toList() ?? [],
    deniedTools:
        (j['deniedTools'] as List?)?.whereType<String>().toList() ?? [],
    memoryScopes:
        (j['memoryScopes'] as List?)?.whereType<String>().toList() ??
        const ['user', 'agent', 'project'],
    memoryWritePolicy:
        (j['memoryWritePolicy'] as Map?)?.cast<String, dynamic>() ??
        const {
          'allowUserTraits': true,
          'allowAgentSkills': true,
          'allowSteps': true,
          'allowKnowledge': true,
        },
    autoReplyPolicy:
        (j['autoReplyPolicy'] as Map?)?.cast<String, dynamic>() ??
        const {'enabled': false, 'requireMention': true},
    createdAt: j['createdAt'] as String? ?? '',
    updatedAt: j['updatedAt'] as String? ?? '',
  );
}

/// 持久化 Agent 群组定义，对齐 Electron Agent Workspace。
class AgentGroupDefinition {
  AgentGroupDefinition({
    required this.id,
    required this.name,
    required this.coordinatorAgentId,
    required this.memberAgentIds,
    this.nativeRoomId,
    this.icon = '',
    this.description = '',
    this.maxRounds = 2,
    this.maxParallelWorkers = 2,
    this.sharedMemoryScopes = const ['group'],
    this.visibility = 'summary_only',
    this.createdAt = '',
    this.updatedAt = '',
  });

  final String id;
  final String name;
  final String icon;
  final String description;
  final String coordinatorAgentId;
  final List<String> memberAgentIds;
  final String? nativeRoomId;
  final int maxRounds;
  final int maxParallelWorkers;
  final List<String> sharedMemoryScopes;
  final String visibility;
  final String createdAt;
  final String updatedAt;

  Map<String, dynamic> toJson() => {
    'id': id,
    'name': name,
    if (icon.isNotEmpty) 'icon': icon,
    'description': description,
    'coordinatorAgentId': coordinatorAgentId,
    'memberAgentIds': memberAgentIds,
    'maxRounds': maxRounds,
    'maxParallelWorkers': maxParallelWorkers,
    'sharedMemoryScopes': sharedMemoryScopes,
    'visibility': visibility,
    if (createdAt.isNotEmpty) 'createdAt': createdAt,
    if (updatedAt.isNotEmpty) 'updatedAt': updatedAt,
  };

  static AgentGroupDefinition fromJson(Map<String, dynamic> j) =>
      AgentGroupDefinition(
        id: j['id'] as String? ?? '',
        name: j['name'] as String? ?? '',
        icon: j['icon'] as String? ?? '',
        description: j['description'] as String? ?? '',
        coordinatorAgentId: j['coordinatorAgentId'] as String? ?? '',
        nativeRoomId: j['nativeRoomId'] as String?,
        memberAgentIds:
            (j['memberAgentIds'] as List?)?.whereType<String>().toList() ?? [],
        maxRounds: (j['maxRounds'] as num?)?.toInt() ?? 2,
        maxParallelWorkers: (j['maxParallelWorkers'] as num?)?.toInt() ?? 2,
        sharedMemoryScopes:
            (j['sharedMemoryScopes'] as List?)?.whereType<String>().toList() ??
            const ['group'],
        visibility: j['visibility'] as String? ?? 'summary_only',
        createdAt: j['createdAt'] as String? ?? '',
        updatedAt: j['updatedAt'] as String? ?? '',
      );
}

class ImageEntry {
  ImageEntry({
    required this.id,
    required this.prompt,
    required this.file,
    required this.createdAt,
    this.model = '',
    this.folder = '',
    this.tags = const [],
    this.providerId,
    this.negativePrompt = '',
    this.mode = 'generate',
    this.aspect,
    this.resolution,
    this.quality,
    this.format,
    this.width,
    this.height,
  });
  final String id;
  final String prompt;
  final String file;
  final String createdAt;
  final String model;
  final String folder;
  final List<String> tags;
  final String? providerId;
  final String negativePrompt;
  final String mode;
  final String? aspect;
  final String? resolution;
  final String? quality;
  final String? format;
  final int? width;
  final int? height;

  static Map<String, dynamic> _meta(Map<String, dynamic> j) =>
      (j['meta'] as Map?)?.cast<String, dynamic>() ?? const {};

  static String _string(
    Map<String, dynamic> j,
    String key,
    Map<String, dynamic> meta,
    String metaKey,
  ) => (j[key] ?? meta[metaKey]) as String? ?? '';

  static int? _int(Map<String, dynamic> source, String key) =>
      (source[key] as num?)?.toInt();

  static ImageEntry fromJson(Map<String, dynamic> j) => ImageEntry(
    id: j['id'] as String,
    prompt: j['prompt'] as String? ?? '',
    file: j['file'] as String? ?? '',
    createdAt: j['createdAt'] as String? ?? '',
    model: j['model'] as String? ?? '',
    folder: j['folder'] as String? ?? '',
    tags: (j['tags'] as List?)?.map((e) => e as String).toList() ?? [],
    providerId: j['providerId'] as String?,
    negativePrompt: _string(j, 'negativePrompt', _meta(j), 'negativePrompt'),
    mode: _string(j, 'mode', _meta(j), 'mode').toLowerCase(),
    aspect: (j['aspect'] ?? _meta(j)['aspect']) as String?,
    resolution: (j['resolution'] ?? _meta(j)['resolution']) as String?,
    quality: (j['quality'] ?? _meta(j)['quality']) as String?,
    format: (j['format'] ?? _meta(j)['format']) as String?,
    width: _int(j, 'width') ?? _int(_meta(j), 'width'),
    height: _int(j, 'height') ?? _int(_meta(j), 'height'),
  );

  Map<String, dynamic> toJson() => {
    'id': id,
    'prompt': prompt,
    'file': file,
    'createdAt': createdAt,
    'model': model,
    'folder': folder,
    'tags': tags,
    'providerId': ?providerId,
    'negativePrompt': negativePrompt,
    'mode': mode,
    'aspect': ?aspect,
    'resolution': ?resolution,
    'quality': ?quality,
    'format': ?format,
    'width': ?width,
    'height': ?height,
  };
}

/// The action source stays in Rust. Flutter only needs its public contract.
class LightAppAction {
  LightAppAction.fromJson(Map<String, dynamic> json)
    : name = json['name'] as String,
      description = json['description'] as String? ?? '',
      inputSchema = _readObject(json['inputSchema']),
      mutates = json['mutates'] == true;

  final String name;
  final String description;
  final Map<String, dynamic> inputSchema;
  final bool mutates;
}

class LightApp {
  LightApp({
    required this.id,
    required this.name,
    required this.createdAt,
    this.version,
    this.description = '',
    this.format = 'html',
    this.enabled = true,
    this.permissions = const [],
    this.actions = const [],
    this.html,
  });
  final String id;
  final String name;
  final String createdAt;
  final String? version;
  final String description;
  final String format;
  final bool enabled;
  final List<String> permissions;
  final List<LightAppAction> actions;
  final String? html;
  static LightApp fromJson(Map<String, dynamic> j) => LightApp(
    id: j['id'] as String,
    name: j['name'] as String? ?? '',
    createdAt: j['createdAt'] as String? ?? '',
    version: j['version'] as String?,
    description: j['description'] as String? ?? '',
    format: j['format'] as String? ?? 'html',
    enabled: j['enabled'] != false,
    permissions: (j['permissions'] as List? ?? []).whereType<String>().toList(),
    actions: (j['actions'] as List? ?? [])
        .whereType<Map<String, dynamic>>()
        .map(LightAppAction.fromJson)
        .toList(),
    html: j['html'] as String?,
  );
}

/// 绘图任务（对齐 Electron 的 ImageStudioTask 队列记录）。
class StudioTask {
  StudioTask({
    required this.id,
    required this.status,
    required this.createdAt,
    required this.request,
    required this.label,
    this.createdByAgent = false,
    this.error,
    this.entries = const [],
  });
  final String id;
  final String status;
  final int createdAt;
  final Map<String, dynamic> request;
  final String label;
  final bool createdByAgent;
  final String? error;
  final List<ImageEntry> entries;

  StudioTask copyWith({
    String? status,
    String? error,
    List<ImageEntry>? entries,
    bool clearError = false,
  }) => StudioTask(
    id: id,
    status: status ?? this.status,
    createdAt: createdAt,
    request: request,
    label: label,
    createdByAgent: createdByAgent,
    error: clearError ? null : (error ?? this.error),
    entries: entries ?? this.entries,
  );

  static StudioTask fromJson(Map<String, dynamic> j) {
    final request = (j['request'] as Map?)?.cast<String, dynamic>() ?? {};
    final createdAt = (j['createdAt'] as num?)?.toInt() ?? 0;
    return StudioTask(
      id: j['id'] as String? ?? '',
      status: j['status'] as String? ?? 'queued',
      createdAt: createdAt,
      request: request,
      label: j['label'] as String? ?? request['prompt'] as String? ?? '',
      createdByAgent: j['createdByAgent'] == true,
      error: j['error'] as String?,
      entries:
          (j['entries'] as List?)
              ?.map(
                (e) => ImageEntry.fromJson((e as Map).cast<String, dynamic>()),
              )
              .toList() ??
          const [],
    );
  }

  Map<String, dynamic> toJson() => {
    'id': id,
    'status': status,
    'createdAt': createdAt,
    'request': request,
    'label': label,
    if (createdByAgent) 'createdByAgent': true,
    if (error != null) 'error': error,
    if (entries.isNotEmpty)
      'entries': entries.map((entry) => entry.toJson()).toList(),
  };
}

/// 用量汇总。
class UsageSummary {
  UsageSummary({
    required this.daily,
    required this.byModel,
    required this.totalCost,
    required this.totalInputTokens,
    required this.totalOutputTokens,
    this.cacheReadTokens = 0,
    this.cacheTrackedInputTokens = 0,
  });
  final List<Map<String, dynamic>> daily;
  final List<Map<String, dynamic>> byModel;
  final double totalCost;
  final int totalInputTokens;
  final int totalOutputTokens;
  final int cacheReadTokens;
  final int cacheTrackedInputTokens;

  static UsageSummary fromJson(Map<String, dynamic> j) => UsageSummary(
    daily:
        (j['daily'] as List?)
            ?.map((e) => (e as Map).cast<String, dynamic>())
            .toList() ??
        [],
    byModel:
        (j['byModel'] as List?)
            ?.map((e) => (e as Map).cast<String, dynamic>())
            .toList() ??
        [],
    cacheReadTokens: (j['cacheReadTokens'] as num?)?.toInt() ?? 0,
    cacheTrackedInputTokens:
        (j['cacheTrackedInputTokens'] as num?)?.toInt() ?? 0,
    totalCost: (j['totalCost'] as num?)?.toDouble() ?? 0,
    totalInputTokens: (j['totalInputTokens'] as num?)?.toInt() ?? 0,
    totalOutputTokens: (j['totalOutputTokens'] as num?)?.toInt() ?? 0,
  );
}

class GroupSession {
  GroupSession({
    required this.id,
    required this.topic,
    this.room = false,
    this.logicalGroupId,
    required this.mode,
    required this.members,
    required this.status,
    this.coordinator,
    this.conversationId = '',
    this.createdAt = '',
    this.maxParallelWorkers = 2,
    this.pendingInjections = const [],
    this.activeMemberIds = const [],
  });
  final String id;
  final String topic;
  final bool room;
  final String? logicalGroupId;
  final String mode;
  final List<dynamic> members;
  final String status;
  final String? coordinator;
  final String conversationId;
  final String createdAt;
  final int maxParallelWorkers;
  final List<dynamic> pendingInjections;
  final List<String> activeMemberIds;

  List<Map<String, dynamic>> get normalizedMembers => members
      .whereType<Map>()
      .map((member) => member.cast<String, dynamic>())
      .toList(growable: false);

  List<String> get memberNames => normalizedMembers
      .map((member) => member['name'] as String? ?? '')
      .where((name) => name.isNotEmpty)
      .toList(growable: false);

  static GroupSession fromJson(Map<String, dynamic> j) => GroupSession(
    id: j['id'] as String,
    topic: j['topic'] as String? ?? '',
    room: j['room'] == true,
    logicalGroupId: j['logicalGroupId'] as String?,
    mode: j['mode'] as String? ?? 'discussion',
    members: j['members'] as List? ?? [],
    status: j['status'] as String? ?? 'open',
    coordinator: j['coordinator'] as String?,
    conversationId:
        j['conversationId'] as String? ?? 'group-${j['id'] as String}',
    createdAt: (j['createdAt'] ?? j['created_at']) as String? ?? '',
    maxParallelWorkers:
        ((j['maxParallelWorkers'] ?? j['max_parallel_workers']) as num?)
            ?.toInt() ??
        2,
    pendingInjections:
        j['pendingInjections'] as List? ??
        j['pending_injections'] as List? ??
        [],
    activeMemberIds:
        (j['activeMemberIds'] as List? ?? j['active_member_ids'] as List?)
            ?.whereType<String>()
            .toList() ??
        const [],
  );
}

class SkillArgument {
  const SkillArgument({
    required this.name,
    this.description = '',
    this.required = false,
  });

  final String name;
  final String description;
  final bool required;

  static SkillArgument fromJson(Map<String, dynamic> j) => SkillArgument(
    name: j['name'] as String? ?? '',
    description: j['description'] as String? ?? '',
    required: j['required'] as bool? ?? false,
  );

  Map<String, dynamic> toJson() => {
    'name': name,
    'description': description,
    'required': required,
  };
}

class SkillDescriptor {
  SkillDescriptor({
    required this.name,
    required this.description,
    required this.instructions,
    this.whenToUse,
    this.arguments = const [],
    this.allowedTools = const [],
    this.context = 'inline',
    this.path = '',
  });
  final String name;
  final String description;
  final String instructions;
  final String? whenToUse;
  final List<SkillArgument> arguments;
  final List<String> allowedTools;
  final String context;
  final String path;

  static SkillDescriptor fromJson(Map<String, dynamic> j) => SkillDescriptor(
    name: j['name'] as String? ?? '',
    description: j['description'] as String? ?? '',
    instructions: j['instructions'] as String? ?? '',
    whenToUse: (j['whenToUse'] ?? j['when_to_use']) as String?,
    arguments:
        (j['arguments'] as List?)
            ?.whereType<Map>()
            .map((argument) => SkillArgument.fromJson(argument.cast()))
            .toList() ??
        const [],
    allowedTools:
        (j['allowedTools'] as List? ?? j['allowed_tools'] as List?)
            ?.whereType<String>()
            .toList() ??
        const [],
    context: j['context'] as String? ?? 'inline',
    path: j['path'] as String? ?? '',
  );

  Map<String, dynamic> toJson() => {
    'name': name,
    'description': description,
    if (whenToUse != null && whenToUse!.isNotEmpty) 'whenToUse': whenToUse,
    if (arguments.isNotEmpty)
      'arguments': arguments.map((argument) => argument.toJson()).toList(),
    if (allowedTools.isNotEmpty) 'allowedTools': allowedTools,
    'context': context,
    'instructions': instructions,
    if (path.isNotEmpty) 'path': path,
  };
}

/// Structured cadence used by Electron scheduled tasks. Legacy cron entries
/// are represented with `kind == 'cron'` and [expression] populated.
class ScheduledTaskSchedule {
  const ScheduledTaskSchedule({
    required this.kind,
    this.runAt,
    this.everyMinutes,
    this.startAt,
    this.timeOfDay,
    this.weekdays = const [],
    this.dates = const [],
    this.expression,
  });

  final String kind;
  final String? runAt;
  final int? everyMinutes;
  final String? startAt;
  final String? timeOfDay;
  final List<int> weekdays;
  final List<String> dates;
  final String? expression;

  bool get isLegacyCron => kind == 'cron';

  static ScheduledTaskSchedule? tryParse(Object? value) {
    if (value is! Map) return null;
    final j = value.cast<String, dynamic>();
    final kind =
        (j['kind'] ?? j['scheduleKind'] ?? j['schedule_kind']) as String? ?? '';
    if (kind.isEmpty) return null;
    final weekdays =
        (j['weekdays'] as List?)
            ?.whereType<num>()
            .map((day) => day.toInt())
            .toList() ??
        const <int>[];
    final dates =
        (j['dates'] as List?)?.whereType<String>().toList() ?? const <String>[];
    return ScheduledTaskSchedule(
      kind: kind,
      runAt: j['runAt'] as String? ?? j['run_at'] as String?,
      everyMinutes: ((j['everyMinutes'] ?? j['every_minutes']) as num?)
          ?.toInt(),
      startAt: j['startAt'] as String? ?? j['start_at'] as String?,
      timeOfDay: j['timeOfDay'] as String? ?? j['time_of_day'] as String?,
      weekdays: weekdays,
      dates: dates,
      expression: j['expression'] as String? ?? j['cron'] as String?,
    );
  }

  Map<String, dynamic> toJson() => {
    'kind': kind,
    if (runAt != null) 'runAt': runAt,
    if (everyMinutes != null) 'everyMinutes': everyMinutes,
    if (startAt != null) 'startAt': startAt,
    if (timeOfDay != null) 'timeOfDay': timeOfDay,
    if (weekdays.isNotEmpty) 'weekdays': weekdays,
    if (dates.isNotEmpty) 'dates': dates,
    if (expression != null) 'expression': expression,
  };
}

class ScheduledTaskRetryPolicy {
  const ScheduledTaskRetryPolicy({
    this.maxRetries = 0,
    this.retryDelayMinutes = 5,
  });

  final int maxRetries;
  final int retryDelayMinutes;

  static ScheduledTaskRetryPolicy fromJson(Object? value) {
    if (value is! Map) return const ScheduledTaskRetryPolicy();
    final j = value.cast<String, dynamic>();
    return ScheduledTaskRetryPolicy(
      maxRetries: ((j['maxRetries'] ?? j['max_retries']) as num?)?.toInt() ?? 0,
      retryDelayMinutes:
          ((j['retryDelayMinutes'] ?? j['retry_delay_minutes']) as num?)
              ?.toInt() ??
          5,
    );
  }

  Map<String, dynamic> toJson() => {
    'maxRetries': maxRetries,
    'retryDelayMinutes': retryDelayMinutes,
  };
}

class ScheduleEntry {
  ScheduleEntry({
    required this.id,
    required this.name,
    required this.cron,
    required this.task,
    required this.enabled,
    this.nextRunAt,
    this.lastRunAt,
    this.schedule,
    this.selectedSkillIds = const [],
    this.selectedMcpServerIds = const [],
    this.toolPolicy = 'standard',
    this.providerId,
    this.modelId,
    this.retryPolicy = const ScheduledTaskRetryPolicy(),
    this.retryScheduledAt,
    this.retryAttempt = 0,
    this.createdBy = 'manual',
    this.createdAt = '',
    this.updatedAt = '',
    this.lastStatus = 'idle',
  });
  final String id;
  final String name;
  final String cron;
  final String task;
  final bool enabled;
  final String? nextRunAt;
  final String? lastRunAt;
  final ScheduledTaskSchedule? schedule;
  final List<String> selectedSkillIds;
  final List<String> selectedMcpServerIds;

  /// 无人值守运行的工具权限模式：`standard` 保持默认（ask 类工具与 shell 一律
  /// 跳过）；`autoApprove` 运行时自动批准（毁灭性命令仍由 Rust 权限引擎拒绝）。
  final String toolPolicy;

  /// 任务级供应商/模型钉扎（与全局默认供应商分离；null = 跟随默认）。
  final String? providerId;
  final String? modelId;
  final ScheduledTaskRetryPolicy retryPolicy;
  final String? retryScheduledAt;
  final int retryAttempt;
  final String createdBy;
  final String createdAt;
  final String updatedAt;
  final String lastStatus;

  String get title => name;
  String get prompt => task;

  static ScheduleEntry fromJson(Map<String, dynamic> j) => ScheduleEntry(
    id: j['id'] as String? ?? '',
    name: (j['name'] ?? j['title']) as String? ?? '',
    cron: j['cron'] as String? ?? '',
    task: (j['task'] ?? j['prompt']) as String? ?? '',
    enabled: j['enabled'] as bool? ?? true,
    nextRunAt: (j['nextRunAt'] ?? j['next_run_at']) as String?,
    lastRunAt: (j['lastRunAt'] ?? j['last_run_at']) as String?,
    schedule: ScheduledTaskSchedule.tryParse(j['schedule']),
    selectedSkillIds:
        (j['selectedSkillIds'] as List? ?? j['selected_skill_ids'] as List?)
            ?.whereType<String>()
            .toList() ??
        const [],
    selectedMcpServerIds:
        (j['selectedMcpServerIds'] as List? ??
                j['selected_mcp_server_ids'] as List?)
            ?.whereType<String>()
            .toList() ??
        const [],
    toolPolicy:
        ((j['toolPolicy'] ?? j['tool_policy']) as String?) == 'autoApprove'
        ? 'autoApprove'
        : 'standard',
    providerId: (j['providerId'] ?? j['provider_id']) as String?,
    modelId: (j['modelId'] ?? j['model_id']) as String?,
    retryPolicy: ScheduledTaskRetryPolicy.fromJson(
      j['retryPolicy'] ?? j['retry_policy'],
    ),
    retryScheduledAt:
        (j['retryScheduledAt'] ?? j['retry_scheduled_at']) as String?,
    retryAttempt:
        ((j['retryAttempt'] ?? j['retry_attempt']) as num?)?.toInt() ?? 0,
    createdBy: (j['createdBy'] ?? j['created_by']) as String? ?? 'manual',
    createdAt: (j['createdAt'] ?? j['created_at']) as String? ?? '',
    updatedAt: (j['updatedAt'] ?? j['updated_at']) as String? ?? '',
    lastStatus: (j['lastStatus'] ?? j['last_status']) as String? ?? 'idle',
  );

  Map<String, dynamic> toJson() => {
    'id': id,
    'name': name,
    'cron': cron,
    'task': task,
    'enabled': enabled,
    if (lastRunAt != null) 'lastRunAt': lastRunAt,
    if (nextRunAt != null) 'nextRunAt': nextRunAt,
    if (schedule != null) 'schedule': schedule!.toJson(),
    'selectedSkillIds': selectedSkillIds,
    'selectedMcpServerIds': selectedMcpServerIds,
    'toolPolicy': toolPolicy,
    if (providerId != null) 'providerId': providerId,
    if (modelId != null) 'modelId': modelId,
    'retryPolicy': retryPolicy.toJson(),
    if (retryScheduledAt != null) 'retryScheduledAt': retryScheduledAt,
    'retryAttempt': retryAttempt,
    'createdBy': createdBy,
    if (createdAt.isNotEmpty) 'createdAt': createdAt,
    if (updatedAt.isNotEmpty) 'updatedAt': updatedAt,
    'lastStatus': lastStatus,
  };
}

class MemoryInsight {
  const MemoryInsight(this.category, this.basis, this.summary, this.sources);
  final String category;
  final String basis;
  final String summary;
  final List<WorkspaceMemoryEntry> sources;

  static MemoryInsight? parse(
    Map data,
    Map<String, WorkspaceMemoryEntry> records,
  ) {
    final ids = data['entryIds'];
    final summary = data['summary'];
    if (ids is! List ||
        ids.isEmpty ||
        summary is! String ||
        summary.trim().isEmpty) {
      return null;
    }
    final sources = <WorkspaceMemoryEntry>[];
    for (final id in ids) {
      final entry = records[id];
      if (entry == null ||
          entry.scopeType != data['scopeType'] ||
          entry.scopeId != data['scopeId'] ||
          entry.status != 'active' ||
          entry.needsRepair) {
        return null;
      }
      sources.add(entry);
    }
    return MemoryInsight(
      data['category'] as String,
      data['basis'] as String,
      summary,
      sources,
    );
  }
}

class MemoryLibrary {
  const MemoryLibrary(
    this.entries, {
    this.insights = const [],
    this.partial = false,
  });
  final List<WorkspaceMemoryEntry> entries;
  final List<MemoryInsight> insights;
  final bool partial;

  factory MemoryLibrary.fromMap(Map data) {
    final entries = (data['entries'] as List? ?? const [])
        .whereType<Map>()
        .map(WorkspaceMemoryEntry.fromMap)
        .toList();
    final records = {for (final entry in entries) entry.id: entry};
    return MemoryLibrary(
      entries,
      insights: (data['insights'] as List? ?? const [])
          .whereType<Map>()
          .map((m) => MemoryInsight.parse(m, records))
          .whereType<MemoryInsight>()
          .toList(),
      partial: data['insightsPartial'] == true,
    );
  }
}

/// Agent 工作区记忆条目（对齐 protocol::WorkspaceMemoryEntry，camelCase）。
/// 手动新建时桌面端默认落在 `user:local-user` 作用域，这里保持一致。
class WorkspaceMemoryEntry {
  const WorkspaceMemoryEntry({
    this.id = '',
    this.scopeType = 'user',
    this.scopeId = 'local-user',
    this.memoryType = 'knowledge',
    required this.title,
    required this.summary,
    this.details,
    this.sourceText,
    this.sourcePredicate,
    this.sourceConversationId,
    this.sourceSessionId,
    this.sourceMessageIds = const [],
    this.tags = const [],
    this.importance = 0.5,
    this.confidence = 0.5,
    this.pinned = false,
    this.status = 'active',
    this.needsRepair = false,
    this.origin,
    this.evidenceCount,
    this.revision = 1,
    this.lastConfirmedAt,
    this.expiresAt,
    this.lastUsedAt,
    this.createdAt = '',
    this.updatedAt = '',
  });

  final String id;
  final String scopeType;
  final String scopeId;
  final String memoryType;
  final String title;
  final String summary;
  final String? details;
  final String? sourceText;
  final String? sourcePredicate;
  final String? sourceConversationId;
  final String? sourceSessionId;
  final List<String> sourceMessageIds;
  final List<String> tags;
  final double importance;
  final double confidence;
  final bool pinned;
  final String status;
  final bool needsRepair;
  final String? origin;
  final int? evidenceCount;
  final int revision;
  final String? lastConfirmedAt;
  final String? expiresAt;
  final String? lastUsedAt;
  final String createdAt;
  final String updatedAt;

  static WorkspaceMemoryEntry fromMap(Map map) {
    final j = map.cast<String, dynamic>();
    return WorkspaceMemoryEntry(
      id: j['id'] as String? ?? '',
      scopeType: j['scopeType'] as String? ?? 'user',
      scopeId: j['scopeId'] as String? ?? '',
      memoryType: j['memoryType'] as String? ?? 'knowledge',
      title: j['title'] as String? ?? '',
      summary: j['summary'] as String? ?? '',
      details: j['details'] as String?,
      sourceText: j['sourceText'] as String?,
      sourcePredicate: j['sourcePredicate'] as String?,
      sourceConversationId: j['sourceConversationId'] as String?,
      sourceSessionId: j['sourceSessionId'] as String?,
      sourceMessageIds:
          (j['sourceMessageIds'] as List?)?.whereType<String>().toList() ??
          const [],
      tags: (j['tags'] as List?)?.whereType<String>().toList() ?? const [],
      importance: (j['importance'] as num?)?.toDouble() ?? 0.5,
      confidence: (j['confidence'] as num?)?.toDouble() ?? 0.5,
      pinned: j['pinned'] as bool? ?? false,
      status: j['status'] as String? ?? 'active',
      needsRepair: j['needsRepair'] == true,
      origin: j['origin'] as String?,
      evidenceCount: (j['evidenceCount'] as num?)?.toInt(),
      revision: (j['revision'] as num?)?.toInt() ?? 1,
      lastConfirmedAt: j['lastConfirmedAt'] as String?,
      expiresAt: j['expiresAt'] as String?,
      lastUsedAt: j['lastUsedAt'] as String?,
      createdAt: j['createdAt'] as String? ?? '',
      updatedAt: j['updatedAt'] as String? ?? '',
    );
  }

  Map<String, dynamic> toJson() => {
    if (id.isNotEmpty) 'id': id,
    'scopeType': scopeType,
    'scopeId': scopeId,
    'memoryType': memoryType,
    'title': title,
    'summary': summary,
    if (details != null && details!.trim().isNotEmpty) 'details': details,
    'sourceText': ?sourceText,
    'sourcePredicate': ?sourcePredicate,
    'sourceConversationId': ?sourceConversationId,
    'sourceSessionId': ?sourceSessionId,
    if (sourceMessageIds.isNotEmpty) 'sourceMessageIds': sourceMessageIds,
    'tags': tags,
    'importance': importance,
    'confidence': confidence,
    'pinned': pinned,
    // Origin, lifecycle and evidence counts are owned by the local engine.
    'lastUsedAt': ?lastUsedAt,
    if (createdAt.isNotEmpty) 'createdAt': createdAt,
    if (updatedAt.isNotEmpty) 'updatedAt': updatedAt,
  };
}

/// Durable MCP configuration. Flutter keeps Electron's settings shape
/// (`id` + `command`/`url`), while Rust also accepts the compact `target`
/// shape used by direct harness callers.
class McpServerConfig {
  const McpServerConfig({
    required this.id,
    required this.name,
    this.enabled = true,
    this.transport = 'stdio',
    this.command = '',
    this.args = const [],
    this.cwd = '',
    this.env = const {},
    this.url = '',
    this.headers = const {},
    this.timeoutMs = 15000,
  });

  final String id;
  final String name;
  final bool enabled;
  final String transport;
  final String command;
  final List<String> args;
  final String cwd;
  final Map<String, String> env;
  final String url;
  final Map<String, String> headers;
  final int timeoutMs;

  static Map<String, String> _stringMap(Object? value) {
    if (value is! Map) return const <String, String>{};
    return value.map<String, String>(
      (key, value) => MapEntry(key.toString(), value.toString()),
    );
  }

  static McpServerConfig fromJson(Map<String, dynamic> j) {
    final id = (j['id'] ?? j['serverId'] ?? j['name']) as String? ?? '';
    final transport = j['transport'] as String? ?? 'stdio';
    final target = j['target'] as String? ?? '';
    final command =
        j['command'] as String? ?? (transport == 'stdio' ? target : '');
    final url = j['url'] as String? ?? (transport != 'stdio' ? target : '');
    return McpServerConfig(
      id: id,
      name:
          (j['displayName'] ?? j['display_name'] ?? j['name']) as String? ?? id,
      enabled: j['enabled'] as bool? ?? true,
      transport: transport,
      command: command,
      args: (j['args'] as List?)?.whereType<String>().toList() ?? const [],
      cwd: j['cwd'] as String? ?? '',
      env: _stringMap(j['env']),
      url: url,
      headers: _stringMap(j['headers']),
      timeoutMs:
          ((j['timeoutMs'] ?? j['timeout_ms']) as num?)?.toInt() ?? 15000,
    );
  }

  /// Settings shape consumed by `settings.set` and `mcp.reload`.
  Map<String, dynamic> toJson() => {
    'id': id,
    'name': name,
    'enabled': enabled,
    'transport': transport,
    'command': command,
    'args': args,
    'cwd': cwd,
    'env': env,
    'url': url,
    'headers': headers,
    'timeoutMs': timeoutMs,
  };
}

class McpTool {
  const McpTool({
    required this.server,
    required this.name,
    this.serverName = '',
    this.description = '',
    this.inputSchema = const {},
  });

  final String server;
  final String serverName;
  final String name;
  final String description;
  final Map<String, dynamic> inputSchema;

  static McpTool fromJson(Map<String, dynamic> j) => McpTool(
    server: (j['server'] ?? j['serverId'] ?? j['server_id']) as String? ?? '',
    serverName: j['serverName'] as String? ?? '',
    name: j['name'] as String? ?? '',
    description: j['description'] as String? ?? '',
    inputSchema: (j['inputSchema'] ?? j['input_schema']) is Map
        ? ((j['inputSchema'] ?? j['input_schema']) as Map)
              .cast<String, dynamic>()
        : const {},
  );

  Map<String, dynamic> toJson() => {
    'server': server,
    'serverName': serverName,
    'name': name,
    'description': description,
    'inputSchema': inputSchema,
  };
}

class McpToolSummary {
  const McpToolSummary({
    required this.name,
    this.localName = '',
    this.description = '',
    this.inputSchema = const {},
  });

  final String name;
  final String localName;
  final String description;
  final Map<String, dynamic> inputSchema;

  static McpToolSummary fromJson(Map<String, dynamic> j) => McpToolSummary(
    name: j['name'] as String? ?? '',
    localName: (j['localName'] ?? j['local_name']) as String? ?? '',
    description: j['description'] as String? ?? '',
    inputSchema: (j['inputSchema'] ?? j['input_schema']) is Map
        ? ((j['inputSchema'] ?? j['input_schema']) as Map)
              .cast<String, dynamic>()
        : const {},
  );
}

class McpResourceSummary {
  const McpResourceSummary({
    required this.uri,
    required this.name,
    this.description,
    this.mimeType,
  });

  final String uri;
  final String name;
  final String? description;
  final String? mimeType;

  static McpResourceSummary fromJson(Map<String, dynamic> j) =>
      McpResourceSummary(
        uri: j['uri'] as String? ?? '',
        name: j['name'] as String? ?? '',
        description: j['description'] as String?,
        mimeType: (j['mimeType'] ?? j['mime_type']) as String?,
      );
}

class McpPromptArgumentSummary {
  const McpPromptArgumentSummary({
    required this.name,
    this.description,
    this.required,
  });

  final String name;
  final String? description;
  final bool? required;

  static McpPromptArgumentSummary fromJson(Map<String, dynamic> j) =>
      McpPromptArgumentSummary(
        name: j['name'] as String? ?? '',
        description: j['description'] as String?,
        required: j['required'] as bool?,
      );
}

class McpPromptSummary {
  const McpPromptSummary({
    required this.name,
    this.description = '',
    this.arguments = const [],
  });

  final String name;
  final String description;
  final List<McpPromptArgumentSummary> arguments;

  static McpPromptSummary fromJson(Map<String, dynamic> j) => McpPromptSummary(
    name: j['name'] as String? ?? '',
    description: j['description'] as String? ?? '',
    arguments:
        (j['arguments'] as List?)
            ?.whereType<Map>()
            .map(
              (argument) => McpPromptArgumentSummary.fromJson(argument.cast()),
            )
            .toList() ??
        const [],
  );
}

class McpCapabilities {
  const McpCapabilities({
    this.tools = false,
    this.resources = false,
    this.prompts = false,
  });

  final bool tools;
  final bool resources;
  final bool prompts;

  static McpCapabilities fromJson(Object? value) {
    if (value is! Map) return const McpCapabilities();
    return McpCapabilities(
      tools: value['tools'] as bool? ?? false,
      resources: value['resources'] as bool? ?? false,
      prompts: value['prompts'] as bool? ?? false,
    );
  }
}

class McpServerSnapshot {
  const McpServerSnapshot({
    required this.id,
    required this.name,
    required this.enabled,
    required this.transport,
    required this.status,
    this.error,
    this.updatedAt,
    this.tools = const [],
    this.resources = const [],
    this.prompts = const [],
    this.capabilities = const McpCapabilities(),
  });

  final String id;
  final String name;
  final bool enabled;
  final String transport;
  final String status;
  final String? error;
  final String? updatedAt;
  final List<McpToolSummary> tools;
  final List<McpResourceSummary> resources;
  final List<McpPromptSummary> prompts;
  final McpCapabilities capabilities;

  static McpServerSnapshot fromJson(Map<String, dynamic> j) =>
      McpServerSnapshot(
        id: j['id'] as String? ?? '',
        name: j['name'] as String? ?? '',
        enabled: j['enabled'] as bool? ?? false,
        transport: j['transport'] as String? ?? '',
        status: j['status'] as String? ?? 'disconnected',
        error: j['error'] as String?,
        updatedAt: (j['updatedAt'] ?? j['updated_at']) as String?,
        tools:
            (j['tools'] as List?)
                ?.whereType<Map>()
                .map((tool) => McpToolSummary.fromJson(tool.cast()))
                .toList() ??
            const [],
        resources:
            (j['resources'] as List?)
                ?.whereType<Map>()
                .map((resource) => McpResourceSummary.fromJson(resource.cast()))
                .toList() ??
            const [],
        prompts:
            (j['prompts'] as List?)
                ?.whereType<Map>()
                .map((prompt) => McpPromptSummary.fromJson(prompt.cast()))
                .toList() ??
            const [],
        capabilities: McpCapabilities.fromJson(j['capabilities']),
      );
}

class McpStateSnapshot {
  const McpStateSnapshot({required this.servers, required this.updatedAt});

  final List<McpServerSnapshot> servers;
  final String updatedAt;

  static McpStateSnapshot fromJson(Map<String, dynamic> j) => McpStateSnapshot(
    servers:
        (j['servers'] as List?)
            ?.whereType<Map>()
            .map((server) => McpServerSnapshot.fromJson(server.cast()))
            .toList() ??
        const [],
    updatedAt: (j['updatedAt'] ?? j['updated_at']) as String? ?? '',
  );
}

class McpListResult {
  const McpListResult({required this.servers, required this.tools});

  final List<String> servers;
  final List<McpTool> tools;

  static McpListResult fromJson(Map<String, dynamic> j) => McpListResult(
    servers: (j['servers'] as List?)?.whereType<String>().toList() ?? const [],
    tools:
        (j['tools'] as List?)
            ?.whereType<Map>()
            .map((tool) => McpTool.fromJson(tool.cast()))
            .toList() ??
        const [],
  );
}

enum HarnessState { disconnected, connecting, connected }

class PendingPermission {
  PendingPermission({
    required this.streamId,
    required this.requestId,
    required this.toolName,
    required this.argsSummary,
  });
  final String streamId;
  final String requestId;
  final String toolName;
  final String argsSummary;
}

/// 宿主反向请求（ask_user / page_automation / document.openOriginal）。
class HostRequest {
  HostRequest({
    required this.streamId,
    required this.requestId,
    required this.kind,
    required this.payload,
  });
  final String streamId;
  final String requestId;
  final String kind; // ask_user / page_automation / document.openOriginal / scheduler.progress / scheduler.report
  final Map<String, dynamic> payload;
}

/// Web 快捷方式（轻应用）。
class WebApp {
  WebApp({required this.name, required this.url});
  final String name;
  final String url;
  Map<String, dynamic> toJson() => {'name': name, 'url': url};
  static WebApp fromJson(Map<String, dynamic> j) =>
      WebApp(name: j['name'] as String, url: j['url'] as String);
}

/// Only the interval between starting a run and attaching its listener needs
/// buffering. Bound the wire size as well as the number of deltas.
class _StreamSlot {
  _StreamSlot(this.lastSeq);

  int lastSeq;
  bool allowGroupRestart = false;
  StreamController<EventFrame>? controller;
  Timer? expiry;
  final early = Queue<({EventFrame frame, int units})>();
  int units = 0;

  bool get ended =>
      early.isNotEmpty &&
      const {'done', 'error'}.contains(early.last.frame.kind);

  void buffer(EventFrame frame, int size) {
    const limit = 128 * 1024; // UTF-16 code units per unclaimed stream.
    if (ended) return;
    if (size > limit) {
      // Keep an explicit failure instead of dropping an oversized terminal
      // or letting a missing image/tool result look like a successful turn.
      frame = EventFrame(
        streamId: frame.streamId,
        seq: frame.seq,
        ts: '',
        kind: 'error',
        data: const {'message': '事件内容过大，请重新打开会话查看结果。'},
      );
      size = 128;
    }
    while (early.length >= 256 || units + size > limit) {
      units -= early.removeFirst().units;
    }
    early.add((frame: frame, units: size));
    units += size;
  }
}

/// Harness WS 客户端（单例）。
class HarnessClient {
  HarnessClient._();

  static final HarnessClient instance = HarnessClient._();

  WebSocketChannel? _channel;
  int _nextId = 1;
  final Map<String, Completer<dynamic>> _pending = {};
  final Map<String, _StreamSlot> _streams = {};
  final Map<String, _StreamSlot> _streamBacklog = {};
  final Map<int, String> _startingStreams = {};
  // A delayed subscriber must not wait forever if its handoff was evicted.
  final Set<String> _missedStreams = {};
  // Track recent sequence numbers for global listeners without making
  // background jobs or completed runs candidates for chat.resume.
  final Map<String, int> _recentSeq = {};
  final Set<String> _activeStudioStreams = {};
  final _stateCtrl = StreamController<HarnessState>.broadcast();
  final _permissionsCtrl = StreamController<PendingPermission>.broadcast();
  final _hostRequestsCtrl = StreamController<HostRequest>.broadcast();
  final _allFramesCtrl = StreamController<EventFrame>.broadcast();
  final _studioTasksChangedCtrl = StreamController<void>.broadcast();
  Future<void> _studioTaskWriteQueue = Future<void>.value();

  String _host = '127.0.0.1';
  int _port = 19527;
  String _authToken = '';
  bool _handshaked = false;
  bool _disposed = false;
  Timer? _reconnectTimer;

  Stream<HarnessState> get stateStream => _stateCtrl.stream;
  HarnessState get state => _channel != null && _handshaked
      ? HarnessState.connected
      : HarnessState.disconnected;
  Stream<EventFrame> get events => _allFramesCtrl.stream;
  Stream<PendingPermission> get permissionRequests => _permissionsCtrl.stream;
  Stream<HostRequest> get hostRequests => _hostRequestsCtrl.stream;
  Stream<void> get studioTasksChanged => _studioTasksChangedCtrl.stream;
  bool isStudioStreamActive(String streamId) =>
      _activeStudioStreams.contains(streamId);
  String get host => _host;
  int get port => _port;

  void configure({
    required String host,
    required int port,
    required String authToken,
  }) {
    if (authToken.isEmpty) {
      throw ArgumentError.value(authToken, 'authToken', 'must not be empty');
    }
    _host = host;
    _port = port;
    _authToken = authToken;
  }

  Uri resourceUri(String path) => Uri(
    scheme: 'http',
    host: _host,
    port: _port,
    path: path.startsWith('/') ? path : '/$path',
    queryParameters: {'token': _authToken},
  );

  Future<void> connect() async {
    if (_channel != null) return;
    _disposed = false;
    _stateCtrl.add(HarnessState.connecting);
    final url = Uri(
      scheme: 'ws',
      host: _host,
      port: _port,
      path: '/ws',
      queryParameters: {'token': _authToken},
    );
    try {
      final channel = WebSocketChannel.connect(url);
      await channel.ready.timeout(const Duration(seconds: 5));
      _channel = channel;
      channel.stream.listen(
        (raw) {
          if (identical(_channel, channel)) _onMessage(raw);
        },
        onDone: () => _onDisconnected(channel),
        onError: (_) => _onDisconnected(channel),
      );
      await _handshake();
      _stateCtrl.add(HarnessState.connected);
    } catch (e) {
      _channel = null;
      _stateCtrl.add(HarnessState.disconnected);
      rethrow;
    }
  }

  Future<void> _handshake() async {
    await call('initialize', {
      'protocolVersion': '1.0',
      'capabilities': {
        'platform': 'mobile',
        // The mobile app mounts GlobalDialogHost and can answer permission
        // requests. Without this flag ask-permission tools are rejected before
        // execution, which made image tools appear to hang without queueing.
        'features': [
          'lightweight_runtime',
          'webview_automation',
          'interactive',
        ],
        'excludes': ['subprocess', 'port_binding', 'webhook_receiver'],
      },
    });
    _handshaked = true;
  }

  void _onDisconnected(WebSocketChannel channel) {
    if (!identical(_channel, channel)) return;
    _channel = null;
    _handshaked = false;
    _failAllPending(Exception('harness connection closed'));
    _stateCtrl.add(HarnessState.disconnected);
    if (_disposed) return;
    _reconnectTimer?.cancel();
    _reconnectTimer = Timer(const Duration(seconds: 2), () async {
      try {
        await connect();
        await _resumeAll();
      } catch (_) {}
    });
  }

  Future<void> _resumeAll() async {
    final channel = _channel;
    for (final entry in _streams.entries.toList()) {
      final slot = entry.value;
      bool current() =>
          identical(channel, _channel) && identical(_streams[entry.key], slot);
      if (!current()) continue;
      try {
        final result = await call('chat.resume', {
          'streamId': entry.key,
          'afterSeq': slot.lastSeq,
        });
        final events = result?['events'] as List?;
        if (events != null) {
          for (final e in events) {
            if (!current()) break;
            final frame = EventFrame.fromJson(
              (e as Map).cast<String, dynamic>(),
            );
            if (frame.streamId == entry.key) _dispatchFrame(frame);
          }
        }
      } catch (error) {
        if (current() &&
            error.toString().contains('stream not found or expired')) {
          _streams.remove(entry.key);
          _activeStudioStreams.remove(entry.key);
          slot.controller!.addError(error);
          unawaited(slot.controller!.close());
        }
      }
    }
  }

  void _onMessage(dynamic raw) {
    final msg = jsonDecode(raw as String) as Map<String, dynamic>;
    if (msg.containsKey('id') &&
        (msg.containsKey('result') || msg.containsKey('error'))) {
      final id = msg['id'];
      final completer = id == null ? null : _pending.remove(id.toString());
      if (msg.containsKey('error')) {
        final error = Exception(msg['error']?['message'] ?? 'rpc error');
        if (completer != null) {
          completer.completeError(error);
        } else {
          // Parse/invalid-request responses use id=null because the server
          // cannot correlate them. They invalidate the in-flight batch rather
          // than leaving every caller blocked until its timeout.
          _failAllPending(error);
        }
      } else {
        completer?.complete(msg['result']);
      }
      return;
    }
    if (msg['method'] == 'event') {
      final frame = EventFrame.fromJson(
        (msg['params'] as Map).cast<String, dynamic>(),
      );
      _dispatchFrame(frame, wireUnits: raw.length);
    }
  }

  static final _childStream = RegExp(
    r':subagent:1:[a-f0-9]{32}(:subagent:2:[a-f0-9]{32})?$',
  );

  Future<void> _declineChildRequest(EventFrame frame) async {
    final id = frame.data['requestId'];
    if (id is! String || id.isEmpty) return;
    try {
      if (frame.kind == 'permission_request') {
        await respondPermission(id, false);
      } else {
        await respondHost(id, {
          'error': 'Only the main agent can request a user decision',
        });
      }
    } catch (_) {
      // The child may have stopped or disconnected before the response.
    }
  }

  void _dispatchFrame(EventFrame frame, {int wireUnits = 0}) {
    // Rust host broadcasts (including onlineGroups.changed) all use seq=0.
    // They are not replayable chat streams and must never enter that cache.
    if (frame.kind == 'host_event') {
      _allFramesCtrl.add(frame);
      return;
    }
    // The parent owns the public subagent_update snapshots and their replay.
    // Do not cache private child transcripts or let legacy child prompts open
    // a global dialog. Non-interactive host services can still answer.
    if (_childStream.hasMatch(frame.streamId)) {
      if (frame.kind == 'permission_request' ||
          frame.kind == 'host_request' &&
              const {
                'ask_user',
                'sudo_password',
              }.contains(frame.data['requestKind'])) {
        unawaited(_declineChildRequest(frame));
      } else if (frame.kind == 'host_request') {
        _publishHostRequest(frame);
      }
      return;
    }
    final id = frame.streamId;
    final slot = _streams[id] ?? _streamBacklog[id];
    final last = slot?.lastSeq ?? _recentSeq[id] ?? -1;
    // A group keeps its ID, but an expired Rust channel restarts at seq 0.
    if (frame.seq <= last &&
        !(frame.seq == 0 && slot?.allowGroupRestart == true)) {
      return;
    }
    final stream = slot?.controller;
    final terminal = frame.kind == 'done' || frame.kind == 'error';
    if (stream == null || terminal) _rememberSequence(id, frame.seq);
    if (stream != null) {
      slot!.lastSeq = frame.seq;
      slot.allowGroupRestart = false;
      stream.add(frame);
      if (terminal) {
        _streams.remove(id);
        _activeStudioStreams.remove(id);
        unawaited(stream.close());
      }
    } else if (slot != null ||
        (_startingStreams.isNotEmpty &&
            (!id.startsWith('schedule-') ||
                _startingStreams.containsValue('schedule.run')))) {
      final pending = slot ?? _earlyStream(id);
      pending.lastSeq = frame.seq;
      pending.allowGroupRestart = false;
      pending.buffer(frame, wireUnits);
    }
    _allFramesCtrl.add(frame);

    if (frame.kind == 'permission_request') {
      // Rust owns the decision while it is reviewing. A manual handoff uses
      // the same request ID. Legacy requests still need the user's answer.
      if (frame.data['managed'] == true &&
          frame.data['reviewStatus'] == 'reviewing') {
        return;
      }
      _permissionsCtrl.add(
        PendingPermission(
          streamId: frame.streamId,
          requestId: frame.data['requestId'] as String? ?? '',
          toolName: frame.data['toolName'] as String? ?? '',
          argsSummary: frame.data['argsSummary'] as String? ?? '',
        ),
      );
    } else if (frame.kind == 'host_request') {
      _publishHostRequest(frame);
    }
  }

  void _publishHostRequest(EventFrame frame) {
    _hostRequestsCtrl.add(
      HostRequest(
        streamId: frame.streamId,
        requestId: frame.data['requestId'] as String? ?? '',
        kind: frame.data['requestKind'] as String? ?? '',
        payload: (frame.data['payload'] as Map?)?.cast<String, dynamic>() ?? {},
      ),
    );
  }

  Future<void> respondPermission(String requestId, bool allow) =>
      call('chat.respond', {'requestId': requestId, 'allow': allow});

  /// 应答宿主反向请求（ask_user 答案 / 页面自动化结果）。
  Future<void> respondHost(String requestId, dynamic result) =>
      call('host.respond', {'requestId': requestId, 'result': result});

  Future<dynamic> call(String method, Map<String, dynamic> params) async {
    final channel = _channel;
    if (channel == null) throw Exception('not connected');
    final id = _nextId++;
    final completer = Completer<dynamic>();
    _pending['$id'] = completer;
    final startsStream = const {
      'chat.send',
      'studio.generate',
      'group.message',
      'schedule.run',
    }.contains(method);
    final groupId = params['id'];
    if (method == 'group.message' &&
        groupId is String &&
        !_streams.containsKey(groupId)) {
      _discardEarly(groupId);
      _missedStreams.remove(groupId);
      _earlyStream(groupId).allowGroupRestart = true;
    }
    if (startsStream) _startingStreams[id] = method;
    try {
      channel.sink.add(
        jsonEncode(
          sanitizeJsonForTransport({
            'jsonrpc': '2.0',
            'id': id,
            'method': method,
            'params': params,
          }),
        ),
      );
      final result = await completer.future.timeout(
        Duration(
          seconds: method == 'mobile.desktop'
              ? 130
              : method == 'mobile.groups'
              ? 90
              : 60,
        ),
      );
      if (startsStream && identical(channel, _channel)) {
        final key = result is Map
            ? result['streamId'] ?? result['stream_id']
            : null;
        final streamId = method == 'group.message' && (key == null || key == '')
            ? groupId
            : key;
        if (streamId is String &&
            streamId.isNotEmpty &&
            !_streams.containsKey(streamId)) {
          final slot = _earlyStream(streamId);
          slot.expiry?.cancel();
          slot.expiry = Timer(
            const Duration(minutes: 1),
            () => _discardEarly(streamId),
          );
        }
      }
      return result;
    } finally {
      if (_startingStreams.remove(id) != null && _startingStreams.isEmpty) {
        _streamBacklog.removeWhere((_, slot) => slot.expiry == null);
      }
      if (identical(_pending['$id'], completer)) {
        _pending.remove('$id');
      }
    }
  }

  void _failAllPending(Object error) {
    final pending = _pending.values.toList();
    _pending.clear();
    for (final completer in pending) {
      if (!completer.isCompleted) completer.completeError(error);
    }
  }

  void _rememberSequence(String id, int seq) {
    _recentSeq.remove(id);
    _recentSeq[id] = seq;
    if (_recentSeq.length > 512) _recentSeq.remove(_recentSeq.keys.first);
  }

  _StreamSlot _earlyStream(String id) {
    final existing = _streamBacklog[id];
    if (existing != null) return existing;
    if (_streamBacklog.length >= 32) {
      final unused = _streamBacklog.entries
          .where((e) => e.value.expiry == null)
          .firstOrNull;
      _discardEarly(unused?.key ?? _streamBacklog.keys.first);
    }
    return _streamBacklog[id] = _StreamSlot(_recentSeq[id] ?? -1);
  }

  void _discardEarly(String id) {
    final slot = _streamBacklog.remove(id);
    slot?.expiry?.cancel();
    if (slot != null) {
      _missedStreams.add(id);
      if (_missedStreams.length > 128) {
        _missedStreams.remove(_missedStreams.first);
      }
    }
    _activeStudioStreams.remove(id);
  }

  Stream<EventFrame> subscribeStream(String streamId) {
    late final StreamController<EventFrame> ctrl;
    ctrl = StreamController<EventFrame>.broadcast(
      onListen: () {
        final previous = _streams.remove(streamId);
        unawaited(previous?.controller?.close());
        final slot =
            _streamBacklog.remove(streamId) ??
            _StreamSlot(previous?.lastSeq ?? _recentSeq[streamId] ?? -1);
        slot.expiry?.cancel();
        slot.expiry = null;
        if (_missedStreams.remove(streamId)) {
          _activeStudioStreams.remove(streamId);
          ctrl.addError(StateError('事件流缓存已过期，请重新打开会话查看结果。'));
          unawaited(ctrl.close());
          return;
        }
        final ended = slot.ended;
        for (final item in slot.early) {
          ctrl.add(item.frame);
        }
        slot.early.clear();
        if (ended) {
          _activeStudioStreams.remove(streamId);
          unawaited(ctrl.close());
        } else {
          slot.controller = ctrl;
          _streams[streamId] = slot;
        }
      },
      onCancel: () {
        final slot = _streams[streamId];
        if (slot != null && identical(slot.controller, ctrl)) {
          _rememberSequence(streamId, slot.lastSeq);
          _streams.remove(streamId);
          _activeStudioStreams.remove(streamId);
        }
      },
    );
    return ctrl.stream;
  }

  // ---------- 会话 ----------

  Future<List<ConversationMeta>> listConversations({
    int limit = 100,
    int offset = 0,
    String query = '',
    List<String>? ids,
  }) async {
    final result = await call('conversation.list', {
      'ids': ?ids,
      'limit': limit,
      if (offset > 0) 'offset': offset,
      if (query.isNotEmpty) 'query': query,
    });
    final list = result?['conversations'] as List? ?? [];
    return list
        .map(
          (e) => ConversationMeta.fromJson((e as Map).cast<String, dynamic>()),
        )
        .toList();
  }

  Future<ConversationMeta> createConversation(
    String title, {
    String? agentId,
    String memoryMode = 'normal',
  }) async {
    final result = await call('conversation.create', {
      'title': title,
      'agentId': ?agentId,
      if (memoryMode != 'normal') 'memoryMode': memoryMode,
    });
    return ConversationMeta.fromJson((result as Map).cast<String, dynamic>());
  }

  Future<List<ChatMessage>> listMessages(
    String conversationId, {
    bool roomTranscript = false,
  }) async {
    final result = await call('conversation.messages', {
      'id': conversationId,
      if (roomTranscript) 'roomTranscript': true,
    });
    final list = result?['messages'] as List? ?? [];
    return list
        .map((e) => ChatMessage.fromJson((e as Map).cast<String, dynamic>()))
        .toList();
  }

  Future<void> deleteConversation(String id) =>
      call('conversation.delete', {'id': id});
  Future<void> renameConversation(String id, String title) =>
      call('conversation.rename', {'id': id, 'title': title});

  /// Start a chat run.
  ///
  /// Rust flattens [ChatRunContext] into `chat.send`, so reasoning controls
  /// are sent as `reasoningEffort` (rather than a nested `context` object).
  /// [webSearch] is translated to the same context contract: enabled runs
  /// receive an explicit instruction, disabled runs deny every built-in web tool.
  Future<String> sendChat(
    String conversationId,
    String text, {
    String? providerId,
    String? model,
    bool enableThinking = false,
    String? reasoningEffort,
    double? temperature,
    bool? webSearch,
    List<Map<String, dynamic>> contentParts = const [],
    String? approvalIntent,
    double? budgetLimit,
    List<Map<String, String>> memoryScopes = const [],
    String? localMemoryText,
    List<String>? systemPromptSections,
    List<String> allowedToolNames = const [],
  }) async {
    final params = buildChatSendParams(
      conversationId: conversationId,
      text: text,
      providerId: providerId,
      model: model,
      enableThinking: enableThinking,
      reasoningEffort: reasoningEffort,
      temperature: temperature,
      webSearch: webSearch,
      contentParts: contentParts,
      approvalIntent: approvalIntent,
      budgetLimit: budgetLimit,
      memoryScopes: memoryScopes,
      localMemoryText: localMemoryText,
      systemPromptSections: systemPromptSections,
      allowedToolNames: allowedToolNames,
    );
    final result = await call('chat.send', params);
    return _readStreamId(result, method: 'chat.send');
  }

  Future<Map<String, dynamic>> parseDocumentFile(String path) async {
    final result = await call('doc.parse', {'path': path});
    return (result as Map).cast<String, dynamic>();
  }

  // ---------- 文档草稿（AI 草稿生命周期，状态在 Rust 侧） ----------

  /// 把 staged 草稿写回原文件；`sourceSha256` 用于乐观并发校验（可选）。
  Future<Map<String, dynamic>> applyDocumentDraft(
    String artifactId, {
    String? sourceSha256,
  }) async {
    final result = await call('doc.draft.apply', {
      'artifactId': artifactId,
      if (sourceSha256 != null && sourceSha256.isNotEmpty)
        'sourceSha256': sourceSha256,
    });
    return (result as Map?)?.cast<String, dynamic>() ?? const {};
  }

  /// 把草稿导出为一份新文件（绝对路径或相对工作区路径）。
  Future<Map<String, dynamic>> saveDocumentDraftAs(
    String artifactId, {
    required String targetPath,
  }) async {
    final result = await call('doc.draft.saveAs', {
      'artifactId': artifactId,
      'targetPath': targetPath,
    });
    return (result as Map?)?.cast<String, dynamic>() ?? const {};
  }

  Future<Map<String, dynamic>> discardDocumentDraft(String artifactId) async {
    final result = await call('doc.draft.discard', {'artifactId': artifactId});
    return (result as Map?)?.cast<String, dynamic>() ?? const {};
  }

  Future<Map<String, dynamic>?> getDocumentDraft(String filePath) async {
    final result = await call('doc.draft.get', {'filePath': filePath});
    if (result == null || result is! Map) return null;
    return result.cast<String, dynamic>();
  }

  /// Import a document through the shared document-workbench contract.
  ///
  /// Electron wraps the artifact in `{ artifact }`, while early Rust builds
  /// returned the artifact object directly.  Accept both forms during the
  /// migration so an app update does not have to be deployed atomically with
  /// the bundled harness binary.
  Future<DocumentArtifact> importDocument(String path) async {
    final result = await call('doc.import', {'path': path});
    final artifact = _unwrapDocumentArtifact(result);
    if (artifact == null) {
      throw const FormatException('doc.import missing artifact');
    }
    return DocumentArtifact.fromJson(artifact);
  }

  /// List imported document summaries.  Rust tool-compatible builds may
  /// return `{ documents, selections }`, whereas the Electron preload API
  /// returns the summary array directly.
  Future<List<DocumentSummary>> listDocuments() async {
    final result = await call('doc.list', {});
    final list = _documentListFromResult(result);
    return list.map(DocumentSummary.fromJson).toList(growable: false);
  }

  /// Fetch one imported artifact by id.  A missing artifact is represented by
  /// `null`, matching Electron's `document:get` IPC handler.
  Future<DocumentArtifact?> getDocument(String artifactId) async {
    final result = await call('doc.get', {'artifactId': artifactId});
    final artifact = _unwrapDocumentArtifact(result);
    return artifact == null ? null : DocumentArtifact.fromJson(artifact);
  }

  /// Ensure a preview is available and return the hydrated artifact, if one
  /// exists.  The Rust response can be either a direct artifact or an
  /// `{ artifact }` wrapper; a `{ render }` wrapper is also accepted for
  /// lightweight preview-only implementations.
  Future<DocumentArtifact?> ensureDocumentRenderPreview(
    String artifactId,
  ) async {
    final result = await call('doc.preview.ensure', {'artifactId': artifactId});
    final artifact = _unwrapDocumentArtifact(result);
    if (artifact != null) return DocumentArtifact.fromJson(artifact);
    if (result is Map && result['render'] is Map) {
      final current = await getDocument(artifactId);
      if (current == null) return null;
      return DocumentArtifact.fromJson({
        ...current.toJson(),
        'render': result['render'],
      });
    }
    return null;
  }

  /// Read the bytes for an ensured preview.  JSON-RPC transports commonly
  /// encode `Vec<u8>` as an integer list, while a bridge may use base64; both
  /// representations are accepted here.
  Future<DocumentRenderAsset?> getDocumentRenderData(String artifactId) async {
    final result = await call('doc.preview.read', {'artifactId': artifactId});
    if (result == null) return null;
    final payload = result is Map && result['asset'] is Map
        ? (result['asset'] as Map).cast<String, dynamic>()
        : result;
    if (payload is! Map) {
      throw const FormatException('doc.preview.read returned invalid data');
    }
    return DocumentRenderAsset.fromJson(payload.cast<String, dynamic>());
  }

  /// Ask the host to open an original document.  A desktop Rust host may
  /// delegate to its shell and return `{ success: true }`; mobile hosts are
  /// expected to return `{ success: false, supported: false }` because they
  /// do not expose Electron's `shell.openPath` capability.
  Future<DocumentOpenResult> openDocumentOriginal(String artifactId) async {
    final result = await call('doc.openOriginal', {'artifactId': artifactId});
    return DocumentOpenResult.fromJson(result);
  }

  /// Remove an imported artifact and its associated selections.  Accept both
  /// Electron's bare boolean and Rust's explicit `{ removed }` response.
  Future<bool> removeDocument(String artifactId) async {
    final result = await call('doc.remove', {'artifactId': artifactId});
    if (result is bool) return result;
    if (result is Map) {
      final json = result.cast<String, dynamic>();
      final removed = json['removed'] ?? json['deleted'] ?? json['success'];
      if (removed is bool) return removed;
    }
    throw const FormatException('doc.remove returned invalid data');
  }

  /// Read the source fingerprint used by document editors to reject writes
  /// against a file changed by another process.
  Future<DocumentEditSourceState> getDocumentEditSourceState(
    String artifactId,
  ) async {
    final result = await call('doc.editSource', {'artifactId': artifactId});
    if (result is! Map) {
      throw const FormatException('doc.editSource returned invalid data');
    }
    return DocumentEditSourceState.fromJson(result.cast<String, dynamic>());
  }

  /// Aliases matching the Electron preload names.  Keeping these alongside
  /// the `get*` names makes callers portable without leaking transport method
  /// names into widgets.
  Future<DocumentArtifact?> getDocumentPreview(String artifactId) =>
      ensureDocumentRenderPreview(artifactId);

  Future<DocumentRenderAsset?> readDocumentPreview(String artifactId) =>
      getDocumentRenderData(artifactId);

  List<Map<String, dynamic>> _documentListFromResult(Object? result) {
    final raw = result is List
        ? result
        : result is Map
        ? (result['documents'] ?? result['items'] ?? const [])
        : const [];
    if (raw is! List) {
      throw const FormatException('doc.list returned invalid documents');
    }
    return raw
        .whereType<Map>()
        .map((entry) => entry.cast<String, dynamic>())
        .toList(growable: false);
  }

  Map<String, dynamic>? _unwrapDocumentArtifact(Object? result) {
    if (result == null) return null;
    if (result is! Map) return null;
    final json = result.cast<String, dynamic>();
    final nested = json['artifact'];
    if (nested is Map) return nested.cast<String, dynamic>();
    // `{ document: { ... } }` is used by one older app-server prototype.
    final document = json['document'];
    if (document is Map) return document.cast<String, dynamic>();
    // A render-only / status response is not an artifact.
    if (json.containsKey('render') &&
        !json.containsKey('id') &&
        !json.containsKey('artifactId')) {
      return null;
    }
    return json;
  }

  /// List Rust-persisted document selections. When [artifactId] is supplied,
  /// only regions attached to that artifact are returned; omitted and empty
  /// values have the same unrestricted semantics as Electron's
  /// `getDocumentSelections` backing store.
  Future<List<DocumentSelection>> listDocumentSelections({
    String? artifactId,
  }) async {
    final result = await call('doc.selection.list', {
      'artifactId': ?artifactId,
    });
    final list = result is List
        ? result
        : result is Map
        ? result['selections'] as List? ?? const []
        : const [];
    return list
        .whereType<Map>()
        .map(
          (entry) => DocumentSelection.fromJson(entry.cast<String, dynamic>()),
        )
        .toList();
  }

  /// Alias matching Electron's preload API for callers that already use the
  /// document workbench naming.
  Future<List<DocumentSelection>> getDocumentSelections(String artifactId) =>
      listDocumentSelections(artifactId: artifactId);

  /// Create a durable selection on an imported document artifact.
  Future<DocumentSelection> createDocumentSelection({
    required String artifactId,
    List<String> nodeIds = const [],
    String label = '未命名选区',
    String color = '#3b82f6',
    String? excerpt,
  }) async {
    final result = await call('doc.selection.create', {
      'artifactId': artifactId,
      'nodeIds': nodeIds,
      'label': label,
      'color': color,
      'excerpt': ?excerpt,
    });
    if (result is! Map) {
      throw const FormatException('doc.selection.create missing selection');
    }
    return DocumentSelection.fromJson(result.cast<String, dynamic>());
  }

  /// Update the user-visible label of a selection. Unknown IDs return null,
  /// matching Electron's `DocumentStore.updateSelectionLabel` behavior.
  Future<DocumentSelection?> updateDocumentSelectionLabel(
    String regionId,
    String label,
  ) async {
    final result = await call('doc.selection.update', {
      'id': regionId,
      'label': label,
    });
    if (result == null) return null;
    if (result is! Map) {
      throw const FormatException('doc.selection.update returned invalid data');
    }
    return DocumentSelection.fromJson(result.cast<String, dynamic>());
  }

  /// Remove one selection, returning false when the region ID is unknown.
  Future<bool> removeDocumentSelection(String regionId) async {
    final result = await call('doc.selection.remove', {'id': regionId});
    if (result is bool) return result;
    throw const FormatException('doc.selection.remove returned invalid data');
  }

  /// Build the prompt envelope used when selected document text is injected
  /// into an agent request. Omitted [regionIds] includes every persisted
  /// selection; an explicitly empty list produces an empty prompt.
  Future<String> buildDocumentSelectionsPrompt([
    List<String>? regionIds,
  ]) async {
    final result = await call('doc.selection.prompt', {
      'regionIds': ?regionIds,
    });
    if (result is String) return result;
    throw const FormatException('doc.selection.prompt returned invalid data');
  }

  String _readStreamId(dynamic result, {required String method}) {
    if (result is Map) {
      final value = result['streamId'] ?? result['stream_id'];
      if (value is String && value.trim().isNotEmpty) return value;
    }
    throw FormatException('$method response missing streamId');
  }

  Future<bool> steerChat(String streamId, String text) async {
    final result = await call('chat.steer', {
      'streamId': streamId,
      'text': text.trim(),
    });
    return result is Map && result['queued'] == true;
  }

  Future<void> abortChat({String? streamId, String? conversationId}) => call(
    'chat.abort',
    {'streamId': ?streamId, 'conversationId': ?conversationId},
  );

  /// 分叉/编辑重发。mode: fork（安全分叉）| inplace（截断原会话）。
  Future<Map<String, dynamic>> forkConversation(
    String conversationId,
    int messageId, {
    String? newText,
    bool beforeAnchor = false,
    String mode = 'fork',
  }) async {
    final result = await call('conversation.fork', {
      'conversationId': conversationId,
      'messageId': messageId,
      'mode': mode,
      if (beforeAnchor) 'beforeAnchor': true,
      'newText': ?newText,
    });
    return (result as Map).cast<String, dynamic>();
  }

  // ---------- 供应商 ----------

  Future<Map<String, dynamic>> listProviders() async {
    final result = await call('provider.list', {});
    if (result is! Map) return {};
    // Rust returns {providers: {providers: [...], activeProviderId: ...}}.
    // Keep accepting the legacy flat/list shape so an already-running older
    // harness cannot crash the model picker with a List-as-Map cast.
    final nested = result['providers'];
    if (nested is Map) return nested.cast<String, dynamic>();
    if (nested is List) {
      return <String, dynamic>{
        'providers': nested,
        if (result['activeProviderId'] != null)
          'activeProviderId': result['activeProviderId'],
      };
    }
    return result.cast<String, dynamic>();
  }

  Future<String?> detectProviderProtocol({
    required String baseUrl,
    required String apiKey,
    required String model,
  }) async {
    final result = await call('provider.detectProtocol', {
      'baseUrl': baseUrl,
      'apiKey': apiKey,
      'model': model,
    });
    if (result is! Map) return null;
    final detected = providerProtocol(result['protocol'] as String?);
    return detected.isEmpty ? null : detected;
  }

  Future<List<String>> fetchProviderModels({
    required String baseUrl,
    required String apiKey,
    String apiProtocol = '',
  }) async {
    final result = await call('provider.fetchModels', {
      'baseUrl': baseUrl,
      'apiKey': apiKey,
      'apiProtocol': apiProtocol,
    });
    final models = result is Map ? result['models'] as List? : null;
    return (models ?? const [])
        .whereType<String>()
        .map((model) => model.trim())
        .where((model) => model.isNotEmpty)
        .toSet()
        .toList()
      ..sort();
  }

  Future<Map<String, dynamic>> saveProvider(ProviderEntry entry) async {
    final r = await call('provider.save', {'provider': entry.toJson()});
    return (r as Map).cast<String, dynamic>();
  }

  Future<Map<String, dynamic>> deleteProvider(String id) async {
    final r = await call('provider.delete', {'id': id});
    return (r as Map).cast<String, dynamic>();
  }

  Future<Map<String, dynamic>> setActiveProvider(String id) async {
    final r = await call('provider.setActive', {'id': id});
    return (r as Map).cast<String, dynamic>();
  }

  // ---------- Agent ----------

  Future<List<AgentDefinition>> listAgents() async {
    final result = await call('agent.list', {});
    final list = result?['agents'] as List? ?? [];
    return list
        .map(
          (e) => AgentDefinition.fromJson((e as Map).cast<String, dynamic>()),
        )
        .toList();
  }

  Future<AgentDefinition> saveAgent(AgentDefinition agent) async {
    final result = await call('agent.save', {'agent': agent.toJson()});
    return AgentDefinition.fromJson(
      (result?['agent'] as Map).cast<String, dynamic>(),
    );
  }

  Future<void> deleteAgent(String id) => call('agent.delete', {'id': id});

  Future<List<AgentGroupDefinition>> listAgentGroups() async {
    final result = await call('agentGroup.list', {});
    final list = result?['groups'] as List? ?? [];
    return list
        .map(
          (e) =>
              AgentGroupDefinition.fromJson((e as Map).cast<String, dynamic>()),
        )
        .toList();
  }

  Future<AgentGroupDefinition> saveAgentGroup(
    AgentGroupDefinition group,
  ) async {
    final result = await call('agentGroup.save', {'group': group.toJson()});
    return AgentGroupDefinition.fromJson(
      (result?['group'] as Map).cast<String, dynamic>(),
    );
  }

  Future<void> deleteAgentGroup(String id) =>
      call('agentGroup.delete', {'id': id});

  // ---------- Studio ----------

  /// 生图/改图全参数（对齐桌面 ImageStudio），支持供应商/模型选择。
  Future<String> studioGenerate({
    required String prompt,
    String? queueId,
    String mode = 'generate',
    String? negativePrompt,
    String? aspect,
    String? resolution,
    String? quality,
    String? format,
    String? size,
    int n = 1,
    String? inputImageId,
    String? inputImageB64,
    List<String> inputImages = const [],
    String? folder,
    List<String> tags = const [],
    String? providerId,
    String? model,
  }) async {
    final result = await call('studio.generate', {
      'prompt': prompt,
      'queueId': ?queueId,
      'mode': mode,
      if (negativePrompt != null && negativePrompt.isNotEmpty)
        'negativePrompt': negativePrompt,
      'aspect': ?aspect,
      'resolution': ?resolution,
      'quality': ?quality,
      'format': ?format,
      'size': ?size,
      'n': n,
      'providerId': ?providerId,
      if (model != null && model.isNotEmpty) 'model': model,
      'inputImageId': ?inputImageId,
      'inputImageB64': ?inputImageB64,
      if (inputImages.isNotEmpty) 'inputImages': inputImages,
      if (folder != null && folder.isNotEmpty) 'folder': folder,
      if (tags.isNotEmpty) 'tags': tags,
    });
    final streamId = _readStreamId(result, method: 'studio.generate');
    _activeStudioStreams.add(streamId);
    return streamId;
  }

  Future<List<ImageEntry>> studioList({
    String? folder,
    String? tag,
    String? search,
  }) async {
    final result = await call('studio.list', {
      'limit': 120,
      if (folder != null && folder.isNotEmpty) 'folder': folder,
      if (tag != null && tag.isNotEmpty) 'tag': tag,
      if (search != null && search.isNotEmpty) 'search': search,
    });
    final list = result?['images'] as List? ?? [];
    return list
        .map((e) => ImageEntry.fromJson((e as Map).cast<String, dynamic>()))
        .toList();
  }

  Future<String> optimizeStudioPrompt({
    required String prompt,
    bool isNegative = false,
    String? providerId,
    String? model,
  }) async {
    final result = await call('studio.prompt.optimize', {
      'prompt': prompt,
      'isNegative': isNegative,
      'providerId': ?providerId,
      if (model != null && model.isNotEmpty) 'model': model,
    });
    if (result is Map && result['ok'] == false) {
      throw StateError(result['error'] as String? ?? '提示词优化失败');
    }
    final optimized = result?['optimizedPrompt'] as String?;
    if (optimized == null || optimized.trim().isEmpty) {
      throw StateError('提示词优化返回为空');
    }
    return optimized.trim();
  }

  Future<void> studioTag(String id, String folder, List<String> tags) =>
      call('studio.tag', {'id': id, 'folder': folder, 'tags': tags});

  Future<void> studioDelete(String id) => call('studio.delete', {'id': id});

  Future<List<String>> studioListFolders() async {
    final result = await call('studio.folder', {'action': 'list'});
    return _decodeStudioFolderNames(result);
  }

  Future<List<String>> studioCreateFolder(String name) async {
    final result = await call('studio.folder', {
      'action': 'create',
      'name': name,
    });
    return _decodeStudioFolderNames(result);
  }

  Future<List<String>> studioRenameFolder(
    String oldName,
    String newName,
  ) async {
    await call('studio.folder', {
      'action': 'rename',
      'oldName': oldName,
      'newName': newName,
    });
    return studioListFolders();
  }

  Future<List<String>> studioDeleteFolder(String name) async {
    await call('studio.folder', {'action': 'delete', 'name': name});
    return studioListFolders();
  }

  List<String> _decodeStudioFolderNames(dynamic result) {
    final list = result is Map ? result['folders'] as List? : null;
    return (list ?? const [])
        .map((item) => item is Map ? item['name'] : item)
        .whereType<String>()
        .map((name) => name.trim())
        .where((name) => name.isNotEmpty)
        .toSet()
        .toList()
      ..sort();
  }

  Future<List<StudioTask>> loadStudioTasks() async {
    final result = await call('studio.tasks.load', {});
    final list = result?['tasks'] as List? ?? [];
    return list
        .map((e) => StudioTask.fromJson((e as Map).cast<String, dynamic>()))
        .toList();
  }

  Future<void> saveStudioTasks(List<StudioTask> tasks) {
    final snapshot = tasks.map((task) => task.toJson()).toList();
    _studioTaskWriteQueue = _studioTaskWriteQueue
        .catchError((_) {})
        .then((_) => call('studio.tasks.save', {'tasks': snapshot}));
    return _studioTaskWriteQueue;
  }

  Future<void> mutateStudioTasks(
    List<StudioTask> Function(List<StudioTask> current) mutate,
  ) {
    _studioTaskWriteQueue = _studioTaskWriteQueue.catchError((_) {}).then((
      _,
    ) async {
      final result = await call('studio.tasks.load', {});
      final list = result?['tasks'] as List? ?? [];
      final current = list
          .map(
            (item) =>
                StudioTask.fromJson((item as Map).cast<String, dynamic>()),
          )
          .toList();
      final next = mutate(current);
      await call('studio.tasks.save', {
        'tasks': next.map((task) => task.toJson()).toList(),
      });
    });
    return _studioTaskWriteQueue;
  }

  Future<List<Map<String, dynamic>>> drainStudioTasks() async {
    final result = await call('studio.tasks.drain', {});
    final list = result?['tasks'] as List? ?? [];
    return list.map((e) => (e as Map).cast<String, dynamic>()).toList();
  }

  void notifyStudioTasksChanged() => _studioTasksChangedCtrl.add(null);

  void markStudioStreamFinished(String streamId) {
    _activeStudioStreams.remove(streamId);
  }

  // ---------- 轻应用 ----------

  Future<List<LightApp>> listLightApps() async {
    final result = await call('lightapp.list', {});
    final list = result?['apps'] as List? ?? [];
    return list
        .map((e) => LightApp.fromJson((e as Map).cast<String, dynamic>()))
        .toList();
  }

  Future<LightApp> getLightApp(String id) async {
    if (!RegExp(r'^[a-zA-Z0-9_-]{1,64}$').hasMatch(id)) {
      throw const FormatException('无效的小工具 ID');
    }
    final result = await call('lightapp.get', {'id': id});
    final app = LightApp.fromJson(_readObject(result?['app']));
    if (app.id != id) throw const FormatException('小工具不匹配');
    return app;
  }

  /// Read the HTML here so generated JavaScript never receives the FFI
  /// resource URL (including the token used for all local RPCs).
  Future<String> readLightApp(String id) async {
    if (!RegExp(r'^[a-zA-Z0-9-]{1,63}$').hasMatch(id)) {
      throw const FormatException('无效的小工具 ID');
    }
    final http = HttpClient()
      ..connectionTimeout = const Duration(seconds: 5)
      ..findProxy = (_) => 'DIRECT';
    try {
      final request = await http.getUrl(resourceUri('/lightapp/$id'));
      request.followRedirects = false;
      final response = await request.close().timeout(
        const Duration(seconds: 5),
      );
      if (response.statusCode != HttpStatus.ok) {
        throw StateError('小工具已删除或暂时无法读取');
      }
      return await response
          .transform(utf8.decoder)
          .join()
          .timeout(const Duration(seconds: 5));
    } finally {
      http.close(force: true);
    }
  }

  Future<void> deleteLightApp(String id) => call('lightapp.delete', {'id': id});

  // ---------- 用量 ----------

  Future<UsageSummary> usageSummary({int days = 30}) async {
    final result = await call('usage.summary', {'days': days});
    return UsageSummary.fromJson((result as Map).cast<String, dynamic>());
  }

  // ---------- 群组 ----------

  Future<GroupSession> openRoom(String id) async {
    final result = await call('group.openRoom', {'id': id});
    return GroupSession.fromJson((result as Map).cast<String, dynamic>());
  }

  Future<String> groupMessage(String id, String text) async {
    final result = await call('group.message', {
      'id': id,
      'text': text,
      'routeMentions': true,
    });
    final streamId = result is Map
        ? (result['streamId'] ?? result['stream_id']) as String?
        : null;
    return streamId == null || streamId.isEmpty ? id : streamId;
  }

  Future<void> groupInject(String id, String content) => call('group.inject', {
    'id': id,
    'content': content,
    'routeMentions': true,
  });

  Future<dynamic> onlineGroups(
    String action, [
    List<dynamic> args = const [],
  ]) => call('mobile.groups', {'action': action, 'args': args});

  // ---------- 技能 ----------

  Future<List<SkillDescriptor>> listSkills() async {
    final result = await call('skill.list', {});
    final list = result?['skills'] as List? ?? [];
    return list
        .map(
          (e) => SkillDescriptor.fromJson((e as Map).cast<String, dynamic>()),
        )
        .toList();
  }

  Future<void> saveSkill(
    String name,
    String description,
    String instructions, {
    String? whenToUse,
    List<SkillArgument> arguments = const [],
    List<String> allowedTools = const [],
    String context = 'inline',
  }) => call('skill.save', {
    'name': name,
    'description': description,
    'instructions': instructions,
    if (whenToUse != null && whenToUse.trim().isNotEmpty)
      'whenToUse': whenToUse.trim(),
    if (arguments.isNotEmpty)
      'arguments': arguments.map((argument) => argument.toJson()).toList(),
    if (allowedTools.isNotEmpty)
      'allowedTools': allowedTools
          .map((tool) => tool.trim())
          .where((tool) => tool.isNotEmpty)
          .toSet()
          .toList(),
    if (context == 'fork') 'context': 'fork',
  });

  Future<void> deleteSkill(String name) => call('skill.delete', {'name': name});

  Future<dynamic> runSkill(
    String name, {
    Map<String, dynamic> arguments = const {},
  }) => call('skill.run', {
    'name': name,
    if (arguments.isNotEmpty) 'arguments': arguments,
  });

  // ---------- 定时任务 ----------

  Future<List<ScheduleEntry>> listSchedules() async {
    final result = await call('schedule.list', {});
    final list = result?['schedules'] as List? ?? [];
    return list
        .map((e) => ScheduleEntry.fromJson((e as Map).cast<String, dynamic>()))
        .toList();
  }

  Future<dynamic> createSchedule(
    String name,
    String cron,
    String task, {
    ScheduledTaskSchedule? schedule,
    bool enabled = true,
    List<String> selectedSkillIds = const [],
    List<String> selectedMcpServerIds = const [],
    String toolPolicy = 'standard',
    String? providerId,
    String? modelId,
    ScheduledTaskRetryPolicy? retryPolicy,
    String? createdBy,
  }) {
    final params = <String, dynamic>{
      'name': name,
      'cron': cron,
      'task': task,
      'enabled': enabled,
      if (schedule != null) 'schedule': schedule.toJson(),
      if (selectedSkillIds.isNotEmpty) 'selectedSkillIds': selectedSkillIds,
      if (selectedMcpServerIds.isNotEmpty)
        'selectedMcpServerIds': selectedMcpServerIds,
      'toolPolicy': toolPolicy == 'autoApprove' ? 'autoApprove' : 'standard',
      'providerId': ?providerId,
      'modelId': ?modelId,
      if (retryPolicy != null) 'retryPolicy': retryPolicy.toJson(),
      if (createdBy != null && createdBy.trim().isNotEmpty)
        'createdBy': createdBy.trim(),
    };
    return call('schedule.create', params);
  }

  Future<ScheduleEntry> updateSchedule(
    String id, {
    String? name,
    String? task,
    String? cron,
    ScheduledTaskSchedule? schedule,
    bool? enabled,
    List<String>? selectedSkillIds,
    List<String>? selectedMcpServerIds,
    String? toolPolicy,
    String? providerId,
    String? modelId,
    ScheduledTaskRetryPolicy? retryPolicy,
    String? createdBy,
  }) async {
    final params = <String, dynamic>{
      'id': id,
      'name': ?name,
      'task': ?task,
      'cron': ?cron,
      if (schedule != null) 'schedule': schedule.toJson(),
      'enabled': ?enabled,
      'selectedSkillIds': ?selectedSkillIds,
      'selectedMcpServerIds': ?selectedMcpServerIds,
      'toolPolicy': ?toolPolicy,
      // 空字符串 = 清除任务级钉扎（回归默认）；null = 不修改。
      if (providerId != null)
        'providerId': providerId == '' ? null : providerId,
      if (modelId != null) 'modelId': modelId == '' ? null : modelId,
      if (retryPolicy != null) 'retryPolicy': retryPolicy.toJson(),
      'createdBy': ?createdBy,
    };
    final result = await call('schedule.update', params);
    final entry = result is Map ? result['entry'] : null;
    if (entry is! Map) throw FormatException('schedule.update missing entry');
    return ScheduleEntry.fromJson(entry.cast<String, dynamic>());
  }

  Future<String> runSchedule(String id) async {
    final result = await call('schedule.run', {'id': id});
    if (result is! Map) throw FormatException('schedule.run missing streamId');
    final streamId = (result['streamId'] ?? result['stream_id']) as String?;
    if (streamId == null || streamId.isEmpty) {
      throw FormatException('schedule.run missing streamId');
    }
    return streamId;
  }

  Future<void> deleteSchedule(String id) => call('schedule.delete', {'id': id});

  // ---------- 记忆 ----------

  Future<dynamic> searchMemory(String query, {int limit = 10}) =>
      call('memory.search', {'query': query, 'limit': limit});

  Future<void> addMemory(String content, {List<String> tags = const []}) =>
      call('memory.add', {'content': content, 'tags': tags});

  Future<void> deleteMemory(int id) => call('memory.delete', {'id': id});

  // ---------- 记忆工作台（对齐 Electron memory.list/save/pin/...） ----------

  Future<MemoryLibrary> memoryLibrary({String? query, int limit = 200}) async {
    final result = await call('memory.list', {
      if (query != null && query.trim().isNotEmpty) 'query': query.trim(),
      'limit': limit,
      'withInsights': query == null || query.trim().isEmpty,
    });
    return MemoryLibrary.fromMap(result ?? const {});
  }

  Future<Map<String, dynamic>> memoryPreferences([
    Map<String, dynamic> patch = const {},
  ]) async {
    final result = await call('memory.preferences', patch);
    if (result?['device'] is! Map) {
      throw const FormatException('invalid memory preferences');
    }
    return Map<String, dynamic>.from(result!);
  }

  Future<Map<String, dynamic>?> conversationMemoryReview(String id) async {
    final result = await call('memory.conversation', {
      'conversationId': id,
      'withReview': true,
    });
    final data = result?['review'];
    return data is Map ? Map<String, dynamic>.from(data) : null;
  }

  Future<String> conversationMemory(String id, {String? mode}) async {
    final result = await call('memory.conversation', {
      'conversationId': id,
      'mode': ?mode,
    });
    return result?['mode'] as String;
  }

  /// 工作台记忆列表；空 scopes 在 Rust `memory.list` 语义下不过滤作用域。
  Future<List<WorkspaceMemoryEntry>> listWorkspaceMemories({
    String? query,
    List<String> memoryTypes = const [],
    int limit = 200,
  }) async {
    final result = await call('memory.list', {
      if (query != null && query.trim().isNotEmpty) 'query': query.trim(),
      if (memoryTypes.isNotEmpty) 'memoryTypes': memoryTypes,
      'limit': limit,
    });
    final list = result?['entries'] as List? ?? [];
    return list.map((e) => WorkspaceMemoryEntry.fromMap(e as Map)).toList();
  }

  /// 新建或更新一条工作台记忆（title 与 summary 必填，Rust 侧强校验）。
  Future<WorkspaceMemoryEntry> saveWorkspaceMemory(
    WorkspaceMemoryEntry entry,
  ) async {
    final result = await call('memory.save', {'entry': entry.toJson()});
    final saved = result?['entry'];
    if (saved is! Map) throw FormatException('memory.save missing entry');
    return WorkspaceMemoryEntry.fromMap(saved);
  }

  Future<bool> pinWorkspaceMemory(String id, bool pinned) async {
    final result = await call('memory.pin', {'id': id, 'pinned': pinned});
    return result?['updated'] == true;
  }

  Future<bool> deleteWorkspaceMemory(String id) async {
    final result = await call('memory.delete', {'id': id});
    return result?['deleted'] == true;
  }

  Future<String> startMemoryCompaction({
    String? providerId,
    String? model,
  }) async {
    final result = await call('memory.compactWithModel', {
      'providerId': ?providerId,
      'model': ?model,
    });
    final id = result?['id'];
    if (id is! String || id.isEmpty) {
      throw const FormatException('memory.compactWithModel missing id');
    }
    return id;
  }

  Future<Map<String, dynamic>> memoryCompactionStatus() async {
    final result = await call('memory.compactStatus', {});
    return (result as Map?)?.cast<String, dynamic>() ?? const {};
  }

  Future<Map<String, dynamic>> memoryIndexStatus() async {
    final result = await call('memory.indexStatus', {});
    return (result as Map?)?.cast<String, dynamic>() ?? const {};
  }

  /// 配置向量召回管线；`config: null` 表示关闭。移动端暂只读展示索引状态，
  /// 预留该接口供后续设置页接入。
  Future<void> configureMemoryEmbedding({
    Map<String, dynamic>? config,
    bool retryFailed = false,
  }) => call('memory.configureEmbedding', {
    'config': config,
    'retryFailed': retryFailed,
  });

  // ---------- MCP ----------

  Future<dynamic> mcpList() => call('mcp.list', {});
  Future<dynamic> mcpReload(List<dynamic> servers) =>
      call('mcp.reload', {'servers': servers});

  Future<dynamic> reloadMcpServers(Iterable<McpServerConfig> servers) =>
      mcpReload(servers.map((server) => server.toJson()).toList());

  /// Typed legacy catalog returned by `mcp.list` (server IDs plus discovered
  /// direct-call tools). Kept alongside [mcpList] for old settings screens.
  Future<McpListResult> mcpListTyped() async {
    final result = await mcpList();
    if (result is! Map) {
      return const McpListResult(servers: [], tools: []);
    }
    return McpListResult.fromJson(result.cast<String, dynamic>());
  }

  /// Full Rust/Electron-compatible MCP settings snapshot.
  Future<McpStateSnapshot> getMcpState() async {
    final result = await call('mcp.status', {});
    return McpStateSnapshot.fromJson((result as Map).cast<String, dynamic>());
  }

  /// Rediscover one server, or every enabled server when [serverId] is null.
  /// A server ID returns [McpServerSnapshot]; an omitted ID returns a state
  /// snapshot, matching Electron's RustHarnessClient contract.
  Future<dynamic> refreshMcpServer({String? serverId}) async {
    final result = await call('mcp.refresh', {'serverId': ?serverId});
    if (result is! Map) return result;
    final map = result.cast<String, dynamic>();
    if (map.containsKey('servers')) return McpStateSnapshot.fromJson(map);
    return McpServerSnapshot.fromJson(map);
  }

  Future<McpServerSnapshot> disconnectMcpServer(String serverId) async {
    final result = await call('mcp.disconnect', {'serverId': serverId});
    return McpServerSnapshot.fromJson((result as Map).cast<String, dynamic>());
  }

  Future<dynamic> callMcp(
    String server,
    String tool, {
    Map<String, dynamic> arguments = const {},
  }) => call('mcp.call', {
    'server': server,
    'tool': tool,
    'arguments': arguments,
  });

  // ---------- 设置 ----------

  Future<dynamic> getSetting(String key) => call('settings.get', {'key': key});
  Future<void> setSetting(String key, dynamic value) =>
      call('settings.set', {'key': key, 'value': value});

  Future<List<ToolDescriptor>> listTools() async {
    final result = await call('tool.list', {});
    final list = result?['tools'] as List? ?? [];
    return list
        .map((e) => ToolDescriptor.fromJson((e as Map).cast<String, dynamic>()))
        .toList();
  }

  void dispose() {
    _disposed = true;
    _reconnectTimer?.cancel();
    _failAllPending(Exception('harness client disposed'));
    _channel?.sink.close();
    _channel = null;
    _handshaked = false;
    for (final slot in _streams.values) {
      unawaited(slot.controller?.close());
    }
    _streams.clear();
    for (final slot in _streamBacklog.values) {
      slot.expiry?.cancel();
    }
    _streamBacklog.clear();
    _startingStreams.clear();
    _missedStreams.clear();
    _recentSeq.clear();
    _activeStudioStreams.clear();
  }
}
