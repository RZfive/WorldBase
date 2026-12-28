# WorldBase 发版

一版一份 [Markdown 模板](TEMPLATE.md)。维护者推送版本标签后，从 Actions 摘要打开审核页，点击一次「确认发布并同步 GitHub」。官网、桌面更新和 GitHub Release 使用同一份双语文案。

## 准备下一个版本

1. 在仓库根目录执行 `pnpm bump X.Y.Z`，将 X.Y.Z 换成实际版本。复制 [TEMPLATE.md](TEMPLATE.md) 到 `docs/releases/vX.Y.Z.md`，也可直接让模型按下面的提示生成。已有的 [v1.7.14](v1.7.14.md) 可以作为成稿参考。
2. 执行 `pnpm release:preview vX.Y.Z` 预览双语 Release。将文档、版本文件和本次要发布的代码一起提交到准备发布的分支。
3. 执行 **`pnpm release:tag`**。命令从当前提交读取版本，检查已跟踪文件没有未提交改动、四处版本一致、文档已提交且符合模板，然后只向 `origin` 推送这个标签。不会推送分支、其他标签，也不会覆盖旧标签。可先执行 `pnpm release:tag --dry-run` 离线校验。
4. 等待 **Release** 工作流完成。在任务摘要点击「在 Admin 确认发布」，核对文案和文件，点击 **确认发布并同步 GitHub**。也可以在 [Admin 版本发布](https://api.worldbase.world/releases) 按版本和提交选择「审核发布」。打开链接只会预览。

### 给模型的提示词

> 读取根目录 package.json 的 version，按 docs/releases/TEMPLATE.md 的顺序生成 docs/releases/vX.Y.Z.md。X.Y.Z 使用当前版本。找到上一个正式版本的标签，查看从该标签到本次发布提交的实际代码差异、测试和使用说明。只写有依据、用户能体验的变化。用简体中文和自然英文分别写标题、简短摘要和更新详情。两种语言的要点、顺序、平台限制和操作路径保持一致。详情每行用一个短横线加空格开头，可按功能用独占一行的粗体小标题分组。保留模板规定的各级标题，替换所有占位符。不确定发布日期就删掉日期整行。不要写内部任务号、密钥、未上线能力、注释或代码围栏。生成后运行 pnpm release:preview vX.Y.Z 校验并修正错误，把文档留给我审核，不执行提交或推送。

## 文档如何映射

| 简体中文 / English | Admin 字段 | GitHub Release |
| --- | --- | --- |
| 标题 / Title | `headlineZh`、`headlineEn` | 各语言段落的标题 |
| 摘要 / Summary | `summaryZh`、`summaryEn` | 标题下的介绍 |
| 详情 / Details | `notesZh`、`notesEn` | Markdown 分组和列表 |
| 可选的 YYYY-MM-DD | `publishedAt`，省略时由审核表单填入当天 | 如有日期则放在正文开头 |

- 一级标题是 `# WorldBase vX.Y.Z`，也是 GitHub Release 的名称。文件名、标题、标签和项目版本必须匹配。模板中的章节名称及顺序固定，日期只用于展示和排序，不会定时发布。
- 每种语言的标题一行，最多 300 字符，摘要最多 4000 字符。详情至少一条，最多 100 条，单条最多 4000 字符，合计最多 40000 字符。双语 Release 正文合计最多 64000 字符。
- Admin 按行保存更新点，每个分组下的条目会显示为「组名 · 更新内容」。GitHub 默认保留原文的粗体、代码和分组。审核时修改文案，GitHub 会按最终表单重新生成双语列表。修改不会回写标签中的文档。

## 构建和重试

- 四端安装包随 GitHub Release 提供。Admin 同时接收三个桌面安装包和三个已验签热更新包。Android APK 只在 GitHub 分发，热更新包只发往 Admin。
- 缺文档、版本不符、字段为空或遗留模板占位符都会在打包前失败。修正文档并提交后，用新的版本标签发布。只重跑原工作流仍会读取原提交。
- 网络中断时重跑失败的任务。GitHub 会复用校验通过的附件，Admin 会复用同次运行已传完的文件。草稿内容或文件冲突时先核对原草稿和提交，工作流不会覆盖已发布版本。
- 若旧版工作流的 `gh release create` 返回 403，先核对标签提交和发布作业的 `contents: write`。构建期间默认分支的工作流有改动时，显式传 `--target` 可能触发 [GitHub 的额外权限检查](https://docs.github.com/en/rest/releases/releases#create-a-release)。新版仅使用已存在的标签，并在操作附件前重新校验提交。恢复旧任务时，可在该标签的检出目录运行 `node scripts/release-notes.mjs vX.Y.Z`，将首行去掉 `# ` 作为标题，其余作为正文。在 GitHub 选择原标签保存草稿，核对提交后选择 **Re-run failed jobs**。待 Admin 复核附件后再公开。
- 如果 Admin 报 GitHub 校验失败，官网和客户端尚未发布。核对令牌、标签、草稿和附件后重新确认。如果已出现「GitHub 待同步」，点击「重试同步 GitHub」即可，无需重打标签或再发一次客户端。
- 首次启用先完成[服务端配置](../development/desktop-hot-update-design.md#46-actions-上传admin-确认发布)。未配置 Admin 同步的仓库仍可在 GitHub 手动公开双语草稿。

在仓库根目录运行 `pnpm test:release` 可离线测试模板、打标签、草稿和上传流程。
