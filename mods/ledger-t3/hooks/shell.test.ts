import { expect, test } from 'claude-code/testing'

import { runsLedgerRetire } from './shell'

// A redirect's file descriptor number and its target are no words of the command.

test('a redirect does not hide a ledger task retire behind its target', async () => {
  expect(runsLedgerRetire('2>/dev/null ledger task retire kid')).toBe(true)
})
