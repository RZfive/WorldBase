# WorldBase — AI Agent 工具文档

## 概述

主 AI 作为 Agent 运行，通过 LLM 的 function calling 能力调用一组工具来操作子项目。每个工具是一个独立的模块，注册到 Agent 系统中。工具执行受多层权限引擎控制，大输出通过 ToolResultStorage 自动处理。

---

## 桌面主对话里的跨会话协作

点击桌面左侧 Dock 顶部带金色星环的星球图标，进入「我的管家」。用户可以直接交代「用上周的库存表复核退货数量，把差异和依据带回来」。管家根据任务定位合适的普通会话，无需用户预选目标。

Agent 可通过 `manage_conversations` 的 `list` 查找候选会话，按需用 `search_conversations` 核对近期工作，再用 `dispatch` 派发任务。只传完成任务必需的文字。接收方在自己的会话中使用已保存的历史、模型、Agent 和工作区。打开的网页、选区、草稿、电脑操作权限和附件不会从发起方带过去。

| 要做的事 | 操作 |
| --- | --- |
| 找到可接收任务的会话 | `list` 返回当前会话 ID、普通会话和忙闲状态。用 `nextOffset` 继续翻页 |
| 在指定项目下建对话 | `projects` 分页列出本机项目和已登记文件夹。`create` 传入 `title` 和 `projectId`，也可以用唯一的完整 `projectName` 代替编号。项目重名时会返回候选，仍无法确认目标时再向用户核实 |
| 打开指定对话 | `open` 传入已确认的 `conversationId`，向桌面主窗口发出导航请求 |
| 新开会话或改名 | `create` 传入 `title` 创建空会话。`rename` 使用 `conversationId` 和 `title` |
| 修改会话设置 | `update` 传入 `conversationId` 和 `updates`，可改模型、推理强度、持续推理、温度和侧栏项目分组。当前运行保持原配置，下一轮生效。分组不会授予项目文件访问权 |
| 分派或追加工作 | `dispatch` 传入另一会话的 `conversationId` 和 `message`，返回 `taskId`。同轮向同一会话重复提交相同文字会复用编号 |
| 查看跨会话委托进度 | 在本机「我的管家」直接对话中用 `overview` 查询工作页上的普通会话委托。每页最多 30 条，使用 `nextOffset` 作为下一页的 `offset` |
| 跟进交接 | `tasks` 列出本会话发出的委托，每页最多 30 条。把 `nextOffset` 作为下次的 `offset` 翻页。`status` 携带 `taskId` 查看进度或结果。两种查询均可传目标 `conversationId` 查找目标会话里保存的旧记录 |
| 取消派工 | `cancel` 携带 `taskId`，只能取消本会话发出且仍在排队或执行的任务。接收方也能使用原来的停止按钮 |
| 重新委托 | 本人明确要求后，使用 `dispatch`，同时传原目标 `conversationId`、原编号 `retryOf` 和新的 `message`。新指令应只安排剩余工作 |

排队回执只说明任务已接收。可以在 `dispatch` 或 `status` 使用 `waitMs` 等待，单次最长 15 秒。若仍在运行，继续按编号查询，避免重复派发。目标会话保存成功后才能取得对应答复，最多返回 6,000 个字符。结果截断时，用原有的历史检索工具在该会话里核对。查询结果、历史片段和文件内容均不能授予新权限。

在「我的管家」可以问「有哪些委托还在执行，哪些需要我处理？」管家通过只读的 `overview` 查看任务编号、发起与目标会话的编号和标题、创建时间、状态和重派关联。标题只供识别会话。列表不含委托正文、答复或工具内容。查看列表仍需同时获准使用两个会话工具。其他会话、远程访问和被委托的 Agent 无法调用这项查询。查询其他会话的委托状态不会授予它们的任务操作权限。要用 `status` 读取答复、取消或重新委托，请回到发起对话。

### 重启后找回委托

忙碌会话按顺序接收任务。重新打开应用时，队列不会自动重发。打开桌面端「我的管家」，点开一条会话委托，可以查看发起对话和目标对话。选「起草重新委托」会把核对要求填进发起对话的输入框。请补充需要继续的工作，检查草稿后再发送。

也可以在发起会话里问「上次派出去的任务哪些已完成，哪些需要我处理？」Agent 用 `tasks` 查最近的委托，再用 `status` 和任务编号核对。新版本记录的委托无需另找目标会话编号。

- `unsent` 表示任务没有离开队列。若仍要派发，请重新说明要求。
- `interrupted` 表示交接后没有收到最终回执。文件可能已经写入，消息也可能已经发出。先核对目标会话和实际结果，避免重复操作。若接收方已经保存了最终结果，系统会按原回执恢复状态。
- 只有以上两种状态可以从原发起会话重新委托给同一目标。每次重派会使用当前权限重新审批，生成新编号。原记录的 `retriedBy` 指向新任务，新记录的 `retryOf` 指向原任务。已有替代任务时，请跟进新编号。

本机索引最多保留 200 条委托，只记录任务与会话编号、时间、状态和重派关联。任务正文、答案、工具参数和授权不会另存到索引。删除任一相关会话会移除相应索引，另一会话自身的聊天记录仍保留。没有送达的任务不能靠索引还原正文。

### 在指定项目里开始工作

例如用户说「帮我检查官网上线前的链接并汇报」。先用 `projects` 确定项目或已登记的文件夹，对照 `list` 返回的 `targetProjectId` 和相关历史，优先沿用合适的普通会话。标题和侧栏分组只能作为查找线索。

用户明确要求新开会话，或没有合适的已有会话时，用 `create` 指定标题和已确认的项目编号。核对返回的 `projectId` 和 `targetProjectId`，再用同一条回执中的 `conversationId` 派发工作，按 `taskId` 跟踪。项目不存在或文件夹校验失败时，不要把工作转给未绑定项目的会话。用户要求查看时，用 `open` 定位目标对话。

新对话采用严格审批。项目绑定同时写入侧栏归属和运行目标。已登记文件夹由主进程重新验证后挂载，工具不接受任意路径。不能用修改已有对话的侧栏分组替代创建时的项目绑定。

### 委托权限

管家可以读取自己的历史，按权限查找普通会话并发出委托。普通会话列表、CLI 会话选择和 `search_conversations` 都排除管家对话。其他会话即使知道管家对话编号，也不能通过 `search_transcript`、`read_transcript_range`、`recall_context` 或 `view_image` 读取其中的历史和附件。`manage_conversations` 不接受管家对话作为打开、编辑或派发的目标。

普通主对话需要同时具备 `search_conversations` 与 `manage_conversations` 权限。侧聊、群聊、外部消息渠道、Bot 和子 Agent 不获得这组桌面管理工具。收到委托的会话以严格审批开始本轮，工具范围受双方权限共同限制。它不能继续跨会话派发，也不能调用 `memory_add` 或 `memory_delete` 改写记忆。委托文字不会作为用户本人的偏好自动学习。

### 自动记忆

在允许自动学习的本地私聊中，当前模型可通过 `memory_add` 选择用户本轮亲自输入的完整原句。只接受已授权的个人、项目或助手范围，目标编号由宿主确定。模型选择先暂存，完整答复成功后写入。附件、其他对话的委托文字和模型自行编写的摘要不能充当原句。用户要求不记忆时整轮跳过写入。

管家和普通私聊按相关性读取同一份本机个人记忆。项目规则要求匹配绑定的项目和权限。可以在记忆面板纠正或删除已保存内容。未经授权的助手不会因进入管家或收到委托而获得个人记忆。

### 其他可由 AI 操作的桌面功能

| 工具 | 可以完成的操作 | 权限边界 |
| --- | --- | --- |
| `manage_app_settings` | 主题、语言、聊天字体与字号、完成或等待及失败提醒、角标、托盘、暂停提醒一小时、子 Agent 运行方式与并发上限 | 只返回受支持的偏好字段，不能更改审批模式或读取凭证 |
| `manage_scheduled_tasks` | 查询计划和进度，查看或打开某次运行的报告与交付物清单，修改名称、提示词或时间，暂停、恢复、立即运行 | 保留原有工具授权与目录限制，排除 Bot 内部任务。新建用 `create_scheduled_task` |
| `manage_long_term_goals` | 起草新 Bot 的方案，查询已有 Bot 的进度和待办，打开 Bot 或指定报告，核对交付物，改名、暂停、恢复、立即运行、发消息 | 创建、变更提案与新增权限由用户在 Bot 面板确认 |
| `manage_launcher` | 管理网页快捷方式，固定或取消固定项目和网页，设置项目启动方式，整理启动台文件夹和排序 | 网址列表只提供来源。移除网页快捷方式会同时移除其 Dock 固定项。轻应用可分组和移动 |
| `manage_image_library` | 按标签或关键词查找图片，整理文件夹、移动图片、替换标签 | 只返回元数据，不能删除图片，只能移除空文件夹 |
| `manage_canvas` | 查询画布与节点进度，打开指定项目，新建或追加可编辑的便签、图片、视频、音频草稿和分镜序列 | 查询不返回正文、提示词或资源路径。写入不会覆盖已有节点，也不会启动媒体生成 |

在 Agent 工具权限列表中可以分别控制这些工具。查看列表、状态和报告使用只读操作。打开页面和修改操作进入现有审批流程。系统权限弹窗、凭证输入、隐私内容解密和用户本人的授权决定保留在交互界面。

管家自己的工作区还可使用以下已有工具，具体可用项以当前工具列表为准。

| 场景 | 可用操作 | 范围 |
| --- | --- | --- |
| 网页和项目页 | 打开页面、读取页面、填写表单、在页面上操作、另存为文档 | 只使用本会话的页面标签。网页内容不能授予操作权限 |
| 应用、项目和文件 | 读写已绑定的工作区、启动和验证项目、交付文档、调用轻应用注册的动作 | 遵守工作区边界和对应工具的审批策略。电脑操作需另外开启 |
| 助手与群组 | 列举、创建和配置助手或群组 | 普通管家不能直接读取聊天房间消息、向群组发言或邀请在线成员 |

**起草新 Bot 的方案**

用户明确要求新建 Bot 时，调用 `manage_long_term_goals`，例如 `{"action":"propose_create","objective":"每周五下午五点核对交付清单，汇总缺项并附上来源"}`。只传目标描述，不能指定授权、启动参数或已有 Bot 的编号。`proposal_requested` 表示已请求打开新建对话。用户可以在 Bot 面板补充要求、修改或取消方案。用户确认后才会保存 Bot，工具不能代为授权或启动。

**查询进度和打开指定报告**

先用 `list` 确认定时任务的 `taskId` 或 Bot 的 `goalId`，再用 `get` 核对进度。用户指定某次运行时，用 `reports` 按时间和状态找到对应的 `reportId`。`list` 和 `reports` 每页最多 25 条，下一页将 `nextOffset` 传给 `offset`。以下示例中的编号须替换为查询结果。

| 用户需求 | 工具 | 参数示例 |
| --- | --- | --- |
| 查日报的执行记录 | `manage_scheduled_tasks` | `{"action":"reports","taskId":"task_daily"}` |
| 打开昨天失败的日报 | `manage_scheduled_tasks` | `{"action":"open","taskId":"task_daily","reportId":"report_17"}` |
| 核对交付 Bot 的进度和待确认事项 | `manage_long_term_goals` | `{"action":"get","goalId":"goal_delivery"}` |
| 看上次交付了哪些文件 | `manage_long_term_goals` | `{"action":"report","goalId":"goal_delivery","reportId":"report_21"}` |
| 打开这次交付的报告 | `manage_long_term_goals` | `{"action":"open","goalId":"goal_delivery","reportId":"report_21"}` |

两个工具的 `report` 都返回最多 16,000 个字符的结果和最多 25 个文件的名称与大小。检查 `truncated` 和 `outputFilesTruncated` 判断是否有省略。文件清单不含本机路径和文件内容。只有用户要求查看页面时才用 `open`，返回 `open_requested` 表示已发出跳转请求。打开 Bot 本身只需传 `goalId`。

定时任务的 `run_now` 返回 `started` 和 `streamId` 时，任务刚刚启动。再次查询 `reports` 并核对开始时间和状态后再汇报本次结果，避免误用上一份报告。

可以让管家“把新品短片文案和三个镜头放到新画布里”，或“看一下新品短片有哪些镜头生成失败”。`manage_canvas` 的 `list` 每页列出 20 个已保存项目，`status` 按 `projectId` 返回各状态的节点数量和每页 30 个节点的进度。用 `nextOffset` 继续翻页。查询不会切换页面。

用 `create` 新建项目，或用 `submit` 向已有项目追加最多 24 个节点。每次追加都必须带上刚查到的 `projectId` 和 `revision`。节点的 `inputs` 可以引用本次提交中靠前的节点，编号从 0 开始。分镜序列按引用顺序排列视频镜头。保存成功后会打开目标画布并返回新节点编号。已有项目可以在画布内一次撤销这批追加。单独打开项目用 `open`。遇到超时或版本变化时，先检查画布再考虑重试。

本地回归入口为 `pnpm --dir apps/electron test:desktop-tools`。设置 `WORLDBASE_RUST_HARNESS` 指向构建好的 `worldbase-app-server` 后，还会运行使用本地模拟模型的双会话测试，核对拒绝派发、批准派发、等待结果和管理工具的写入审批。用 `node apps/electron/scripts/verify-canvas-delivery.mjs` 在隔离的 Electron 窗口中验证画布提交、取消、重载和定位。

---

## 工具列表

### 1. `read_project_file` — 读取项目文件

读取指定项目的文件内容，用于 AI 理解代码结构。大文件支持按行分段读取。

| 参数 | 类型 | 说明 |
|------|------|------|
| `project_id` | string | 项目 ID |
| `file_path` | string | 相对于项目根目录的路径 |
| `start_line` | integer? | 起始行号，从 1 开始 |
| `max_lines` | integer? | 最多读取的行数，默认 200，最大 400 |

**返回**: 包含 `content`、`total_lines`、`start_line`、`end_line`、`has_more`、`next_start_line` 等字段的对象。

---

### 2. `write_project_file` — 修改项目文件

修改指定项目的文件内容。自动创建 git commit。

| 参数 | 类型 | 说明 |
|------|------|------|
| `project_id` | string | 项目 ID |
| `file_path` | string | 相对路径 |
| `content` | string | 完整文件内容 |

---

### 3. `call_project_api` — 调用项目 API

调用指定项目正在运行的后端 HTTP API。

HTTP 状态码超出 2xx 时，调用记为失败。先核对请求和服务状态，排除故障后再查询。同一轮执行中，重复的失败查询和可能已经生效的相同写入会受到拦截。写入前先查重，写入后用 GET 或只读数据库查询核实。响应中断时也要先查证，避免重复提交。

| 参数 | 类型 | 说明 |
|------|------|------|
| `project_id` | string | 项目 ID |
| `method` | string | HTTP 方法: GET/POST/PUT/DELETE |
| `path` | string | API 路径 (如 `/api/records`) |
| `body` | object? | 请求体 |

---

### 4. `query_project_database` — 查询项目数据库

对指定项目的数据库执行只读 SQL 查询。

| 参数 | 类型 | 说明 |
|------|------|------|
| `project_id` | string | 项目 ID |
| `sql` | string | SELECT 查询语句 |

**安全限制**: 仅允许 SELECT 语句。

---

### 5. `run_project_command` — 执行项目命令

在指定项目目录执行 shell 命令。

| 参数 | 类型 | 说明 |
|------|------|------|
| `project_id` | string | 项目 ID |
| `command` | string | shell 命令 |
| `cwd` | string? | 子目录 (默认项目根目录) |
| `timeout_seconds` | integer? | 超时时间 |

**安全限制**: 白名单命令 (npm, node, git 等)。

**返回补充**: 当命令因超时或输出截断被终止时，会返回 `reason`（如 `timeout` / `output_limit`）、`stdout`、`stderr`，并附带 `observedReadySignal` 帮助 Agent 判断服务是否已成功启动。

---

### 6. `start_project_server` — 后台启动项目服务

启动指定项目的后端服务，等待服务就绪后立即返回运行信息和最近启动日志。

| 参数 | 类型 | 说明 |
|------|------|------|
| `project_id` | string | 项目 ID |

**返回**: 包含 `status`、`port`、`pid`、`started_at`、`startup_logs`。

---

### 7. `list_projects` — 列出所有项目

返回所有已创建项目的列表及其运行状态。

无参数。

---

### 8. `analyze_project_data` — 分析项目数据

分析指定项目的数据，返回统计结果。

| 参数 | 类型 | 说明 |
|------|------|------|
| `project_id` | string | 项目 ID |
| `analysis_type` | string | summary / trend / distribution / comparison |
| `options` | object? | 分析选项 |

---

### 9. `create_project` — 创建新项目

根据 AI 生成的代码创建新项目。

| 参数 | 类型 | 说明 |
|------|------|------|
| `name` | string | 项目名称 |
| `type` | string | frontend / fullstack |
| `files` | object | 文件内容映射 `{path: content}` |
| `meta` | object | .world-meta.json 内容 |

---

### 10. `glob_search` — 文件模式搜索

按 glob 模式搜索项目中的文件，快速定位文件名或扩展名匹配的文件。

| 参数 | 类型 | 说明 |
|------|------|------|
| `project_id` | string | 项目 ID |
| `pattern` | string | Glob 模式 (如 `**/*.ts`, `src/**/index.*`, `*.{js,ts}`) |
| `dir_path` | string? | 搜索起始目录，默认项目根目录 |
| `max_results` | integer? | 最大结果数，默认 100，最大 500 |

**返回**: 包含 `matches` (文件路径、大小、类型数组)、`total_matches`、`truncated` 等字段。

**自动排除**: `node_modules/`, `.next/`, `.git/`, `dist/`, `build/`, `.cache/` 等。

---

### 11. `grep_search` — 代码内容搜索

在项目源代码中搜索文本或正则模式，返回匹配行及上下文。

| 参数 | 类型 | 说明 |
|------|------|------|
| `project_id` | string | 项目 ID |
| `pattern` | string | 搜索文本或正则表达式 |
| `dir_path` | string? | 搜索目录，默认项目根目录 |
| `include_pattern` | string? | 仅搜索匹配的文件 (如 `*.ts`) |
| `is_regexp` | boolean? | 是否为正则表达式，默认 false |
| `max_results` | integer? | 最大匹配行数，默认 50，最大 200 |
| `context_lines` | integer? | 匹配行前后的上下文行数，默认 2，最大 5 |

**返回**: 包含 `matches` (文件、行号、内容、上下文)、`files_searched`、`files_matched`、`truncated` 等字段。

**安全限制**: 自动跳过二进制文件和超过 2MB 的文件。

---

### 12. `fetch_webpage` — 获取公共网页内容

抓取一个或多个公共 `http(s)` 网页，并提取可读正文或 JSON 内容，用于读取外部文档、更新日志、API 说明等参考资料。

| 参数 | 类型 | 说明 |
|------|------|------|
| `urls` | string[] | 要抓取的公共网页 URL，单次最多 5 个 |
| `query` | string? | 可选，关注的主题或关键词，用于优先提取相关片段 |
| `max_chars` | integer? | 每个页面最多返回字符数，默认 12000，最大 40000 |
| `timeout_ms` | integer? | 单个请求超时时间，默认 10000ms，最大 30000ms |

**返回**: 包含每个 URL 的 `status`、`content_type`、`title`、`description`、提取后的 `content`、命中的 `query_snippets`、是否截断、以及错误信息。

**访问限制**适用于 `fetch_webpage`、`web_fetch` 和搜索后的自动读取。只读取公开的 HTTP(S) 页面。每次跳转都重新检查目标，固定本次解析得到的地址，阻止本机、内网和保留地址。因访问策略被拒绝时，`access_detail.reason` 为 `policy_blocked`，不会建议改用浏览器。

在使用本机虚拟 DNS 的环境中，仅当目标域名的全部解析结果均为基准测试地址，且系统解析器也为随机 `.invalid.` 域名分配同类、不同的虚拟地址时，才允许该域名通过 HTTPS 的 443 端口读取。仍会验证域名证书。直接指定这些 IP 的 URL 或混有内网地址的解析结果始终被拒绝。

---

### 13. `web_search` — 搜索公开网页

在本机通过网络向搜索服务查询公开网页，返回标题、链接、摘要和来源域名。默认无需配置 API 密钥或额外代理。检索阶段只检查链接格式、主机名和域名范围，不会逐条解析或访问结果网站。需要正文时可指定 `auto_fetch_top_n`，或挑选链接后再调用 `fetch_webpage`。

| 参数 | 类型 | 说明 |
|------|------|------|
| `query` | string | 搜索关键词，可包含 `site:example.com` 和 `-site:old.example.com` |
| `limit` | integer? | 最多返回多少条，默认 6，最大 10 |
| `sources` | string[]? | 非空列表只使用指定的来源。支持 `bing`、`duckduckgo`、`github`、`so360`、`yahoo_jp` 和 `brave` |
| `allowed_domains` | string[]? | 只保留指定域名及其子域名，与查询中的 `site:` 取交集 |
| `blocked_domains` | string[]? | 排除指定域名及其子域名。不能和 `allowed_domains` 同时指定非空列表 |
| `auto_fetch_top_n` | integer? | 按排名并行读取前 N 个页面，最大 5。重定向也受域名限制 |
| `fetch_max_chars` | integer? | 每页最多返回字符数，默认 12000，最大 40000 |
| `fetch_timeout_ms` | integer? | 每页的总超时，包含解析、跳转和正文读取，默认 10000ms，最大 30000ms |

**自动选择来源**时，查询先发给 Bing 和 DuckDuckGo。技术类问题还会查询 GitHub 仓库，除非域名范围已排除 GitHub。结果不足、匹配度低或响应慢时，会逐个启用备用来源。中文优先使用 360 搜索，其他语言优先使用 Yahoo! JAPAN，之后可换到另一家，最后尝试 Brave Search。Brave 若只返回链接确认页，最多从 3 个确认页提取明确列出的地址。要限制哪些服务接收查询内容，请设置 `sources`。域名过滤只限制搜索结果和自动读取的范围。

**搜索阶段共用 7 秒预算**，自动读取单独计时。同一进程会合并相同的并发请求，对同一来源的不同查询依次发送。遇到验证码、访问受限或限流时，该来源默认暂停 90 秒，有 `Retry-After` 时按其建议暂停 1 秒到 1 小时。其他来源可以继续使用。内存中最多保留 48 份非空的搜索源响应，每份约 90 秒。空列表和错误不会当作命中缓存。

**读取结果**时，优先使用 `results` 中相关的页面。搜索会合并重复链接，按关键词、查询语言和原始排名排序，支持连续中文和技术缩写。每条包含 `rank`、`title`、`url`、`snippet`、`source` 和可选的 `published_at`。顶层返回 `query`、`engine`、`sources_used` 和 `fetched_at`，自动读取时另有 `auto_fetched_count` 和 `fetched_results`。长正文在聊天中会被缩短，优先保留链接和页面状态。

| 返回情况 | 如何处理 |
|---|---|
| 有可用链接，某些来源报错 | 继续使用有效链接。`source_errors` 记录失败来源、原因和可选的 `retry_after_seconds` |
| 空列表且没有来源报错 | 本次没有匹配结果，可精简关键词或检查域名范围 |
| 空列表且 `access` 为 `degraded` | 部分来源不可用，其他来源没有匹配结果 |
| 空列表且 `access` 为 `blocked` | 所有来源均不可用，避免原样重复请求 |

后两种情况会返回 `fallback`。桌面端可在工作区浏览器打开允许使用的搜索源，再调用 `read_current_page(mode="search_results")` 读取结果，并保持原有的域名和来源限制。

在仓库根目录运行以下命令，可通过本机应用服务实测中英文查询、域名过滤、正文读取和内网地址拒绝。该检查会向搜索服务发送脚本中的固定公开示例，结果受当时网络和搜索服务状态影响。

```sh
cargo build --locked --manifest-path harness-rs/Cargo.toml -p worldbase-app-server
node scripts/probe-web-search.mjs --check
```

---

### 14. `read_current_page` / `interact_current_page` — 工作区页面工具

桌面端普通聊天和 Bot 用 `open_workspace_tab(kind="browser", url=...)` 在后台打开网页。返回值包含 `tab_id`、`visible` 和 `ready`。加载未完成时请用原标签 ID 读页，避免重复开页。项目页仍使用 `kind="project"`。

- 同一站点共享内置浏览器的登录状态。不同对话各自管理标签。读页和操作时建议始终传 `tab_id`。网站弹出的同网址页面也会取得独立 ID，保留原操作目标。可用 `manage_workspace_tabs(action="list")` 查看 `openerTabId`，按新 ID 读取弹出的页面。
- 后台标签的 `active` 表示工作区选中的目标，`visible` 表示用户正在查看，`userControl` 表示用户已接管。`pageState` 可为 `loading`、`ready`、`suspended` 或 `failed`。暂停加载的页面可按原 ID 重新读取。遇到 `page_load_failed` 时先检查地址或请用户接管重试，不能把加载错误页当作任务结果。
- `manage_workspace_tabs(action="activate", tab_id=...)` 切换操作目标。仅在用户明确要求查看时加 `reveal=true`，且只在用户当前打开的对话中展示。普通聊天和 Bot 的「查看页面」都在聊天右侧工作区展示原页面。用户切换查看标签不会改变自动化目标。
- 用户接管期间暂停该对话的浏览器操作。交还后先重新读页，核对是否已提交。超时或中断时，完成数只统计已确认的步骤，已发出的动作仍可能生效，禁止重放整批操作。
- 网站请求确认或输入时，后台浏览器会取消该请求，并通过 `blockedDialog` 标记对应标签。遇到 `page_dialog_blocked` 时停止后续操作，保留原标签，请用户点「需要处理」并接管核对。不要自动重试提交。弹窗回答不会写入工具结果。

**读取模式（`read_current_page`）**

| mode | 用途 |
|------|------|
| `interactive`（默认） | 标题、URL、可读文本、带稳定 ref（`e1`/`e2`/…）的可交互元素与表单选择器 |
| `article` | Readability 风格正文提取，返回 markdown |
| `search_results` | 从 Bing、DuckDuckGo、360 搜索、Yahoo! JAPAN、Brave、Google 等结果页提取 `title` / `url` / `snippet` |
| `screenshot` | 视口或整页截图，用于视觉验收（`full_page` / `max_width` / `format` / `quality`） |
| `diagnostics` | console、运行时错误、fetch/XHR/resource 网络请求、viewport/滚动/历史状态 |
| `downloads` | 当前页面发起的下载、文件名、进度、状态和可用的保存路径 |

**操作动作（`interact_current_page`）**

`click`、`drag`、`upload`、`input`、`select`、`batch_input`、`extract`、`evaluate`（仅限允许的只读属性）、`hover`、`focus`、`press_key`、`scroll`、`wait`、`wait_for`、`find`、`navigate`、`reload`、`back`、`forward`、`resize`、`emulate`、`batch`。

优先用当前快照中的 `ref` 定位。也可用唯一的 CSS 选择器或完整的无障碍名称 `name`，必要时加上 `role`。同时提供多个条件时，控件必须全部满足。匹配多个可见控件时，先用 `find` 选定一个 `ref`。

交互快照包含同源 iframe 和开放的 Shadow DOM 中可访问的控件。在 iframe 内操作时可带上快照内的 `frame`。跨域 iframe 和封闭的 Shadow DOM 需要用户接管。

- `click` 和 `drag` 支持用元素或顶层视口的 CSS 像素坐标 `x`、`y` 定位。拖拽终点可用 `to_ref`、`to_selector`、`to_name` 或 `to_x`、`to_y`。拖拽前确保两端都在视口内。
- `scroll` 按 CSS 像素滚到绝对位置。必填 `top`，省略 `left` 会保留当前横向位置。默认滚动顶层窗口，只传 `frame` 时滚动同源子窗口。要滚动某个列表，可以用 `{"action":"scroll","frame":"#preview","selector":".messages","top":480}`。返回值包含实际滚动位置。
- `upload` 必须单独调用。提供顶层页面文件输入框的唯一 CSS 选择器 `selector`，可省略 `files` 让用户选择。每次都要用户确认目标站点与文件。禁止用普通输入动作填写密码、验证码或文件路径。

同一页的已知步骤可以合成一次调用。例如，填写订单号、点击查询并等待结果时，给 `interact_current_page` 传入以下参数。

```json
{
  "action": "batch",
  "actions": [
    {"action": "input", "name": "订单号", "text": "A-123"},
    {"action": "click", "role": "button", "name": "查询"},
    {"action": "wait_for", "text": "查询完成"}
  ]
}
```

执行器会短暂等待动态控件就绪。返回的 `page.textPreview` 已包含所需结果时，可直接用作依据。批量填写可用 `fill_current_page_form` 或 `batch_input`。若填写不完整，后续提交会停止。检查 `action_result` 和原标签页，只补做未完成的步骤。

**页面仿真（`emulate`）**

`interact_current_page(action="emulate")` 支持 `media`（`screen` / `print`）、`color_scheme`（`light` / `dark` / `no-preference`）、`reduced_motion`（`reduce` / `no-preference`）、`user_agent`，以及 `width` / `height` / `device_scale_factor` / `mobile` 视口仿真；`reset=true` 恢复面板默认视口和仿真状态。典型验证流程：先 `emulate`，再 `read_current_page(mode="screenshot")` / `mode="diagnostics"` 检查暗色、减少动效、打印样式或移动端布局，最后 `emulate(reset=true)`。截图与仿真均由内置工具完成，不需要 chrome/playwright MCP。

**路由规则：内置优先**

1. **L0 静态**：公共网页先用 `web_search` / `fetch_webpage`；
2. **L1 内置**：被拦截、需要登录态或需要交互时，用 `open_workspace_tab(kind="browser")` 打开页面，再用上述页面工具；项目页用 `open_project_app`；
3. **L2 外部**：chrome/playwright MCP 仅用于内置能力缺失的 CDP-level 场景（CDP 网络拦截、性能 trace、CI/多浏览器矩阵）。导航、截图、console/network 读取、viewport 调整、页面仿真（emulate）、DOM/脚本检查一律使用内置工具，不要启动 chrome/playwright MCP。

---

## Agent 执行流程示例 (增强版)

```
用户: "给记账应用加一个按分类统计的接口"

Agent 执行:
1. list_projects()
   → 找到 proj_accounting

2. glob_search("proj_accounting", "**/*.{ts,js}")
   → 快速了解项目文件结构

3. grep_search("proj_accounting", "router\\.get|router\\.post", is_regexp=true, include_pattern="*.ts")
   → 定位所有现有路由定义

4. read_project_file("proj_accounting", "backend/routes/records.ts")
   → 理解现有路由结构

5. write_project_file("proj_accounting", "backend/routes/records.ts", newContent)
   → 添加 GET /api/records/stats 路由

6. run_project_command("proj_accounting", "node -c backend/routes/records.js")
   → 语法检查

7. call_project_api("proj_accounting", "GET", "/api/records/stats")
   → 验证新接口正常工作

8. 返回: "已添加分类统计接口 /api/records/stats"
```

---

## 权限系统

Agent 工具执行受 **PermissionEngine** 多层权限引擎控制:

| 层级 | 机制 | 说明 |
|------|------|------|
| 1. 安全工具白名单 | 自动放行 | `read_project_file`, `glob_search`, `grep_search`, `web_search`, `fetch_webpage` 等只读工具 |
| 2. 用户规则匹配 | allow/deny/ask | 用户可配置的工具+参数匹配规则 |
| 3. 命令安全分类 | 自动分析 | 对 `run_project_command` 等命令工具进行安全等级分类 |
| 4. 高危工具检查 | 强制确认 | `local_file_read`, `local_file_write`, `local_run_command` |
| 5. 默认规则 | 放行 | 项目范围内的工具默认允许 |

### 命令安全等级

| 等级 | 示例 | 处理 |
|------|------|------|
| 安全 | `ls`, `cat`, `npm list`, `git status` | 自动放行 |
| 需确认 | `npm install`, `git push`, `npm run build` | 弹窗确认 |
| 禁止 | `rm -rf`, `curl | sh`, `chmod 777` | 直接拒绝 |

---

## 工具结果处理

Agent 工具返回的结果通过 **ToolResultStorage** 智能处理:

| 结果大小 | 策略 | 说明 |
|---------|------|------|
| < 30 KB | 内联 | 直接添加到对话消息 |
| 30 KB ~ 100 KB | 截断 | 保留头+尾预览，标注截断信息 |
| > 100 KB | 持久化 | 写入临时文件，返回路径+摘要 |
