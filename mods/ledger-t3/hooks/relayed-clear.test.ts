import { expect, test } from 'claude-code/testing'

import { turnEnd, type world } from './fake-ledger.test-helper'
import { answer, ASK_CLEAR, ASK_OTHER, CLEAR_QUESTION, childWorld, nextCalls, OTHER_QUESTION, PARENT, PICKED_CLEAR, plugins, relayed } from './relayed-clear.test-helper'

// A child its parent's thread started sends that thread its clear-point question. The parent's pick of "Save, clear and
// continue", relayed back as the answer to that question, approves the child's /ledger:next once, as the operator's does.

for (const label of ['Save, clear and continue (Recommended)', 'Save, clear and continue']) {
  test(`the parent's relayed answer "${label}" to the child's clear-point question lets the model run /ledger:next once`, plugins, async ($, on) => {
    const w = childWorld(on)

    const asked = await $.tool.call(ASK_CLEAR)
    await $.prompt.submit({ text: relayed(PARENT, answer(CLEAR_QUESTION, label)) })
    const first = await $.tool.call({ tool: 'Skill', skill: 'ledger:next' })
    const second = await $.tool.call({ tool: 'Skill', skill: 'ledger:next' })

    expect(asked.deny).toBeDefined()
    expect(w.sends).toHaveLength(1)
    expect(first.deny).toBeUndefined()
    expect(second.deny).toBeDefined()
    expect(nextCalls(w)).toHaveLength(1)
    expect(w.reminders.join('\n')).toContain('/ledger:next')
  })
}

test('the parent\'s pick arrives after the turn that asked ended, as it does in T3, and lets the model run /ledger:next once', plugins, async ($, on) => {
  const w = childWorld(on)

  await $.tool.call(ASK_CLEAR)
  await $.turn.complete(turnEnd)
  await $.prompt.submit({ text: PICKED_CLEAR })
  const first = await $.tool.call({ tool: 'Skill', skill: 'ledger:next' })
  const second = await $.tool.call({ tool: 'Skill', skill: 'ledger:next' })

  expect(first.deny).toBeUndefined()
  expect(second.deny).toBeDefined()
  expect(nextCalls(w)).toHaveLength(1)
})

test('a relayed pick of the clear point is read with whitespace around its answer line', plugins, async ($, on) => {
  const w = childWorld(on)

  await $.tool.call(ASK_CLEAR)
  await $.prompt.submit({ text: relayed(PARENT, '', `  ${answer(CLEAR_QUESTION, 'Save, clear and continue (Recommended)')}  `, '') })
  const next = await $.tool.call({ tool: 'Skill', skill: 'ledger:next' })

  expect(next.deny).toBeUndefined()
  expect(nextCalls(w)).toHaveLength(1)
})

test('a relayed pick of the clear point is read with whitespace after its relay line', plugins, async ($, on) => {
  const w = childWorld(on)

  await $.tool.call(ASK_CLEAR)
  await $.prompt.submit({ text: PICKED_CLEAR.replace('\n', ' \t\n') })
  const next = await $.tool.call({ tool: 'Skill', skill: 'ledger:next' })

  expect(next.deny).toBeUndefined()
  expect(nextCalls(w)).toHaveLength(1)
})

const PICK = answer(CLEAR_QUESTION, 'Save, clear and continue')

/** Each sequence ends with a prompt that picks the clear point, which must not approve /ledger:next. */
const refused: Record<string, ($: Parameters<Parameters<typeof test>[2]>[0], w: ReturnType<typeof world>) => Promise<void>> = {
  'a relay from another thread': async $ => {
    await $.tool.call(ASK_CLEAR)
    await $.prompt.submit({ text: relayed('T-other', answer(CLEAR_QUESTION, 'Save, clear and continue (Recommended)')) })
  },
  'a relay from the parent with another answer': async $ => {
    await $.tool.call(ASK_CLEAR)
    await $.prompt.submit({ text: relayed(PARENT, answer(CLEAR_QUESTION, 'Not now')) })
  },
  'a relay whose clear-point label answers another question': async $ => {
    await $.tool.call(ASK_CLEAR)
    await $.prompt.submit({ text: relayed(PARENT, answer(OTHER_QUESTION, 'Save, clear and continue')) })
  },
  'a relay whose answer line only quotes the clear-point question inside another question': async $ => {
    await $.tool.call(ASK_CLEAR)
    await $.prompt.submit({ text: relayed(PARENT, answer(`Is "${CLEAR_QUESTION}": a good question`, 'Save, clear and continue')) })
  },
  'a relay whose relay line follows a blank line': async $ => {
    await $.tool.call(ASK_CLEAR)
    await $.prompt.submit({ text: `\n${PICKED_CLEAR}` })
  },
  'a relay whose relay line is indented': async $ => {
    await $.tool.call(ASK_CLEAR)
    await $.prompt.submit({ text: ` ${PICKED_CLEAR}` })
  },
  'a relay that answers the clear-point question twice': async $ => {
    await $.tool.call(ASK_CLEAR)
    await $.prompt.submit({ text: relayed(PARENT, PICK, PICK) })
  },
  'a relay that answers the clear-point question with the pick and "Not now"': async $ => {
    await $.tool.call(ASK_CLEAR)
    await $.prompt.submit({ text: relayed(PARENT, PICK, answer(CLEAR_QUESTION, 'Not now')) })
  },
  'a relay that answers the clear-point question with "Not now" and the pick': async $ => {
    await $.tool.call(ASK_CLEAR)
    await $.prompt.submit({ text: relayed(PARENT, answer(CLEAR_QUESTION, 'Not now'), PICK) })
  },
  "a relay after a subagent's question box since the clear-point question": async $ => {
    await $.tool.call(ASK_CLEAR)
    await $.tool.call({ ...ASK_OTHER, agentId: 'a1' })
    await $.prompt.submit({ text: PICKED_CLEAR })
  },
  'a relay after a question box that came with its answers since the clear-point question': async $ => {
    await $.tool.call(ASK_CLEAR)
    await $.tool.call({ ...ASK_OTHER, answers: { [OTHER_QUESTION]: 'Files' } })
    await $.prompt.submit({ text: PICKED_CLEAR })
  },
  "a relayed pick after a later question box, whose answer the ledger mod writes": async $ => {
    await $.tool.call(ASK_CLEAR)
    await $.prompt.submit({ text: PICKED_CLEAR })
    await $.tool.call({ ...ASK_OTHER, agentId: 'a1' })
  },
  'a relay that picks the clear point with no clear-point question asked': async $ => {
    await $.prompt.submit({ text: PICKED_CLEAR })
  },
  'a relay after a prompt the operator typed since the question': async $ => {
    await $.tool.call(ASK_CLEAR)
    await $.prompt.submit({ text: 'Carry on with the tests first.' })
    await $.prompt.submit({ text: PICKED_CLEAR })
  },
  'a relay after the child asked a question with no clear-point option': async $ => {
    await $.tool.call(ASK_OTHER)
    await $.prompt.submit({ text: PICKED_CLEAR })
  },
  'a relay that reaches a new session of the thread': async ($, w) => {
    await $.tool.call(ASK_CLEAR)
    w.newSession('session-2')
    await $.prompt.submit({ text: PICKED_CLEAR })
  },
  'a second relay of the same pick': async $ => {
    await $.tool.call(ASK_CLEAR)
    await $.prompt.submit({ text: PICKED_CLEAR })
    await $.prompt.submit({ text: PICKED_CLEAR })
  },
  'a relayed pick read by a new session of the thread': async ($, w) => {
    await $.tool.call(ASK_CLEAR)
    await $.prompt.submit({ text: PICKED_CLEAR })
    w.newSession('session-2')
  },
  'a relayed pick after a later question box that went to the parent': async $ => {
    await $.tool.call(ASK_CLEAR)
    await $.prompt.submit({ text: PICKED_CLEAR })
    await $.tool.call(ASK_OTHER)
  },
  'a relayed pick whose turn ended': async $ => {
    await $.tool.call(ASK_CLEAR)
    await $.prompt.submit({ text: PICKED_CLEAR })
    await $.turn.complete(turnEnd)
  },
}

for (const [name, steps] of Object.entries(refused)) {
  test(`${name} does not let the model run /ledger:next`, plugins, async ($, on) => {
    const w = childWorld(on)

    await steps($, w)
    const next = await $.tool.call({ tool: 'Skill', skill: 'ledger:next' })

    expect(next.deny).toBeDefined()
    expect(nextCalls(w)).toEqual([])
  })
}

test("a read of the ledger mod's approval that fails still uses up the relayed pick, so a retry in the same turn is refused", plugins, async ($, on) => {
  const w = childWorld(on)
  let failReads = 1
  on('state.get', { plugin: 'ledger', key: 'clearApproved' }, async (_, e, next) => (failReads-- > 0 ? { deny: 'state clearApproved is down' } : next(e)))

  await $.tool.call(ASK_CLEAR)
  await $.prompt.submit({ text: PICKED_CLEAR })
  const failed = await $.tool.call({ tool: 'Skill', skill: 'ledger:next' })
  const retried = await $.tool.call({ tool: 'Skill', skill: 'ledger:next' })

  expect(failed.deny).toContain('clearApproved is down')
  expect(retried.deny).toBeDefined()
  expect(nextCalls(w)).toEqual([])
})
