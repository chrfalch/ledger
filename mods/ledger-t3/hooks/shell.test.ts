import { expect, test } from 'claude-code/testing'

import { runsLedgerTaskPr } from './shell'

// A redirect's file descriptor number and its target are no words of the command.

test('a redirect does not hide a ledger task pr behind its target', async () => {
  expect(runsLedgerTaskPr('2>/dev/null ledger task pr kid')).toBe(true)
})
