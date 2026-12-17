import assert from 'node:assert/strict'
import { test } from 'node:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PlanningStore } from '../core/planning.js'
import { startFixtureServer } from '../server/server.js'
import { git, withWorktree } from './worker.js'
import { reportWorktree } from './report.js'
import { previewRetirement, retireCheckout } from './retire.js'

test('observe a real checkout in its space and recheck retirement consent and files', async t => {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'worktree-report-')))
  t.after(() => rmSync(repo, {recursive:true, force:true}))
  git(repo, 'init', '-q', '-b', 'main')
  writeFileSync(join(repo, '.gitignore'), '/.ledger-worktrees/\n.env\n')
  git(repo, 'add', '.gitignore')
  git(repo, '-c', 'user.name=Demo', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'base')
  const task = {repo, owner:'demo', id:'one', sha:git(repo, 'rev-parse', 'HEAD')}
  const checkout = await withWorktree(task, s => s)
  const reports = join(repo, 'reports')
  const store = PlanningStore.memory()
  t.after(() => store.close())
  store.apply({action:'create-space', spaceId:'s', operation:'s', title:'Space'})
  store.createAndPlace({action:'create', id:'one', operation:'create', title:'Test', kind:'task'}, 's', 'place')
  const {server,url} = await startFixtureServer(store, '.', 0, undefined, undefined, undefined, undefined, reports)
  t.after(() => { server.close() })
  const read = (id='one') => fetch(url + '/api/spaces/s/items/' + id + '/worktree')
  assert.equal(await (await read()).json(), null)
  const report = reportWorktree(reports, 's', task)
  assert.ok(report.bytes > 0)
  assert.deepEqual(await (await read()).json(), report)
  assert.equal((await read('other')).status, 404)
  const preview = await previewRetirement(task)
  await assert.rejects(retireCheckout(task, () => false), /approval/)
  for (const file of ['.env', 'notes']) {
    const path = join(checkout.path, file)
    writeFileSync(path, 'keep')
    await assert.rejects(retireCheckout(task, digest => digest === preview.digest), /Preserve/)
    assert.ok(existsSync(path))
    unlinkSync(path)
  }
  await retireCheckout(task, digest => digest === preview.digest)
  assert.ok(!existsSync(checkout.path))
  assert.equal(git(repo, 'rev-parse', checkout.branch), task.sha)
})

import { ensureLocalWorktreeExclude, prepareLocalClone } from './prepare.js'

async function withGitHome<T>(home: string, fn: () => Promise<T> | T): Promise<T> {
  const prevHome = process.env.HOME
  const prevXdg = process.env.XDG_CONFIG_HOME
  process.env.HOME = home
  process.env.XDG_CONFIG_HOME = join(home, '.config')
  try { return await fn() }
  finally {
    if (prevHome === undefined) delete process.env.HOME
    else process.env.HOME = prevHome
    if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = prevXdg
  }
}

function commitAll(repo: string, message: string) {
  git(repo, 'add', '.')
  git(repo, '-c', 'user.name=Demo', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', message)
  return git(repo, 'rev-parse', 'HEAD')
}

test('clone only the approved local pin into a fresh destination', async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'local-prepare-')))
  t.after(() => rmSync(dir, {recursive:true, force:true}))
  git(dir, 'init', '-q', '-b', 'main')
  writeFileSync(join(dir, '.gitignore'), '/.ledger-worktrees/\n')
  const sha = commitAll(dir, 'base')
  const task = {repo:join(dir,'clone'), owner:'demo', id:'one', sha}
  assert.throws(() => prepareLocalClone(task, dir, () => false), /not approved/)
  assert.ok(!existsSync(task.repo))
  prepareLocalClone(task, dir, r => r.source === dir && r.sha === task.sha && r.repo === task.repo)
  assert.throws(() => prepareLocalClone(task, dir, () => true), /EEXIST/)
  assert.equal((await withWorktree(task, s => s)).dirty, false)
})

test('prepareLocalClone uses local excludes without committed rules, preserves existing rules, and keeps unmanaged guards', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'local-exclude-')))
  t.after(() => rmSync(root, {recursive:true, force:true}))
  const home = join(root, 'home')
  const tmpl = join(root, 'tmpl')
  mkdirSync(home)
  mkdirSync(join(tmpl, 'info'), {recursive:true})
  writeFileSync(join(tmpl, 'info', 'exclude'), '*.keep\n.local-only')
  writeFileSync(join(home, '.gitconfig'), `[init]\n\ttemplateDir = ${tmpl}\n`)

  await withGitHome(home, async () => {
    const source = join(root, 'source')
    mkdirSync(source)
    git(source, 'init', '-q', '-b', 'main')
    writeFileSync(join(source, 'app.txt'), 'hello\n')
    const sha = commitAll(source, 'base')

    // Unmanaged existing repo lacking an ignore rule must still be rejected without auto-editing exclude.
    const unmanaged = {repo: source, owner:'demo', id:'one', sha}
    await assert.rejects(withWorktree(unmanaged, s => s))
    assert.equal(readFileSync(join(source, '.git', 'info', 'exclude'), 'utf8'), '*.keep\n.local-only')

    const cloneTask = {repo: join(root, 'clone'), owner:'demo', id:'one', sha}
    prepareLocalClone(cloneTask, source, () => true)
    const exclude = readFileSync(join(cloneTask.repo, '.git', 'info', 'exclude'), 'utf8')
    assert.equal(exclude, '*.keep\n.local-only\n/.ledger-worktrees/\n')
    assert.equal(existsSync(join(cloneTask.repo, '.gitignore')), false)
    git(cloneTask.repo, 'check-ignore', '-q', '--', 'a.keep')
    git(cloneTask.repo, 'check-ignore', '-q', '--', '.local-only')
    git(cloneTask.repo, 'check-ignore', '-q', '--', '.ledger-worktrees/')

    // Idempotent re-application does not duplicate the rule.
    ensureLocalWorktreeExclude(cloneTask.repo, sha)
    assert.equal(readFileSync(join(cloneTask.repo, '.git', 'info', 'exclude'), 'utf8'), exclude)

    const checkout = await withWorktree(cloneTask, s => s)
    assert.equal(checkout.dirty, false)
    assert.equal(git(cloneTask.repo, 'status', '--porcelain'), '')

    // Works even when init.templateDir omits info/ completely.
    const emptyTmpl = join(root, 'empty-tmpl')
    mkdirSync(emptyTmpl)
    writeFileSync(join(home, '.gitconfig'), `[init]\n\ttemplateDir = ${emptyTmpl}\n`)
    const bareClone = {repo: join(root, 'clone-empty-tmpl'), owner:'demo', id:'two', sha}
    prepareLocalClone(bareClone, source, () => true)
    assert.equal(readFileSync(join(bareClone.repo, '.git', 'info', 'exclude'), 'utf8'), '/.ledger-worktrees/\n')
    assert.equal((await withWorktree(bareClone, s => s)).dirty, false)
  })
})

test('prepareLocalClone guards against tracked workspace paths, negated ignores, and symlinks', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'local-guards-')))
  t.after(() => rmSync(root, {recursive:true, force:true}))
  const home = join(root, 'home')
  mkdirSync(home)

  await withGitHome(home, async () => {
    for (const [name, setup] of [
      ['tracked-file', (dir: string) => {
        mkdirSync(join(dir, '.ledger-worktrees'))
        writeFileSync(join(dir, '.ledger-worktrees', 'tracked.txt'), 'nope\n')
      }],
      ['tracked-symlink', (dir: string) => {
        symlinkSync(root, join(dir, '.ledger-worktrees'))
      }],
      ['tracked-case', (dir: string) => {
        mkdirSync(join(dir, '.LEDGER-WORKTREES'))
        writeFileSync(join(dir, '.LEDGER-WORKTREES', 'tracked.txt'), 'nope\n')
      }]
    ] as const) {
      const src = join(root, 'src-' + name)
      mkdirSync(src)
      git(src, 'init', '-q', '-b', 'main')
      setup(src)
      const sha = commitAll(src, name)
      const dest = join(root, 'dest-' + name)
      assert.throws(() => prepareLocalClone({repo: dest, owner:'demo', id:'one', sha}, src, () => true), /Tracked workspace/)
      assert.equal(existsSync(dest), false)
    }

    // Explicit .gitignore negation overrides local excludes and must fail provisioning.
    const negSrc = join(root, 'src-negated')
    mkdirSync(negSrc)
    git(negSrc, 'init', '-q', '-b', 'main')
    writeFileSync(join(negSrc, '.gitignore'), '!/.ledger-worktrees/\n')
    const negSha = commitAll(negSrc, 'negated')
    assert.throws(
      () => prepareLocalClone({repo: join(root, 'dest-negated'), owner:'demo', id:'one', sha: negSha}, negSrc, () => true),
      /not ignored/
    )

    // Clean source for symlink guard checks.
    const cleanSrc = join(root, 'src-clean')
    mkdirSync(cleanSrc)
    git(cleanSrc, 'init', '-q', '-b', 'main')
    writeFileSync(join(cleanSrc, 'app.txt'), 'ok\n')
    const cleanSha = commitAll(cleanSrc, 'clean')

    // Symlinked info/exclude in template must be rejected without touching symlink target.
    const outsideFile = join(root, 'outside-file')
    writeFileSync(outsideFile, 'untouched\n')
    const symFileTmpl = join(root, 'tmpl-sym-file')
    mkdirSync(join(symFileTmpl, 'info'), {recursive:true})
    symlinkSync(outsideFile, join(symFileTmpl, 'info', 'exclude'))
    writeFileSync(join(home, '.gitconfig'), `[init]\n\ttemplateDir = ${symFileTmpl}\n`)
    assert.throws(
      () => prepareLocalClone({repo: join(root, 'dest-sym-file'), owner:'demo', id:'one', sha: cleanSha}, cleanSrc, () => true),
      /Unsafe git exclude file/
    )
    assert.equal(readFileSync(outsideFile, 'utf8'), 'untouched\n')

    // Symlinked info directory in template must be rejected without touching outside directory.
    const outsideDir = join(root, 'outside-dir')
    mkdirSync(outsideDir)
    const symDirTmpl = join(root, 'tmpl-sym-dir')
    mkdirSync(symDirTmpl)
    symlinkSync(outsideDir, join(symDirTmpl, 'info'))
    writeFileSync(join(home, '.gitconfig'), `[init]\n\ttemplateDir = ${symDirTmpl}\n`)
    assert.throws(
      () => prepareLocalClone({repo: join(root, 'dest-sym-dir'), owner:'demo', id:'one', sha: cleanSha}, cleanSrc, () => true),
      /Unsafe git info directory/
    )
    assert.equal(existsSync(join(outsideDir, 'exclude')), false)

    // Symlinked .ledger-worktrees in repo root must be rejected directly.
    unlinkSync(join(home, '.gitconfig'))
    const directDest = join(root, 'dest-sym-worktree')
    prepareLocalClone({repo: directDest, owner:'demo', id:'one', sha: cleanSha}, cleanSrc, () => true)
    symlinkSync(outsideDir, join(directDest, '.ledger-worktrees'))
    assert.throws(() => ensureLocalWorktreeExclude(directDest, cleanSha), /Unsafe workspace path/)
  })
})
