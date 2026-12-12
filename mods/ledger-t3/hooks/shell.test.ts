import { expect, test } from 'claude-code/testing'

import { cdTarget, endedByScript, endedTask, isLedgerClaim, runsLedgerRetire } from './shell'

// A redirect's file descriptor number and its target are no words of the command.

test('a redirect does not hide a ledger task retire behind its target', async () => {
  expect(runsLedgerRetire('2>/dev/null ledger task retire kid')).toBe(true)
})

// The folder a retire, abandon or park runs in, which the hooks read the task's ledger from before the command removes it.

const A = '/repo/.claude/worktrees/a'

test('a cd to a relative path leads from the folder it starts in, .. to the folder above', async () => {
  expect(cdTarget(A, '..')).toBe('/repo/.claude/worktrees')
  expect(cdTarget(A, '../b/./c')).toBe('/repo/.claude/worktrees/b/c')
  expect(cdTarget(A, '/lib/x/../y')).toBe('/lib/y')
  expect(cdTarget('/', '..')).toBe('/')
})

test('a cd only the shell can follow leads to no known folder: a bare cd, cd -, cd ~, an option or a variable', async () => {
  for (const to of [undefined, '-', '~', '~/x', '-P', '$HOME']) expect(cdTarget(A, to)).toBeUndefined()
})

test('endedTask names the task a retire, abandon or park ends: by its slug, or as the task of the folder it runs in', async () => {
  expect(endedTask(['ledger', 'task', 'retire'], A)).toEqual({ folder: A })
  expect(endedTask(['/repo/bin/ledger', 'task', 'retire', 'part'], A)).toEqual({ folder: A, slug: 'part' })
  expect(endedTask(['ledger', 'task', 'abandon', '--reason', 'not needed', 'part'], A)).toEqual({ folder: A, slug: 'part' })
  expect(endedTask(['ledger', 'task', 'park', 'part@../b', '--reason', 'later'], A)).toEqual({ folder: '/repo/.claude/worktrees/b', slug: 'part' })
  expect(endedTask(['ledger', 'task', 'park', 'part@/lib/main'], A)).toEqual({ folder: '/lib/main', slug: 'part' })
})

test('endedTask names none for a dry run, a retire by --repo, which ends only a backlog task, a repo path it cannot follow, or another command', async () => {
  for (const words of [
    ['ledger', 'task', 'retire', '--repo', 'github.com/me/app', 'part'],
    ['ledger', 'task', 'retire', '--repo=me/app', 'part'],
    ['ledger', 'task', 'retire', 'part', '--dry-run'],
    ['ledger', 'task', 'park', 'part@~/lib', '--reason', 'later'],
    ['ledger', 'task', 'pr', 'https://github.com/me/app/pull/1'],
    ['git', 'task', 'retire', 'part'],
  ]) {
    expect(endedTask(words, A)).toBeUndefined()
  }
})

test('endedByScript finds each ledger end of a script in && ; and | chains, in the folder the cds before it lead to', async () => {
  expect(endedByScript('cd /lib && ledger task retire part && echo done', A)).toEqual([{ folder: '/lib', slug: 'part' }])
  expect(endedByScript('ledger task park part --reason later | cat', A)).toEqual([{ folder: A, slug: 'part' }])
  expect(endedByScript('cd ..; ledger task retire', A)).toEqual([{ folder: '/repo/.claude/worktrees' }])
  expect(endedByScript('git status && ledger task abandon part --reason "not needed"', A)).toEqual([{ folder: A, slug: 'part' }])
  expect(endedByScript('ledger task retire a && cd /lib && ledger task retire b', A)).toEqual([
    { folder: A, slug: 'a' },
    { folder: '/lib', slug: 'b' },
  ])
})

test('endedByScript skips each end after a cd it cannot follow, and finds none in a script that ends no task', async () => {
  expect(endedByScript('cd - && ledger task retire part', A)).toEqual([])
  expect(endedByScript('cd ~ && ledger task retire part', A)).toEqual([])
  expect(endedByScript('ledger task retire a; cd ~; ledger task retire b', A)).toEqual([{ folder: A, slug: 'a' }])
  expect(endedByScript('git status && npm test', A)).toEqual([])
  expect(endedByScript('ledger task retire part --dry-run', A)).toEqual([])
})

test('isLedgerClaim is true of each command that may claim a task, by any path to bin/ledger, and of no other', async () => {
  for (const words of [
    ['ledger', 'go', 'part'],
    ['/repo/bin/ledger', 'task', 'go', 'part@repo', '--json'],
    ['ledger', 'task', 'arrive', 'part', '--resume'],
    ['ledger', 'task', 'start', 'part'],
    ['ledger', 'task', 'claim', 'part', '--take-over'],
  ]) {
    expect(isLedgerClaim(words)).toBe(true)
  }
  for (const words of [['ledger', 'task', 'retire', 'part'], ['ledger', 'task', 'touch'], ['ledger', 'list'], ['notledger', 'go', 'part']]) {
    expect(isLedgerClaim(words)).toBe(false)
  }
})
