import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import './register-ts-hooks.mjs'
import { TeamJournal } from '../src/main/teams/journal.ts'
import { TeamFiles } from '../src/main/teams/files.ts'
import { TeamProcesses } from '../src/main/teams/processes.ts'
import { TeamLocalHost } from '../src/main/teams/local.ts'
import { LocalAgentRegistry } from '../src/main/local-agents/registry.ts'

export const root = 'run-test'
export const options = { mode: 'team', maxParallel: 4 }
export const info = { sessionId: 'session', conversationId: 'ordinary', label: 'Check this change', senderId: 17, options }
export const taskId = (i, parent = root) => parent + ':subagent:' + (parent === root ? 1 : 2) + ':' + i.toString(16).padStart(32, '0')
export function makeTask (i = 1, parent = root, executor = 'worldbase', files = []) {
  const id = taskId(i, parent)
  return {
    taskId: id, parentTaskId: parent === root ? undefined : parent, status: 'queued', index: i,
    description: 'Inspect ' + i, prompt: 'Check the text.', elapsedMs: 0, toolCount: 0,
    inputTokens: 0, outputTokens: 0, totalCost: 0,
    assignment: { id, executor, attempt: 1, scope: 'One file', acceptance: 'Before and after', materials: files }
  }
}
export function reviewed (task, decision = 'accept') {
  return {
    ...task, assignment: { ...task.assignment, review: {
      reviewer: task.parentTaskId ?? root, decision, evidence: 'Checked attempt ' + task.assignment.attempt
    } }
  }
}
export function payload (task, proposal = false) {
  return { parent: task.parentTaskId ?? root, assignment: task.assignment, proposal, prompt: task.prompt, description: task.description, supportsPartialReview: true }
}

export async function fixture (t, approve = () => true, policy = {}) {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'wb-team-')))
  const workspace = path.join(dir, 'project')
  const data = path.join(dir, 'data')
  await fs.mkdir(workspace)
  await fs.writeFile(path.join(workspace, 'note.md'), 'Original content\n')
  const journal = new TeamJournal(data)
  const files = new TeamFiles(data, journal)
  const session = journal.start({ ...info, workspace })
  const registry = new LocalAgentRegistry(data)
  const invoked = async () => {
    const base = path.join(registry.cliData, 'cli-state')
    const workers = await fs.readdir(base).catch(() => [])
    const logs = await Promise.all(workers.map(worker =>
      fs.readFile(path.join(base, worker, 'invocations.jsonl'), 'utf8').catch(() => '')))
    return logs.flatMap(log => log.split('\n').filter(Boolean).map(row => JSON.parse(row))).sort((a, b) => a.at - b.at)
  }
  t.after(async () => {
    journal.close()
    await fs.rm(dir, { recursive: true, force: true })
  })
  const choices = ['codex', 'claude', 'opencode']
  registry.installedNames = () => choices.map(kind => ({ kind, agentId: 'local_cli_' + kind, name: kind }))
  for (const kind of choices) {
    const file = path.join(dir, kind)
    const script = [
      '#!/usr/bin/env node',
      "const fs = require('node:fs')",
      "const input = fs.readFileSync(0, 'utf8')",
      'const kind = ' + JSON.stringify(kind),
      'const args = process.argv.slice(2)',
      'const cwd = process.cwd()',
      "const id = 'binding-' + kind + '-' + require('node:path').basename(cwd)",
      "fs.appendFileSync(require('node:path').join(process.env.HOME, 'invocations.jsonl'), JSON.stringify({ at: Date.now(), input, cwd, args, kind, pid: process.pid, files: fs.readdirSync('.'), env: Object.keys(process.env) }) + '\\n')",
      "if (input.includes('IGNORE_TERM')) process.on('SIGTERM', () => {})",
      "if (input.includes('HOLD_OPEN')) { setInterval(() => {}, 500); return }",
      "if (input.includes('CLI_ERROR')) { console.error('stderr-is-private'); process.exit(1) }",
      "if (input.includes('SIMULATE_STREAM')) {",
      "  const send = event => console.log(JSON.stringify({session_id:id,...event}))",
      "  const delta = value => send({type:'stream_event',event:{type:'content_block_delta',delta:value}})",
      "  send({type:'system',subtype:'init',tools:[]})",
      "  send({type:'system',subtype:'api_retry',attempt:2,error_status:429,retry_delay_ms:1200,error:'private-cause'})",
      "  delta({type:'thinking_delta',thinking:'private-analysis'})",
      "  for (let i=0;i<100;i++) delta({type:'text_delta',text:'private-output'})",
      "  if (input.includes('FAIL_STREAM')) { send({type:'result',is_error:true,result:'private-error'}); return }",
      "}",
      "if (input.includes('SIMULATE_BUFFERED')) {",
      "  const finish = require('node:path').join(process.env.HOME, 'finish-turn')",
      "  const timer = setInterval(() => {",
      "    if (!fs.existsSync(finish)) return",
      "    clearInterval(timer)",
      "    console.log(JSON.stringify({type:'result',session_id:id,result:'Long report complete.'}))",
      "  }, 20)",
      "  return",
      "}",
      "if (input.includes('SIMULATE_MISSING_EVIDENCE')) { console.log(JSON.stringify({type:'result',session_id:id,result:'MATERIALS EMPTY'})); return }",
      "if (input.includes('SIMULATE_ACK_ONLY')) { console.log(JSON.stringify({type:'result',session_id:id,result:'WB_PART_RECEIVED'})); return }",
      "if (input.includes('SIMULATE_STEP_LIMIT')) { console.log(JSON.stringify({type:'text',part:{sessionID:id,text:'\" \"CRITICAL - MAXIMUM STEPS REACHED\\nThe maximum number of steps allowed for this task has been reached.'}})); return }",
      "if (input.includes('TOOL_USAGE')) console.log(JSON.stringify({type:'item.started',item:{type:'command_execution',command:'do not run'}}))",
      "const text = input.includes('Return only JSON') ? JSON.stringify({ report:'Verified.', edits:[{ file:'note.md', before:'Original', after:'Revised' }] }) : 'Checked.'",
      "if (kind === 'codex') console.log(JSON.stringify({type:'thread.started',thread_id:id}))",
      "console.log(JSON.stringify(kind === 'codex' ? {type:'item.completed',item:{type:'agent_message',text}} : kind === 'claude' ? {type:'result',session_id:id,result:text} : {type:'text',part:{sessionID:id,text}}))"
    ]
    await fs.writeFile(file, script.join('\n'), { mode: 0o700 })
  }
  registry.get = async agentId => {
    const kind = agentId.replace('local_cli_', '')
    if (!choices.includes(kind)) throw new Error('Unexpected CLI selection')
    return { kind, agentId, name: kind, available: true, executablePath: path.join(dir, kind) }
  }
  const approvals = []
  const turn = { ...options, executors: choices.map(kind => ({ kind, model: 'mock-' + kind })), proposals: true }
  const processes = new TeamProcesses()
  const host = new TeamLocalHost(session, turn, registry, files, async (approval, signal) => {
    approvals.push(approval)
    return await approve(approval, signal)
  }, (key, p) => key + ' ' + JSON.stringify(p || {}), processes, policy)
  let seq = 0
  const send = (task, extra = {}) => session.observe({ streamId: root, seq: ++seq, callId: 'batch', task, kind: 'subagent_update', ...extra })
  const prepare = (task, proposal = false, signal = new AbortController().signal) => {
    send({ ...task, phase: 'awaitingApproval' })
    return host.handle('subagent.prepare', task.taskId, payload(task, proposal), signal)
  }
  const run = (task, signal = new AbortController().signal) => {
    send({ ...task, status: 'running' })
    return host.handle('subagent.run', task.taskId, {}, signal)
  }
  return { dir, data, workspace, files, journal, session, host, registry, processes, approvals, send, prepare, run, invoked }
}
