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

### 检查终端实际使用的版本

如果桌面已有记忆，终端仍提示先加 `--memory`，可依次检查下面三项。

1. 用 `command -v worldbase` 检查命令路径。Windows PowerShell 用 `Get-Command worldbase -All`。独立安装的旧文件可能排在桌面管理的目录之前。
2. 运行 `worldbase exec --help`。支持默认记忆的版本会列出 `--no-memory`，并说明 `--memory` 是兼容选项。源码构建的不同版本可能显示相同的版本号。只更新工程或桌面内置程序不会替换独立安装。
3. 确认当前身份和数据目录一致，进入会话后用 `/memories` 查看读写权限。命中项目里的约定还要求工作目录对应同一项目。没有授权查看其他对话时，已保存的长期记忆仍可按设置生效。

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

登录后用 `worldbase connect rename "云端烤面包的企鹅"` 修改账号用户名。网页和其他设备刷新后会显示新名字。`worldbase login --name` 设置的是设备名。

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

### 边写边切换模型和技能

![WorldBase 终端首页与顶部选择器](../assets/cli/home.png)

输入时，点击顶部第二行带 ▾ 的选项，或按对应的功能键。打开列表时会保留未发送的草稿和光标位置。终端无法传递功能键时，可输入斜杠命令并回车。

在[欢迎页动画](../assets/cli/orbit.gif)里，两颗小星星沿不同轨道绕着星球旋转，流星从球体背后掠过。输入文字或打开 `/` 命令列表时，星球会继续转动。进入对话或恢复历史会话后，星轨会缩到左上角，给对话留出空间。较小的窗口也会使用这个布局。

| 入口 | 命令 | 操作 |
| --- | --- | --- |
| F2 供应商 | `/provider` | 先选供应商，再选它提供的模型。任一步按 Esc 都会放弃本次切换。列表下方也可添加供应商或设置终端默认值 |
| F3 模型 | `/model` | 跨供应商搜索模型，同名模型按供应商区分。选 `auto` 恢复跟随 Agent 或默认配置 |
| F4 思考 | `/effort` 或 `/e` | 选择下一条消息开始使用的思考强度。也可以直接输入 `/effort high`，用 `/effort auto` 恢复跟随配置 |
| F5 技能 | `/skill` | Enter 切换单项。多选时用空格或单击逐项勾选，Enter 一次应用。Ctrl+X 清空勾选，Esc 放弃本次修改 |

列表中直接输入或粘贴关键词即可筛选，Ctrl+U 清空搜索。用 ↑↓、Tab、Shift+Tab 或滚轮移动，PgUp / PgDn 翻页，Home / End 跳到首尾。筛选技能时，已勾选的其他项目会保留。

供应商和模型的临时选择不会写入配置文件。需要改变下次启动的默认值时，用 `/provider use`。桌面端声明了模型思考档位时，列表会结合允许的档位显示。未声明时可选择 `none`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max`、`ultra`。实际支持和映射取决于模型与供应商接口。

[供应商](../assets/cli/provider.png) · [跨供应商选模型](../assets/cli/model.png) · [思考强度](../assets/cli/effort.png) · [技能多选](../assets/cli/skill.png)

### 用斜杠命令选择下一步

输入 `/` 后，命令列表和选项说明会在输入框上方展开，光标留在底行。继续输入中文或英文筛选，例如 `/模型` 或 `/pro`。用 ↑↓ 移动，按 Tab 补全，选中 `/model`、`/skill` 或 `/effort` 时按 Tab 可直接打开列表。Enter 确认，Esc 返回。

![斜杠命令、简写和当前选择的操作提示](../assets/cli/slash.png)

- **第一次配置模型**，输入 `/provider`，按空格查看 `add`、`use`、`list`、`init` 的用途。输入 `/provider add` 回车即可逐步配置。
- **先看看项目**，输入 `/p` 进入只读计划模式，再输入 `/next`，选择「梳理实现方案」。这会填入一份可以编辑的草稿，再按 Enter 才发送。
- **继续工作**，用 `/resume last` 恢复当前目录最近的会话。输入 `/next` 可选择查看改动或起草验证请求。有图片时还会建议分析附件。
- **不确定参数**，直接输入 `/image`、`/skill` 或 `/rename` 并回车，按提示填写或选择。`/connect` 可选择账号只读查询。

常用简写包括 `/m` 切换模型、`/p` 切换计划模式、`/r` 恢复会话、`/n` 新建会话、`/d` 查看改动、`/s` 查看状态、`/i` 附图、`/go` 查看下一步、`/h` 帮助和 `/q` 退出。

[中文筛选](../assets/cli/filter.png) · [供应商子命令](../assets/cli/provider-commands.png) · [配置向导](../assets/cli/provider-add.png) · [计划模式下的下一步](../assets/cli/plan.png)

### 常用操作和快捷键

按 F1 或点击右上角的「快捷键」打开[快捷键面板](../assets/cli/shortcuts.png)。按 Esc 或再按一次 F1 回到草稿。面板里的提示不会写入对话。要查看全部命令，可输入 `/help`。

任务运行时，底部的[状态动画](../assets/cli/activity.gif)会随进度变化。等待模型响应或思考时，小星星沿星环绕行。工具运行时，两束光向中心汇合。收到回复文字后，亮星沿着波形向前移动。右侧的秒数是本轮累计用时。

全屏模式下，输入框固定在底部。任务运行时可以直接打字或粘贴，工具进度和回复仍会更新。输入后有两种发送方式。

- **Enter 立即补充**，把新要求交给当前任务。例如，正在汇总测试结果时，可以补充「只说阻塞项」。
- **Tab 排队**，等本轮成功结束，再按加入顺序逐条发到同一会话，每条单独执行一轮。例如，可以先排「复测登录和支付」，再排「列出上线风险」。输入为空时按 Tab 只会聚焦输入框。

![生成回复时，队列摘要和发送方式位于输入框上方](../assets/cli/steering.png)

队列只占一行，显示待发送数量和下一条消息。点击摘要可编辑队首，按 ↑ 可从最后一条开始[编辑排队消息](../assets/cli/queue-edit.png)。用 ↑↓ 选择，Enter 原位保存，Ctrl+D 撤回选中项，Esc 放弃修改。修改后先保存或取消，再切换到另一条。退出编辑会恢复原来的输入草稿。

本轮结束时如果还在修改排队消息，队列会等你保存、取消或撤回。主动停止或运行失败后，按 Enter 继续剩余队列，按 ↑ 编辑，或按 Esc 清空队列。未发送的普通草稿不会自动排队。队列只在当前运行的 CLI 中保留，排队的内容按消息正文处理，包括以 `/` 开头的文字。

全屏模式下，工具行会显示工具名、动作和目标，例如 `read_file  读取 orders.txt`。并行调用默认合成一行，`1/3` 表示三项中有一项已结束。按 F6 或点击这一行可[展开每项进度](../assets/cli/tool-progress.png)，查看哪些还在运行、哪些已完成或失败，以及各自的耗时。任务结束后也可以展开回看。[查看操作演示](../assets/cli/tool-progress.gif)

窗口较窄时，状态栏会缩成单个图标和文字。用 `WORLDBASE_REDUCED_MOTION=1 worldbase` 或 `NO_COLOR=1 worldbase` 可保留阶段提示和计时，关闭动画。

向上翻阅对话后，界面会显示回到底部的提示。全屏模式会隐藏后台诊断日志。用 `/mcp` 查看 MCP 状态，需要原始警告时可在行式界面 `worldbase --no-tui` 排查。

| 目的 | 操作 |
| --- | --- |
| 命令面板 | Ctrl+P 打开并输入关键词筛选 |
| 模型与供应商 | Ctrl+G 或 F2 选择或配置供应商，Ctrl+O 或 F3 临时选择模型。`/provider use` 保存默认选择，`/provider init` 创建配置模板，`/provider list` 查看来源 |
| 新会话 | Ctrl+N、`/n` 或 `/new`，可在命令后加标题 |
| 清空当前会话 | `/c` 或 `/clear` 回到欢迎页，下一条消息从空上下文开始 |
| 继续会话 | Ctrl+T 或 `/r` 选择历史会话，`/resume last` 恢复最近一次对话 |
| 回看对话 | 鼠标滚轮、PgUp / PgDn 或 Ctrl+B / Ctrl+F 上下翻阅。Ctrl+L 回到底部 |
| 输入和补全 | 输入 `/` 查看命令，Tab 补全命令或 `@路径`，↑↓ 选择或浏览历史，Ctrl+R 搜索本次输入历史 |
| 换行和发送 | Ctrl+J 换行，Enter 发送。正文以斜杠开头时用 `//` |
| 运行中调整 | 全屏模式直接输入，Enter 立即补充，Tab 排队。行式模式先按 Tab 再输入补充 |
| 编辑队列 | ↑↓ 选择，Enter 保存，Ctrl+D 撤回，Esc 取消修改 |
| 停止任务 | Esc 取消编辑，未编辑时按 Esc 停止本轮。全屏模式下也可用 Ctrl+C 直接停止 |
| 工具明细 | F6 展开或收起屏幕上最下方的工具组，也可以直接点击要查看的组。恢复历史会话后同样适用 |
| 检查进度 | `/status` 查看配置，`/diff` 查看 Git 改动，`/usage` 查看用量 |
| 工具授权 | `/permissions` 选择严格确认、帮我审批或自动执行。待审时输入 `/permissions auto` 授权当前及后续工具请求 |
| 添加上下文 | `/image 路径` 给下一轮附图，`/image clear` 清空。每轮至多 8 张 PNG、JPEG、WebP 或 GIF，每张不超过 10 MiB |
| 切换角色 | `/agent` 选择 Agent 并新建会话，`/skill 名称` 启用技能，`/skill off` 关闭 |
| 退出 | `/exit` 或在空输入时按 Ctrl+D |

启动时也可以用 `--agent ID`、`--project ID`、可重复的 `--skill 名称`、`--image 路径` 和 `--add-dir 目录`。`--subagents` 支持 `auto`、`parallel`、`team`、`off`，推理强度用 `--effort` 指定，具体支持取决于模型。

### 计划、权限和记忆

| 启动参数 | 交互命令 | 工具请求的处理方式 |
| --- | --- | --- |
| `--approval strict`（默认） | `/permissions strict` | 按工具策略允许、询问或拒绝。核对参数后输入 `y`、`yes` 或 `是` 批准一次，直接回车拒绝 |
| `--approval review` | `/permissions review` | 低风险操作按规则处理，部分操作交给模型审核。仍需本人确认时，交互终端等待答复，非交互模式直接拒绝该操作 |
| `--approval auto` | `/permissions auto` | 自动批准所有工具询问，包括显式 `ask`、覆盖、删除和对外操作，无需人工或审核模型 |

桌面端与 CLI 共用[审批策略](../development/approval-and-sandbox.md)。在「帮我审批」下，常规查询即使带有管道、分隔符或嵌套命令，也可由模型审核后在离线只读沙箱中运行。运行未核实的本地脚本，或用 `rm -rf` 删除选定工作区内明确指定的子目录时，请在交互终端确认本次操作。非交互模式没有人可以应答，仍需确认时会拒绝本次操作。

仅在信任任务和来源时使用自动执行。明确的 `deny` 规则、工具可用范围、沙箱、系统权限和桌面宿主独立授权仍然生效。切换到自动执行也会处理当前待审工具。需要保留人工确认时可切回 `/permissions strict`。选择仅对本次 CLI 进程生效，新进程用 `resume` 恢复对话时需重新指定。

```sh
worldbase --approval review
worldbase --approval auto
worldbase exec --approval review --json "查看最近的提交并整理变更摘要"
worldbase exec --approval auto --json "运行项目测试，保存报告到 test-report.md"
worldbase resume --last --approval auto -p "按上次计划继续"
```

- `--plan` 或 `/plan on` 只向模型开放工作区读取与搜索、提问和提交计划工具，停用子代理和长期记忆。确认方案后用 `/plan off`，再发送执行指令。
- `--allowed-tools` 接受逗号分隔的工具名，配合计划模式时取交集。`--require-verification` 要求修改后执行编码验证，如限制工具，请保留 `coding_verify`。工具权限不能替代操作系统隔离，请在可信工作区运行。
- 交互、`worldbase exec` 和 `worldbase resume` 默认使用长期记忆，遵从同一数据目录里的桌面设置。无需增加参数。已有的关闭、只读、助手或项目限制继续生效。普通聊天记录保存在本机，与记忆开关分开管理。用 `/memory 关键词` 手动查找记录。
- 在交互会话输入 `/memories` 查看本会话设定、CLI 允许的读写范围、跨会话权限和最近提供给模型的记忆数量（有记录时）。用 `/memories on`、`/memories read-only`、`/memories off` 切换读写、只读、关闭。首条消息前也能选择，单独查看不会新建会话。选择会保存在本次对话及已关联的桌面副本中，其他会话维持原设置。恢复时重新检查全局限制和历史授权。`/memories on` 不能绕过本次启动时的限制。
- 复用偏好、流程和进度不要求授权查看其他聊天。只有在桌面「设置 → 记忆 → 设置」开启「允许终端查找其他对话」，或本次启动传入 `--memory-history` 时，CLI 才可以按权限查找其他本地对话。关闭桌面授权不会撤销这次显式的命令行授权。旧脚本的 `--memory` 仍可使用，单独传入时不会继承额外的历史权限。
- 桌面选择向量服务并启用「允许终端查询此索引」后，CLI 可以查询同一索引。该选项默认关闭，独立于长期记忆和聊天历史授权。开启会把处理过的普通查询发送至指定服务，限 HTTPS 或本机回环地址。终端不会建立索引。切换到关键词、索引尚未就绪、服务不可用或取消授权时，仍可查找已获准的本地记录。可用 `查一下“红竹”的电话` 这类带引号的写法按名称查找。
- 不想根据以往工作和反馈生成建议时，关闭桌面上的「从工作结果和反馈中学习」。两端只在同一套数据内共享记忆。用 `--home` 指向不同目录时，两边各自读写。

| 想达到的效果 | 命令示例 | 生效范围 |
| --- | --- | --- |
| 复用已保存的偏好 | `worldbase exec "我平时用哪个编辑器？"` | 默认遵循共享设置 |
| 本次不用其他聊天记录 | `worldbase exec --no-memory-history "列出约定的发布步骤"` | 只收窄这次进程的权限 |
| 允许本次查历史 | `worldbase exec --memory-history "找找上周提过的备选方案"` | 仍需允许读取和使用相应工具 |
| 记忆只读 | `worldbase exec --memory-read-only "概括项目进度"` | 该对话，恢复后仍为只读 |
| 不读写记忆 | `worldbase exec --no-memory "解释这段代码"` | 该对话，恢复后仍关闭 |

对话的只读和关闭模式也会将它排除在其他对话的历史查找之外。要撤销某个推断，可以直接说「请忘记你推断的格式偏好」。在桌面[查看推断及依据](../assets/memory/reflections.png)，可逐项移除。

### 整理旧版常用执行链路

在同一个数据目录里，桌面端「设置 → 记忆 → 整理链路」和终端共用预览、归档历史和撤销。可以在一端归档，在另一端回看或撤销。预览不创建用户资料或修改记忆。首次使用可先运行以下命令。

```sh
worldbase memory organize preview
worldbase memory organize preview --project
worldbase memory organize preview --agent
```

省略范围时扫描所有项目和助手。要指定某一个项目或助手，在 `--project` 或 `--agent` 后附上 ID。确认范围、分组和待归档记录数后，用同样的范围参数和预览返回的摘要执行。以下示例中的项目 ID、摘要和批次 ID 需要换成实际值。

```sh
worldbase memory organize preview --project PROJECT_ID --json
worldbase memory organize apply --project PROJECT_ID --token PREVIEW_TOKEN
worldbase memory organize history
worldbase memory organize inspect --batch-id BATCH_ID
worldbase memory organize undo --batch-id BATCH_ID
```

每个命令均支持 `--json`。预览摘要只用于核对这一次扫描的内容和范围。预览后更改、置顶或删除了相关记录，应重新预览。撤销会跳过已删除的来源，遇到其他不一致会停止整批恢复。要查找名为 `organize` 的普通记忆，使用 `worldbase memory -- organize`。详见[归档依据与限制](../architecture/local-memory.md#整理旧版常用执行链路)。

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

用 `/history` 回看或用 `/resume` 恢复时，助手回复会按终端宽度[排版 Markdown](../assets/cli/history.png)，包括标题、表格、清单、引用和代码块。

全屏界面会在原来的对话位置显示工具记录。连续调用默认折叠为一行，单次调用也会收起。按 F6 或点击工具组可[展开历史明细](../assets/cli/history-tools.gif)，查看每项操作、目标、结果状态和已记录的耗时。查看历史不会重新运行工具。

已有的本地 CLI 会话可以直接查看保存过的调用。旧记录缺少耗时时会省略这一项，找不到对应结果时会显示「未记录结果」。从桌面端导入的纯文本会话不含工具明细。

`/clear` 和 `/new` 都会移除当前对话的上下文和待发送的附图，保留模型选择、技能、工作目录和已保存的会话。用 `/resume` 可以重新打开之前的对话。

## 脚本和事件流

```sh
(
  printf '%s\n' '请审查以下改动'
  git diff
) | worldbase exec -
worldbase exec --json "检查项目结构" > events.jsonl
worldbase resume --last -p "给出测试建议" --json
```

管道内容作为一条完整消息。省略位置参数或使用 `-` 才会读取标准输入。要同时发送指令和文件内容，请像上例一样在管道里合并。非交互模式下，普通输出将最终答复写到标准输出，错误写到标准错误。重定向、管道或对话的 `--json` 会关闭终端交互，默认拒绝需要询问的操作。使用 `--approval review` 时模型根据当前任务判断，无法批准的操作会被拒绝，无需等待终端输入。明确传入 `--approval auto` 可自动批准工具询问。`--computer-use` 仍需要交互式终端。

对话的 `--json` 每行输出一个事件，含 `kind`、`conversationId`、`streamId` 和 `seq`。过滤内部事件后序号可能不连续。

| 事件 | 用法 |
| --- | --- |
| `start`、`delta`、`reset`、`assistant_message` | 用 `delta.text` 展示增量，重置时清空当前缓冲区。用 `assistant_message.content` 获取完整消息，避免重复拼接 |
| `tool_call`、`tool_result`、`subagent_update` | 按 `callId` 关联工具，按 `taskId` 跟踪子任务。工具事件不含原始参数和结果 |
| `usage`、`notice` | 查看累计用量、费用和提示 |
| `done`、`error` | 读取 `stopReason` 或 `message`，同时检查进程退出码。启动失败可能只写标准错误 |

成功退出码为 0，中断为 130，失败或未完成为非零。模型答复可能包含工作区敏感信息，请限制日志访问。

`worldbase coding` 是独立的无人值守编码入口，`--json` 输出单份报告。默认保留原有的受限无人值守策略（`--auto-approve`），可用 `--no-auto-approve` 或 `--approval strict` 关闭。在可信隔离环境中可使用 `worldbase coding --approval auto` 自动批准所有工具询问。请把 `--approval` 写在 `coding` 后面，且不要与旧的批准选项混用。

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
