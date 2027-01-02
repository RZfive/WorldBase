# WorldBase 文档

[项目首页](../README.md) · [English](../README.en.md) · [贡献指南](../CONTRIBUTING.md) · [Agent 评测](../benchmarks/README.md)

第一次使用 WorldBase，可以从[用户手册](guides/user-manual.md)开始。准备改代码，可以先读[仓库结构](development/project-structure.md)和[本地构建步骤](../README.md#从源码运行)。

## 使用指南

| 想做什么 | 从这里开始 |
|---|---|
| 在终端使用 Agent、接入自己的模型 | [CLI 与全屏 TUI](guides/cli.md) · [外部供应商配置示例](examples/providers.example.json) |
| 创建和调用轻应用 | [轻应用指南](guides/ai-native-lightapps.md) · [拍摄日程示例](examples/shoot-days.wbapp.json) |
| 处理文档、编辑选区 | [文档工作区](guides/office-workbench-iteration.md) · [草稿架构](architecture/document-edit-draft-architecture.md) |
| 邀请同事和 Agent | [在线群组](guides/lan-online-groups.md) · [分级协作与本机 CLI](agents/agent-swarm-workspace.md) |
| 管理多台电脑、账号群与跨设备同步 | [账号与设备](guides/worldbase-connect.md) · [联调与上线](development/worldbase-connect.md) · [P1 验收记录](development/worldbase-connect-production.md) |
| 用手机连接电脑 | [移动工作台](mobile/mobile-workbench-plan.md) · [外网连接方案](mobile/mobile-remote-connectivity-plan.md) · [移动端构建](../apps/mobile/README.md) |
| 设置电脑操作权限 | [macOS 辅助功能与屏幕录制](guides/macos-computer-use-permissions.md) |

## Agent 与自动化

- [分级协作工作区](agents/agent-swarm-workspace.md)介绍如何邀请本机 Codex、Claude Code 或 OpenCode，以及如何审批、查看和验收交付。另有[协作演示 HTML](examples/worldbase-swarm.html)。
- [Bot 模式](agents/bot-mode.md)说明如何持续处理任务。[工具说明](agents/ai-agent-tools.md)列出可用操作。
- [模型输出与执行限制](agents/model-output-limits.md)列出单次输出、上下文压缩、工具结果和 Bot 停止条件的配置位置。
- [缓存与用量核验](agents/opencode-cache.md)介绍怎样定位缓存变化。[评测中心](../benchmarks/README.md)提供客户端对比、样本范围和原始记录。

## 开发与架构

| 主题 | 文档 |
|---|---|
| 代码入口 | [项目结构](development/project-structure.md) · [系统架构](architecture/architecture.md) · [Rust Harness 概览](../HARNESS.md) |
| Agent 执行 | [Rust 开发指南](development/rust-harness-development.md) · [核心架构](architecture/rust-harness-architecture.md) · [协作与 Bot](architecture/agent-room-bot-architecture.md) |
| 记忆与上下文 | [本地记忆、归纳与撤回](architecture/local-memory.md) · [记忆实测](../benchmarks/results/local-memory.md) · [压缩实现](architecture/context-compression-implementation.md) · [共享记忆与向量索引](architecture/shared-memory-embedding-architecture.md) · [记忆整理设计](architecture/memory-user-model-and-consolidation-design.md) |
| 应用与扩展 | [应用能力平台](architecture/application-capability-platform-architecture.md) · [Lua 插件](development/lua-plugins.md) · [创作画布](../packages/creative-canvas/README.md) |
| 桌面与网页 | [会话性能](development/desktop-chat-performance.md) · [网页工具路由](architecture/web-capability-router-design.md) |
| 发布维护 | [热更新设计](development/desktop-hot-update-design.md) · [跨仓更新契约](development/desktop-update-dual-repo-contract.md) · [发版流程](releases/README.md) · [双语模板](releases/TEMPLATE.md) · [v1.7.14](releases/v1.7.14.md) |

## 设计与历史记录

[设计归档](archive/README.md)收录早期需求、提案和实施计划。查找实验版本、失败记录或旧基线，参阅[评测归档](../benchmarks/archive/README.md)。

新增文档请放在相应主题目录，并在本页或对应的专题索引中添加链接。评测结果和复现步骤统一收录在 [benchmarks](../benchmarks/README.md)。
