# 在终端使用 WorldBase

## 安装与首次运行

### 从桌面应用安装

打开 **设置 → 通用设置**，在「应用管理」组展开 **命令行**，勾选 **安装 WorldBase CLI**。在设置里搜索「CLI」也能直接展开这一行。安装完成后打开新终端，输入 `worldbase --version` 检查安装，然后进入项目目录运行 `worldbase`。

[通用设置概览](../assets/cli/general.png) · [深色模式](../assets/cli/general-dark.png) · [窄窗口](../assets/cli/general-compact.png) · [展开外观](../assets/cli/appearance.png)

- 桌面应用自带当前平台的可执行文件。勾选后安装到用户目录 `~/.worldbase/bin`，Windows 使用 `%USERPROFILE%\.worldbase\bin`。应用更新后，下次启动会更新由它安装的 CLI。
- 桌面应用会尝试加入用户的 PATH。若终端启动文件有自定义位置或不可写，请按照设置页的提示添加安装目录。已有独立安装时会显示其位置，保留已有命令。
- 取消勾选只移除桌面端管理的 CLI 和它添加的 PATH 配置，保留会话、账号和模型。CLI 运行期间可以关闭桌面应用，使用桌面宿主功能时需保持应用开启。

![桌面端的命令行安装设置](../assets/cli/settings.png)

### 独立安装

可以从构建产物选择匹配系统的 `worldbase-cli-*`，解压后将 `worldbase` 或 `worldbase.exe` 放入个人 PATH 目录。macOS 和 Linux 的压缩包内有一层 `.tar.gz`，用 `tar -xzf 文件名.tar.gz` 解压以保留可执行权限。普通对话、文件操作和脚本调用都能在没有 Electron 的环境中运行。

若从源码安装，请先准备 Rust 工具链和本机编译工具，在仓库根目录执行以下命令。

```sh
cargo install --locked --path harness-rs/crates/cli
worldbase --version
worldbase status
worldbase models
```

确认 Cargo 的二进制目录（通常为 `~/.cargo/bin`）在 `PATH` 中。进入项目目录后执行 `worldbase` 启动全屏终端（TUI）。**无需登录 WorldBase，也无需启动桌面端。**

- 已配置桌面模型时，可以直接发送任务。
- 首次接入模型时，按 Ctrl+G 或输入 `/provider add`。向导依次询问供应商 ID、接口协议、API 地址和模型名，再让你选择隐藏输入密钥或本机免密。输入 `/back` 返回上一步，Esc 取消。
- 已有独立的供应商配置时，执行 `worldbase tui --config "$HOME/.config/worldbase/providers.json"`。也可以在没有密钥和模型服务时，用 `worldbase tui --provider mock` 离线试用界面。

### 从外部文件配置模型

可以复制[多供应商配置示例](../examples/providers.example.json)，也可以执行下面的命令生成一份精简模板。示例中列出了本地服务、兼容网关、OpenAI Responses 和 Anthropic Messages 四种接入方式。

```sh
worldbase models init "$HOME/.config/worldbase/providers.json"
export WORLDBASE_CONFIG="$HOME/.config/worldbase/providers.json"
worldbase models
worldbase
```

`models init` 只创建新文件，保留已有文件。模板默认选用本机服务，使用前请按实际服务修改地址、模型名称和 `activeProviderId`。CLI 按 `--config`、`WORLDBASE_CONFIG`、数据目录内的 `providers.json` 依次确定路径。不会自动读取当前代码仓库中的同名文件。只指定可信文件，配置能决定请求和密钥的发送地址。

例如，以下配置默认用兼容 OpenAI Chat 的网关。将示例地址与模型名换成你的服务信息，并通过密钥管理器或当前终端环境提供 `MY_API_KEY`。

```json
{
  "activeProviderId": "gw",
  "providers": [
    {
      "id": "gw",
      "protocol": "openai-chat",
      "baseUrl": "https://gateway.example/v1",
      "model": "my-model",
      "apiKeyEnv": "MY_API_KEY"
    },
    {
      "id": "local",
      "protocol": "openai-chat",
      "baseUrl": "http://127.0.0.1:11434/v1",
      "model": "qwen3",
      "noAuth": true
    }
  ]
}
```

也可以只写单个供应商对象。每个供应商可选 `models` 字符串数组，供 `/model` 切换。认证方式三选一。

| 字段 | 行为 |
| --- | --- |
| `apiKeyEnv` | 从指定环境变量读取密钥。变量缺失时该供应商无法发送请求 |
| `apiKey` | 在外部文件保存明文密钥。在 Unix 上请将文件权限设为 `0600` |
| `noAuth: true` | 仅适用于本机回环地址的 `openai-chat`，不发送认证头。需自行启动本地推理服务并准备好模型 |

使用外部文件时，CLI 从文件加载供应商，跳过桌面模型配置。文件错误或所选供应商缺少密钥会报错，不会自动把消息转给另一个供应商。可通过 `--provider` 明确指定本次供应商，或用 `worldbase models use local` 保存默认选择。每个外部文件的选择独立保存，原文件保持不变。`worldbase models use auto` 恢复文件里的选择，未指定 `activeProviderId` 时取首项。

```sh
worldbase --provider local "概括当前目录"
worldbase models add dev --base-url http://127.0.0.1:11434/v1 --model qwen3 --no-auth
```

### 选择工作目录和数据目录

- `-C DIR` 或 `--cd DIR` 选择工作目录，默认是当前目录。文件工具、项目技能（`.worldbase/skills`）和会话恢复按此目录工作。对话也接受 `-w` 或 `--workspace`。
- `--home DIR` 选择数据目录，优先于环境变量 `WORLDBASE_HOME`。独立安装和随桌面安装的 CLI 默认都使用 WorldBase 的桌面数据目录。只有旧版 `~/.the-world` 已有数据且桌面目录尚无数据时，才沿用旧目录。两处的凭证不会自动合并。运行 `worldbase status` 可核对实际位置。
- macOS 的桌面目录是 `~/Library/Application Support/WorldBase`，Windows 是 `%APPDATA%\WorldBase`，Linux 是 `$XDG_CONFIG_HOME/WorldBase`，后者通常为 `~/.config/WorldBase`。

数据目录包含账号凭证、会话、模型密钥、MCP 配置、插件和受管项目。仅使用自己控制的私有目录，避免把下载的仓库作为 `--home`。需要隔离环境时，可在专用终端中先执行 `export WORLDBASE_HOME="$HOME/.worldbase-dev"`，后续命令会使用同一份数据。

## 可选的 Connect 账号登录

账号用于 WorldBase Connect 的设备、在线群等服务。模型服务单独认证，已有 API 密钥可以跳过账号登录。交互中也能用 `/login`、`/whoami` 和 `/connect`。

```sh
worldbase whoami
worldbase login
worldbase connect devices
worldbase connect groups
```

**本机有浏览器时**，`worldbase login` 会尝试打开系统浏览器。若未弹出窗口，可以手动打开终端里的一次性链接。

**SSH 或无桌面服务器登录时**，终端会自动给出链接。跨设备登录时也可在任意环境使用 `worldbase login --headless --name linux-build` 强制只显示链接，旧参数 `--no-open` 仍然有效。在[全屏界面](../assets/cli/login.png)可输入 `/login --headless`。

1. 保持终端打开，在自己的手机或另一台电脑上打开一次性链接。两端都需要能访问 WorldBase Connect，可以使用不同的网络。
2. 核对页面上的设备名和终端安全码，确认是自己发起的请求，再登录并授权。请勿转发链接或将其写入 CI 日志。
3. 原终端会自动完成登录。无需回填验证码、配置端口转发或让浏览器访问服务器的 localhost。用 `worldbase whoami` 查看当前账号。

按 Ctrl+C 暂停等待，或发起时加 `--no-wait`，之后再次执行 `worldbase login` 继续。链接丢失或过期时，先执行 `worldbase login --cancel` 撤销待确认申请，再重新登录。也可以在已登录的设备上执行 `worldbase connect pair-code`，在新设备通过管道或私有文件向 `worldbase login --pair-stdin` 提供配对码，按提示确认。

**同一数据目录共用设备证书。** 同一时间只能有一个进程持有 Connect 连接。桌面端已占用时，普通对话、`whoami` 和 `login status` 仍可用。需要在线操作时，先正常退出占用的客户端，或另用独立数据目录登录为新设备。请勿删除锁文件或复制设备证书。

`worldbase logout` 确认后会解绑设备，删除本机账号凭证及该账号的本地群记录，共用目录的桌面端也会受影响。`--local-only` 只清理本机，仍需在其他设备解绑。更多操作见 `worldbase connect --help` 和 [WorldBase Connect](worldbase-connect.md)。

## 选择模型

`worldbase models` 列出可用于对话的供应商、模型和来源。CLI 读取桌面端启用的模型配置，也支持终端专用配置和环境变量。`worldbase connect models` 查询的是账号服务的模型目录。

```sh
worldbase models add work --protocol openai-chat --model gpt-4o
worldbase models use work gpt-4o
worldbase --provider work -m gpt-4o "概括当前目录"
worldbase models use auto
```

将示例模型换成服务支持的名称。协议可选 `openai-chat`、`openai-responses` 和 `anthropic`，兼容网关用 `--base-url`。添加时在隐藏提示中输入密钥，脚本可用 `--key-stdin` 从私有管道读取。命令会保存并选用该供应商，配置保存在数据目录下的 `cli-models.json`，**包含明文密钥**，Unix 权限为 `0600`。`worldbase models remove work` 仅删除终端添加的配置。

也可以由密钥管理器注入 `OPENAI_API_KEY` 或 `ANTHROPIC_API_KEY`，分别对应 `env-openai` 和 `env-anthropic`。可选变量包括 `OPENAI_BASE_URL`、`ANTHROPIC_BASE_URL` 和 `WORLDBASE_MODEL`。用 `--provider env-openai -m gpt-4o` 显式选用本次模型。

在交互界面输入 `/model` 打开选择器，或输入 `/model work gpt-4o` 临时切换。`/model auto` 清除本次覆盖，`/model add work --model gpt-4o` 可直接添加并保存供应商。本次选择优先于 Agent 绑定和终端默认值。

## 日常工作

```sh
worldbase
worldbase -C ./repo --plan "梳理登录流程，列出修改计划"
worldbase -C ./repo --require-verification "修复失败的测试并验证"
worldbase -i ./screen.png "解释截图里的错误"
worldbase exec "总结最近的代码改动"
```

交互终端中，`worldbase`、`worldbase chat` 和 `worldbase tui` 都打开全屏界面。使用 `worldbase tui "初始任务"` 可在首轮完成后继续交互。使用 `worldbase --no-tui` 可在行式界面保留终端原生滚动历史。

`worldbase "消息"` 只执行一轮。`exec` 要求提供消息或管道输入。旧脚本仍可使用 `worldbase run --task "任务描述"`。

### 用斜杠命令选择下一步

输入 `/` 打开命令列表，继续输入中文或英文筛选，例如 `/模型` 或 `/pro`。用 ↑↓ 移动时，列表下方会说明选中命令的用途和下一步操作。按 Tab 补全，Enter 确认，Esc 返回。

![斜杠命令、简写和当前选择的操作提示](../assets/cli/slash.png)

- **第一次配置模型**，输入 `/provider`，按空格查看 `add`、`use`、`list`、`init` 的用途。输入 `/provider add` 回车即可逐步配置。
- **先看看项目**，输入 `/p` 进入只读计划模式，再输入 `/next`，选择「梳理实现方案」。这会填入一份可以编辑的草稿，再按 Enter 才发送。
- **继续工作**，用 `/resume last` 恢复当前目录最近的会话。输入 `/next` 可选择查看改动或起草验证请求。有图片时还会建议分析附件。
- **不确定参数**，直接输入 `/image`、`/skill` 或 `/rename` 并回车，按提示填写或选择。`/connect` 可选择账号只读查询。

常用简写包括 `/m` 切换模型、`/p` 切换计划模式、`/r` 恢复会话、`/n` 新建会话、`/d` 查看改动、`/s` 查看状态、`/i` 附图、`/go` 查看下一步、`/h` 帮助和 `/q` 退出。

[启动页](../assets/cli/home.png) · [中文筛选](../assets/cli/filter.png) · [供应商子命令](../assets/cli/provider.png) · [配置向导](../assets/cli/provider-add.png) · [计划模式下的下一步](../assets/cli/plan.png)

### 常用操作和快捷键

| 目的 | 操作 |
| --- | --- |
| 命令面板 | Ctrl+P 打开并输入关键词筛选，F1 查看帮助。使用快捷键时会保留未发送的草稿 |
| 模型与供应商 | Ctrl+G 配置供应商，Ctrl+O 临时选择模型。`/provider use` 保存默认选择，`/provider init` 创建配置模板，`/provider list` 查看来源 |
| 会话 | Ctrl+N 新建，Ctrl+T 选择要继续的会话 |
| 回看对话 | 鼠标滚轮、PgUp / PgDn 或 Ctrl+B / Ctrl+F 上下翻阅。Ctrl+L 回到底部 |
| 输入和补全 | 输入 `/` 查看命令，Tab 补全命令或 `@路径`，↑↓ 选择或浏览历史，Ctrl+R 搜索本次输入历史 |
| 换行和发送 | Ctrl+J 换行，Enter 发送。正文以斜杠开头时用 `//` |
| 运行中调整 | Tab 补充指令，Esc 或 Ctrl+C 停止本轮 |
| 检查进度 | `/status` 查看配置，`/diff` 查看 Git 改动，`/usage` 查看用量 |
| 添加上下文 | `/image 路径` 给下一轮附图，`/image clear` 清空。每轮至多 8 张 PNG、JPEG、WebP 或 GIF，每张不超过 10 MiB |
| 切换角色 | `/agent` 选择 Agent 并新建会话，`/skill 名称` 启用技能，`/skill off` 关闭 |
| 退出 | `/exit` 或在空输入时按 Ctrl+D |

启动时也可以用 `--agent ID`、`--project ID`、可重复的 `--skill 名称`、`--image 路径` 和 `--add-dir 目录`。`--subagents` 支持 `auto`、`parallel`、`team`、`off`，推理强度用 `--effort` 指定，具体支持取决于模型。

### 计划、权限和记忆

- `--plan` 或 `/plan on` 只向模型开放工作区读取与搜索、提问和提交计划工具，停用子代理和长期记忆。确认方案后用 `/plan off`，再发送执行指令。
- 默认 `--approval strict` 按工具策略允许、询问或拒绝。询问时核对参数，输入 `y`、`yes` 或 `是` 批准本次操作，直接回车拒绝。`--approval review` 允许模型先审核部分操作，仍可能要求确认。交互中用 `/permissions` 切换。
- `--allowed-tools` 接受逗号分隔的工具名，配合计划模式时取交集。`--require-verification` 要求修改后执行编码验证，如限制工具，请保留 `coding_verify`。工具权限不能替代操作系统隔离，请在可信工作区运行。
- `--memory` 启用长期记忆召回和写入。`/memory 关键词` 可查询已有记忆。关闭长期记忆时，普通会话仍会保存在本机。

### 继续会话或创建分支

```sh
worldbase sessions 登录 --limit 10
worldbase resume
worldbase resume --last
worldbase resume abcd -p "继续验证上一步的修改"
```

`resume` 可交互选择，也可指定完整 ID 或至少 4 位的唯一前缀。`--last` 只匹配当前工作目录最近的 CLI 会话。从其他目录继续，或选择共享存储中的桌面会话时，会创建分支，保留原会话。

在同一台电脑上，CLI 完成对话、改名或创建分支后，桌面侧栏会自动接收会话的可见文字。桌面未运行时会在下次打开列表时接收。反过来，用 `worldbase sessions` 可以查找桌面会话，再用 `worldbase resume 会话ID` 在当前目录继续。两边各自回复时会保留分支。历史同步不授予工作区权限，也不会把工具调用、隐藏推理、附件内容或供应商密钥复制到另一端的对话中。远程登录只授权设备，本机会话不会因此同步到另一台机器。

交互中可用 `/sessions 关键词`、`/resume last`、`/new 标题`、`/history`、`/rename 新标题` 和 `/fork`。分支复制对话上下文，文件仍在当前工作目录。

## 脚本和事件流

```sh
(
  printf '%s\n' '请审查以下改动'
  git diff
) | worldbase exec -
worldbase exec --json "检查项目结构" > events.jsonl
worldbase resume --last -p "给出测试建议" --json
```

管道内容作为一条完整消息。省略位置参数或使用 `-` 才会读取标准输入。要同时发送指令和文件内容，请像上例一样在管道里合并。非交互模式下，普通输出将最终答复写到标准输出，错误写到标准错误。重定向、管道或对话的 `--json` 会关闭终端交互，需要询问的操作会被拒绝，`review` 和 `--computer-use` 需要交互式终端。

对话的 `--json` 每行输出一个事件，含 `kind`、`conversationId`、`streamId` 和 `seq`。过滤内部事件后序号可能不连续。

| 事件 | 用法 |
| --- | --- |
| `start`、`delta`、`reset`、`assistant_message` | 用 `delta.text` 展示增量，重置时清空当前缓冲区。用 `assistant_message.content` 获取完整消息，避免重复拼接 |
| `tool_call`、`tool_result`、`subagent_update` | 按 `callId` 关联工具，按 `taskId` 跟踪子任务。工具事件不含原始参数和结果 |
| `usage`、`notice` | 查看累计用量、费用和提示 |
| `done`、`error` | 读取 `stopReason` 或 `message`，同时检查进程退出码。启动失败可能只写标准错误 |

成功退出码为 0，中断为 130，失败或未完成为非零。模型答复可能包含工作区敏感信息，请限制日志访问。`worldbase coding` 是独立的无人值守编码入口，默认自动批准，可用 `--no-auto-approve` 关闭，`--json` 输出单份报告。仅在隔离环境中使用该模式。

## 需要桌面或系统授权的功能

`--computer-use` 启用本机屏幕观察和输入工具，需要交互终端、图形会话和系统权限。macOS 见[电脑操作权限说明](macos-computer-use-permissions.md)。

`--desktop` 连接同机的 Electron 宿主。先完全退出桌面应用，再用 `--cli-host` 启动支持该功能的版本。例如在 macOS 上执行以下命令，等待桌面端就绪后再运行最后一行。

```sh
open -a WorldBase --args --cli-host
worldbase tools --desktop
worldbase --desktop
```

从本仓库运行新版桌面端时，在仓库根目录执行 `pnpm --dir apps/electron run electron:dev --cli-host`。等桌面窗口就绪后，在另一个终端进入要操作的项目，执行 `worldbase --desktop`。

两个进程需使用相同数据目录。连接后保留 CLI 原生工具和工作区的 `AGENTS.md` 指令，并额外开放桌面宿主工具。页面、标签页、活动终端、应用打开、媒体生成和文档草稿等请求通过本机套接字或命名管道传递，由桌面端逐次确认。`worldbase tools --desktop` 只预览工具清单，不测试连接。远程 SSH 会话无法直接操作另一台机器的桌面。

## 常见问题

| 现象 | 检查项 |
| --- | --- |
| 已登录却无法对话 | 运行 `worldbase models`，核对供应商是否启用、有密钥且支持所选模型 |
| 看不到桌面配置、项目或会话 | 核对 `worldbase status` 显示的数据目录，检查 `--home` 和 `WORLDBASE_HOME` |
| 设备正在使用 | 正常退出持有同一证书的 Connect 客户端，再重试在线命令 |
| 无法显示选择器或授权提示 | 检查标准输入、输出和错误是否均连接终端，去掉 `--json`，SSH 时分配 TTY |
| 找不到桌面宿主 | 确认桌面端带 `--cli-host` 重新启动，且两个进程使用同一用户和数据目录 |
| MCP 工具不可用 | 用 `worldbase mcp` 核对配置，确认服务可信后执行 `worldbase mcp --refresh` 检查连接 |

## 能力索引

常用资源支持在交互界面用同名斜杠命令查看，例如 `/skills`、`/tasks` 和 `/docs`。更多参数见各子命令的 `--help`。

| 命令 | 用途 |
| --- | --- |
| `worldbase capabilities [关键词]`、`worldbase tools [关键词]` | 查询 RPC、常驻服务和桌面宿主能力，查看工具权限和用途 |
| `worldbase skills`、`worldbase mcp`、`worldbase plugins` | 查看全局和项目技能、MCP 配置及本地插件。查看 MCP 列表不会启动服务 |
| `worldbase agents`、`worldbase rooms`、`worldbase memory [关键词]` | 查看 Agent、本地协作组和长期记忆。在线群使用 `worldbase connect groups` |
| `worldbase projects`、`worldbase docs --import ./report.pdf` | 项目默认位于数据目录的 `projects` 下。导入相对路径按 `-C` 解析，工作区外请用绝对路径。省略 `--import` 列出文档 |
| `worldbase apps`、`worldbase app validate 路径`、`worldbase app list 目录` | 查看应用能力、校验清单和列出目录下的应用 |
| `worldbase tasks`、`worldbase tasks --run ID` | 查看或立即运行定时任务。执行会使用任务保存的权限策略，可能已允许自动批准 |
| `worldbase studio`、`worldbase studio --generate "海边灯塔"` | 搜索图库，或使用配置好的图片模型直接生成并返回路径。对话工具提交的图片任务需要桌面端处理队列 |
| `worldbase usage [天数]` | 查询用量和费用，默认 30 天，传 0 查询全部 |

单次调用可用 `worldbase rpc tool.list`，或用 `worldbase rpc 方法名 - < params.json` 从标准输入传入 JSON 对象。写操作立即生效，输出会遮蔽已知敏感字段，仍需自行检查后再分享。

需要持续收发事件、审批和宿主请求的客户端可用 `worldbase app-server`，通过标准输入输出逐行交换 JSON-RPC 消息。原始响应可能包含凭据，仅供受信任的客户端使用。普通对话不会启动定时调度和项目网关维护，`app-server --background` 会启动这些服务，避免与同数据目录的桌面端重复运行。
