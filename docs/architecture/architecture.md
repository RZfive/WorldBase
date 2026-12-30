# WorldBase — 系统架构文档

## 概述

**WorldBase** 是一个基于 Electron + Vue 3 的桌面应用，核心能力是通过 AI 对话生成完整的 Web 应用项目，并对这些生成的子项目进行持续管理、修改和数据分析。

### 当前 Agent Runtime 边界（2026-09-08）

本文档描述 Electron 产品层和项目管理层。Rust 是默认且唯一持续开发的 Agent Harness，提供跨 CLI、Electron 和 Flutter 复用的 provider、会话上下文、流式事件、tool-call 循环、权限/Plan、取消/续传、子 Agent/群组编排和动态 MCP。Node Agent Loop 只保留冻结兼容；Electron 继续负责窗口与 renderer 展示、IPC/preload、项目运行时、页面自动化、图片队列/UI 存储、IM 入口及其他宿主业务。局域网服务也在 Rust harness 里（`19527` 接口、在线群组、实例之间的加密通道和发现），Electron 只经 RPC 转发窗口的调用，并回答它回头提的宿主请求，见下文“6. LAN Server — 局域网服务”。

文档解析与基础文档编辑属于 Rust 的公共能力迁移范围，由 `harness-rs/crates/docs` 提供跨端实现；Electron 的高级预览、原文件打开、Office/PDF 复杂编辑和工作台展示可以继续使用 TS 宿主服务。Rust/Electron 的详细 ownership 见 [rust-harness-architecture.md](rust-harness-architecture.md) 和 [HARNESS.md](../../HARNESS.md)。

将内置功能、托管项目和插件统一发现为 AI 可调用应用能力，并按需启动应用执行 operation 的目录、provider、权限与迁移设计见 [application-capability-platform-architecture.md](application-capability-platform-architecture.md)。

### 核心理念

子项目不是"独立运行的小应用"，而是**主 AI 管理范围内的受控服务**。主 AI 既是它们的创造者，也是持续的管理者和分析者。

---

## 系统架构总览

```
┌──────────────────────────────────────────────────────────────────┐
│                      WorldBase (Electron 主进程)                  │
│                                                                   │
│  ┌──── AI Agent (主 AI) ─────────────────────────────────────┐   │
│  │                                                            │   │
│  │  tools:                                                    │   │
│  │  ├── read_project_file ──────┐                             │   │
│  │  ├── write_project_file ─────┤                             │   │
│  │  ├── search_project_code ────┤── ProjectFS                 │   │
│  │  ├── run_project_command ────┘    (文件系统直接操作)         │   │
│  │  │                                     │                   │   │
│  │  ├── call_project_api ────── ProjectApiClient              │   │
│  │  │                              │ (HTTP 调用子项目API)      │   │
│  │  ├── query_project_database ─── ProjectDataAccess          │   │
│  │  │                              │ (直接读取数据库)          │   │
│  │  └── analyze_project_data ──── DataAnalyzer                │   │
│  │                                                            │   │
│  └────────────────────────────────────────────────────────────┘   │
│         │                    │                     │               │
│    文件读写              HTTP请求              SQLite直读          │
│         │                    │                     │               │
│  ┌──────▼────────────────────▼─────────────────────▼──────────┐   │
│  │                    子项目进程池                               │   │
│  │  proj_accounting/    proj_todo/     proj_notes/             │   │
│  │  ├── frontend/       ├── src/       ├── src/               │   │
│  │  ├── backend/        ├── backend/   └── dist/              │   │
│  │  └── data/           └── data/                              │   │
│  └────────────────────────────────────────────────────────────┘   │
│                                                                   │
│  ┌──── LAN：只做转发 (lan-bridge.ts) ─────────────────────────┐   │
│  │  onlineGroups:* IPC → RPC；宿主请求、host_event ← harness  │   │
│  └────────────────────────────────────────────────────────────┘   │
└───────────────────────────────────────────────────────────────────┘

                               │ stdio RPC：请求 ↓，宿主请求和事件 ↑
                               ▼

┌───────────────────────────────────────────────────────────────────┐
│                  Rust harness 进程 (局域网部分)                   │
│                                                                   │
│  ┌──── LAN API (:19527，明文 HTTP) ───────────────────────────┐   │
│  │  /api/projects、/api/ai、/api/system、/api/im              │   │
│  │  反向代理: /tool/<projectId>/* → 子项目端口                │   │
│  └────────────────────────────────────────────────────────────┘   │
│  ┌──── 在线群组 + 加密通道 (:19529，双向 TLS) ────────────────┐   │
│  └────────────────────────────────────────────────────────────┘   │
│  ┌──── 发现 (:19528，UDP 组播) ───────────────────────────────┐   │
│  └────────────────────────────────────────────────────────────┘   │
└───────────────────────────────────────────────────────────────────┘
```

---

## 技术栈

| 层级 | 技术 |
|------|------|
| 桌面壳 | Electron |
| 前端 | Vue 3 + Vite |
| 主进程后端 | Node.js (Electron main process) |
| LAN 服务 | Rust（`harness-rs/crates/lan-api`，axum + reqwest；发现和加密通道在 `harness-rs/crates/lan`，在线群组在 `harness-rs/crates/online-groups`），在 harness 进程里；Electron 主进程只做 RPC 转发和回答宿主请求 |
| 数据库 | SQLite（Electron `node:sqlite` + Rust bundled `rusqlite`） |
| AI | OpenAI-compatible API (function calling) |
| 进程管理 | Node.js child_process |

---

## 模块详细设计

### 1. ProjectFS — 项目文件系统访问层

**路径**: `apps/electron/src/main/project-fs/`

主 AI 通过此层读写子项目的任何文件，是实现"直接修改后端"的基础。

| 文件 | 职责 |
|------|------|
| `project-fs.js` | 核心文件系统操作 (read/write/list/delete) |
| `project-analyzer.js` | 分析项目结构和技术栈 |
| `safe-write.js` | 安全写入 (先备份再写，支持回滚) |

**核心接口**:

```javascript
class ProjectFS {
  readFile(projectId, relativePath)       // 读取项目中的任意文件
  writeFile(projectId, relativePath, content)  // 写入/覆盖文件
  deleteFile(projectId, relativePath)
  listDir(projectId, relativePath, recursive)  // 列出目录结构
  getFileTree(projectId)                  // 获取完整文件树
  searchInProject(projectId, pattern)     // 在项目中搜索代码
  createSnapshot(projectId)               // 修改前快照
  rollback(projectId, snapshotId)         // 回滚到快照
}
```

---

### 2. ProjectApiClient — 子项目 API 桥接

**路径**: `apps/electron/src/main/project-api-bridge/`

主 AI 调用运行中子项目的 HTTP API，用于测试、调试、获取运行时数据。

| 文件 | 职责 |
|------|------|
| `api-registry.js` | API 注册表 (元数据: 路由/参数/返回值) |
| `api-client.js` | 主进程调用子项目 API 的 HTTP 客户端 |
| `api-discovery.js` | 自动发现子项目暴露的 API |

**核心接口**:

```javascript
class ProjectApiClient {
  call(projectId, method, path, data)     // 通用调用
  get(projectId, path, params)            // GET 请求
  post(projectId, path, body)             // POST 请求
  put(projectId, path, body)
  delete(projectId, path)
}
```

---

### 3. ProjectDataAccess — 统一数据访问层

**路径**: `apps/electron/src/main/project-data-access/`

主应用通过此层统一访问子项目的数据，支持多种存储格式。

| 文件 | 职责 |
|------|------|
| `data-access.js` | 统一数据访问入口 |
| `adapters/sqlite-adapter.js` | 读取 SQLite 数据库 |
| `adapters/json-adapter.js` | 读取 JSON 文件数据 |
| `schema-registry.js` | 数据模式注册 |
| `data-analyzer.js` | 数据分析工具 (统计/聚合/趋势) |

**两种数据访问路径**:

| 路径 | 说明 | 适用场景 |
|------|------|---------|
| 通过宿主标准数据接口 | 生成项目 → WorldBase `/api/projects/:projectId/data/*` → SQLite | 应用运行时标准读写 |
| 直接访问 | 主 AI → DataAccess → 直接打开数据库文件 | AI 数据分析（只读） |

**生成项目的数据接口约定**:
- 生成项目不能自行管理 SQLite 驱动或自行建库
- 必须在 `.world-meta.json` 的 `dataSchema` 中声明 `database: "sqlite"`、`dbPath` 和 `tables`
- WorldBase 在创建项目时自动初始化 SQLite 表
- 运行中的项目通过环境变量获取接口地址：
  - `THE_WORLD_PROJECT_ID`
  - `THE_WORLD_LAN_BASE_URL`
  - `THE_WORLD_PROJECT_DATA_BASE_URL`
- 标准接口：
  - `POST /api/projects/:projectId/data/records/save`
  - `POST /api/projects/:projectId/data/records/query`
  - `GET /api/projects/:projectId/data/schema`
  - `GET /api/projects/:projectId/data/tables`

受管 Node 预览使用服务端 `fetch` 请求上述地址时，[运行时适配器](../../harness-rs/crates/project-runtime/src/preview_data.cjs) 在项目沙箱内通过 `node:sqlite` 访问当前项目的数据库。表定义与宿主共用，批量保存使用事务。适配器也支持 `GET /summary`、只读的 `POST /query`，两者均相对于本项目的数据地址。修改 `dataSchema` 后需重启项目服务。此机制不开放宿主控制端口，不代理其他项目、任意 HTTP 请求或浏览器端脚本。

仅在上述沙箱内，`POST /records/delete` 接受仅含 `table` 和 `id` 的请求。声明和实际数据库均须以 `id` 为唯一主键。成功时 `count` 为 1，未命中时为 0。若触发器或级联操作会更改其他记录，整个事务回滚。宿主网络接口不提供此操作。

---

### 4. ProjectRuntime — 项目运行时管理

**路径**: `apps/electron/src/main/project-runtime/`

| 文件 | 职责 |
|------|------|
| `runtime-manager.js` | 进程生命周期管理 (启动/停止/重启) |
| `port-manager.js` | 端口分配与管理 |
| `process-monitor.js` | 进程健康监控 |

---

### 5. AI Engine — AI 引擎与 Agent 系统

**路径**: `apps/electron/src/main/ai-engine/`

主 AI 从"代码生成器"升级为"项目感知的全栈 Agent"。

| 文件/目录 | 职责 |
|-----------|------|
| `ai-engine.js` | AI 引擎入口，管理对话与 function calling |
| `providers/openai-provider.js` | OpenAI 兼容 API 提供者 |
| `agent/agent-core.js` | Agent 核心循环 (思考→行动→观察) |
| `agent/tools/` | Agent 可用的工具集 |
| `agent/prompts/` | Agent 系统 prompt |
| `agent/permissions/` | 多层权限决策引擎 |
| `agent/tool-result-storage.js` | 大输出智能处理 (截断/文件化) |

**Agent 工具集**:

| 工具 | 描述 |
|------|------|
| `read_project_file` | 读取指定项目的文件内容 |
| `write_project_file` | 修改指定项目的文件 |
| `call_project_api` | 调用指定项目的后端 API |
| `query_project_database` | 对指定项目的数据库执行只读 SQL |
| `run_project_command` | 在指定项目目录执行 shell 命令 |
| `list_projects` | 列出所有项目及状态 |
| `analyze_project_data` | 分析指定项目的数据 |
| `create_project` | 创建新项目 |
| `glob_search` | 按 glob 模式搜索项目文件 |
| `grep_search` | 在项目代码中搜索文本/正则模式 |

**权限引擎 (PermissionEngine)**:

5 层决策链保障工具执行安全:
1. 安全工具白名单 → 只读工具直接放行
2. 用户规则匹配 → 自定义 allow/deny/ask 规则
3. 命令安全分类 → 正则规则自动分析命令安全等级
4. 高危工具检查 → 本地系统操作强制用户确认
5. 默认放行 → 项目范围内工具默认允许

**工具结果存储 (ToolResultStorage)**:

按大小智能处理工具返回值: < 30KB 内联、30-100KB 截断预览、> 100KB 持久化到文件。

---

### 6. LAN Server — 局域网服务

**路径**: `harness-rs/crates/lan-api/`

局域网服务在 Rust harness 进程里，不在 Electron 主进程。Electron 只经 stdio RPC 调它（启动、停止、转发窗口的调用），并回答它回头提的宿主请求，比如读 AI 设置、处理 IM 消息。分三个 crate，外加 harness 里的一段接线：

| crate | 职责 |
|------|------|
| `harness-rs/crates/lan-api` | `19527` 上的局域网接口（明文 HTTP）：项目、AI、系统、IM 的 API，资源代理和子项目的反向代理，给局域网里的页面、移动端和脚本用 |
| `harness-rs/crates/lan` | 发现（UDP 组播 `19528`）和实例之间的双向 TLS 加密通道（TCP `19529`） |
| `harness-rs/crates/online-groups` | 在线群组：群组持久化、邀请/申请、消息与附件、成员同步、Agent 委派，只走 `19529` |
| `harness-rs/crates/core/src/lan.rs` | harness 持有上面三个服务；把 `lan.api.*`、`lan.channel.*`、`onlineGroups.*` 派给它们；把只有宿主能做的事交回 Electron |

`19527` 接口的文件：

| 文件 | 职责 |
|------|------|
| `harness-rs/crates/lan-api/src/lib.rs` | 接口的创建、启动、停止、状态；端口、令牌的名字、请求体上限和超时 |
| `harness-rs/crates/lan-api/src/serve.rs` | 监听，每个连接一个任务 |
| `harness-rs/crates/lan-api/src/dispatch.rs` | 一个请求依次经过的环节：请求体解析、CORS、健康检查、IM、鉴权、各 API 路由、资源代理、子项目代理、404 |
| `harness-rs/crates/lan-api/src/routing.rs` | 路径匹配，照原来 Express 的规则 |
| `harness-rs/crates/lan-api/src/auth.rs` | 令牌鉴权 |
| `harness-rs/crates/lan-api/src/body.rs`、`harness-rs/crates/lan-api/src/qs.rs` | 请求体和查询串的解析，照原来 body-parser 和 qs 的规则 |
| `harness-rs/crates/lan-api/src/request.rs` | 向宿主提的请求：种类、载荷、每种等多久 |
| `harness-rs/crates/lan-api/src/respond.rs` | 应答：状态码、响应头、错误文本 |
| `harness-rs/crates/lan-api/src/routes/` | 各组路由，一组一个模块 |
| `harness-rs/crates/lan-api/src/routes/projects.rs` | 项目路由，在进程内调 harness 的 `project.*` |
| `harness-rs/crates/lan-api/src/routes/ai.rs`、`harness-rs/crates/lan-api/src/routes/system.rs`、`harness-rs/crates/lan-api/src/routes/im.rs` | 交给宿主的请求：AI、系统状态、IM 入站 |
| `harness-rs/crates/lan-api/src/routes/health.rs` | 健康检查 |
| `harness-rs/crates/lan-api/src/proxy/resource.rs`、`harness-rs/crates/lan-api/src/proxy/target.rs` | 资源代理，和它按什么名单放行目标地址 |
| `harness-rs/crates/lan-api/src/proxy/tool.rs` | 把 `/tool/:projectId/*` 转给子项目的端口 |

Electron 主进程这一侧只剩转发和只有宿主能做的事。`apps/electron/electron/main-process/lan-bridge.ts` 把窗口的 `onlineGroups:*` IPC 按一张表转成 RPC，在 harness 就绪后启动在线群组，并按种类把 harness 的宿主请求交给 `apps/electron/electron/main-process/services.ts` 里的处理函数；`services.ts` 再把 `onlineGroups.changed` 事件广播给窗口。宿主请求最后落到的地方有两处在这个目录之外：`apps/electron/src/main/local-agents/online-group-runtime.ts`（跑本机的命令行 Agent）和 `apps/electron/src/main/im/im-gateway-service.ts`（IM 入站消息）。路由表、鉴权规则、代理名单、宿主请求的种类和超时、传输加密、空闲开销和测试命令见 [lan-online-groups.md](../guides/lan-online-groups.md)。

---

## 数据分析能力层级

| 层级 | 示例 | 实现方式 |
|------|------|---------|
| 层级1: 单项目查询 | "记账应用最近一周的记录" | SQL 查询 |
| 层级2: 深度分析 | "分析消费趋势" | SQL + AI 推理 |
| 层级3: 跨项目关联 | "对比记账和 TODO 数据" | 多项目查询 + AI 分析 |
| 层级4: 全局洞察 | "所有应用使用情况汇总" | 遍历所有项目 + AI 报告 |

---

## 安全模型

### 权限引擎 (PermissionEngine)

工具执行由 `PermissionEngine` 多层决策链控制:

```
工具调用 → 安全白名单检查 → 用户规则匹配 → 命令安全分类 → 高危工具检查 → 默认放行
```

| 决策层 | 机制 | 覆盖工具 |
|--------|------|---------|
| 安全工具白名单 | 自动放行 | `read_project_file`, `list_projects`, `glob_search`, `grep_search`, `query_project_database` 等只读工具 |
| 用户规则匹配 | allow/deny/ask | 所有工具 (支持工具名+参数模式匹配) |
| 命令安全分类 | 正则规则分析 | `run_project_command`, `local_run_command` |
| 高危工具检查 | 强制用户确认 | `local_file_read`, `local_file_write`, `local_run_command` |
| 默认规则 | 放行 | 其余项目范围内工具 |

### 命令安全等级

| 等级 | 示例 | 处理 |
|------|------|------|
| 安全 (safe) | `cat`, `ls`, `npm list`, `git status`, `node -c` | 自动放行 |
| 需确认 (risky) | `npm install`, `git push`, `npm run build` | 弹窗确认 |
| 禁止 (deny) | `rm -rf`, `curl|sh`, `chmod 777` | 直接拒绝 |

### 传统安全边界

| 权限类别 | 允许 | 需确认 | 禁止 |
|---------|------|--------|------|
| 文件系统 | 项目内读写 | - | 项目外访问 |
| API 调用 | 子项目 API | - | 外部网络 (LLM除外) |
| 数据库 | SELECT | INSERT/UPDATE/DELETE | DROP 等破坏性操作 |
| 命令执行 | 安全命令 | 需确认命令 | 危险命令 |

---

## .world-meta.json 项目元数据格式

每个子项目根目录包含此文件，描述项目的运行时信息、API 和数据模式：

```json
{
  "id": "proj_accounting",
  "name": "记账应用",
  "type": "fullstack",
  "createdAt": "2026-03-30T06:00:00Z",
  "runtime": {
    "frontend": { "port": 3001, "command": "npm run dev" },
    "backend": {
      "port": 3002,
      "command": "node server.js",
      "apis": [
        {
          "method": "GET",
          "path": "/api/records",
          "description": "获取记录列表",
          "params": { "month": "string?" }
        }
      ]
    }
  },
  "dataSchema": {
    "database": "sqlite",
    "dbPath": "data/app.sqlite",
    "tables": [
      {
        "name": "records",
        "columns": [
          { "name": "id", "type": "INTEGER", "primaryKey": true },
          { "name": "amount", "type": "REAL" },
          { "name": "category", "type": "TEXT" }
        ]
      }
    ]
  }
}
```
