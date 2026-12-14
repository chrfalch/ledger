import { expect, test } from 'claude-code/testing'

import { MAIN, ran, world } from './fake-ledger.test-helper'

// LLP 0004, "Moving an active task": the owner's ledger serve delivers `move <slug>@<key> #move:<id>`, and the prompt hook
// runs ledger task move --request in code, for this session, which reads the destination from the request in the store.

const NOTE = "[T3 Code: this message came through T3 Code's tools, not from the user typing in this chat.]"
const KEY = 'github.com/me/repo'
const KID = `kid@${KEY}`
const ID = 'move-0123456789abcdef0123'
const LINE = `move ${KID} #move:${ID}`
const moveOf = (name: string): string => `task move --request ${ID} --session session-1 --json -- ${name}`
const MOVE = moveOf(KID)
const moved = (state: 'moved' | 'unsynced', published: string): string =>
  JSON.stringify({ ok: true, slug: 'kid', from: 'machine-a', to: 'machine-b', branch: 'kid', commit: 'abc1234', request: { id: ID, state, published } })
const refused = (error: string, code?: string): string => JSON.stringify({ ok: false, error, ...(code === undefined ? {} : { code }) })
const reminder = (w: ReturnType<typeof world>): string => w.reminders.join('\n')

for (const text of [LINE, `${NOTE}\n\n${LINE}`, `${LINE}\n`, `${LINE} \t\n`]) {
  test(`the prompt ${JSON.stringify(text)} moves the task in code for this session, as long as a long command may, and tells the model the outcome`, async ($, on) => {
    const w = world(on, { [MOVE]: ran(0, moved('moved', 'pushed')) }, { cwd: MAIN })

    await $.prompt.submit({ text })

    expect(w.argvs()).toEqual([MOVE.split(' ')])
    expect(w.calls[0]?.timeoutMs).toBe(600_000)
    expect(w.events).toEqual([`submit: ${text}`])
    expect(reminder(w)).toContain(`Ledger moved ${KID} to machine-b in code`)
    expect(reminder(w)).toContain('Do not run ledger task move')
  })
}

test('a move line names a stored slug that begins with a dash after --, so ledger reads it as the task and no option', async ($, on) => {
  const name = `-old@${KEY}`
  const w = world(on, { [moveOf(name)]: ran(0, moved('moved', 'pushed')) }, { cwd: MAIN })

  await $.prompt.submit({ text: `move ${name} #move:${ID}` })

  expect(w.argvs()).toEqual([['task', 'move', '--request', ID, '--session', 'session-1', '--json', '--', name]])
})

test('a move whose store did not sync, or whose outcome waits in the clone, says so', async ($, on) => {
  const w = world(on, { [MOVE]: ran(0, moved('unsynced', 'kept')) }, { cwd: MAIN })

  await $.prompt.submit({ text: LINE })

  expect(reminder(w)).toContain('did not sync')
  expect(reminder(w)).toContain('next sync')
})

test('a move that ledger refuses, with the refusal written for the machine that asked, tells the model why', async ($, on) => {
  const refusal = 'kid was not moved: it is running on machine-a, where session s-2 holds its claim, last active at 2026-12-14T10:00:00Z. Continue there.'
  const w = world(on, { [MOVE]: ran(1, refused(refusal, 'move-refused')) }, { cwd: MAIN })

  await $.prompt.submit({ text: LINE })

  expect(reminder(w)).toContain(refusal)
  expect(reminder(w)).toContain('was not moved')
  expect(reminder(w)).toContain('The refusal goes back to the machine that asked')
  expect(reminder(w)).toContain('Do not run ledger task move')
})

for (const [what, reply] of [
  ['a failure with no clear outcome', ran(6, refused('The move of kid for move-0123456789abcdef0123 was begun before, and no outcome was written, so its outcome is unknown.'))],
  ['a refusal not written for the machine that asked', ran(1, refused('kid is parked.\nThe refused result is not on the remote (unknown).'))],
  ['output that is no JSON', ran(1, '', 'TypeError: boom')],
  ['a timeout', { deny: 'timed out' }],
] as const) {
  test(`after ${what}, the model is told the outcome of the move is unknown, never that it was not moved`, async ($, on) => {
    const w = world(on, { [MOVE]: reply }, { cwd: MAIN })

    await $.prompt.submit({ text: LINE })

    expect(reminder(w)).toContain('outcome is unknown')
    expect(reminder(w)).not.toContain('not moved')
    expect(reminder(w)).not.toContain('refusal')
    expect(reminder(w)).toContain('Do not run ledger task move')
  })
}

for (const text of [
  ` ${LINE}`,
  `${LINE} now`,
  `${LINE}\nAnd more.`,
  `Please:\n${LINE}`,
  `${NOTE}\n\n${NOTE}\n\n${LINE}`,
  `${NOTE}\n${LINE}`,
  `move kid #move:${ID}`,
  `move kid@. #move:${ID}`,
  `move kid@./repo #move:${ID}`,
  `move kid@~/repo #move:${ID}`,
  `move .kid@${KEY} #move:${ID}`,
  `move k!d@${KEY} #move:${ID}`,
  `move ${KID} #move:M-1`,
  `move ${KID} #move:${ID.toUpperCase()}`,
  `move ${KID} #move:${ID}0`,
  `go ${KID} #move:${ID}`,
  `move  ${KID} #move:${ID}`,
]) {
  test(`the prompt ${JSON.stringify(text)} is no move line, so ledger is not asked to move`, async ($, on) => {
    const w = world(on, {}, { cwd: MAIN })

    await $.prompt.submit({ text })

    expect(w.argvs()).toEqual([])
    expect(w.events).toEqual([`submit: ${text}`])
  })
}
