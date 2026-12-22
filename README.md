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

[快速开始](#快速开始) · [移动端](#移动端) · [交互演示](https://worldbase.world/#features) · [创作案例](#用-worldbase-做一部短片) · [源码运行](#从源码运行) · [贡献](#参与-worldbase)

![WorldBase 桌面端。左侧提出周末徒步需求，右侧运行生成的旅行清单，已打包 4 件，共 9 件。](docs/assets/readme/zh-workspace.webp)

<sub>桌面端 v1.7.12 · 示例数据 · 在对话旁直接勾选物品，查看打包进度。</sub>

</div>

## 快速开始

下面的示例使用桌面版。前往[官网](https://worldbase.world/downloads)或 [GitHub Releases](https://github.com/RZfive/WorldBase/releases/latest) 下载 Windows、macOS（Apple 芯片）或 Linux 安装包。用手机的朋友可以直接从[移动端示例](#移动端)开始。

> **还没有 API 密钥？** 点左侧「绘制」，打开「项目库 → 月下旅人 → 使用模板」。把「回望」拖到最前面，看看同一个故事换个开头会怎样。模板自带首帧和 3 个镜头的草稿，这一步不调用模型。

### 在应用和对话里使用同一份数据

打开当前源码构建的桌面版，在「启动台」添加「项目预算」。已有应用时，先点「模板库」。记一笔支出，关掉应用，在聊天框里点拼图图标选「项目预算 → 查询余额」，再问「项目还剩多少钱？」。记账和查余额都在本机执行，对话需要已配置的模型。[查看轻应用示例和开发指南](docs/ai-native-lightapps.md)。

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

<sub>移动端源码版 · 示例数据 · 点击截图可放大。GitHub 安装包的界面和协作功能可能随版本有所不同。</sub>

拍摄现场临时要加一笔停车费，预算还够吗？在手机上打开 WorldBase，在「模型供应商」接入自己的模型。新建对话，附上[拍摄预算样表](docs/assets/readme/film-budget.xlsx?raw=true)，试试这个问题。

> 哪两项超支了？再花 40 元停车，预算还剩多少？请列出计算过程。

镜头和灯光各超支 150 元。全片预算 6,000 元，已花 5,460 元，加上停车费还剩 **500 元**。[在官网试算](https://worldbase.world/mobile)

手机可以独立对话、阅读 PDF、调用助手和打开轻应用，无需连接电脑。个人会话与模型配置保存在手机上，在线模型会收到请求和相关内容。

- **Android** · [从 GitHub 下载 ARM64 APK](https://github.com/RZfive/WorldBase/releases/latest/download/app-arm64-v8a-release.apk)，也可在 [Releases](https://github.com/RZfive/WorldBase/releases/latest) 的 **Assets** 中选择 `app-arm64-v8a-release.apk`。
- **iOS** · 官方安装版即将推出。现在可以在 Mac 上[自行编译](#ios)，用模拟器运行，或给应用签名后装到 iPhone。
- **跨端协作（源码版）** · 用当前 `main` 构建两端，按[协作指南](docs/mobile-workbench-plan.md)连接同一中继。电脑授权后，可在手机上查看电脑任务。获得操作权限后，还可以补充要求或停止对话。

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

[创作工作台指南](packages/creative-canvas/README.md) · [文档编辑与格式支持](docs/office-workbench-iteration.md) · [更多示例和提示词](https://worldbase.world/use-cases/ai-project-workflow)

## 让 Agent 参与你已有的工作

| 你想做的事 | 在 WorldBase 里怎么做 |
| --- | --- |
| 接手已有代码 | 打开本地文件夹，让 Agent 梳理目录、修改代码、运行测试。对于 WorldBase 托管的应用，还可以调用运行中的 API、查询项目数据库、查看进程和日志。 |
| 把应用带到手机上 | 在 Dock 中右键运行中的应用，选「局域网访问」，用同一网络下的手机扫码预览。要迁移项目，可从启动台导出 `.twapp` 包。 |
| 改一份交付文档 | 选中 Word 段落或 PowerPoint 文本，让 AI 精简措辞。点「预览修改」对照原稿，再另存为副本。PDF 可以划选引用、高亮和批注。 |
| 处理重复的网页操作 | 在内置浏览器里让 Agent 读取页面、点击或填写表单。将常用步骤写成 Skill，通过 MCP 接入自己的工具和数据源。 |
| 培养专属助手 | 在「设置 → Agent 工作台」创建一个审稿助手，为它选择模型、技能、工具和记忆范围。在「设置 → 记忆」查看、置顶或删除记录。 |
| 和同事的 Agent 一起工作 | 在[局域网群组](docs/lan-online-groups.md)里聊天、传文件，邀请本机已安装的 Codex CLI、Claude Code 或 OpenCode。用 `@名字` 把任务交给同事的 Agent，对方批准后才会执行。 |

### 数据、权限与费用

- **数据放在哪里？** 个人对话、记忆和项目文件保存在本机。使用在线模型时，请求和相关上下文会发给所选供应商。也可以接入支持工具调用的 OpenAI 兼容本地服务。
- **用本地模型还会联网吗？** 桌面安装版启动时会检查更新，并发送包含安装标识、应用版本、系统和硬件信息的[启动统计](apps/electron/src/main/app-start-report/startup-report-service.ts)。浏览网页、调用外部工具和群组协作也会产生网络请求。
- **能先看再执行吗？** 对话选「严格」可在敏感操作前确认。创作画布另有「审核」模式，可以先检查生成草稿，再决定是否提交给模型。
- **生成媒体需要什么？** WorldBase 免费开源。AI 生图、视频生成和配音需要分别配置支持相应能力的模型，费用由供应商决定。使用本地素材剪辑无需调用生成模型。

## 从源码运行

桌面开发建议使用 Node.js 22、pnpm 10.33.0 和 Rust stable（通过 rustup 安装）。首次启动会编译 Rust 核心和桌面端。

```bash
git clone https://github.com/RZfive/WorldBase.git
cd WorldBase
pnpm run electron:install
pnpm run electron:dev
```

<details>
<summary><strong>Rust CLI 与环境变量</strong></summary>

在仓库根目录运行。省略消息即可进入交互模式。

```bash
pnpm run harness:cli chat "帮我梳理这个仓库的目录结构"
```

CLI 优先读取已保存的供应商配置。没有配置时，依次检查 `ANTHROPIC_API_KEY`、`OPENAI_API_KEY`，都没有时使用开发用的模拟回复。可用 `WORLDBASE_MODEL` 指定模型，用 `ANTHROPIC_BASE_URL` 或 `OPENAI_BASE_URL` 指定服务地址。

</details>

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

[用户手册](docs/user-manual.md) · [早期桌面演示（30 秒 GIF）](docs/assets/demo.gif) · [项目结构](docs/project-structure.md) · [核心架构](docs/rust-harness-architecture.md) · [开发指南](docs/rust-harness-development.md) · [全部文档](docs/)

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
