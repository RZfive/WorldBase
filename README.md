<h1 align="center">
  <img src="apps/electron/public/icon.png" width="44" alt="" align="center" />
  WorldBase
</h1>

<div align="center">

**简体中文** · [English](README.en.md)

**电脑和手机上的开源 AI 工作台。自选模型，个人对话保存在本机。**<br>
在电脑上做应用、排分镜、剪短片，在手机上随时问文档、核对开销、找助手讨论。

[下载桌面版](https://worldbase.world/downloads) · [下载 Android APK（ARM64）](https://github.com/RZfive/WorldBase/releases/latest/download/app-arm64-v8a-release.apk) · iOS 即将推出 · [自行编译 iOS](#ios)

[![许可证 Apache-2.0](https://img.shields.io/github/license/RZfive/WorldBase)](LICENSE)
[![最新版本](https://img.shields.io/github/v/release/RZfive/WorldBase)](https://github.com/RZfive/WorldBase/releases)
[![贡献者](https://img.shields.io/github/contributors/RZfive/WorldBase)](https://github.com/RZfive/WorldBase/graphs/contributors)
[![GitHub Stars](https://img.shields.io/github/stars/RZfive/WorldBase?style=social)](https://github.com/RZfive/WorldBase)
[![Ask DeepWiki](https://img.shields.io/badge/Ask_DeepWiki-RZfive%2FWorldBase-blue)](https://deepwiki.com/RZfive/WorldBase)

[![Rust stable](https://img.shields.io/badge/Rust-stable-DEA584?logo=rust&logoColor=white)](harness-rs/)
[![Electron 桌面端](https://img.shields.io/badge/Electron-桌面端-47848F?logo=electron&logoColor=white)](apps/electron/)
[![Vue 3](https://img.shields.io/badge/Vue-3-4FC08D?logo=vuedotjs&logoColor=white)](apps/electron/src/renderer/)
[![Flutter 移动端](https://img.shields.io/badge/Flutter-移动端-02569B?logo=flutter&logoColor=white)](apps/mobile/)

[快速开始](#快速开始) · [文档](docs/README.md) · [移动端](#移动端) · [交互演示](https://worldbase.world/#features) · [创作案例](#用-worldbase-做一部短片) · [Agent 评测](#agent-评测) · [源码运行](#从源码运行) · [贡献](#参与-worldbase)

![WorldBase 桌面端。左侧提出周末徒步需求，右侧运行生成的旅行清单，已打包 4 件，共 9 件。](docs/assets/readme/zh-workspace.webp)

<sub>桌面端 v2.1.4 · 示例数据 · 在对话旁直接勾选物品，查看打包进度。</sub>

</div>

## 快速开始

下面的示例使用桌面版。前往[官网](https://worldbase.world/downloads)或 [GitHub Releases](https://github.com/RZfive/WorldBase/releases/latest) 下载 Windows、macOS（Apple 芯片）或 Linux 安装包。用手机的朋友可以直接从[移动端示例](#移动端)开始。

> **还没有 API 密钥？** 点左侧「绘制」，打开「项目库 → 月下旅人 → 使用模板」。把「回望」拖到最前面，看看同一个故事换个开头会怎样。模板自带首帧和 3 个镜头的草稿，这一步不调用模型。

### 在应用和对话里使用同一份数据

打开当前源码构建的桌面版，在「启动台」添加「项目预算」。已有应用时，先点「模板库」。记一笔支出，关掉应用，在聊天框里点拼图图标选「项目预算 → 查询余额」，再问「项目还剩多少钱？」。记账和查余额都在本机执行，对话需要已配置的模型。[查看轻应用示例和开发指南](docs/guides/ai-native-lightapps.md)。

### 做一个能记住进度的旅行清单

1. **连接自己的模型。** 首次打开选「用 DeepSeek 开始」或「其他供应商」，也可以进入「设置 → 模型服务」。填入供应商的 API 密钥，选择支持工具调用的对话模型并保存。模型服务可能按用量收费。
2. **新建对话，粘贴下面的任务。** 初次使用建议选「严格」授权，查看操作内容后再确认。

```text
帮我做一个周末徒步的打包清单应用。
给随身物品、户外装备和电子设备各填三件示例。
支持添加和勾选物品，顶部显示打包进度。
把清单保存在本地，让我能在对话里查未打包的物品。
```

勾选两件物品，刷新页面，看看进度是否保留。再发一句 **「加个只看未打包物品的开关，保留我勾选的记录。」** 下次从「启动台」打开轻应用，点「用 AI 优化」就能接着改。完整项目仍可在右键菜单里选「继续优化」。

<details>
<summary>只收到了代码，没看到应用？</summary>

先检查模型是否支持工具调用、对话中有没有待确认的操作。然后在原对话里说「请把清单保存为本地项目，启动并打开预览。如果启动失败，检查运行日志。」

</details>

## 移动端

| 本机对话 · 追问预算 | 在线群聊 · 安排补拍 | 电脑任务 · 查看进度 |
| :---: | :---: | :---: |
| [![手机对话核对拍摄预算](docs/assets/readme/zh-mobile-chat.webp)](docs/assets/readme/zh-mobile-chat.webp) | [![导演与制片助手在群里讨论补拍](docs/assets/readme/zh-mobile-room.webp)](docs/assets/readme/zh-mobile-room.webp) | [![查看已授权电脑的任务状态](docs/assets/readme/zh-mobile-tasks.webp)](docs/assets/readme/zh-mobile-tasks.webp) |

<sub>移动端 v2.1.4 源码版 · 示例数据 · 点击截图可放大。GitHub 安装包的界面和协作功能可能随版本有所不同。</sub>

拍摄现场临时要加一笔停车费，预算还够吗？在手机上打开 WorldBase，在「模型供应商」接入自己的模型。新建对话，附上[拍摄预算样表](docs/assets/readme/film-budget.xlsx?raw=true)，试试这个问题。

> 哪两项超支了？再花 40 元停车，预算还剩多少？请列出计算过程。

镜头和灯光各超支 150 元。全片预算 6,000 元，已花 5,460 元，加上停车费还剩 **500 元**。[在官网试算](https://worldbase.world/mobile)

手机可以独立对话、阅读 PDF、调用助手和打开轻应用，无需连接电脑。个人会话与模型配置保存在手机上，在线模型会收到请求和相关内容。

- **Android** · [从 GitHub 下载 ARM64 APK](https://github.com/RZfive/WorldBase/releases/latest/download/app-arm64-v8a-release.apk)，也可在 [Releases](https://github.com/RZfive/WorldBase/releases/latest) 的 **Assets** 中选择 `app-arm64-v8a-release.apk`。
- **iOS** · 官方安装版即将推出。现在可以在 Mac 上[自行编译](#ios)，用模拟器运行，或给应用签名后装到 iPhone。
- **跨端协作（源码版）** · 用当前 `main` 构建两端，按[协作指南](docs/mobile/mobile-workbench-plan.md)连接同一中继。电脑授权后，可在手机上查看电脑任务。获得操作权限后，还可以补充要求或停止对话。

## 用 WorldBase 做一部短片

以《云端漫游记》为例。小机器人穿过山谷，在山顶看日落。除了设计镜头，你还可以用同一个工作台核对拍摄开销、追踪下周要补拍的画面。

| 在画布上排出三个镜头 | 在时间线上试剪 |
| :--- | :--- |
| [![画布上连接角色、山谷参考图和三个镜头](docs/assets/readme/zh-canvas.webp)](docs/assets/readme/zh-canvas.webp) | [![剪辑页预览小机器人跑过山坡的片段](docs/assets/readme/zh-cut.webp)](docs/assets/readme/zh-cut.webp) |
| 把角色和场景参考图连到镜头。在 3D 导演台摆好机位、调灯光，把选中的视角用作首帧。 | 导入自己的视频，调整顺序、裁掉多余片段、加上配乐，连播检查后导出 WebM。 |

| 对照 Excel 查超支 | 每周五整理补拍清单 |
| :--- | :--- |
| [![对话里的分类汇总和右侧 Excel 拍摄预算原表](docs/assets/readme/zh-document.webp)](docs/assets/readme/zh-document.webp) | [![从自动化任务执行日志查看当周拍摄报告](docs/assets/readme/zh-automation.webp)](docs/assets/readme/zh-automation.webp) |
| 把[拍摄预算样表](docs/assets/readme/film-budget.xlsx?raw=true)附到对话，问「哪两笔超支了？总预算还剩多少？」回到原表核对 `C4:D5`。 | 在「自动化」新建每周任务，指定拍摄记录的位置，让 AI 列出已完成、待补拍和下周计划。点「立即执行」试跑，按计划运行时请保持客户端开启。 |

<details>
<summary>核对样表答案</summary>

镜头租赁和灯光各超支 150 元，设备共超支 300 元。场地和交通分别节省 600 元和 240 元。总预算 6,000 元，实际花费 5,460 元，**还剩 540 元**。

</details>

### 在「我的管家」里跟进补拍

点击左侧小星球，打开「工作记录 → 摘要」。这次拍摄还剩 540 元。如果续租镜头需要 300 元，就还剩 240 元。点开待办，可以回到原对话核对报价，再决定是否续租。

[![管家的工作记录汇总了拍摄进度、剩余预算和两项待确认的决定](docs/assets/readme/zh-companion.webp)](docs/assets/readme/zh-companion.webp)

[创作工作台指南](packages/creative-canvas/README.md) · [文档编辑与格式支持](docs/guides/office-workbench-iteration.md) · [更多示例和提示词](https://worldbase.world/use-cases/ai-project-workflow)

## 让 Agent 参与你已有的工作

| 你想做的事 | 在 WorldBase 里怎么做 |
| --- | --- |
| 接手已有代码 | 打开本地文件夹，让 Agent 梳理目录、修改代码、运行测试。对于 WorldBase 托管的应用，还可以调用运行中的 API、查询项目数据库、查看进程和日志。 |
| 把应用带到手机上 | 在 Dock 中右键运行中的应用，选「局域网访问」，用同一网络下的手机扫码预览。要迁移项目，可从启动台导出 `.twapp` 包。 |
| 改一份交付文档 | 选中 Word 段落或 PowerPoint 文本，让 AI 精简措辞。点「预览修改」对照原稿，再另存为副本。PDF 可以划选引用、高亮和批注。 |
| 处理重复的网页操作 | 在内置浏览器里让 Agent 读取页面、点击或填写表单。将常用步骤写成 Skill，通过 MCP 接入自己的工具和数据源。 |
| 培养专属助手 | 在「设置 → Agent 工作台」创建一个审稿助手，为它选择模型、技能、工具和记忆范围。在「设置 → 记忆」查看、置顶或删除记录。 |
| 和同事的 Agent 一起工作 | 在[局域网群组](docs/guides/lan-online-groups.md)里聊天、传文件，邀请本机已安装的 Codex CLI、Claude Code 或 OpenCode。用 `@名字` 把任务交给同事的 Agent，对方批准后才会执行。 |

### 数据、权限与费用

- **数据放在哪里？** 个人对话、记忆和项目文件保存在本机。使用在线模型时，请求和相关上下文会发给所选供应商。也可以接入支持工具调用的 OpenAI 兼容本地服务。
- **用本地模型还会联网吗？** 桌面安装版启动时会检查更新，并发送包含安装标识、应用版本、系统和硬件信息的[启动统计](apps/electron/src/main/app-start-report/startup-report-service.ts)。浏览网页、调用外部工具和群组协作也会产生网络请求。
- **能先看再执行吗？** 对话选「严格」可在敏感操作前确认。创作画布另有「审核」模式，可以先检查生成草稿，再决定是否提交给模型。
- **生成媒体需要什么？** WorldBase 免费开源。AI 生图、视频生成和配音需要分别配置支持相应能力的模型，费用由供应商决定。使用本地素材剪辑无需调用生成模型。

## Agent 评测

### 新题连续跑三轮

WorldBase C96、Pi 和 OpenCode 都通过 OpenCode Go 调用 **DeepSeek V4.1 Flash 1214**。评测时定期核对[模型目录](docs/evals/agent-go-model-2026-12-27.json)，逐次检查响应中的型号。先固定客户端，再选 17 道真实仓库修复、8 道 SQL 和 8 道多文件办公题。33 道题均未参与本轮产品调优，每家从头做三轮。首交与最终按 99 次作业统计，三轮全过按 33 道题统计。每次作业最多修订一次。

| 客户端 | 首交通过 | 至多修订一次 | 三轮首交全过 | 三轮最终全过 | 总 token | 缓存命中率 |
|---|---:|---:|---:|---:|---:|---:|
| WorldBase C96 | 91/99 | 93/99 | 29/33 | 30/33 | 18,142,127 | 86.94% |
| Pi 0.74.2 | 84/99 | 91/99 | 23/33 | 29/33 | 12,084,920 | 86.62% |
| OpenCode 1.19.3 | 82/99 | 90/99 | 23/33 | 28/33 | 13,310,873 | 86.68% |

**WorldBase 三轮分别首交通过 30、30、31 题。** 其中，17 道真实仓库修复首交通过 43/51，Pi 为 40/51，OpenCode 为 37/51。WorldBase 的 SQL 和多文件办公首交均为 24/24。允许修订后，总通过数比 Pi 多 2 次，比 OpenCode 多 3 次。WorldBase 最终没通过的 [6 次作业](benchmarks/results/agent-generalization.md#失分与逐题记录)集中在 SymPy 的两道题和 Gin 的一道题上。

WorldBase 的总缓存命中率略高，总 token 比 Pi 多 **50.1%**，比 OpenCode 多 **36.3%**。仓库修复占 WorldBase 用量的 96.8%。这部分的缓存命中率为 87.25%，低于 Pi 的 87.47% 和 OpenCode 的 87.32%。

另测 [6 份三表公式任务](benchmarks/results/agent-generalization.md#三表公式补充测试)，三家均从 16/18 提升到 18/18。题目由项目维护方选取并验收，结果仅代表这批样本。

[分项目成绩、三轮稳定性和计量方法](benchmarks/results/agent-generalization.md) · [逐题对照 CSV](docs/evals/agent-holdouts-2026-12-27.csv) · [Node.js 复算](scripts/agent-matrix/holdouts.mjs) · [Python 离线核对包](benchmarks/results/agent-generalization.md#离线核对包)

### 已用于开发的编程与办公题

[OpenCode Go 的 DeepSeek V4.1 Flash 1214 复测](benchmarks/results/agent-go-1214.md#复杂交付-c93-第-1-轮)覆盖六款客户端。这 20 道复杂编程和办公题参与过开发，允许一次修订。WorldBase C93 首交 18/20，最终 **20/20**，比 Pi 多用 63.8% 的 token，比 OpenCode 少用 19.6%。

| 客户端 | 首交 | 最终 | 总 token | 缓存命中率 |
|---|---:|---:|---:|---:|
| WorldBase C93 | 18/20 | 20/20 | 634,717 | 58.05% |
| Pi | 16/20 | 19/20 | 387,491 | 56.22% |
| OpenCode | 15/20 | 19/20 | 789,755 | 74.29% |
| ZCode CLI | 17/20 | 19/20 | 977,916 | 75.19% |
| Codex CLI | 18/20 | 19/20 | 1,028,850 | 82.78% |
| Gemini CLI | 16/20 | 17/20 | 936,077 | 75.71% |

用量按首次完整计量统计。Gemini CLI 在书店题另有一次传输中断，已知至少消耗 78,168 token。该题补测仍超时，按首次启动统计时通过数不变。

在同一轮 1214 百题回归中，C93、Pi、OpenCode 分别通过 98、95、94 题，总 token 分别为 913,545、866,981、1,715,107，缓存命中率为 74.35%、65.95%、76.23%。[Flask、pytest 和 Django 的五道旧题](benchmarks/results/agent-go-1214.md#真实仓库-c93-第-1-轮)每次提交允许 24 次请求，三家首交均为 4/5，修订后分别为 4/5、5/5、5/5。C93 虽有 90.20% 的缓存命中率，总 token 仍为 Pi 的 3 倍。此前 C47 首交为 5/5。直接编辑 XLSX 的 C92 通过 7/8，C94 为 6/8。

[统一公式提交](benchmarks/results/agent-go-1214.md#统一公式-c93-第-1-轮)覆盖 13 款客户端，WorldBase、OpenCode、ZCode、Codex、Gemini CLI 等 11 款均为 8/8，Crush 为 7/8，Pi 为 6/8。WorldBase 的 216 个重算结果格全部正确，共用 84,608 token，比 Pi 少 12.1%，缓存命中率高 6.80 个百分点。Aider 用量最低，为 38,077 token。

<details>
<summary>独立供应商对照 · 火山方舟 Agent Plan 1214</summary>

[火山方舟 1214 复测](benchmarks/results/agent-ark.md)使用同一模型快照，独立于上面的 OpenCode Go 测试。五道真实仓库题每次提交最多 24 次请求。九款客户端中 WorldBase C88 和 ZCode 首交 5/5，另外七款为 4/5，修订后 OpenCode、Gemini CLI 和 Kilo Code 也达到 5/5。WorldBase C90 复跑首交仍为 5/5，缓存命中率从 C88 的 69.90% 变为 89.50%，低于 Pi 的 92.12%，总 token 较 C88 多 27.0%。该组 Codex CLI 使用 0.180.0。

在[同组工作簿测试](benchmarks/results/agent-ark-extra.md)中，统一公式提交下 WorldBase C91、Pi、ZCode、Codex 均为 8/8。OpenCode 重算结果全对，有一题超出请求上限，计 7/8。WorldBase 比 Pi 少用 23.6% 的 token，缓存命中率 88.52%，Pi 为 73.71%。单独测直接编辑 XLSX 时，C91 为 4/8，修正草稿重复导入后 C92 为 8/8，四组输入共 216 个结果格均正确。这是一次复测，不能排除采样波动。

</details>

<details>
<summary>早期 OpenCode Go 对照 · 九款客户端，模型快照未核验</summary>

编程和办公各 50 题，WorldBase C47 通过 98/100，Pi 通过 94/100。WorldBase 比 Pi 多用 2.56% 的 token。两者在 macOS 上用 OpenCode Go 的 `deepseek-v4.1-flash` 复测，另七款保留此前同模型的记录。这组题参与过开发。

| Agent | 编程 | 办公 | 通过 | 总 token | 缓存命中率 | 未命中输入 |
|---|---:|---:|---:|---:|---:|---:|
| WorldBase | 48/50 | 50/50 | 98/100 | 871,845 | 71.10% | 218,847 |
| Pi 0.74.2 | 48/50 | 46/50 | 94/100 | 850,069 | 64.25% | 276,726 |
| OpenCode 1.19.3 | 48/50 | 45/50 | 93/100 | 1,692,825 | 76.56% | 372,258 |
| ZCode CLI 0.18.0 | 48/50 | 48/50 | 96/100 | 1,532,147 | 77.91% | 311,137 |
| Codex CLI 0.175.0 | 49/50 | 48/50 | 97/100 | 3,489,331 | 87.06% | 436,565 |
| Gemini CLI 0.74.1 | 47/50 | 44/50 | 91/100 | 2,613,818 | 75.85% | 593,845 |
| Kilo Code 7.11.3 | 48/50 | 46/50 | 94/100 | 2,400,203 | 74.67% | 583,645 |
| Qwen Code 0.31.1 | 49/50 | 48/50 | 97/100 | 1,688,194 | 79.21% | 330,323 |
| Kimi Code 2.11.0 | 49/50 | 49/50 | 98/100 | 1,994,423 | 69.49% | 580,543 |

按首次完整计量统计。若把一次传输中断计作失败，OpenCode 为 92/100。计入原 26 题的第二轮后，WorldBase 为 124/126，Pi 为 119/126，WorldBase 比 Pi 多用 1.56% 的 token。若同时接受字符串编号和 JSON Lines，Pi 为 96/100。C30 曾通过 100/100，C47 的两项失分均在编程题。[分项复算](benchmarks/results/agent-capabilities.md)显示，WorldBase 比 Pi 多通过的 4 题都来自办公，办公题少用 35,729 个 token，编程题多用 57,505 个。

在另一组 [6 道 JavaScript 题和 6 道办公题的复测](benchmarks/results/agent-unseen.md)中，WorldBase C47 首交通过 12/12，Pi 10/12，OpenCode 11/12。三者缓存命中率分别为 68.46%、52.70% 和 71.52%。WorldBase 比 Pi 多用 43.86% 的 token。该组最早一次测试中 C35 通过 10/12，Pi 12/12，详见[13 款客户端对照](benchmarks/datasets/agent-additional.md)。

[五道真实仓库问题各跑三轮](benchmarks/results/agent-maintenance.md#c47-和-c49-的三轮仓库修复)，WorldBase C49 首交及最终均通过 12/15，C47 为 10/15。Pi 首交 8/15，修订后 9/15。OpenCode 首交 9/15，修订后 11/15。四方计量齐全的 12 次中，C49 比 Pi 多用 5.61% 的 token，缓存命中率分别为 78.90% 和 78.76%。主成绩保留中断和超时，五道题的重复结果不能当作 15 道新题。

在 [20 道复杂任务](benchmarks/results/agent-challenge.md)中，WorldBase C47 首交 17/20，修订后 18/20，办公题全过，Forth 和围棋计数未通过。Pi 从 19/20 提升到 20/20，OpenCode 早期记录为 20/20。WorldBase 与 Pi 的缓存命中率分别为 58.18% 和 74.38%。

[OpenCode 独立复测](benchmarks/results/agent-comparison.md#opencode-独立复测)的百题成绩为 96/100，编程 50/50，办公 46/50，共用 1,684,451 token，缓存命中率 77.54%。复杂组从 16/20 提升到 18/20，保留一次传输中断失分。多轮组首交 8/8。

</details>

<details>
<summary>离线工具核对 · 文档草稿、代码检索和验证</summary>

这些检查使用真实 CLI 或项目运行时。每行比较对应改动前后的版本，具体版本及复算命令见各报告。没有调用模型，不计入自主任务通过率。

| 能力 | 检查项 | 调整前 | 调整后 |
|---|---|---:|---:|
| [补丁错位](benchmarks/results/agent-search.md#位置提示) | C96 → C97，目标在提示内，偏移 1–12 行 | 0/144 | 144/144 |
| [大幅错位](benchmarks/results/agent-search.md#位置提示) | 另 107 份文件，偏移 13–128 行 | 0/107 | 96/107 |
| [行补丁回执](benchmarks/results/agent-search.md#回执大小与查找开销) | 8 份可还原回执的总字节数 | 88,065 | 45,297 |
| [工作簿逐格核对](benchmarks/results/agent-worksheets.md#三份输入的逐格核对) | 整份一致，73,917 个公式都相符 | 579/600 | 588/600 |
| [合并及隐藏区域](benchmarks/results/agent-worksheets.md#合并单元格和隐藏行列) | 布局一致的选区 | — | 355/355 |
| [工作簿续读](benchmarks/results/agent-worksheets.md#工作簿变化后的续读) | 读表途中检出文件被替换，重读均得到新值 | 0/16 | 16/16 |
| [Excel 长单元格](benchmarks/results/agent-worksheets.md#单个长单元格) | 生成样本中完整读回值和公式，另有 2 个普通对照保持通过 | 0/8 | 8/8 |
| [回读 Excel 草稿](benchmarks/results/agent-worksheets.md#回读已保存的草稿) | 完整读取后只保留原文档记录，且通过版式和公式重算 | 0/8 | 8/8 |
| [Excel 月报](benchmarks/results/agent-worksheets.md#按月写入数据和公式) | 24/24 月报、1,462 个重算结果均正确，比较操作参数大小 | 454,638 字节 | 49,116 字节 |
| [Word 和 PowerPoint](benchmarks/results/agent-paragraphs.md#公开文件核对) | 公开文件去重后，正文段落位置和文字均正确 | 46/52 | 52/52 |
| [原位修改草稿](benchmarks/results/agent-paragraphs.md#公开文件核对) | 原件不变、草稿文字与结构均正确 | 45/51 | 51/51 |
| [长文档续读](benchmarks/results/agent-paragraphs.md#长文档定位和续读) | 用结构化段落读回合成长文档全文 | 0/8 | 8/8 |
| [文件变化](benchmarks/results/agent-paragraphs.md#文件改动后的续读) | 续读时识别 Word 或 PowerPoint 段落已变化 | 0/16 | 16/16 |
| [段落样式](benchmarks/results/agent-paragraphs.md) | 每种格式的合成段落保留样式 | 5/24 | 24/24 |
| [超链接](benchmarks/results/agent-paragraphs.md) | 每种格式的可点击文字正确 | 3/12 | 12/12 |
| [源码检索](benchmarks/results/agent-search.md) | 首次搜索返回完整函数 | 45/220 | 220/220 |
| [同名方法](benchmarks/results/agent-search.md#同名方法的定位) | 308 份 CPython 源码中，首次搜索能分辨所属类的方法 | 315/1,029 | 1,029/1,029 |
| [定位后编辑](benchmarks/results/agent-search.md#按限定名修改移动后的方法) | 行号移动后只改目标方法，整份文件逐字节核对 | 308/308（重读行号） | 308/308（按限定名） |
| [JavaScript 导入](benchmarks/datasets/agent-projects.md#保存时能否发现写错的导入) | 定位错误，46 份正常对照无误报 | — | 46/46 |
| [pytest](benchmarks/datasets/agent-python.md#验证是否真正运行) | 缺少普通测试通过记录却误判成功，越少越好 | 42/42 | 0/42 |
| [unittest](benchmarks/datasets/agent-python.md#标准库测试与长日志) | 31 个项目的失败位置 | 398/481 | 481/481 |
| [Go](benchmarks/datasets/agent-compiled.md#go-崩溃位置与构建) | 35 个项目中触发的崩溃定位 | 0/22 | 22/22 |
| [Rust](benchmarks/datasets/agent-compiled.md#rust-崩溃行列与忽略用例) | 23 个项目中原测试触发的崩溃定位 | 0/20 | 20/20 |
| [Go 与 Rust](benchmarks/datasets/agent-compiled.md#go-和-rust-空测试) | 58 个项目中测试空跑却报项目成功，越少越好 | 100/101 | 0/101 |
| [Java 与 Gradle](benchmarks/datasets/agent-compiled.md#java-与-gradle-任务) | 47 个项目、6 种状态下被错误判为通过的验证，越少越好 | 142/282 | 0/282 |
| [长测试日志](benchmarks/datasets/agent-compiled.md#长日志与交付判定) | Go 和 Rust 通过验证后允许交付，另有两次空跑均拦下 | 4/6 | 6/6 |
| [大型 Node 测试](benchmarks/datasets/agent-projects.md#大型-node-测试与交付) | 23,396 行 Unicode 数据分批验证通过后允许交付，16 批异常均拦下 | 0/23 | 23/23 |
| [Node 并发执行](benchmarks/datasets/agent-projects.md#并发启动与退出码) | 应失败却返回成功，越少越好 | 108/900 | 0/900 |

</details>

[全部评测](benchmarks/README.md) · [逐题对照](benchmarks/results/agent-comparison.md) · [百题报告](benchmarks/results/agent-reliability.md) · [评分方法](benchmarks/METHODOLOGY.md) · [900 条成绩](docs/evals/agent-reliability-2026-12-26/comparison-c47.csv) · [复杂任务](benchmarks/results/agent-challenge.md) · [真实仓库](benchmarks/results/agent-maintenance.md)

## 从源码运行

桌面开发建议使用 Node.js 22、pnpm 10.33.0 和 Rust stable（通过 rustup 安装）。首次启动会编译 Rust 核心和桌面端。

```bash
git clone https://github.com/RZfive/WorldBase.git
cd WorldBase
pnpm run electron:install
pnpm run electron:dev
```

### 终端 CLI

在 **设置 → 通用设置 → 命令行** 勾选 **安装 WorldBase CLI**，再打开新终端。应用会更新它安装的命令，CLI 和桌面端默认共用本机账号、模型配置和会话。也可在仓库根目录用 Rust 独立安装，把 `~/.cargo/bin` 加入 `PATH`。

```bash
cargo install --locked --path harness-rs/crates/cli
worldbase status
worldbase models
worldbase
```

直接执行 `worldbase` 打开全屏 TUI，**无需登录**。输入 `/` 用中文或英文搜索命令，输入 `/next` 查看当前可做的操作。用 `/provider add` 接入供应商，`/m` 切换模型。需要行式交互时用 `worldbase --no-tui`。

可用 `worldbase models init ./providers.json` 创建外部配置模板。修改模型名称和地址后，运行 `worldbase tui --config ./providers.json`。支持从环境变量读取密钥和本机免密服务。

未指定外部配置时，CLI 默认复用已有桌面端的模型配置。也可以用 `worldbase models add work --model 模型名` 按提示输入密钥，或设置 `OPENAI_API_KEY`、`ANTHROPIC_API_KEY`。测试回复需要显式指定 `--provider mock`。

`worldbase login` 打开本机浏览器。SSH 或无图形环境会显示一次性链接，也可直接用 `worldbase login --headless`。使用手机或另一台电脑核对安全码并确认后，原终端自动登录。账号登录和模型密钥分别配置。

```bash
worldbase --plan "梳理这个仓库，给出修改计划"
worldbase resume --last
( echo "审查以下改动" && git diff ) | worldbase exec --json -
```

输入 `/` 打开命令列表，Tab 补全 `@路径`。运行中按 Tab 补充指令，按 Esc 中断。详见[终端指南](docs/guides/cli.md)，包括桌面宿主、权限、会话分支和脚本事件流。

### iOS

官方安装版即将推出。自行编译需要 macOS、Xcode、CocoaPods、Flutter 3.41.x、Python 3、pnpm 和 Rust（rustup）。克隆仓库后在根目录运行以下命令，无需安装桌面端。

```bash
(cd apps/mobile && flutter pub get)
rustup target add aarch64-apple-ios-sim
pnpm run dev:ios
```

以上命令适用于已安装 iOS 模拟器运行时的 Apple 芯片 Mac。要在 **iPhone 真机**上运行，改用 `rustup target add aarch64-apple-ios`，在 `apps/mobile/ios` 下运行 `pod install`。用 Xcode 打开 `Runner.xcworkspace`，在 Runner 的 Signing & Capabilities 中选择开发团队并设置唯一的 Bundle Identifier，选中已连接的 iPhone 后运行。[移动端开发说明](apps/mobile/README.md)

<details>
<summary><strong>Android、Flutter 预览与测试</strong></summary>

移动端开发使用 Flutter 3.41 系列。Android 需要 Android Studio、SDK / NDK 和 `rustup target add aarch64-linux-android`。

```bash
pnpm run dev:android    # Android 设备或模拟器
pnpm run dev:macos      # 在 macOS 上预览 Flutter 客户端
```

按改动范围选择测试。

```bash
pnpm run harness:check   # Rust 格式与测试、Electron 类型检查与测试
pnpm run test:rust       # Rust 工作区测试
pnpm run test:flutter    # 移动端 FFI 构建与 Flutter 测试
pnpm run test:e2e:macos  # Flutter macOS 端到端测试
```

</details>

### 架构与文档

桌面端、CLI 和移动端共用 [Rust Harness](HARNESS.md)，各端按运行环境开放工具。

| 目录 | 职责 |
| --- | --- |
| [apps/electron](apps/electron/) | Electron + Vue 3 桌面工作区、应用运行、浏览器和本机集成 |
| [harness-rs](harness-rs/) | Agent 循环、模型接入、工具和权限、SQLite 会话与记忆、调度、MCP 和 CLI |
| [apps/mobile](apps/mobile/) | Flutter 客户端，通过 Dart FFI 在进程内运行 Rust 核心 |
| [packages](packages/) | 插件 SDK 与内置创作画布，包含 PixiJS 画布和 Three.js 导演台 |

[用户手册](docs/guides/user-manual.md) · [早期桌面演示（30 秒 GIF）](docs/assets/demo.gif) · [项目结构](docs/development/project-structure.md) · [核心架构](docs/architecture/rust-harness-architecture.md) · [开发指南](docs/development/rust-harness-development.md) · [全部文档](docs/README.md)

## 参与 WorldBase

如果 WorldBase 帮你做出了一个愿意再打开的工具，欢迎点右上角的 **[⭐ Star](https://github.com/RZfive/WorldBase)**。也欢迎在 [Issues](https://github.com/RZfive/WorldBase/issues) 分享你的用法、遇到的问题或想加的功能。

[贡献指南](CONTRIBUTING.md) · [私下报告安全问题](SECURITY.md) · [Apache-2.0](LICENSE) · [第三方声明](THIRD-PARTY-NOTICES.md)

感谢所有贡献者。WorldBase 认可 [LINUX DO](https://linux.do) 社区。

<a href="https://github.com/RZfive/WorldBase/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=RZfive/WorldBase" alt="WorldBase 贡献者" />
</a>

<details>
<summary>Star History</summary>

<a href="https://star-history.com/#RZfive/WorldBase&amp;Date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=RZfive/WorldBase&amp;type=Date&amp;theme=dark" />
    <img alt="WorldBase 的 GitHub Star 趋势" src="https://api.star-history.com/svg?repos=RZfive/WorldBase&amp;type=Date" />
  </picture>
</a>

</details>
