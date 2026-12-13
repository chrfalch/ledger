import { expect, test } from 'claude-code/testing'

import { done, MAIN, ran, refused, world, type Reply } from './fake-ledger.test-helper'

// LLP 0004, "Sends": the receiving prompt hook marks each `#mailbox:<id>` it sees on this host through
// `ledger mailbox receive`, and drops a second delivery of that id, so the model never reads it.

const NOTE = "[T3 Code: this message came through T3 Code's tools, not from the user typing in this chat.]"
const ID = 'send-0123456789abcdef0123'
const SENT = `The answer is yes.\n#mailbox:${ID}`
const RECEIVE = `mailbox receive ${ID} --json`
const DROPPED = `Ledger dropped a second delivery of mailbox message ${ID}.`
const NEW = done({ id: ID, receipt: 'new' })
const SEEN = done({ id: ID, receipt: 'seen' })

const submitted = (w: ReturnType<typeof world>): string[] => w.events.filter(event => event.startsWith('submit: '))

for (const text of [SENT, `${NOTE}\n\n${SENT}`]) {
  test(`the first delivery of ${JSON.stringify(text)} goes through unchanged, once ledger marks its id`, async ($, on) => {
    const w = world(on, { [RECEIVE]: NEW }, { cwd: MAIN })

    const answer = await $.prompt.submit({ text })

    expect(answer.drop).toBeUndefined()
    expect(submitted(w)).toEqual([`submit: ${text}`])
    expect(w.argvs()).toEqual([RECEIVE.split(' ')])
  })

  test(`a second delivery of ${JSON.stringify(text)} is dropped, so the model never reads it`, async ($, on) => {
    const w = world(on, { [RECEIVE]: NEW }, { cwd: MAIN })

    await $.prompt.submit({ text })
    w.reply(RECEIVE, SEEN)
    const again = await $.prompt.submit({ text })

    expect(again.drop).toBe(DROPPED)
    expect(submitted(w)).toEqual([`submit: ${text}`])
    expect(w.argvs()).toEqual([RECEIVE.split(' '), RECEIVE.split(' ')])
  })
}

test('a second delivery that also reads as a slash command is dropped before the command is looked at', async ($, on) => {
  const w = world(on, { [RECEIVE]: SEEN }, { cwd: MAIN })
  const args = `kid\n#mailbox:${ID}`

  const answer = await $.prompt.submit({ text: `/ledger:go ${args}`, command: { name: 'ledger:go', args } })

  expect(answer.drop).toBe(DROPPED)
  expect(submitted(w)).toEqual([])
  expect(w.argvs()).toEqual([RECEIVE.split(' ')])
})

for (const text of [
  `#mailbox:${ID}\nThe answer is yes.`,
  `The answer is yes.\n#mailbox:${ID}\n\nAnd more.`,
  `The answer is yes. #mailbox:${ID}`,
  'The answer is yes.\n#mailbox:.hidden',
  'The answer is yes.\n#mailbox:-option',
  'The answer is yes.\n#mailbox:../up',
  'The answer is yes.\n#mailbox:',
  'The answer is yes.\n#mailbox:example',
  'The answer is yes.\n#mailbox:send-1',
  `The answer is yes.\n#mailbox:${ID}0`,
  `The answer is yes.\n#mailbox:${ID.toUpperCase()}`,
  'The answer is yes.',
]) {
  test(`the prompt ${JSON.stringify(text)} carries no receipt: it goes through, and ledger is not asked`, async ($, on) => {
    const w = world(on, {}, { cwd: MAIN })

    await $.prompt.submit({ text })
    await $.prompt.submit({ text })

    expect(submitted(w)).toEqual([`submit: ${text}`, `submit: ${text}`])
    expect(w.argvs()).toEqual([])
  })
}

const failures: [string, Reply | undefined][] = [
  ['refuses', refused(`"${ID}" could not be marked: EACCES: permission denied.`)],
  ['does not run', undefined],
  ['prints no JSON', ran(0, 'seen')],
  ['answers with no receipt', done({ id: ID })],
  ['answers with an unknown receipt', done({ id: ID, receipt: 'maybe' })],
]
for (const [what, reply] of failures) {
  test(`a message whose receipt ledger ${what} goes through, as a duplicate costs less than a lost message`, async ($, on) => {
    const w = world(on, reply === undefined ? {} : { [RECEIVE]: reply }, { cwd: MAIN })

    await $.prompt.submit({ text: SENT })
    await $.prompt.submit({ text: SENT })

    expect(submitted(w)).toEqual([`submit: ${SENT}`, `submit: ${SENT}`])
    expect(w.argvs()).toEqual([RECEIVE.split(' '), RECEIVE.split(' ')])
  })
}
