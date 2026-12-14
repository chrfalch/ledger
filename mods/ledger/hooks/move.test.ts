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

for (const [what, refusal] of [
  ['a task another session holds', 'kid was not moved: it is running on machine-a, where session s-2 holds its claim, last active at 2026-12-14T10:00:00Z. Continue there.'],
  ['a task no longer active here', `${KID} is no active task on machine-a, so it was not moved.`],
] as const) {
  test(`a move that ledger refuses for ${what}, with the refusal written for the machine that asked, tells the model why`, async ($, on) => {
    const w = world(on, { [MOVE]: ran(1, refused(refusal, 'move-refused')) }, { cwd: MAIN })

    await $.prompt.submit({ text: LINE })

    expect(reminder(w)).toContain(refusal)
    expect(reminder(w)).toContain('was not moved')
    expect(reminder(w)).toContain('The refusal goes back to the machine that asked')
    expect(reminder(w)).toContain('Do not run ledger task move')
  })
}

const BEGUN = `A move of kid for the move request ${ID} began at 2026-12-14T10:00:00.000Z and wrote no outcome, so its outcome is unknown: it may have moved. It is not moved again; check where kid is before anything else moves it.`
const BUSY = `Another run holds the move request ${ID}, so the outcome of the move of kid is unknown here: that run may move it.`
const UNWRITTEN = `kid is parked, so it was not moved. Unpark it first: ledger task unpark kid\nThe refused result of the move request ${ID} is not on the remote (unknown), so the machine that asked may report the move as unknown.`

// `said` is ledger's own text, which the reminder quotes as it is: a refusal not on the remote says the task was not
// moved, and a begun move that it is not moved again. Only the hook's own words must never say so.
for (const [what, reply, said] of [
  ['a move begun with no outcome written', ran(6, JSON.stringify({ ok: false, error: BEGUN, needsOperator: true })), BEGUN],
  ['another run that holds the request', ran(1, refused(BUSY)), BUSY],
  ['a refusal not written for the machine that asked', ran(1, refused(UNWRITTEN)), UNWRITTEN],
  ['output that is no JSON', ran(1, '', 'TypeError: boom'), ''],
  ['a timeout', { deny: 'timed out' }, ''],
] as const) {
  test(`after ${what}, the model is told the outcome of the move is unknown, never that it was not moved`, async ($, on) => {
    const w = world(on, { [MOVE]: reply }, { cwd: MAIN })

    await $.prompt.submit({ text: LINE })

    const own = reminder(w).replace(said, '')
    expect(reminder(w)).toContain(said)
    expect(own).toContain('outcome is unknown')
    expect(own).not.toContain('not moved')
    expect(own).not.toContain('refusal')
    expect(own).toContain('Do not run ledger task move')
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
