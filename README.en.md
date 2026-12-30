<h1 align="center">
  <img src="apps/electron/public/icon.png" width="44" alt="" align="center" />
  WorldBase
</h1>

<div align="center">

[简体中文](README.md) · **English**

**An open-source AI workspace for desktop and mobile. Choose your model and keep personal chats on your device.**<br>
Build apps and edit films on your computer. Ask about a document, check expenses or consult an agent on your phone.

[Download for desktop](https://worldbase.world/en/downloads) · [Android APK (ARM64)](https://github.com/RZfive/WorldBase/releases/latest/download/app-arm64-v8a-release.apk) · iOS coming soon · [Build for iOS](#ios)

[![Apache-2.0 license](https://img.shields.io/github/license/RZfive/WorldBase)](LICENSE)
[![Latest release](https://img.shields.io/github/v/release/RZfive/WorldBase)](https://github.com/RZfive/WorldBase/releases)
[![Contributors](https://img.shields.io/github/contributors/RZfive/WorldBase)](https://github.com/RZfive/WorldBase/graphs/contributors)
[![GitHub Stars](https://img.shields.io/github/stars/RZfive/WorldBase?style=social)](https://github.com/RZfive/WorldBase)
[![Ask DeepWiki](https://img.shields.io/badge/Ask_DeepWiki-RZfive%2FWorldBase-blue)](https://deepwiki.com/RZfive/WorldBase)

[![Rust stable](https://img.shields.io/badge/Rust-stable-DEA584?logo=rust&logoColor=white)](harness-rs/)
[![Electron desktop](https://img.shields.io/badge/Electron-Desktop-47848F?logo=electron&logoColor=white)](apps/electron/)
[![Vue 3](https://img.shields.io/badge/Vue-3-4FC08D?logo=vuedotjs&logoColor=white)](apps/electron/src/renderer/)
[![Flutter mobile](https://img.shields.io/badge/Flutter-Mobile-02569B?logo=flutter&logoColor=white)](apps/mobile/)

[Quick start](#getting-started) · [Docs (中文)](docs/README.md) · [Mobile](#mobile) · [Demo](https://worldbase.world/en#features) · [Studio](#make-a-short-film-with-worldbase) · [Agent evaluation](#agent-evaluation) · [Build](#run-from-source) · [Contribute](#get-involved)

![WorldBase running a packing list beside the chat that requested it. Four of nine items are packed.](docs/assets/readme/en-workspace.webp)

<sub>Desktop v2.1.4 · Sample data · Check off items and track packing progress right beside the chat.</sub>

</div>

## Getting Started

The walkthrough below uses the desktop app. Download it for Windows, macOS (Apple silicon) or Linux from the [website](https://worldbase.world/en/downloads) or [GitHub Releases](https://github.com/RZfive/WorldBase/releases/latest). On a phone, start with the [mobile example](#mobile).

> **No API key yet?** Open **Studio → Projects → Moonlit Passage → Use template**. Drag *Looking back* to the front to see how a different opening changes the story. The template includes a first frame and three editable shot drafts. Opening it makes no model calls.

### Use the same data in an app and in chat

In a desktop build from this source, open **Launchpad** and add **Project budget**. If you already have apps installed, click **Templates** first. Record an expense, close the app, click the puzzle icon in chat and choose **Project budget → Check balance**. Ask “How much do I have left?” The app keeps its own local data. Chat requires a configured model. See the [light app guide and examples (Chinese)](docs/guides/ai-native-lightapps.md).

### Build a packing list that remembers your progress

1. **Connect your model.** Choose **Start with DeepSeek** or **Other providers** on the welcome screen, or go to **Settings → Model Providers**. Enter your provider’s API key, select a chat model that supports tool calls and save. Your provider may charge for usage.
2. **Paste this task into a new chat.** Choose **Strict** to review sensitive actions before approving them.

```text
Build a weekend hiking checklist app.
Start with three items per group
(essentials, gear and electronics).
Let me add items and check them off.
Show packing progress at the top.
Save locally and let me ask about unpacked items in chat.
```

Check off two items and refresh the preview to see if they stay checked. Then ask **“Add a toggle to show only what’s left to pack. Keep my checkmarks.”** To keep editing, open the light app in **Launchpad** and click **Edit with AI**. Full projects still support **Continue optimizing** in the context menu.

<details>
<summary>Got code but no running app?</summary>

Check that your model supports tool calls and look for pending approvals in the chat. Then ask in the same conversation, “Save the list as a local project, start it and open the preview. If it fails to start, check the logs.”

</details>

## Mobile

| Check a budget | Plan pickups with agents | Track desktop tasks |
| :---: | :---: | :---: |
| [![Discussing the shoot budget on a phone](docs/assets/readme/en-mobile-chat.webp)](docs/assets/readme/en-mobile-chat.webp) | [![Director and producer agents planning a shoot](docs/assets/readme/en-mobile-room.webp)](docs/assets/readme/en-mobile-room.webp) | [![Viewing tasks on an authorized computer](docs/assets/readme/en-mobile-tasks.webp)](docs/assets/readme/en-mobile-tasks.webp) |

<sub>Mobile v2.1.4 source build · Chinese interface with sample data · Select an image to enlarge it. The published APK may have a different interface and collaboration features.</sub>

You’re on set and the crew needs to pay for parking. Is there room in the budget? Open WorldBase on your phone, connect your model under Model Providers (模型供应商) and attach the [sample film budget](docs/assets/readme/film-budget.xlsx?raw=true). Try asking this in a new chat.

> Which two items went over budget? How much will we have left after spending another ¥40 on parking? Show the math.

Lens rental and lighting each ran ¥150 over budget. With ¥5,460 spent out of ¥6,000, you’ll have **¥500 left** after parking. [Try the example in your browser](https://worldbase.world/en/mobile).

Chat, ask about PDFs, consult agents and open mini apps without connecting to a computer. Personal chats and model settings stay on your phone. Online providers receive requests and relevant context.

- **Android** · [Download the ARM64 APK from GitHub](https://github.com/RZfive/WorldBase/releases/latest/download/app-arm64-v8a-release.apk) or choose `app-arm64-v8a-release.apk` under **Assets** in [Releases](https://github.com/RZfive/WorldBase/releases/latest).
- **iOS** · Official release coming soon. [Build from source on a Mac](#ios) to run in the simulator or sign the app for your iPhone.
- **Desktop collaboration (source builds)** · Build both apps from `main` and connect them to the same relay using the [collaboration guide (中文)](docs/mobile/mobile-workbench-plan.md). Authorize your phone on the computer to view tasks. With control permission you can also send follow-up instructions or stop a conversation.

## Make a short film with WorldBase

In *Above the Clouds*, a little robot crosses a valley to catch the sunset from a ridge. Use the same workspace to plan the shots, cut the footage, check the budget and keep track of pickups.

| Plan three shots on the canvas | Try a different cut |
| :--- | :--- |
| [![Character and valley references linked to three shots on the canvas](docs/assets/readme/en-canvas.webp)](docs/assets/readme/en-canvas.webp) | [![Previewing the robot running across a hillside in the timeline editor](docs/assets/readme/en-cut.webp)](docs/assets/readme/en-cut.webp) |
| Connect character and location references to each shot. Position the camera and lights in the 3D director view, then use that angle as your first frame. | Import your own clips, reorder and trim them, add music and play through the sequence before exporting to WebM. |

| Check costs against the spreadsheet | Schedule a Friday production report |
| :--- | :--- |
| [![Spending by category alongside the original Excel budget](docs/assets/readme/en-document.webp)](docs/assets/readme/en-document.webp) | [![A weekly production report opened from the automation run history](docs/assets/readme/en-automation.webp)](docs/assets/readme/en-automation.webp) |
| Attach the [sample film budget](docs/assets/readme/film-budget.xlsx?raw=true) to a chat. Ask “Which two items went over budget? How much is left overall?” Check cells `C4:D5`. | In **Automate**, create a weekly task. Point it to your shoot notes and ask for completed shots, pickups and next week’s plan. Try **Run now** first. Keep WorldBase running for scheduled tasks. |

<details>
<summary>Check your budget results</summary>

Lens rental and lighting each ran ¥150 over budget. The ¥300 equipment overrun was offset by savings of ¥600 on locations and ¥240 on travel. The shoot cost ¥5,460 out of ¥6,000, leaving **¥540**.

</details>

### Plan a reshoot with My companion

Select the planet in the left sidebar, then open **Activity → Summary**. The shoot has ¥540 left. Extending the lens rental for ¥300 would leave ¥240. Select the pending decision to check the quote in the original chat before you decide.

[![My companion summarizes the shoot, the remaining budget and two decisions that need attention](docs/assets/readme/en-companion.webp)](docs/assets/readme/en-companion.webp)

[Studio guide (中文)](packages/creative-canvas/README.md) · [Supported document edits (中文)](docs/guides/office-workbench-iteration.md) · [More examples and prompts](https://worldbase.world/en/use-cases/ai-project-workflow)

## Bring an agent into your existing work

| What you want to do | How to do it in WorldBase |
| --- | --- |
| Get oriented in a codebase | Open a local folder and ask the agent to map the project, edit code and run tests. For apps managed by WorldBase, it can also call live APIs, query the app database and inspect processes and logs. |
| Try an app on your phone | Right-click a running app in the Dock and choose **LAN access**. Scan the QR code on a phone connected to the same network. To move a project to another computer, export a `.twapp` from Launchpad. |
| Revise a document | Select a Word paragraph or text on a PowerPoint slide and ask AI to tighten it. Use **Review changes** to compare the draft with the original, then save a copy. In PDFs, quote selections, highlight text and add notes. |
| Repeat a browser task | Let the agent read pages, click and fill forms in the built-in browser. Save repeatable steps as a Skill and connect tools and data sources through MCP. |
| Set up a personal editor | In **Settings → Agent Workspace**, create an editing agent and choose its model, skills, tools and memory scope. Review, pin or delete entries in **Settings → Memory**. |
| Collaborate with teammates and agents | Chat and share files in [LAN groups](docs/guides/lan-online-groups.md). Invite local installations of Codex CLI, Claude Code or OpenCode. Use `@name` to delegate to a teammate’s agent. The owner approves the request before it runs. |

### Data, permissions and costs

- **Where does my work live?** Personal chats, memory and project files are stored on your computer. Online models receive requests and relevant context. You can also use a local OpenAI-compatible endpoint with tool support.
- **Does the app use the network with a local model?** The packaged desktop app checks for updates and sends a [startup report](apps/electron/src/main/app-start-report/startup-report-service.ts) with an installation ID, app version, system and hardware details. Web browsing, external tools and group chats make their own network requests.
- **Can I review actions first?** Choose **Strict** in chat to confirm sensitive actions. Creative Canvas has a separate **Review** mode for inspecting generation drafts before sending them to a model.
- **What do I need for media generation?** WorldBase is free and open source. Image, video and voice generation each require a compatible model and may incur provider charges. You can edit local clips without a generative model.

## Agent evaluation

### Three rounds on held-out tasks

WorldBase C96, Pi and OpenCode used **DeepSeek V4.1 Flash 1214 via OpenCode Go**. We checked the [model catalog](docs/evals/agent-go-model-2026-12-27.json) periodically and verified the model ID on each response. We froze the clients before selecting 17 real repository issues, 8 SQL queries and 8 multi-file office tasks. These 33 tasks were held out of this development cycle. Each client made three fresh runs per task, with at most one revision per run. First and final scores count runs out of 99. The 3/3 columns count tasks passed in every round.

| Client | First try | After ≤1 revision | First try 3/3 | Final 3/3 | Tokens | Cache hit |
|---|---:|---:|---:|---:|---:|---:|
| WorldBase C96 | 91/99 | 93/99 | 29/33 | 30/33 | 18,142,127 | 86.94% |
| Pi 0.74.2 | 84/99 | 91/99 | 23/33 | 29/33 | 12,084,920 | 86.62% |
| OpenCode 1.19.3 | 82/99 | 90/99 | 23/33 | 28/33 | 13,310,873 | 86.68% |

**WorldBase passed 30, 30 and 31 tasks on its first try across the three rounds.** On real repository issues, it passed 43/51 runs on the first try, compared with 40/51 for Pi and 37/51 for OpenCode. It passed all 24 SQL and all 24 multi-file office runs on the first try. After revisions, its overall lead was two runs over Pi and three over OpenCode. All [six remaining failures](benchmarks/results/agent-generalization.md#失分与逐题记录) involved two SymPy issues and one Gin issue.

WorldBase had a slightly higher overall cache hit rate and used **50.1% more tokens than Pi** and **36.3% more than OpenCode**. Repository issues accounted for 96.8% of WorldBase’s tokens. On those issues, cache hit rates were 87.25%, 87.47% and 87.32%, respectively.

In a separate [six-task financial spreadsheet test](benchmarks/results/agent-generalization.md#三表公式补充测试), all three went from 16/18 to 18/18. Project maintainers selected and graded the tasks. These results apply to this sample.

[Project results, repeatability and measurement details](benchmarks/results/agent-generalization.md) · [Matched runs (CSV)](docs/evals/agent-holdouts-2026-12-27.csv) · [Node.js verification](scripts/agent-matrix/holdouts.mjs) · [Portable Python audit](benchmarks/results/agent-generalization.md#离线核对包)

### Coding and office tasks used in development

The [OpenCode Go comparison on DeepSeek V4.1 Flash 1214](benchmarks/results/agent-go-1214.md#复杂交付-c93-第-1-轮) covers six clients on 20 complex coding and office tasks used during development. WorldBase C93 passed 18/20 on the first try and **20/20** after at most one revision. It used 63.8% more tokens than Pi and 19.6% fewer than OpenCode.

| Client | First try | Final | Tokens | Cache hit |
|---|---:|---:|---:|---:|
| WorldBase C93 | 18/20 | 20/20 | 634,717 | 58.05% |
| Pi | 16/20 | 19/20 | 387,491 | 56.22% |
| OpenCode | 15/20 | 19/20 | 789,755 | 74.29% |
| ZCode CLI | 17/20 | 19/20 | 977,916 | 75.19% |
| Codex CLI | 18/20 | 19/20 | 1,028,850 | 82.78% |
| Gemini CLI | 16/20 | 17/20 | 936,077 | 75.71% |

Usage counts the first fully metered run. A separate interrupted Gemini CLI run on the book store task used at least 78,168 tokens. The repeat timed out, so counting the first start leaves all pass counts unchanged.

On the 100 development tasks with 1214, C93, Pi and OpenCode passed 98, 95 and 94, using 913,545, 866,981 and 1,715,107 tokens with cache hit rates of 74.35%, 65.95% and 76.23%. On [five familiar issues in Flask, pytest and Django](benchmarks/results/agent-go-1214.md#真实仓库-c93-第-1-轮) with a 24-request limit per submission, all three passed 4/5 on the first try. After revision they scored 4/5, 5/5 and 5/5. C93 used three times as many tokens as Pi despite its 90.20% cache hit rate. C47 previously passed 5/5 on its first try. Native XLSX scores fell from 7/8 on C92 to 6/8 on C94.

On [formula submissions](benchmarks/results/agent-go-1214.md#统一公式-c93-第-1-轮), 11 of 13 clients scored 8/8, including WorldBase, OpenCode, ZCode, Codex and Gemini CLI. Crush scored 7/8 and Pi 6/8. WorldBase got all 216 recalculated cells right and used 84,608 tokens, 12.1% fewer than Pi, with a 6.80 percentage point higher cache hit rate. Aider used the fewest tokens at 38,077.

<details>
<summary>Separate provider comparison with Volcengine Ark Agent Plan 1214</summary>

The [Volcengine Ark 1214 comparison](benchmarks/results/agent-ark.md) used one model snapshot and is scored separately from OpenCode Go. On five repository issues with 24 model requests per submission, WorldBase C88 and ZCode started at 5/5. The other seven clients started at 4/5. OpenCode, Gemini CLI and Kilo Code reached 5/5 after revisions. WorldBase C90 also passed 5/5 on its first try. Its cache hit rate rose from C88’s 69.90% to 89.50%, below Pi’s 92.12%, with 27.0% more tokens than C88. This panel used Codex CLI 0.180.0.

In the [Ark workbook comparison](benchmarks/results/agent-ark-extra.md), WorldBase C91, Pi, ZCode and Codex each scored 8/8 using the shared formula submission format. OpenCode got every recalculated value right but exceeded the request limit on one task, scoring 7/8. WorldBase used 23.6% fewer tokens than Pi, with cache hit rates of 88.52% and 73.71% respectively. In a separate native XLSX run, WorldBase scored 4/8 on C91 and 8/8 on C92 after fixing duplicate imports during draft review. All 216 recalculated values matched in C92. Sampling variation may have affected this single rerun.

</details>

<details>
<summary>Earlier OpenCode Go comparison across nine clients with an unverified model revision</summary>

WorldBase C47 passed 98/100 coding and office tasks. Pi passed 94/100. WorldBase used 2.56% more tokens than Pi. Both ran again on macOS with OpenCode Go’s `deepseek-v4.1-flash`. The other seven rows retain earlier runs on the same model. These tasks informed development.

| Agent | Coding | Office | Passed | Total tokens | Cache hit rate | Uncached input |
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

The table counts the first fully metered run. Counting an interrupted OpenCode run as a failure gives 92/100. With one repeat of the original 26 tasks, WorldBase scored 124/126 and Pi 119/126. WorldBase used 1.56% more tokens than Pi. Accepting numeric IDs as strings and JSON Lines in place of a single JSON document raises Pi to 96/100. C30 previously passed 100/100. Both C47 misses were coding tasks. The [breakdown by task type](benchmarks/results/agent-capabilities.md) shows all four additional passes over Pi came from office tasks. WorldBase used 35,729 fewer tokens on office tasks and 57,505 more on coding tasks.

On a separate [rerun of six JavaScript and six office tasks](benchmarks/results/agent-unseen.md), WorldBase C47 passed 12/12 on the first submission, Pi 10/12 and OpenCode 11/12. Their cache hit rates were 68.46%, 52.70% and 71.52%, respectively. WorldBase used 43.86% more tokens than Pi. In the [original comparison, since expanded to 13 clients](benchmarks/datasets/agent-additional.md), WorldBase C35 passed 10/12 and Pi passed 12/12.

Across [three runs of the same five repository issues](benchmarks/results/agent-maintenance.md#c47-和-c49-的三轮仓库修复), WorldBase C49 passed 12/15 on the first submission and after revisions. C47 passed 10/15. Pi improved from 8/15 to 9/15 and OpenCode from 9/15 to 11/15. On the 12 runs with complete usage for all four, C49 used 5.61% more tokens than Pi, with cache hit rates of 78.90% and 78.76% respectively. The full scores include interruptions and timeouts.

On [20 complex tasks](benchmarks/results/agent-challenge.md), WorldBase C47 improved from 17/20 to 18/20 after feedback. It passed all office tasks and missed Forth and Go scoring. Pi improved from 19/20 to 20/20. OpenCode scored 20/20 in an earlier run. Cache hit rates were 58.18% for WorldBase and 74.38% for Pi.

An [independent OpenCode rerun](benchmarks/results/agent-comparison.md#opencode-独立复测) scored 96/100, with 50/50 coding and 46/50 office tasks, 1,684,451 tokens and a 77.54% cache hit rate. Its complex-task score went from 16/20 to 18/20, counting one interrupted task as a failure. It passed all eight multi-turn tasks on the first submission.

</details>

<details>
<summary>Offline tool checks for document editing, search and verification</summary>

These checks use the CLI or project runtime. Each row compares builds before and after the relevant change. The linked reports identify the builds and reproduction steps. No model was called. These checks are excluded from agent pass rates.

| Capability | Measure | Before | After |
|---|---|---:|---:|
| [Moved lines](benchmarks/results/agent-search.md#位置提示) | C96 → C97, target shown after a 1–12 line shift | 0/144 | 144/144 |
| [Larger shifts](benchmarks/results/agent-search.md#位置提示) | Separate files, 13–128 line shifts | 0/107 | 96/107 |
| [Patch receipts](benchmarks/results/agent-search.md#回执大小与查找开销) | Total bytes for 8 reversible receipts | 88,065 | 45,297 |
| [Workbooks checked cell by cell](benchmarks/results/agent-worksheets.md#三份输入的逐格核对) | Exact files, all 73,917 formulas matched | 579/600 | 588/600 |
| [Merged and hidden ranges](benchmarks/results/agent-worksheets.md#合并单元格和隐藏行列) | Selections with matching layout | — | 355/355 |
| [Workbook pagination](benchmarks/results/agent-worksheets.md#工作簿变化后的续读) | Revisions detected between reads. Each fresh read returned the new value. | 0/16 | 16/16 |
| [Long Excel cells](benchmarks/results/agent-worksheets.md#单个长单元格) | Values and formulas fully recovered in generated files. Both short controls still pass. | 0/8 | 8/8 |
| [Reviewing Excel drafts](benchmarks/results/agent-worksheets.md#回读已保存的草稿) | Full previews kept a single source record and passed layout and formula checks | 0/8 | 8/8 |
| [Excel monthly reports](benchmarks/results/agent-worksheets.md#按月写入数据和公式) | Both builds passed 24/24 reports and 1,462 recalculation checks. Size of the edit list in bytes. | 454,638 | 49,116 |
| [Word and PowerPoint](benchmarks/results/agent-paragraphs.md#公开文件核对) | Unique files with exact paragraph text and positions | 46/52 | 52/52 |
| [Drafts from existing files](benchmarks/results/agent-paragraphs.md#公开文件核对) | Unique drafts with correct text, structure and intact sources | 45/51 | 51/51 |
| [Long document reads](benchmarks/results/agent-paragraphs.md#长文档定位和续读) | Full text recovered from structured pages in synthetic files | 0/8 | 8/8 |
| [File revisions](benchmarks/results/agent-paragraphs.md#文件改动后的续读) | Paragraph changes detected between Word or PowerPoint pages | 0/16 | 16/16 |
| [Inline styles](benchmarks/results/agent-paragraphs.md) | Synthetic paragraphs with expected styles per format | 5/24 | 24/24 |
| [Hyperlinks](benchmarks/results/agent-paragraphs.md) | Correct clickable labels per format | 3/12 | 12/12 |
| [Source search](benchmarks/results/agent-search.md) | Whole function returned on first search | 45/220 | 220/220 |
| [Methods with the same name](benchmarks/results/agent-search.md#同名方法的定位) | Owning class identifiable in one search across 308 CPython files | 315/1,029 | 1,029/1,029 |
| [Scoped edits](benchmarks/results/agent-search.md#按限定名修改移动后的方法) | Only the intended method changed after a line shift. Full files checked byte for byte. | 308/308 after rereading | 308/308 by name |
| [JavaScript imports](benchmarks/datasets/agent-projects.md#保存时能否发现写错的导入) | Broken imports located with no errors on 46 valid controls | — | 46/46 |
| [pytest](benchmarks/datasets/agent-python.md#验证是否真正运行) | False successes without a regular test pass, lower is better | 42/42 | 0/42 |
| [unittest](benchmarks/datasets/agent-python.md#标准库测试与长日志) | Distinct failure sites across 31 projects | 398/481 | 481/481 |
| [Go](benchmarks/datasets/agent-compiled.md#go-崩溃位置与构建) | Panic sites located across 35 projects | 0/22 | 22/22 |
| [Rust](benchmarks/datasets/agent-compiled.md#rust-崩溃行列与忽略用例) | Panic sites located in original tests across 23 projects | 0/20 | 20/20 |
| [Go and Rust](benchmarks/datasets/agent-compiled.md#go-和-rust-空测试) | Project success reported on empty test runs across 58 projects, lower is better | 100/101 | 0/101 |
| [Java and Gradle](benchmarks/datasets/agent-compiled.md#java-与-gradle-任务) | False passes across 47 projects and six test conditions, lower is better | 142/282 | 0/282 |
| [Long test logs](benchmarks/datasets/agent-compiled.md#长日志与交付判定) | Verified Go and Rust edits allowed to finish. Both empty runs were blocked. | 4/6 | 6/6 |
| [Large Node suites](benchmarks/datasets/agent-projects.md#大型-node-测试与交付) | Passing batches cleared for delivery across 23,396 Unicode cases. All 16 negative controls were blocked. | 0/23 | 23/23 |
| [Concurrent Node launches](benchmarks/datasets/agent-projects.md#并发启动与退出码) | False successes, lower is better | 108/900 | 0/900 |

</details>

[All benchmarks](benchmarks/README.md) · [Task-level comparisons](benchmarks/results/agent-comparison.md) · [100-task report](benchmarks/results/agent-reliability.md) · [Scoring](benchmarks/METHODOLOGY.md) · [900 results](docs/evals/agent-reliability-2026-12-26/comparison-c47.csv) · [Complex tasks](benchmarks/results/agent-challenge.md) · [Repository fixes](benchmarks/results/agent-maintenance.md)

## Run from source

For desktop development, use Node.js 22, pnpm 10.33.0 and stable Rust via rustup. The first launch builds the Rust core and desktop app.

```bash
git clone https://github.com/RZfive/WorldBase.git
cd WorldBase
pnpm run electron:install
pnpm run electron:dev
```

### Terminal CLI

In **Settings → General → CLI**, select **Install WorldBase CLI** and open a new terminal. The desktop app updates the CLI it installs. Both clients share local accounts, desktop model settings and conversations by default. For a standalone installation, run the following from the repository root and add `~/.cargo/bin` to your `PATH`.

```bash
cargo install --locked --path harness-rs/crates/cli
worldbase status
worldbase models
worldbase
```

Run `worldbase` to open the full-screen TUI. **No WorldBase login is required.** Type `/` to search commands in English or Chinese, or `/next` for suggestions based on your session. Use `/provider add` to add a provider and `/m` to switch models. Use `worldbase --no-tui` for inline mode.

Use `worldbase models init ./providers.json` to create a configuration template. Edit the model and endpoint, then run `worldbase tui --config ./providers.json`. You can supply credentials via environment variables or use a keyless OpenAI Chat server on loopback.

Without an external file, the CLI picks up existing desktop providers. You can also enter a key at the hidden prompt with `worldbase models add work --model MODEL`, or set `OPENAI_API_KEY` or `ANTHROPIC_API_KEY`. Test replies require an explicit `--provider mock`.

Use `worldbase login` to open the local browser. SSH and headless sessions automatically display a one-time link. You can also use `worldbase login --headless` anywhere. Verify the safety code and approve on your phone or another computer. Sign-in completes automatically in the original terminal. Configure model credentials separately.

```bash
worldbase --plan "Explore the repository and propose a plan"
worldbase resume --last
( echo "Review these changes" && git diff ) | worldbase exec --json -
```

Type `/` to browse commands. Tab completes `@paths` while editing and adds instructions during a run. Press Esc to interrupt. See the [terminal guide (Chinese)](docs/guides/cli.md) for desktop integration, permissions, session branches and JSON events.

### iOS

The official iOS release is coming soon. To build it yourself, install Xcode, CocoaPods, Flutter 3.41.x, Python 3, pnpm and Rust via rustup on macOS. Clone the repo and run these commands from the root. You can skip the desktop setup.

```bash
(cd apps/mobile && flutter pub get)
rustup target add aarch64-apple-ios-sim
pnpm run dev:ios
```

These commands use an iOS simulator on an Apple silicon Mac with a simulator runtime installed. For a **physical iPhone**, install the device target with `rustup target add aarch64-apple-ios` instead, then run `pod install` in `apps/mobile/ios`. Open `Runner.xcworkspace` in Xcode. Under Runner → Signing & Capabilities, select your team and a unique bundle identifier. Select your connected iPhone and run. [Mobile development notes (中文)](apps/mobile/README.md)

<details>
<summary><strong>Android, Flutter preview and tests</strong></summary>

Use Flutter 3.41.x for mobile development. Android requires Android Studio, the SDK and NDK, and `rustup target add aarch64-linux-android`.

```bash
pnpm run dev:android    # Android device or emulator
pnpm run dev:macos      # Preview the Flutter client on macOS
```

Choose the tests relevant to your changes.

```bash
pnpm run harness:check   # Rust formatting and tests, Electron type checks and tests
pnpm run test:rust       # Rust workspace tests
pnpm run test:flutter    # Mobile FFI build and Flutter tests
pnpm run test:e2e:macos  # Flutter end-to-end tests on macOS
```

</details>

### Architecture and docs

Desktop, mobile and CLI share the [Rust harness](HARNESS.md). Each client exposes the tools its environment supports.

| Directory | Responsibility |
| --- | --- |
| [apps/electron](apps/electron/) | Electron and Vue 3 desktop workspace, app runtime, browser and native integrations |
| [harness-rs](harness-rs/) | Agent loop, providers, tools, permissions, SQLite sessions and memory, scheduling, MCP and CLI |
| [apps/mobile](apps/mobile/) | Flutter client running the Rust core in-process through Dart FFI |
| [packages](packages/) | Plugin SDK and built-in studio with a PixiJS canvas and Three.js director view |

[User manual](docs/guides/user-manual.md) · [Earlier desktop demo (30s GIF)](docs/assets/demo.gif) · [Project layout](docs/development/project-structure.md) · [Core architecture](docs/architecture/rust-harness-architecture.md) · [Development guide](docs/development/rust-harness-development.md) · [All docs](docs/README.md)

## Get involved

If WorldBase helped you build something you keep coming back to, **[star the project on GitHub](https://github.com/RZfive/WorldBase)**. Share what you made, report a bug or suggest a feature in [Issues](https://github.com/RZfive/WorldBase/issues).

[Contributing](CONTRIBUTING.en.md) · [Report a vulnerability privately](SECURITY.md) · [Apache-2.0](LICENSE) · [Third-party notices](THIRD-PARTY-NOTICES.md)

Thanks to everyone who has contributed. WorldBase supports the [LINUX DO](https://linux.do) community.

<a href="https://github.com/RZfive/WorldBase/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=RZfive/WorldBase" alt="WorldBase contributors" />
</a>

<details>
<summary>Star History</summary>

<a href="https://star-history.com/#RZfive/WorldBase&amp;Date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=RZfive/WorldBase&amp;type=Date&amp;theme=dark" />
    <img alt="WorldBase stars over time" src="https://api.star-history.com/svg?repos=RZfive/WorldBase&amp;type=Date" />
  </picture>
</a>

</details>
