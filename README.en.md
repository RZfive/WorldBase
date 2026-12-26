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

[Quick start](#getting-started) · [Mobile](#mobile) · [Demo](https://worldbase.world/en#features) · [Studio](#make-a-short-film-with-worldbase) · [Agent evaluation](#agent-evaluation) · [Build](#run-from-source) · [Contribute](#get-involved)

![WorldBase running a packing list beside the chat that requested it. Four of nine items are packed.](docs/assets/readme/en-workspace.webp)

<sub>Desktop v1.7.12 · Sample data · Check off items and track packing progress right beside the chat.</sub>

</div>

## Getting Started

The walkthrough below uses the desktop app. Download it for Windows, macOS (Apple silicon) or Linux from the [website](https://worldbase.world/en/downloads) or [GitHub Releases](https://github.com/RZfive/WorldBase/releases/latest). On a phone, start with the [mobile example](#mobile).

> **No API key yet?** Open **Studio → Projects → Moonlit Passage → Use template**. Drag *Looking back* to the front to see how a different opening changes the story. The template includes a first frame and three editable shot drafts. Opening it makes no model calls.

### Use the same data in an app and in chat

In a desktop build from this source, open **Launchpad** and add **Project budget**. If you already have apps installed, click **Templates** first. Record an expense, close the app, click the puzzle icon in chat and choose **Project budget → Check balance**. Ask “How much do I have left?” The app keeps its own local data. Chat requires a configured model. See the [light app guide and examples (Chinese)](docs/ai-native-lightapps.md).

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

<sub>Source build · Chinese interface with sample data · Select an image to enlarge it. The published APK may have a different interface and collaboration features.</sub>

You’re on set and the crew needs to pay for parking. Is there room in the budget? Open WorldBase on your phone, connect your model under Model Providers (模型供应商) and attach the [sample film budget](docs/assets/readme/film-budget.xlsx?raw=true). Try asking this in a new chat.

> Which two items went over budget? How much will we have left after spending another ¥40 on parking? Show the math.

Lens rental and lighting each ran ¥150 over budget. With ¥5,460 spent out of ¥6,000, you’ll have **¥500 left** after parking. [Try the example in your browser](https://worldbase.world/en/mobile).

Chat, ask about PDFs, consult agents and open mini apps without connecting to a computer. Personal chats and model settings stay on your phone. Online providers receive requests and relevant context.

- **Android** · [Download the ARM64 APK from GitHub](https://github.com/RZfive/WorldBase/releases/latest/download/app-arm64-v8a-release.apk) or choose `app-arm64-v8a-release.apk` under **Assets** in [Releases](https://github.com/RZfive/WorldBase/releases/latest).
- **iOS** · Official release coming soon. [Build from source on a Mac](#ios) to run in the simulator or sign the app for your iPhone.
- **Desktop collaboration (source builds)** · Build both apps from `main` and connect them to the same relay using the [collaboration guide (中文)](docs/mobile-workbench-plan.md). Authorize your phone on the computer to view tasks. With control permission you can also send follow-up instructions or stop a conversation.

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

[Studio guide (中文)](packages/creative-canvas/README.md) · [Supported document edits (中文)](docs/office-workbench-iteration.md) · [More examples and prompts](https://worldbase.world/en/use-cases/ai-project-workflow)

## Bring an agent into your existing work

| What you want to do | How to do it in WorldBase |
| --- | --- |
| Get oriented in a codebase | Open a local folder and ask the agent to map the project, edit code and run tests. For apps managed by WorldBase, it can also call live APIs, query the app database and inspect processes and logs. |
| Try an app on your phone | Right-click a running app in the Dock and choose **LAN access**. Scan the QR code on a phone connected to the same network. To move a project to another computer, export a `.twapp` from Launchpad. |
| Revise a document | Select a Word paragraph or text on a PowerPoint slide and ask AI to tighten it. Use **Review changes** to compare the draft with the original, then save a copy. In PDFs, quote selections, highlight text and add notes. |
| Repeat a browser task | Let the agent read pages, click and fill forms in the built-in browser. Save repeatable steps as a Skill and connect tools and data sources through MCP. |
| Set up a personal editor | In **Settings → Agent Workspace**, create an editing agent and choose its model, skills, tools and memory scope. Review, pin or delete entries in **Settings → Memory**. |
| Collaborate with teammates and agents | Chat and share files in [LAN groups](docs/lan-online-groups.md). Invite local installations of Codex CLI, Claude Code or OpenCode. Use `@name` to delegate to a teammate’s agent. The owner approves the request before it runs. |

### Data, permissions and costs

- **Where does my work live?** Personal chats, memory and project files are stored on your computer. Online models receive requests and relevant context. You can also use a local OpenAI-compatible endpoint with tool support.
- **Does the app use the network with a local model?** The packaged desktop app checks for updates and sends a [startup report](apps/electron/src/main/app-start-report/startup-report-service.ts) with an installation ID, app version, system and hardware details. Web browsing, external tools and group chats make their own network requests.
- **Can I review actions first?** Choose **Strict** in chat to confirm sensitive actions. Creative Canvas has a separate **Review** mode for inspecting generation drafts before sending them to a model.
- **What do I need for media generation?** WorldBase is free and open source. Image, video and voice generation each require a compatible model and may incur provider charges. You can edit local clips without a generative model.

## Agent evaluation

### Repairing existing projects

**WorldBase C39 passed four of five issues on the first attempt and four after a revision. Pi went from four to five.** Both clients resolved the Flask issue and two Django issues. WorldBase used 62.6% of its tokens on the pytest multiple inheritance issue. The first attempt left the source unchanged and the revised code failed independent tests.

All nine clients used OpenCode Go’s `deepseek-v4.1-flash`, with up to ten model requests per attempt and no cumulative token cap. These five local adaptations of SWE-bench Verified cover 233 checks in three Python repositories. The small sample limits generalization.

[Client results and individual records](docs/agent-maintenance.md) · [Multi-step work](docs/agent-depth.md) · [New cases and retests](docs/agent-unseen.md)

### Multi-file work and complex programming

**WorldBase C35 passed 16/20 on its first submission and 19/20 after feedback. Pi reached 18/20 and 20/20.** OpenCode passed all 20 on its first submission. WorldBase finished all office tasks. In Go scoring, its revision changed only an error message and continued to reject an occupied position.

| Agent | First | Coding final | Office final | Final | Fixed/feedback | Total tokens | Cache hits |
|---|---:|---:|---:|---:|---:|---:|---:|
| WorldBase | 16/20 | 9/10 | 10/10 | 19/20 | 3/4 | 706,410 | 59.52% |
| Pi | 18/20 | 10/10 | 10/10 | 20/20 | 2/2 | 398,661 | 59.50% |
| OpenCode | 20/20 | 10/10 | 10/10 | 20/20 | — | 604,237 | 78.91% |
| ZCode CLI | 19/20 | 10/10 | 10/10 | 20/20 | 1/1 | 831,363 | 68.89% |
| Codex CLI | 16/20 | 9/10 | 10/10 | 19/20 | 3/3 | 979,364 | 78.18% |
| Gemini CLI | 14/20 | 5/10 | 10/10 | 15/20 | 1/1 | — | — |
| Kilo Code | 19/20 | 10/10 | 10/10 | 20/20 | 1/1 | 683,971 | 69.82% |
| Qwen Code | 17/20 | 10/10 | 10/10 | 20/20 | 3/3 | 654,901 | 73.21% |
| Kimi Code | 18/20 | 9/10 | 10/10 | 19/20 | 1/2 | 728,970 | 65.90% |

Ten coding tasks and ten office tasks used OpenCode Go’s `deepseek-v4.1-flash`. Each submission had 360 seconds. Both submissions shared 180,000 tokens per task. Totals include failures and revisions. Two Gemini CLI timeouts have incomplete usage. The other seven clients retain their original runs under these rules.

[Method and failures](docs/agent-challenge.md) · [All 180 task records](docs/evals/agent-challenge-2026-12-26/comparison-c35.csv) · [Offline checks](scripts/agent-matrix/hard-report.mjs)

### 100 tasks on the same model

**WorldBase C30 passed 100/100 on first submission, 50/50 in coding and 50/50 in office work.** Pi passed 98/100. Both used `deepseek-v4.1-flash` through OpenCode Go. WorldBase had a 7.05 percentage point higher cache hit rate, 53,480 fewer uncached input tokens and 6.61% more total tokens.

Measured on macOS on December 26, 2026. All clients used the same model and tasks, with 180 seconds, 10 requests and 60,000 tokens per task, capped at 8,192 output tokens per request. We checked saved files and isolated tests. The first fully metered attempt counts, including failures and overruns. WorldBase and Pi ran together. The other seven use their original measured cohorts. Counting one interrupted OpenCode run as a failure gives 92/100.

| Agent | Coding | Office | Passed | Total tokens | Cache hit rate | Uncached input |
|---|---:|---:|---:|---:|---:|---:|
| WorldBase | 50/50 | 50/50 | 100/100 | 894,142 | 72.91% | 209,669 |
| Pi 0.74.2 | 50/50 | 48/50 | 98/100 | 838,739 | 65.87% | 263,149 |
| OpenCode 1.19.3 | 48/50 | 45/50 | 93/100 | 1,692,825 | 76.56% | 372,258 |
| ZCode CLI 0.18.0 | 48/50 | 48/50 | 96/100 | 1,532,147 | 77.91% | 311,137 |
| Codex CLI 0.175.0 | 49/50 | 48/50 | 97/100 | 3,489,331 | 87.06% | 436,565 |
| Gemini CLI 0.74.1 | 47/50 | 44/50 | 91/100 | 2,613,818 | 75.85% | 593,845 |
| Kilo Code 7.11.3 | 48/50 | 46/50 | 94/100 | 2,400,203 | 74.67% | 583,645 |
| Qwen Code 0.31.1 | 49/50 | 48/50 | 97/100 | 1,688,194 | 79.21% | 330,323 |
| Kimi Code 2.11.0 | 49/50 | 49/50 | 98/100 | 1,994,423 | 69.49% | 580,543 |

**Limits**　Pi also scores 100/100 if stringified numeric IDs and JSON Lines in place of one JSON document are accepted. Including a second run of the original 26 tasks gives WorldBase 125/126 and Pi 123/126, with 4.87% more tokens for WorldBase. WorldBase missed a sorting task on the repeat. These tasks informed development. Sampling and cache conditions vary across runs.

C30 also passed all 17 delivery checks across 11 desktop conversation scenarios, including mid-run corrections, document handoffs, project revisions and repeated dispatch changes.

[Method and misses (中文)](docs/agent-reliability.md) · [900 task results](docs/evals/agent-reliability-2026-12-26/comparison-c30.csv) · [Desktop traces](docs/evals/agent-desktop-c30-2026-12-26.jsonl) · [Offline verification](scripts/agent-matrix/reliability.mjs)

<details>
<summary>Historical C21 results on two runs of the original 26 tasks</summary>

**WorldBase C21 passed 52/52 attempts. Pi passed 48/52.** Both used `deepseek-v4.1-flash` through OpenCode Go. WorldBase used 1.68% fewer tokens and recorded a 3.47 percentage point higher cache hit rate. The original tasks informed development. The table counts both runs, including retries and failed attempts.

| Agent | Coding | Office | Passed | Total tokens | Cache hit rate | Uncached input |
|---|---:|---:|---:|---:|---:|---:|
| WorldBase | 24/24 | 28/28 | 52/52 | 459,633 | 69.02% | 124,054 |
| Pi 0.74.2 | 22/24 | 26/28 | 48/52 | 467,510 | 65.55% | 142,346 |

WorldBase used 9,719 fewer tokens on coding and 1,842 more on office tasks. Its cache hit rate exceeded Pi’s in both categories. The separate [handoff and date range checks](docs/evals/agent-reliability-2026-12-26/controls-c21.jsonl) passed 12/12.

[Method, earlier builds and failures (中文)](docs/agent-reliability.md) · [Both measured runs](docs/evals/agent-reliability-2026-12-26/paired-c21.jsonl) · [Recompute offline](scripts/agent-matrix/reliability.mjs)

</details>

<details>
<summary>Original nine-agent comparison on 26 tasks</summary>

On December 26, 2026, we tested nine agents and an earlier WorldBase build on macOS using `deepseek-v4.1-flash` through OpenCode Go. Each score uses one fully metered attempt per task, graded on saved files and hidden tests. We capped each response at 8,192 output tokens. Attempts above 60,000 total tokens failed and still counted toward usage.

This first comparison used WorldBase V25, which passed 25/26 tasks, two more than Pi in that run, with 6.82% fewer tokens. The table preserves all the original scores.

| Agent | Coding | Office | Passed | Total tokens | Cache hit rate | Uncached input |
|---|---:|---:|---:|---:|---:|---:|
| **WorldBase** | 11/12 | 14/14 | 25/26 | 217,236 | 65.02% | 66,728 |
| Pi 0.74.2 | 12/12 | 11/14 | 23/26 | 233,146 | 64.94% | 74,212 |
| OpenCode 1.19.3 | 11/12 | 12/14 | 23/26 | 434,847 | 75.66% | 96,701 |
| ZCode CLI 0.18.0 | 12/12 | 14/14 | 26/26 | 433,171 | 75.15% | 95,986 |
| Codex CLI 0.175.0 | 11/12 | 12/14 | 23/26 | 946,300 | 87.53% | 114,043 |
| Gemini CLI 0.74.1 | 10/12 | 13/14 | 23/26 | 726,416 | 77.50% | 148,342 |
| Kilo Code 7.11.3 | 10/12 | 13/14 | 23/26 | 629,323 | 74.07% | 154,741 |
| Qwen Code 0.31.1 | 12/12 | 14/14 | 26/26 | 459,852 | 78.14% | 93,650 |
| Kimi Code 2.11.0 | 12/12 | 14/14 | 26/26 | 546,093 | 70.51% | 149,552 |
| WorldBase `3d218437` | 10/12 | 13/14 | 23/26 | 401,562 | 63.97% | 125,525 |

Totals include input and output, counting cached tokens once. Hit rate is cached input divided by total input across requests. This small sample combines subsets of HumanEval, MBPP and SpreadsheetBench with local tasks. Spreadsheet scoring checks values only. Each CLI retains its own prompts and tools. A protocol adapter connects Gemini CLI to the same model. We reran one Gemini CLI task after a [timeout with incomplete usage](docs/evals/agent-matrix-incomplete-2026-12-26.jsonl). Results do not measure default models or establish official rankings.

[Method and failures (中文)](docs/agent-matrix.md) · [Task and request records](docs/evals/agent-matrix-26-2026-12-26.jsonl) · [Recompute the table offline](scripts/agent-matrix/published.mjs)

</details>

## Run from source

For desktop development, use Node.js 22, pnpm 10.33.0 and stable Rust via rustup. The first launch builds the Rust core and desktop app.

```bash
git clone https://github.com/RZfive/WorldBase.git
cd WorldBase
pnpm run electron:install
pnpm run electron:dev
```

<details>
<summary><strong>Rust CLI and environment variables</strong></summary>

Run from the repository root. Omit the message for an interactive session.

```bash
pnpm run harness:cli chat "Walk me through the structure of this repository"
```

The CLI uses the saved provider configuration first. Otherwise it checks `ANTHROPIC_API_KEY`, then `OPENAI_API_KEY`, and falls back to mock replies for development. Set `WORLDBASE_MODEL` to select a model and `ANTHROPIC_BASE_URL` or `OPENAI_BASE_URL` to override the endpoint.

</details>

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

[User manual](docs/user-manual.md) · [Earlier desktop demo (30s GIF)](docs/assets/demo.gif) · [Project layout](docs/project-structure.md) · [Core architecture](docs/rust-harness-architecture.md) · [Development guide](docs/rust-harness-development.md) · [All docs](docs/)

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
