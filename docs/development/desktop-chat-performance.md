# Desktop chat switching and permission snapshots

## macOS permission checks

- Electron reads Screen Recording and Accessibility status once in `setupIPC`, after `app.whenReady` and before creating renderer windows.
- `permissions:getComputerUse` returns the cached Electron snapshot. Conversation and provider changes, ordinary focus events and settings navigation do not trigger native checks. There is no timer or polling.
- Only setup and opted-in actions call `permissions:refreshComputerUse`. The dialog checks on mount, while regaining focus and on manual refresh, then removes its focus listener on close. Enabling computer use and submitting an opted-in turn also verify access. When Electron has both grants, an already-running app-server can report grants that have yet to take effect via `permissions.computerUse`.
- Each permission button opens its own System Settings pane. Screen Recording registration uses `desktopCapturer.getSources` with zero-size thumbnails and no icons. Opening Settings, dragging the app and enumerating sources never imply approval.
- The chat opt-in is scoped to the current conversation. Only the stream that started with computer access can be stopped from the background computer-use notice. Ordinary turns do not acquire access when the user changes the toggle later.
- Screen and Accessibility probe failures are logged independently. Startup diagnostics include the running application path and packaged/development mode. Packaged-app recovery and signing instructions are in `docs/guides/macos-computer-use-permissions.md`.
- This is a UI-status policy, not a bypass of actual tool permissions. The native screenshot/input backend still enforces OS permissions when those tools are used.

## Conversation persistence

`ChatHistoryStore` is an asynchronous client for one serialized Node worker. The worker owns JSON parsing, file access, serialization and indexing; these operations must not be moved back into Electron's main thread.

- Existing `conversations/<id>.json` histories remain readable without migration.
- The sidebar summary index is built once per process and kept in memory. Save, metadata update, rename and delete update only the affected entry.
- Provider/model/auth/reasoning/temperature/agent selection uses `conversations:updateMetadata`, a validated, metadata-only IPC payload. It never includes messages, screenshots or document contents.
- Pending metadata lives in `conversations/metadata/<id>.json`. Warm metadata updates do not read or rewrite the large history file. Reads overlay this small file on the history; the next content save folds it into the main JSON atomically and removes the sidecar. Keep the whole `conversations` directory when backing up data.
- Writes use temporary files plus rename. The worker serializes changes, and shutdown drains accepted writes before terminating it. Worker failure/timeout is reported instead of silently falling back to synchronous main-thread IO.
- Save responses include the affected summary so the renderer need not reload the entire sidebar.

Conversation navigation selects from the already-loaded provider catalog. Startup/settings events refresh that catalog. Navigation versions discard stale responses, including loads completing after a new chat was created. Leaving a streaming chat keeps references and its metadata context rather than immediately serializing its messages.

## Build and tests

`apps/electron/scripts/build-main.mjs` produces `dist-electron/electron/chat-history-worker.cjs` alongside both ESM and bytecode main entries. The existing Electron Builder file glob includes this worker. Rebuild **main, preload and renderer** and restart the application to load this change.

```sh
pnpm --dir apps/electron test:computer-use-permissions
pnpm --dir apps/electron test:renderer-navigation
pnpm electron:typecheck
pnpm electron:test
pnpm --dir apps/electron build
pnpm --dir apps/electron build:electron
```

Tests cover cached status reads, explicit permission checks, metadata-only payloads and disk writes, summary-cache read counts, legacy histories, sidecar recovery/folding, worker shutdown/failure/timeout, event-loop liveness during indexing, cached provider selection, navigation races and hidden message-list layout. These tests verify the work removed from switching paths; they are not a substitute for frame-time measurements in a running UI.
