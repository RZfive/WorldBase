#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { readReleaseNotes } from './release-notes.mjs'

const cwd = fileURLToPath(new URL('..', import.meta.url))
function git (...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
}

async function tagRelease (args) {
  if (args.length && (args.length !== 1 || args[0] !== '--dry-run')) {
    throw new Error('请运行 pnpm release:tag [--dry-run]，版本取自已提交的 package.json')
  }
  const commit = git('rev-parse', '--verify', 'HEAD')
  const { version } = JSON.parse(git('show', `${commit}:package.json`))
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('package.json 版本号应为 X.Y.Z')
  const tag = `v${version}`
  const ref = `refs/tags/${tag}`
  const doc = `docs/releases/${tag}.md`
  if (!git('ls-tree', '--name-only', commit, '--', doc)) {
    throw new Error(`请按 docs/releases/TEMPLATE.md 编写并提交 ${doc}`)
  }
  if (git('status', '--porcelain', '--untracked-files=no')) {
    throw new Error('存在未提交的改动，请先确认并提交要发布的内容')
  }
  execFileSync(process.execPath, ['scripts/bump-version.mjs', '--check', tag], { cwd, stdio: 'inherit' })
  await readReleaseNotes(tag, cwd)

  // Reuse a matching local tag, preserving its annotation/signature if present.
  const local = git('tag', '--list', tag) && git('rev-parse', ref)
  if (local && git('rev-parse', `${local}^{commit}`) !== commit) {
    throw new Error(`本地标签 ${tag} 已指向其他提交，拒绝覆盖`)
  }
  if (git('rev-parse', 'HEAD') !== commit) throw new Error('校验期间 HEAD 已变化，请重试')
  console.log(`${doc} 校验通过，目标为 ${tag} @ ${commit}`)
  if (args[0] === '--dry-run') return

  // Push the exact validated object even if HEAD changes. Only record a new
  // lightweight tag locally after origin accepts it, so failures are retryable.
  execFileSync('git', ['push', '--no-follow-tags', 'origin', `${local || commit}:${ref}`], {
    cwd, stdio: 'inherit'
  })
  if (!local) git('update-ref', ref, commit, '')
}

tagRelease(process.argv.slice(2)).catch(error => {
  console.error(error.message)
  process.exitCode = 1
})
