// node --test v2/skills/ledger-v2-quick-work/quick-work.test.mjs
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const skill = readFileSync(new URL('SKILL.md', import.meta.url), 'utf8')
const blocks = [...skill.matchAll(/```sh\n([\s\S]*?)```/g)].map(match => match[1])

test('skill presents independent decisions before any command examples', () => {
  const sections = skill.split('**OK / Cancel**')
  assert.equal(sections.length, 4)
  assert.match(sections[0], /Never consult Ledger/)
  assert.match(sections[1], /stop before any tools/)
  assert.match(sections[1], /pause before expanding/)
  assert.doesNotMatch(sections.slice(0, 2).join(''), /```sh/)
  assert.match(sections[2], /Keep everything by default/)
  assert.match(sections[3], /On explicit approval only/)
  assert.equal(blocks.length, 3)
})

test('documented commands build in a quick checkout and optionally follow without a task', t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'quick-work-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const repo = join(dir, 'sample project')
  mkdirSync(repo)
  const env = {
    HOME: dir, GIT_CONFIG_NOSYSTEM: '1',
    PATH: [dir, join(root, 'node_modules/.bin'), process.env.PATH].join(':'),
    repo, owner: 'fixture', slug: 'typo', follow_db: join(dir, 'follow.sqlite'), pr: 'team/demo#1',
  }
  const git = (...args) => execFileSync('git', args, { cwd: repo, env, encoding: 'utf8' }).trim()
  git('init', '-q')
  writeFileSync(join(repo, '.gitignore'), '/.claude/worktrees/\n/.build/\n')
  writeFileSync(join(repo, 'tsconfig.json'), '{}')
  writeFileSync(join(repo, 'main.ts'), 'export const label = "teh"')
  git('add', '.')
  git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.org', 'commit', '-qm', 'fixture')
  env.sha = git('rev-parse', 'HEAD')

  const run = command => execFileSync('/bin/sh', ['-eu', '-c', command], {
    cwd: root, env, encoding: 'utf8',
  }).trim().split('\n').map(line => JSON.parse(line))
  const [open, build, follow] = blocks
  const [checkout] = run(open)
  assert.equal(checkout.path, join(repo, '.claude/worktrees/quick-typo'))
  writeFileSync(join(checkout.path, 'main.ts'), 'export const label = "the"')
  const [receipt, status] = run(open.split('\n')[0] + '\n' + build)
  assert.equal(status.builds[0].output, receipt.output)
  assert.ok(receipt.output.startsWith(join(checkout.path, '.build') + '/'))
  assert.match(readFileSync(join(receipt.output, 'dist/main.js'), 'utf8'), /"the"/)
  assert.equal(git('status', '--porcelain'), '')
  assert.equal(existsSync(env.follow_db), false)

  const empty = { totalCount: 0, nodes: [] }
  const pullRequest = {
    number: 1, state: 'OPEN', headRefOid: env.sha,
    commits: { nodes: [{ commit: { oid: env.sha, statusCheckRollup: null } }] },
    comments: empty, reviews: empty, reviewThreads: empty,
  }
  const repository = { id: 'R1', nameWithOwner: 'team/demo', pullRequest }
  writeFileSync(join(dir, 'gh'), `#!/bin/sh\necho '${JSON.stringify({ data: { repository } })}'\n`, { mode: 0o700 })
  run(follow)
  const [[record]] = run('node --import tsx v2/follow/cli.ts "$follow_db" list')
  assert.equal(record.standalone, true)
  assert.deepEqual(record.tasks, [])
})
