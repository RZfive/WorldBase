// A review tripwire, not a runtime sandbox. Additions should use an existing
// policy adapter. New trusted OS adapters need separate tests and review.
import fs from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'
const allowed = {
  // Rust starts. Counts include inline fixtures to avoid parsing cfg syntax.
  'cli/src/account.rs': 3, // fixed OAuth browser handoff
  'cli/src/chat.rs': 1,
  'coding/src/lsp_client.rs': 1,
  'core/src/agent.rs': 1, // tests
  'core/src/agent/coding_checks.rs': 2, // tests
  'exec/src/lib.rs': 1,
  'exec/src/sandbox/git.rs': 1,
  'exec/src/sandbox/mac.rs': 1,
  'exec/src/sandbox/mod.rs': 1,
  'exec/src/sandbox/mxc.rs': 1,
  'exec/src/sandbox/sequence.rs': 1, // fixed positional-argument dispatcher for read-only sequences
  'exec/src/sandbox/query.rs': 2, // mutually exclusive Unix and Windows read-only executors
  'mcp-client/src/lib.rs': 2,
  'project-runtime/src/control.rs': 4,
  'project-runtime/src/lib.rs': 7,
  'project-runtime/src/preview_bridge.rs': 2,
  'project-runtime/src/preview_data.rs': 1, // tests: rejected preview command, never spawned
  'tools/src/compat_tools.rs': 2,
  'tools/src/computer_use/backend.rs': 6, // fixed, separately approved OS adapters
  // Electron host services and designated sandbox clients
  'electron/main-process/project-open.ts': 1, // user-opened known editors
  'electron/main-process/rust-harness-client.ts': 1,
  'electron/main-process/terminal/terminal-manager.ts': 1,
  'src/main/app-start-report/startup-report-service.ts': 1,
  'src/main/app-update/update-service.ts': 1,
  'src/main/long-term-goals/bot-acceptance.ts': 1,
  'src/main/system-capabilities/agent-sandbox.ts': 3, // version, sandbox probe, Taskkill
  'src/main/system-capabilities/shell-path.ts': 1,
  'src/main/local-agents/runtime.ts': 1,
  'src/main/local-agents/codex-sessions.ts': 1
}
const found = {}
function inspect (root, directory, extension, pattern) {
  for (const entry of fs.readdirSync(path.join(root, directory), { withFileTypes: true })) {
    if (entry.name === 'tests' || entry.name === 'tests.rs' || entry.name === 'target') continue
    const name = directory ? directory + '/' + entry.name : entry.name
    if (entry.isDirectory()) inspect(root, name, extension, pattern)
    if (!entry.isFile() || !name.endsWith(extension)) continue
    const text = fs.readFileSync(path.join(root, name), 'utf8').replace(/^\s*(?:\/\/|\*).+$/gm, '')
    const count = text.match(pattern)?.length || 0
    if (count) found[name] = count
  }
}
inspect('harness-rs/crates', '', '.rs', /\bCommand\s*::\s*new\s*\(/g)
for (const folder of ['electron', 'src/main']) {
  inspect('apps/electron', folder, '.ts', /\b(?:spawn|spawnSync|execFileSync|execFile|execSync|fork)\s*\(/g)
}
for (const [file, count] of Object.entries(found)) {
  assert.ok(count <= (allowed[file] || 0), 'Unreviewed execution site in ' + file + ' (' + count + ')')
}
for (const file of ['cli/src/chat.rs', 'coding/src/lsp_client.rs', 'mcp-client/src/lib.rs', 'tools/src/compat_tools.rs', 'project-runtime/src/lib.rs', 'project-runtime/src/control.rs']) {
  const gate = file.endsWith('/control.rs') ? 'super::project_output(command, root, super::Profile::Workspace)' : 'confine('
  assert.ok(fs.readFileSync('harness-rs/crates/' + file, 'utf8').includes(gate), file)
}
console.log('Checked execution sites in ' + Object.keys(found).length + ' Rust and Electron files')
