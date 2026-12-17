import assert from 'node:assert/strict'
import { test } from 'node:test'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { advancePin, git, status, withWorktree } from './worker.js'
import { fenceForTransfer, receiveTransfer } from './handoff.js'
import { prepareLocalClone } from './prepare.js'
import { trialSource } from './handoff-trial.js'

test('local commits travel, fenced source cannot restart or advance, replay cannot replace target', async t => {
  const root = mkdtempSync(join(tmpdir(), 'ledger-transfer-'))
  t.after(() => rmSync(root, {recursive:true, force:true}))
  const repo = join(root, 'source')
  const ticket = await trialSource(repo, hostname(), join(root, 'target'))
  const source = {repo, owner:'source', id:ticket.id, sha:ticket.sha}
  const target = {...source, repo:ticket.target.repo, owner:'target'}
  const bundle = join(repo, 'task.bundle')
  const record = JSON.parse(readFileSync(join(repo,'.ledger-worktrees','.state','trial.json'), 'utf8'))
  assert.deepEqual(record.transferredTo.ticket, ticket)
  assert.throws(() => status(source), /transferred/)
  assert.throws(() => advancePin(source, source.sha), /transferred/)
  await assert.rejects(withWorktree(source, () => assert.fail()), /transferred/)
  assert.throws(() => receiveTransfer(ticket, bundle, {...target, owner:'other'}), /unexpected/)
  assert.throws(() => receiveTransfer({...ticket, target:{...ticket.target, machine:'other'}}, bundle, target), /unexpected/)
  appendFileSync(bundle, 'corrupted')
  assert.throws(() => receiveTransfer(ticket, bundle, target), /digest/)
  assert.equal(existsSync(target.repo), false)
  const resumed = await receiveTransfer(ticket, record.transferredTo.bundle, target)
  assert.equal(resumed.dirty, false)
  assert.equal(readFileSync(join(resumed.path,'note.txt'),'utf8'), 'committed locally\n')
  assert.throws(() => receiveTransfer(ticket, record.transferredTo.bundle, target), /EEXIST/)
  assert.deepEqual(status(target), resumed)
})

test('refuse competing, unconfirmed or dirty writer without losing work', async t => {
  const repo = mkdtempSync(join(tmpdir(), 'ledger-dirty-'))
  t.after(() => rmSync(repo, {recursive:true, force:true}))
  git(repo,'init','-q','-b','main')
  writeFileSync(join(repo,'.gitignore'),'/.ledger-worktrees/\n')
  git(repo,'add','.gitignore')
  git(repo,'-c','user.email=test@example.invalid','-c','user.name=fixture','-c','commit.gpgsign=false','commit','-qm','base')
  const task = {repo, owner:'source', id:'trial', sha:git(repo,'rev-parse','HEAD')}
  const target = {machine:hostname(), repo:join(repo,'target'), owner:'target'}
  await withWorktree(task, async () => {
    await assert.rejects(fenceForTransfer(task,target,()=>true), /writer lock/)
  })
  await assert.rejects(fenceForTransfer(task,target,()=>false), /not fenced/)
  const draft = join(status(task).path, 'draft')
  writeFileSync(draft,'preserve')
  await assert.rejects(fenceForTransfer(task,target,()=>true), /commit local changes/)
  assert.equal(status(task).dirty, true)
  assert.equal(readFileSync(draft,'utf8'),'preserve')
})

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

function makeBundleTicket(root: string, name: string, setup: (repo: string) => void) {
  const src = join(root, 'src-' + name)
  mkdirSync(src)
  git(src, 'init', '-q', '-b', 'main')
  setup(src)
  git(src, 'add', '.')
  git(src, '-c', 'user.email=test@example.invalid', '-c', 'user.name=fixture', '-c', 'commit.gpgsign=false', 'commit', '-qm', name)
  git(src, 'branch', 'ledger/trial')
  const sha = git(src, 'rev-parse', 'HEAD')
  const bundle = join(root, name + '.bundle')
  git(src, 'bundle', 'create', bundle, 'refs/heads/ledger/trial')
  const digest = createHash('sha256').update(readFileSync(bundle)).digest('hex')
  const targetRepo = join(root, 'target-' + name)
  const target = { machine: hostname(), repo: targetRepo, owner: 'target' }
  const ticket = { id: 'trial', sha, branch: 'ledger/trial', source: hostname(), target, digest }
  const expected = { id: 'trial', sha, repo: targetRepo, owner: 'target' }
  return { bundle, ticket, expected }
}

test('receiveTransfer provisions local excludes when transferred repo lacks a committed ignore rule and preserves existing rules', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ledger-transfer-exclude-')))
  t.after(() => rmSync(root, {recursive:true, force:true}))
  const home = join(root, 'home')
  mkdirSync(home)

  await withGitHome(home, async () => {
    const origin = join(root, 'origin')
    mkdirSync(origin)
    git(origin, 'init', '-q', '-b', 'main')
    writeFileSync(join(origin, 'app.txt'), 'base\n')
    git(origin, 'add', 'app.txt')
    git(origin, '-c', 'user.email=test@example.invalid', '-c', 'user.name=fixture', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'base')
    const baseSha = git(origin, 'rev-parse', 'HEAD')

    const sourceRepo = join(root, 'source')
    const sourceTask = { repo: sourceRepo, owner: 'source', id: 'trial', sha: baseSha }
    prepareLocalClone(sourceTask, origin, () => true)
    const head = await withWorktree(sourceTask, ({path}) => {
      writeFileSync(join(path, 'note.txt'), 'transferred without gitignore\n')
      git(path, 'add', 'note.txt')
      git(path, '-c', 'user.email=test@example.invalid', '-c', 'user.name=fixture', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'local')
      return git(path, 'rev-parse', 'HEAD')
    })

    const targetRepo = join(root, 'target')
    const transfer = await fenceForTransfer(advancePin(sourceTask, head), { machine: hostname(), repo: targetRepo, owner: 'target' }, () => true)

    // Configure template with pre-existing exclude rules lacking a trailing newline.
    const tmpl = join(root, 'tmpl')
    mkdirSync(join(tmpl, 'info'), {recursive:true})
    writeFileSync(join(tmpl, 'info', 'exclude'), '*.keep\n.local-only')
    writeFileSync(join(home, '.gitconfig'), `[init]\n\ttemplateDir = ${tmpl}\n`)

    const targetTask = { repo: targetRepo, owner: 'target', id: 'trial', sha: head }
    const resumed = await receiveTransfer(transfer.ticket, transfer.bundle, targetTask)
    assert.equal(resumed.dirty, false)
    assert.equal(readFileSync(join(resumed.path, 'note.txt'), 'utf8'), 'transferred without gitignore\n')
    assert.equal(existsSync(join(targetRepo, '.gitignore')), false)
    assert.equal(readFileSync(join(targetRepo, '.git', 'info', 'exclude'), 'utf8'), '*.keep\n.local-only\n/.ledger-worktrees/\n')
    assert.equal(git(targetRepo, 'status', '--porcelain'), '')
    git(targetRepo, 'check-ignore', '-q', '--', 'a.keep')
    git(targetRepo, 'check-ignore', '-q', '--', '.local-only')
    assert.deepEqual(status(targetTask), resumed)
  })
})

test('receiveTransfer guards against tracked workspace paths, negated ignores, and exclude symlinks', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ledger-transfer-guards-')))
  t.after(() => rmSync(root, {recursive:true, force:true}))
  const home = join(root, 'home')
  mkdirSync(home)

  await withGitHome(home, async () => {
    for (const [name, setup] of [
      ['tracked-file', (dir: string) => {
        mkdirSync(join(dir, '.ledger-worktrees'))
        writeFileSync(join(dir, '.ledger-worktrees', 'evil.txt'), 'nope\n')
      }],
      ['tracked-symlink', (dir: string) => {
        symlinkSync(root, join(dir, '.ledger-worktrees'))
      }],
      ['tracked-case', (dir: string) => {
        mkdirSync(join(dir, '.LEDGER-WORKTREES'))
        writeFileSync(join(dir, '.LEDGER-WORKTREES', 'evil.txt'), 'nope\n')
      }]
    ] as const) {
      const { bundle, ticket, expected } = makeBundleTicket(root, name, setup)
      assert.throws(() => receiveTransfer(ticket, bundle, expected), /Tracked workspace/)
      assert.equal(existsSync(join(expected.repo, '.ledger-worktrees')), false)
    }

    const neg = makeBundleTicket(root, 'negated', dir => {
      writeFileSync(join(dir, '.gitignore'), '!/.ledger-worktrees/\n')
    })
    assert.throws(() => receiveTransfer(neg.ticket, neg.bundle, neg.expected), /not ignored/)

    // Clean bundle for template symlink guard tests.
    const clean = makeBundleTicket(root, 'clean', dir => {
      writeFileSync(join(dir, 'app.txt'), 'ok\n')
    })

    const outsideFile = join(root, 'outside-file')
    writeFileSync(outsideFile, 'untouched\n')
    const symFileTmpl = join(root, 'tmpl-sym-file')
    mkdirSync(join(symFileTmpl, 'info'), {recursive:true})
    symlinkSync(outsideFile, join(symFileTmpl, 'info', 'exclude'))
    writeFileSync(join(home, '.gitconfig'), `[init]\n\ttemplateDir = ${symFileTmpl}\n`)
    assert.throws(() => receiveTransfer(clean.ticket, clean.bundle, clean.expected), /Unsafe git exclude file/)
    assert.equal(readFileSync(outsideFile, 'utf8'), 'untouched\n')

    const clean2 = makeBundleTicket(root, 'clean2', dir => {
      writeFileSync(join(dir, 'app.txt'), 'ok\n')
    })
    const outsideDir = join(root, 'outside-dir')
    mkdirSync(outsideDir)
    const symDirTmpl = join(root, 'tmpl-sym-dir')
    mkdirSync(symDirTmpl)
    symlinkSync(outsideDir, join(symDirTmpl, 'info'))
    writeFileSync(join(home, '.gitconfig'), `[init]\n\ttemplateDir = ${symDirTmpl}\n`)
    assert.throws(() => receiveTransfer(clean2.ticket, clean2.bundle, clean2.expected), /Unsafe git info directory/)
    assert.equal(existsSync(join(outsideDir, 'exclude')), false)
  })
})
