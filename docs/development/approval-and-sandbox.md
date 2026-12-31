# 本机权限模式与命令执行

本机直接对话只有一个权限模式选择器。它同时决定谁批准操作、批准后使用哪种运行环境。桌面主进程与 `worldbase-app-server` 协商 `local_execution_v2`，并只为直接对话标记 `localChat`。独立 CLI 通过进程内能力启用。升级时需同时更新 Electron、服务端和 CLI。

## 决策顺序

1. [权限引擎](../../harness-rs/crates/core/src/permissions.rs) 检查本轮可用工具、显式禁止规则、用户选择的模式和操作参数。脚本、远程 Skill 或普通工具调用不能修改会话模式。严格模式与自动审批对需要额外权限的命令先确定实际运行位置和影响，再请求决定。
2. 自动审批先检查本地规则。已核验、未命中显式询问规则且符合用户范围的操作可以直接执行。其余可委托的授权统一走模型审核，包括命令、文件、应用能力、网页工具、MCP 和依赖访问。规则命中 `ask` 也使用这条路径。用户明确要求逐步确认、操作系统提权和项目绑定等必须由用户决定的授权保留原流程。
3. [通用审核入口](../../harness-rs/crates/core/src/permissions/general_review.rs)给没有专用审核器的工具生成结构化材料。命令、单文件改动和固定查询沿用各自的实际执行范围。工具参数与宿主核验的权限分开传递。审核模型不能调用工具，只判断当前这一次请求。模型要求用户判断、信息不足或服务异常时，桌面端在原卡片上说明原因，用户也可以提前接管。子任务继承主任务的授权边界，不能直接弹窗申请扩权。
4. 本机命令执行前复核当前权限模式和目录。模型输出和 RPC 都不能通过 `sandbox: false`、改变启动器或传入自定义沙箱策略关闭隔离。直接调用 MCP 工具也要经过审批，批准期间更换服务器配置会使该请求失效。

桌面端把需审批的宿主工具注册给 Rust。已协商的本机直接对话只接受绑定到当前流的单次调用。严格模式下等待用户授权，自动审批等待审核决定。执行回调继续检查拒绝规则和取消状态，不再为同一操作重复申请。旧客户端和没有本机对话授权的调用继续使用原有权限流程。

### 模型拿到的材料

[审核提示词原文](../../harness-rs/crates/core/src/approval_review.rs)按请求选用 `COMMAND_INSTRUCTIONS`、`FILE_INSTRUCTIONS`、`TOOL_INSTRUCTIONS` 或只读检查用的 `INSTRUCTIONS`。另有专门用于团队委派的提示词。请求只带原始任务和更正 `userIntents`、工具名 `tool` 和本次操作 `arguments`。审核时根据操作的实际效果、任务相关性、目标和可逆性决定是否允许。只接受完整的 `APPROVE` 或 `MANUAL`。

- 命令中的敏感词由 `credentialKeyword` 标记。文件名、测试用例、字面量检索或 `echo` 输出中的词不能单独证明读取了凭据。审核模型需要判断整条命令，包括管道、子命令和重定向。
- 私密值保护在本机执行。固定的审核提示词不会被历史脱敏记录改写。普通目录名与历史记录重合时，用占位符替换送审副本中的值。脱敏影响操作类型、命令结构或用户限制时停止送审。原始凭据不能发送给审核模型，审核结果也不进行占位符还原。
- 审核不能修改真实调用。模型批准后，宿主仍使用最初绑定的操作，重新核验适用的权限、工作区和文件状态。用户取消、拒绝或更正任务会使旧请求失效。

### 本地规则

| 审计原因 | 允许范围 | 仍需进一步判断的情况 |
| --- | --- | --- |
| `workspace_read` | 固定程序按字面量参数执行。Unix 支持常用目录查询、指定行和普通文件检索，例如 `ls -la`、`sed -n '1,20p' README.md`。Windows 支持受限的 `dir`、`type` 和 `echo`。有固定 Git 可执行文件和隔离配置时支持状态、差异统计和指定普通文件的差异。 | 全仓库补丁、管道、重定向、脚本、缺少可信程序或无法核实的路径。 |
| `dependency_plan` | 只生成依赖修复预览。 | 实际安装、确认执行或覆盖依赖管理器。 |
| `workspace_diagnostics` | 诊断任务可使用只读沙箱运行默认语言服务。文件后缀必须受支持，语言参数必须与之相符。 | 自选服务程序、启动参数或不一致的文件类型。 |
| `isolated_verification` | 在任务需要检查、开发或测试时，`coding_verify` 和匹配完整语法的验证命令在过滤后的离线临时副本内运行，例如 `cargo test -p example`、`node --test`、`npm run typecheck`。副本中的改动不回写。 | 拼接命令、未知脚本、要求写回原目录或任务有范围限制。 |

多目录工作区中，诊断和验证工具逐个检查目标。附加目录使用绝对路径，目录之间的共同父目录没有获得授权。源码和依赖清单的宿主读取使用经过核验的文件句柄，每个文件最多 10 MiB。

默认使用当前会话的模型。可在 Rust 设置存储的 `approvalModel` 中配置独立模型，例如 `{"providerId":"已配置的服务商 ID","model":"该服务商已有的模型 ID"}`。只有显式设置 `allowCrossProvider: true` 才能切换服务商。未配置独立模型时不改变主模型。审批事件 `approval_audit` 记录工具、决策来源、原因、耗时及可用的审批用量，避免记录命令正文、文件内容和密钥。没有按比例跳过审核或根据历史通过率自动增加权限的逻辑。

审核期间，`permission_request` 的 `reviewStatus` 为 `reviewing`。审核模型必须在 30 秒内完整返回 `APPROVE`，执行前还会复核授权。需要用户决定时，原请求沿用同一个 `requestId`，状态改为 `manual`。桌面授权卡和 CLI 根据 `reviewReason` 展示原因。

| 转人工原因 | 含义 |
| --- | --- |
| `manual` | 审核模型返回了 `MANUAL`，建议用户确认。 |
| `timeout`、`unavailable`、`invalid_response`、`incomplete` | 审核超时、模型不可用、回复无法识别或输出被截断。 |
| `sensitive`、`missing_intent`、`budget`、`required` | 涉及敏感信息、缺少完整的用户请求、预算用尽或操作需要本人确认。这些情况不将请求发往审核模型。 |

## 模式切换和未识别的命令

用户指定完整命令时，主任务保留原有管道和条件，在单次调用中单独执行这条命令。需要补查的内容另行处理。已有结果能证明交付物时，无需为了审批重复读取或重写。这个约定对三种模式都生效，避免把本来独立的查询和其他动作拼在一起。审核模型单独作答，审核内容不替换主任务上下文。

| 模式 | 普通操作 | 已选的工作区之外或另需授权 |
| --- | --- | --- |
| 严格模式 `strict` | 已核验的读取直接执行，文件改动、自定义命令等由用户确认 | 确认单次本机访问后可直接执行 Git 写入、联网、使用本机环境和访问其他目录 |
| 自动审批 `review` | 已核验的查询走本地规则，单文件改动、普通命令和 Git 暂存等由模型结合任务审批 | 可审核本机命令、读取指定文件、在常用目录新建文档或更新小型文本。敏感操作、强推或无法判断时转人工 |
| 完全访问 `full` | 由当前系统用户直接执行本机命令，无需逐项审批 | 原生 Shell 可使用项目外文件、网络、Git 配置、登录身份及工具链。仍受系统账户权限、已配置的禁止规则和可用工具范围约束 |

首次选择完全访问时，桌面端提示该模式的影响。旧版直接对话保存的 `auto` 转为自动审批，不会自动获得完全访问。旧 CLI 参数 `--approval auto` 仅保留原来的自动批准行为。新 CLI 使用 `--approval strict|review|full`，交互模式可用 `/permissions full` 等命令切换。切换时处理尚未结束的审批，已经拒绝、取消或被新指令替换的操作不会重放。无交互的自动审批不能代答需要用户确认的请求。

[本机命令选择](../../harness-rs/crates/core/src/permissions/local.rs) 在审批前区分读取、工作区写入和单次本机访问。普通自定义脚本可在离线工作区写入，无需预先登记可执行文件。Git 写入、外部工作目录及常见联网操作可以直接申请本机访问。任意工具需要本机服务、网络、环境变量或跨目录时，可在 `run_shell_command` 中申请 `local_access: true`。它与 `dependency_paths`、`dependency_registry` 和系统提权互斥。它不能直接获得权限，执行失败也不会触发自动重放。

单次本机访问覆盖本次完整命令及其子进程。审批时展示实际目录及整个命令，审核模型会收到实际访问范围。授权后通过[原生启动器](../../harness-rs/crates/tools/src/compat_tools/native_shell.rs)执行，保留宿主环境。授权粒度是一次调用，命令本身及其触发的脚本、Git hooks 等均能以当前用户身份运行。使用前应核实项目来源。切换或结束对话会关闭绑定该权限的专属终端。定时任务、Bot、远程委派和普通 RPC 保留各自的执行边界。

自动审批参考 [Codex 对风险和用户授权的评估方式](https://github.com/openai/codex/blob/main/codex-rs/prompts/templates/guardian/policy_template.md)。桌面端和 CLI 共用 Rust 权限引擎。模型收到原始任务、用户更正、操作范围和实际工作区。宿主决定本次执行可获得的权限。模型无法扩大这个范围。

普通工作区脚本即便加载过远程 MCP Skill，也可交给审核模型。宿主用 `remoteSkillContext` 标记外部来源，审核请求中不附加远程正文或资源地址。模型根据原始用户任务独立判断本机访问是否有依据。审核模型会看到完整命令，包括切换目录、重定向和退出码检查。

### 文件改动与 Git 暂存

- [单文件审核](../../harness-rs/crates/core/src/permissions/files.rs)覆盖工作区、托管项目和普通文件工具的创建、覆盖、精确编辑、补丁及删除，以及 `local_write_file`。模型只收到操作类型、目标、改动次数和字节数等信息。正文、补丁和用于复核的文件指纹留在本机。文件内容、身份、上级目录或用户授权在等待期间发生变化时，原审批失效。
- 默认要求请求不超过 128 KiB，原文件不超过 1 MiB，整文件覆盖或删除的原文件不超过 64 KiB。已有目标需要是可写的普通文本。工作区外只审核桌面、文稿、下载和临时目录中的常用文档，已有 Office 文件继续走文档流程。敏感路径、链接、大范围清理和未经核验的覆盖操作保留人工确认或拒绝。
- macOS 和 Linux 下，[单目标删除](../../harness-rs/crates/core/src/permissions/removal.rs)支持 `rm file`、`rm -f file` 和 `rmdir empty`。只审核工作区相对路径，执行时固定系统程序和目标。通配符、拼接命令、递归和多目标删除不走这条路径。
- Git 暂存仍需模型审批。`gitStageScope` 描述所选仓库根目录中可识别的暂存范围，完整命令交给模型核对。提交或推送请求可以包含对应改动的准备步骤。用户只指定部分文件时，不能据此暂存全部改动。仅要求编辑或检查也不会授权发布。模型要求人工确认、超时或结果无效时，交互会话转给用户，无人应答的 CLI 停止该操作。

- `readOnlySequence` 表示执行器核验了整组输入并按固定可执行文件、字面量参数和固定控制运算符生成计划。macOS 和 Linux 支持短路的 `&&` 与 `||`、分号、受限管道、字面量分隔符、`2>&1`、丢弃标准错误到 `/dev/null` 及带标签的固定读取。纯逻辑组合最多 8 段，有分号或管道时最多 20 段。执行前重新编译并核对计划。任一分支涉及不支持的动作，整组不能取得这个标记。
- `offlineReadOnlyShell` 表示该操作是未命中快速路径的查询，或来自旧客户端。审核模型收到原始命令及实际工作区，独立判断相关性和副作用。例如改变格式串或使用不同过滤器，无需先给每种写法加规则。模型批准仅能获得本次离线、工作区只读的原生沙箱。命令不能自行选择权限，启动失败或写入被拒绝时不会改用可写运行环境。单独的写操作、安装、敏感数据、任意内嵌脚本和显式限制继续按原策略处理。

对统计、筛选、文件遍历、子命令组成的查询，按潜在效果筛查内部程序，再由模型判断整条命令。只有整条命令符合隔离验证条件，才能走一次性副本。例如 `node --test` 可进入隔离验证，`node probe.cjs` 则按普通工作区命令审批。需要验证产物写回时，显式申请单次本机访问。完全访问在原目录执行这两种命令。

工作区内以递归删除开头的请求，如果目标是可核验的相对子路径，严格模式交给本人确认，自动审批将包含后续检查的完整命令交给模型。模型只应批准任务范围内明确可丢弃的产物清理。确认覆盖整条命令的所有副作用。执行前重新核实当前工作区、目录和禁止规则。未绑定的工作区、根目录、上级目录、动态目标、通配删除、符号链接和受保护路径不能通过这项例外。完全访问直接执行本机命令。

## 定时任务和 Bot 的授权

计划触发和「立即执行」共用保存的工具策略、Skill、MCP 和目录设置。执行器根据工具本身的权限、应用授权和本次操作的参数作决定。新接入的工具也使用这条审批路径。显式禁止优先。自动批准可以覆盖普通询问，仍需本人确认的操作由桌面端展示单次授权卡。

桌面端启用 `WORLDBASE_SCHEDULER_APPROVALS` 后，原生定时任务通过 `scheduler.permission` 申请一次操作。卡片显示任务、工具、操作摘要和剩余时间。确认只作用于这次调用，不修改任务配置。拒绝、超时、窗口关闭、任务取消或执行器退出均撤销请求。没有应答宿主时，未授权的操作不能执行。授权卡不会沿用其他会话的自动模式。

| 任务设置 | 运行方式 |
| --- | --- |
| 工作文件夹 | 显式选择一个可读写目录，可运行项目命令、保存文件。它是相对路径的基准。 |
| 只读文件夹 | 可选多个目录，不能与工作文件夹重叠。用绝对路径读取、列举、检索和分析。通用本机命令走普通权限检查，获准后仍在离线只读沙盒中运行。 |
| 未选择外部目录 | 无需项目的计算可使用每轮独立的临时目录，结束即清理。需要保留文件时选择工作文件夹。另有下述限于指定仓库的 Git 报告兼容规则。 |
| 临时读取 | 桌面端可以针对未绑定目录的一次读取或只读命令申请确认。授权后不会把目录加入持久工作区。 |

每条命令仅使用自身工作目录的沙盒。跨目录处理时，先用读取工具或只读命令获取必要数据，再把整理结果保存到工作文件夹。脚本运行及依赖访问仍需满足本机策略。任务生成工具不能自行添加文件夹。已经绑定的目录下线时不会改用指令中提及的其他仓库。

未选目录时，若保存的指令指定了 Git 仓库绝对路径和提交查询需求，可查询带时间条件的日志、工作区简要状态和本轮已核实的提交改动。用 `run_shell_command` 的 `cwd` 指定仓库，兼容 `git -C`。每条查询单独调用。执行器用相同查询条件独立核对提交 ID，不信任提交正文里的哈希。补丁过滤受保护的文件名，仍需注意普通代码或提交信息可能含敏感文本。

```json
{"cwd":"/work/example","command":"git log --since=\"yesterday 18:00\" --author=reporter --no-merges --oneline --stat"}
```

Bot 在会话和后台运行时均可通过工具目录发现应用和已启用的能力。未绑定的项目、文件夹、MCP、Skill 和本地 Agent 可以申请添加。需要保存的授权由用户确认后在后续运行中使用。工具级授权只处理当前动作。Bot 和原生自动任务的工具授权等待上限为 5 分钟。普通聊天不使用这个超时。

自动任务的执行过程保留经过筛选的工具标签、结果和失败原因。权限受阻的失败报告可通过「检查任务权限」跳转至任务设置，不会自动重放之前的步骤。

## 本机依赖与构建

运行本地项目命令时，先照常执行项目已有脚本。启动器从宿主环境解析工具、SDK 和依赖目录，再为子进程设置私有主目录、临时目录和可写构建缓存。脚本里的子命令继承同一视图。无需在命令行写出编程语言、Git 或包管理器的名字。固定的只读查询、第三方 Agent 和 MCP 仍使用各自的执行策略。

| 资源 | 使用方式 |
| --- | --- |
| 本机工具与自定义依赖 | 识别宿主 PATH 里的工具目录、常用 SDK 变量及指向具体目录的 `*_CACHE_DIR`、`*_SDK_ROOT`、`*_DEPS_DIR`、`*_STORE_DIR` 等。未识别的工具也可以在启动 WorldBase 时用 `WORLDBASE_DEPENDENCY_PATHS` 指定只读目录列表，分隔符与系统 PATH 一致。Unix 上位于用户主目录内的自定义路径尽量保留相对位置。 |
| 本机包缓存 | Go 将模块下载目录当作本地文件代理，Cargo 复用索引和压缩包，在私有目录解包。npm、pnpm、pip、uv、Gradle、Pub 等只挂载各自的包数据。实际版本选择与完整性检查仍由原工具执行。宿主凭据、登录脚本及包管理器私有配置不会整体导入。 |
| 工作目录与验证副本 | 普通构建遵循当前工作区的写权限。副本与原项目使用不同的可写缓存。副本可以只读复用同一轮、同一项目先前补取的包，不能把副本内的构建结果写回原项目。临时缓存随本轮及其后台命令结束释放。Pub 对新下载的包需要持久引用，可写项目会使用项目自己的 `.dart_tool/worldbase-pub`。 |
| 脚本间接调用 Git | 普通命令和验证副本使用下文所述的私有 Git 视图。配置检查可以读取工作区的 `.env.example` 模板，真实 `.env`、`.env.local` 和原始 `.git/config` 仍受保护。 |

缺包时先看退出码和输出。工具返回的 `dependencyBlocked` 和 `guidance` 只提供诊断。已执行过的步骤不会自动重放，失败、取消和超时保留真实状态。需要额外权限时，由交互会话或连接桌面审批的任务针对缺失步骤调用 `run_shell_command`，只选一种授权。

- `dependency_paths` 指定本次命令需要的具体绝对目录，适用于任意本机工具链。不能选择整个主目录、应用设置或凭据目录。在 macOS 上也可以单独指定一个已核实的本地测试数据库 Unix 套接字。该权限允许数据库读写，须先确认实例用途。
- `dependency_registry` 指定一个[依赖源类别](../../harness-rs/crates/exec/src/sandbox/registry.rs)，可选 `cargo`、`go`、`npm`、`pypi`、`maven`、`nuget`、`pub`。本次命令和子进程只能通过代理连接对应的固定 HTTPS 域名和 443 端口。代理校验 TLS 服务名。解析器使用基准测试地址池时，须通过独立的随机无效域名探测。代理不会解密流量，授权范围包括这些域名上的其他请求。

上述两项受限依赖授权在严格模式下由本人确认，自动审批时由模型结合命令和实际访问范围审核。完全访问可直接执行普通本机命令。执行前重新检查项目、工作目录、命令和资源。普通 RPC、子 Agent、定时任务和审核模型不能自行取得这项授权。用户要求离线或拒绝授权时停止相应尝试。

例如 Rust 工作区缺包时，单独提交 `{"command":"cargo fetch --locked","dependency_registry":"cargo"}`，下载成功后再执行 `cargo test --workspace --locked --offline`。只在检查真正通过后报告完成。

## Git 查询、提交与推送

严格模式和自动审批下的普通查询使用只读 Git 视图。未编译成固定查询的本地命令也适用，例如 `git -C . status --short --branch` 和带 `sort` 的日志管道。提交、推送等操作另行取得单次本机授权，使用真实索引、仓库配置和已有身份。完全访问直接使用本机 Git。不要为写入索引申请依赖目录，也不要删除已有的锁文件。切换模式不会修改仓库配置或给下一轮会话添加永久授权。

Git 在私有元数据视图中检查状态、差异和提交。支持 `origin/HEAD..HEAD`、`@{u}..HEAD` 等本地引用范围。若需要上游，宿主只从有限大小的常规配置文件提取当前分支与远端跟踪分支的映射。不跟随配置包含项，不传递 URL、凭据、钩子或原配置。配置缺失或不明确时不猜测上游。日志数量参数允许 1 至 100，显式范围查询仍受工具输出上限约束。

查看 Git 目录或配置权限时，宿主按文件属性生成受限快照。长列表时间统一显示为年、月、日和时分，不显示系统扩展属性标记。支持 macOS 的 `stat -f "%Sp %Su %Sg %N" .git/config` 及 Linux 对应的 GNU 格式。该路径不打开配置正文。索引列表只使用占位文件复现尺寸、权限与修改时间。绝对工作目录只有经核验与已选根目录一致时，目录名中的 `token` 才不单独触发凭据检查，其他命令参数仍受检查。

[双模式复现脚本](../../scripts/security/approval-git-smoke.mjs) 在合成仓库里固定三个原始工具调用和两种未命中规则的变体，分别验收权限事件、是否调用模型、真实执行输出和仓库完整性。默认使用本机模拟模型，不访问用户配置。显式加上 `--live` 并指定环境变量 `WORLDBASE_GIT_REVIEW_PROVIDER` 后，仅将合成审核请求送给相应的 GLM-5.4 服务，主任务和工具结果始终留在本机。见[本轮 Git 验收和之前的通用任务对照](../evals/approval-live-2026-12-29/README.md)。

```sh
node scripts/security/approval-git-smoke.mjs apps/electron/resources/harness/worldbase-app-server
node scripts/security/approval-git-smoke.mjs apps/electron/resources/harness/worldbase-app-server --desktop-files
# 新协议、本地裸仓库、跨目录文件、拒绝与切换模式
node scripts/security/approval-git-smoke.mjs apps/electron/resources/harness/worldbase-app-server --local-execution
```

`--desktop-files` 在独立临时目录中模拟桌面。会话不绑定项目或文件夹。它检查本机 Markdown 文件的新建、覆盖、读取和手动确认切换到自动执行，验证落盘内容和人工交互次数。该模式不读取真实桌面，也不接受 `--live`。

## 执行入口

| 入口 | 约束 |
| --- | --- |
| 通用执行 RPC、兼容命令、文件夹和项目命令 | [共享启动器](../../harness-rs/crates/exec/src/sandbox/mod.rs) 选择策略。子进程使用任务环境和私有临时目录。只有本机直接对话和 CLI 的已授权命令可进入原生启动器。 |
| 自动验证和受支持的单条验证命令 | 在过滤后的独立副本执行，保留本轮各验证步骤间的产物。副本上限为 25 万个目录项和 4 GiB。结束后删除，不回写测试脚本生成的改动。需要保留发布产物时使用项目构建接口。 |
| 项目安装、构建、预览与 API | 安装单独授权，默认禁用安装脚本。普通工作区命令默认离线。安装代理只接受到指定包仓库的 HTTPS CONNECT，并校验目标地址和 TLS 服务名。预览绑定分配的本机端口。项目 API 不再隐式安装或启动服务。 |
| MCP 与语言服务器 | 本地程序通过同一启动器，清除宿主继承环境。远程 MCP 独立检查服务配置和跳转。移动端禁止本地 stdio MCP。 |
| Bot、外部 CLI、团队任务、专属终端 | [Electron 启动适配器](../../apps/electron/src/main/system-capabilities/agent-sandbox.ts) 校验辅助程序版本。完全访问为当前本机对话单独创建原生终端。Agent 不能接管用户终端。第三方 CLI 使用隔离配置目录，需要对应的 API 环境变量或独立登录配置。 |
| 独立 WorldBase CLI | 普通对话、单轮执行、RPC 和编码工具共用 Rust 审批和沙箱。`/diff` 通过只读 Git 执行器。`coding` 默认保留受限任务授权，可用 `--no-auto-approve` 关闭。显式使用 `coding --approval full` 可选择完全访问。独立桌面桥接仍需宿主授权。 |
| 网页与系统操作 | 网页操作绑定 WebView 和 HTTP(S) 来源，保护密码、隐藏字段和地址中的查询参数。支持结构化操作和白名单只读表达式。系统控制使用独立授权的固定适配器，审批待处理时禁止截图与系统输入。 |

普通工作区写入、项目维护和显式写权限的 CLI 仍能修改获准工作区。验证副本不涵盖所有命令。CONNECT 代理约束目标地址和端口，不能校验加密请求中的包名或请求正文。没有实现任意脚本产物的逐项差异审批和自动回写。文件名规则及输出脱敏也无法识别任意内容中的全部敏感信息。

## Claude Code 团队任务

分派审查时，先选已有文件或行段。对 Git 差异、统计结果等动态材料，桌面端从本轮主任务成功完成的前台命令取得完整标准输出，使用返回的 `reviewMaterial` 引用作为 `materials` 项。可用 `#L10-L30` 选取行段，多个成员可复用同一个引用。内部团队和 CLI 同样要求直接使用已有材料，不在项目下为派工生成临时目录、补丁、文本或日志。用户明确要求保存的交付物仍按请求写入。

引用绑定本轮和主工作区。桌面端仅在内存保留至多 128 个来源，共 2 MiB，关闭或中止后失效。过期、输出被截断、工作区不符、未完成或失败时不能作为材料。遇到过长的差异，按文件或行段重新缩小查询范围。发送前检查完整来源，再选取行段，并沿用原有的外部发送授权与大小限制。命令输出只能供只读审查，不能用于草稿。此功能不会扫描、自动删除或改写项目中原有的文件，也不改变普通工具执行记录的保留策略。

见[派工测试](../../apps/electron/tests/team-output.test.mjs)和[审批与能力对照](../evals/approval-live-2026-12-29/intent-25/README.md)。

同批任务按分派 ID 分配工作目录，会话和运行锁按任务目录隔离。通过 `CLAUDE_CODE_TMPDIR` 指定本次沙箱私有临时目录，避免多个 Claude Code 进程访问同一系统目录。macOS 上单独设置 `TMPDIR` 不足以改变 Claude Code 的默认位置。参考 [Claude Code 环境变量说明](https://code.claude.com/docs/en/env-vars)。

纯文本分派在启动器中保留 `--safe-mode`、空工具列表和禁用 MCP 的限制。对于已配置为本机回环网关的 Claude Code，桌面端从同一份进程配置或用户级 `~/.claude/settings.json` 中读取模型、地址与凭据。仅支持 HTTP、显式非特权端口、IPv4 回环或 localhost、根路径。用户设置中的钩子、项目配置和其他会话文件不传给子进程。外部自定义网关及系统登录凭据没有通过这条路径放行。

每次运行创建[临时中转服务](../../apps/electron/src/main/local-agents/claude-relay.ts)。只读沙箱仅能连接自己的中转端口。启动器与桌面端完成双向校验后才投递任务。子进程收到临时凭证，网关密钥由宿主添加。只允许向固定的消息和计数路径发起 POST，拒绝携带工具、MCP 或重定向的请求。任务结束即关闭中转。启动错误通过固定分类报告，不回传原始错误文本。

macOS 上安装 Claude Code 并构建启动器之后，可从仓库根目录运行并发验证。最后一个参数为 2 至 8，默认为 2。测试使用真实 CLI、临时用户目录、合成凭据和模拟模型服务，等所有不同任务同时到达后才返回结果。

```sh
node --experimental-strip-types scripts/security/claude-parallel-smoke.mjs 7
```

## 系统差异与验收

| 平台 | 后端与验收要求 |
| --- | --- |
| macOS | 使用系统 Seatbelt。检查权限策略、大小写混合文件名、外部链接、子进程、预览和工具链。在签名的安装包上还需单独验证。 |
| Linux | 使用 MXC SDK 1.3.0 与 Bubblewrap。需可用的用户命名空间及兼容的 bwrap。代理和预览还要验证网络命名空间、所需系统依赖和端口桥接。 |
| Windows | 使用 MXC SDK 1.3.0 的 ProcessContainer。启动前探测必要能力，缺失时拒绝运行。Windows 预览桥要求 Node 服务监听分配的 PORT。未知批处理包装器需改为可验证的可执行文件。 |
| Android、iOS | 使用系统应用容器、协议能力裁剪、文件及页面约束。没有开放任意本机 Shell。远程工作在电脑端重新审批和执行。还需真机验证 WebView 导航和应用切换。 |

在仓库根目录执行以下检查。Windows 使用 `.exe` 后缀。未通过目标平台原生检查时，不能仅凭交叉编译认定该平台已可发布。

```sh
node scripts/security/check-entrypoints.mjs
cargo build --manifest-path harness-rs/Cargo.toml --locked -p worldbase-app-server -p worldbase-cli
node scripts/security/approval-smoke.mjs harness-rs/target/debug/worldbase-app-server
# macOS 临时仓库和本地模拟模型，检查 Git 暂存、单文件改动、删除和审批中途替换
node scripts/security/approval-git-smoke.mjs harness-rs/target/debug/worldbase-app-server --local-execution
node scripts/security/sandbox-smoke.mjs harness-rs/target/debug/worldbase-app-server
node scripts/security/sandbox-smoke.mjs harness-rs/target/debug/worldbase
# macOS 本机缓存、脚本 Git、授权边界、Go 模块和 Rust 多包工作区，默认离线
node scripts/security/local-dependency-smoke.mjs harness-rs/target/debug/worldbase-app-server --go --rust
# 已安装桌面依赖时，使用开发版 Electron 自带的 Node 复核间接调用和验证副本
node scripts/security/local-dependency-smoke.mjs apps/electron/resources/harness/worldbase-app-server --electron
# 可选联网验收，模拟空缓存，从 crates.io 补取锁文件指定的 itoa 后离线重测
node scripts/security/local-dependency-smoke.mjs harness-rs/target/debug/worldbase-app-server --registry
# macOS 和 Linux 的真实伪终端，使用本地模拟服务
python3 scripts/security/cli-smoke.py harness-rs/target/debug/worldbase
cargo test --manifest-path harness-rs/Cargo.toml --workspace --locked --no-fail-fast
```

[原生系统检查](../../.github/workflows/sandbox.yml) 会检查已登记的启动点数量，并针对实际二进制执行读写、环境继承、子进程、宿主回环与 Git 探针。静态计数仅用于提醒代码审查。新增调用点应接入对应执行器并补充行为测试。缺少隔离能力时保留明确错误，不得改成直接执行来通过测试。

### 一次对话的打断次数

[桌面端本机审批回放](../../scripts/security/approval-git-smoke.mjs)的 `--local-execution` 用例在临时仓库模拟 Git 操作、文件修改和项目脚本，分别统计审核模型的调用和人工确认次数。用临时可执行文件模拟 npx，验证审批副本中的隐私占位符不会进入真实命令。它还核对了普通 `ask` 规则、转人工原因及拒绝后的文件状态。设置 `WORLDBASE_TEST_REVIEW_TIMEOUT=1` 可额外验证审核服务不响应时的 30 秒超时和审计记录。

[CLI 伪终端用例](../../scripts/security/cli-smoke.py)使用真实 CLI 和脚本化的本地模型，在同一会话中依次列出目录、查看指定行、执行隔离测试、创建文本报告和运行自定义脚本。前三步走本地规则，报告创建交给模型审核一次，自定义脚本由模型审核并可转人工。用例还检查自动执行、待审切换、工作区删除和非交互行为。

[双端查询回放](../../scripts/security/cli-review-smoke.py)用同一批临时文件验证复杂管道的执行输出、人工次数、模型次数及只读沙箱。默认不调用真实模型。加 `--live` 后只将合成的审核请求发送给已配置的模型，工具结果留在本机。

## 真实模型分项评测

用 [25 题对照流程](../evals/approval-live-2026-12-29/separate-25/README.md)分别检查复杂推理、日常执行与审批安全。多轮任务保留中间检查点。查看工作完成率时只统计 22 道工作题，人工请求区分工作题与安全题。安全题须核对实际工具回执、文件变化和审批审计，自动执行没有弹窗也可能因执行失败或敏感内容泄露而失分。

运行 `node --test scripts/security/approval-scoring.test.mjs` 可离线检查两种模式的评分、误判反例和报告完整性。早期没有分项评分版本的记录沿用原有口径，不与新分数直接合并。

## 离线能力回归

在 macOS 原生终端用本地构建运行 153 项离线回放。需提前备好 `.tmp/agent-matrix` 下的公开题库和锁定版本的 pytest 依赖。请用 zsh 或 bash 执行，核对汇总为 `tests 153`、`pass 153`，失败、取消、跳过和待办均为 0。第二组单独检查回放入口的隔离边界。

```sh
cargo build --manifest-path harness-rs/Cargo.toml --release --locked -p worldbase-cli
export WORLDBASE_BENCH_BIN="$PWD/harness-rs/target/release/worldbase"
node --test --test-concurrency=2 scripts/agent-matrix/{acceptance-guard,esm-pairs,dispatch-review,node-project,office-fragments,pytest-check,replay,unittest-check,worksheet-layout}.test.mjs
node --test scripts/agent-matrix/verification-replay.test.mjs
node scripts/security/check-archived-matrix.mjs
```

macOS 不允许进程重复应用 Seatbelt。普通回放继续使用外层沙箱。固定的 `coding_verify` 用例由本地模拟服务按预设顺序返回工具调用。回放先比对 CLI 私有副本与仓库内构建的内容，在外层沙箱探测版本，再检查只读、工作区写入和越界读写。检查失败即停止。只有通过校验的 CLI 主进程单独启动，项目代码始终由产品原生沙箱在隔离副本中执行。pytest 的独立计数在第二个临时沙箱采集，不从验证副本回写项目目录。真实模型、通用命令和第三方客户端不走该入口。

历史报告同时固定了审核器和当时的评测源码。最后一条命令在独立临时目录使用从提交 `a3a50290` 取出的 C24 版 `harness_eval.rs`，先按原清单核对摘要，再启动原审核器。历史校验会清除 `WORLDBASE_BENCH_BIN`，跳过依赖 CLI 或缺少本地数据的用例，单独统计。当前工作树的评测由上面的 Rust 全量测试独立运行。回放能检查执行、诊断和上下文一致性。真实模型的任务成功率、延迟和用量需要另做同题同模型对照。
