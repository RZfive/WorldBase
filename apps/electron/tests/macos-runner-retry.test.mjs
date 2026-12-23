import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { parse } from 'yaml'

const workflow = parse(await readFile(new URL('../../../.github/workflows/retry-macos.yml', import.meta.url), 'utf8'))
const AsyncFunction = (async () => {}).constructor
const retry = new AsyncFunction('github', 'context', 'core', workflow.jobs.retry.steps[0].with.script)

// Simulate GitHub's hosted-runner failure: the run fails but the unassigned job is cancelled.
async function simulate({ attempt = 1, mac, other, latest, tag = 'abc', message } = {}) {
  const repo = { owner: 'owner', repo: 'repo' }
  const run = {
    id: 10, run_attempt: attempt, status: 'completed', conclusion: 'failure',
    path: '.github/workflows/release.yml', head_branch: 'v1.2.3', head_sha: 'abc'
  }
  const jobs = [
    { id: 21, name: 'build / build-windows', conclusion: 'success', ...other },
    { id: 22, name: 'build / build-mac-arm', conclusion: 'cancelled', steps: [],
      runner_id: 0, runner_name: '', check_run_url: 'https://api.github.com/repos/owner/repo/check-runs/22', ...mac },
    { id: 23, name: 'release', conclusion: 'skipped' }
  ]
  const writes = []
  const github = {
    paginate: (list, args) => list(args),
    rest: {
      actions: {
        listJobsForWorkflowRunAttempt(args) {
          assert.deepEqual(args, { ...repo, run_id: run.id, attempt_number: attempt })
          return jobs
        },
        getWorkflowRun: () => ({ data: { ...run, ...latest } }),
        reRunJobForWorkflowRun: args => writes.push(args)
      },
      checks: {
        listAnnotations({ check_run_id }) {
          assert.equal(Number(check_run_id), 22)
          return { data: [{ annotation_level: 'failure',
            message: message ?? 'The job was not acquired by Runner of type hosted even after multiple attempts' }] }
        }
      },
      repos: { getCommit: () => ({ data: { sha: tag } }) }
    }
  }
  await retry(github, { repo, payload: { workflow_run: run } }, { info() {}, notice() {}, warning() {} })
  return writes
}

test('only the unassigned macOS job is requeued, within the retry budget', async () => {
  const expected = [{ owner: 'owner', repo: 'repo', job_id: 22 }]
  assert.deepEqual(await simulate(), expected)
  assert.deepEqual(await simulate({ attempt: 47 }), expected)
  assert.deepEqual(await simulate({ attempt: 48 }), [])
})

test('cancellation, actual build errors and obsolete attempts are left alone', async () => {
  for (const scenario of [
    { message: 'The operation was canceled.' }, { latest: { conclusion: 'cancelled' } },
    { mac: { runner_id: 42 } }, { mac: { conclusion: 'failure', steps: [{ name: 'Build' }] } },
    { other: { conclusion: 'failure' } }, { latest: { run_attempt: 2 } },
    { latest: { path: '.github/workflows/other.yml' } }, { tag: 'new-sha' }
  ]) {
    assert.deepEqual(await simulate(scenario), [], JSON.stringify(scenario))
  }
})
