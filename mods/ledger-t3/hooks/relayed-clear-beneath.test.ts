import { expect, test, tier } from 'claude-code/testing'

import { ASK_CLEAR, childWorld, nextCalls, PICKED_CLEAR, plugins } from './relayed-clear.test-helper'

// Beneath the ledger mod, its question box hook runs first and writes `clearApproved` after the parent's thread took the
// box; that write must not end the pick the parent's reply brings later.
tier('append')

test("the parent's relayed pick of the clear point still approves /ledger:next when the ledger mod's box hook runs first", plugins, async ($, on) => {
  const w = childWorld(on)

  const asked = await $.tool.call(ASK_CLEAR)
  await $.prompt.submit({ text: PICKED_CLEAR })
  const first = await $.tool.call({ tool: 'Skill', skill: 'ledger:next' })
  const second = await $.tool.call({ tool: 'Skill', skill: 'ledger:next' })

  expect(asked.deny).toBeDefined()
  expect(w.clearApprovals[0]).toBe(false)
  expect(first.deny).toBeUndefined()
  expect(second.deny).toBeDefined()
  expect(nextCalls(w)).toHaveLength(1)
})
