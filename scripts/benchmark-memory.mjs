// pnpm test:memory-bench [directory containing the two public JSON files]
// Single source for both binaries' test adapters, with isolated Cargo targets.
import { execFile, execFileSync } from 'node:child_process'
import { promisify } from 'node:util'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repo = fileURLToPath(new URL('../', import.meta.url))
const data = resolve(process.argv.slice(2).find(arg => !arg.startsWith('--')) || join(repo, '.tmp'))
const baseline = 'f7b9c2b53b0466cf552658d3a304338cc6e1d007'
const fixtures = [
  ['longmemeval', 'longmemeval_s_cleaned.json', 'd6f21ea9d60a0d56f34a05b609c79c88a451d2ae03597821ea3d5a9678c3a442'],
  ['locomo', 'locomo10.json', '79fa87e90f04081343b8c8debecb80a9a6842b76a7aa537dc9fdf651ea698ff4']
]
for (const [, file, expected] of fixtures) {
  const hash = createHash('sha256')
  for await (const bytes of createReadStream(join(data, file))) hash.update(bytes)
  if (hash.digest('hex') !== expected) throw new Error('Unexpected dataset revision: ' + file)
}

const output = join(repo, '.tmp', 'memory-eval')
await mkdir(output, { recursive: true })
const archive = await mkdtemp(join(output, 'baseline-'))
const options = { cwd: repo, stdio: ['ignore', 'pipe', 'inherit'], maxBuffer: 64 * 1024 * 1024 }
try {
  const tar = execFileSync('git', ['archive', baseline, 'harness-rs'], options)
  execFileSync('tar', ['-x', '-C', archive], { input: tar })
  const examples = 'harness-rs/crates/memory/examples'
  await mkdir(join(archive, examples), { recursive: true })
  for (const [name] of fixtures) {
    await copyFile(join(repo, examples, name + '.rs'), join(archive, examples, name + '.rs'))
  }
  // Compile once, before spending time on either dataset. Avoid rebuilding
  // the measured binary when the working tree changes during a long run.
  const versions = [['new', repo], ['old', archive]]
  for (const [, cwd] of versions) {
    execFileSync('cargo', ['build', '--locked', '--manifest-path', 'harness-rs/Cargo.toml',
      '--target-dir', join(cwd, 'harness-rs/target'), '-p', 'worldbase-memory',
      ...fixtures.flatMap(([name]) => ['--example', name])], { ...options, cwd })
  }
  const run = promisify(execFile)
  for (const [name, file] of fixtures) {
    const outputs = await Promise.all(versions.map(async ([label, cwd]) => {
      const dest = join(output, name + '-' + label + '.jsonl')
      const binary = join(cwd, 'harness-rs/target/debug/examples', name + (process.platform === 'win32' ? '.exe' : ''))
      const { stdout } = await run(binary, [join(data, file)], { cwd, maxBuffer: options.maxBuffer })
      await writeFile(dest, stdout)
      return dest
    }))
    const paths = [outputs[1], outputs[0]]
    const report = execFileSync(process.execPath,
      ['scripts/compare-memory-recall.mjs', ...paths, ...(name === 'locomo' ? ['--locomo'] : [])], options)
    await writeFile(join(output, name + '.json'), report)
    const { dataset, answerable } = JSON.parse(report)
    console.log(dataset, answerable)
    // Also guard against losing the improvements in the checked-in run.
    const reference = join(repo, 'docs/evals', name === 'locomo' ? 'memory-locomo.json' : 'memory-longmemeval-s.json')
    const saved = await readFile(reference, 'utf8').then(JSON.parse).catch(error => {
      if (error.code !== 'ENOENT') throw error
    })
    if (['hit1', 'hit5', 'all5', 'recall5', 'all10', 'mrr10'].some(k =>
      answerable[k].after < Math.max(answerable[k].before, saved?.answerable[k].after ?? 0))) {
      console.error('Retrieval regression:', dataset)
      process.exitCode = 1
    }
  }
} finally {
  await rm(archive, { recursive: true, force: true })
}
