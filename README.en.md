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

[Quick start](#getting-started) · [Mobile](#mobile) · [Demo](https://worldbase.world/en#features) · [Studio](#make-a-short-film-with-worldbase) · [Build](#run-from-source) · [Contribute](#get-involved)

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
