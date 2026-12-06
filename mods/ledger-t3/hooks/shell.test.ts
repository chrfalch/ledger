import { expect, test } from 'claude-code/testing'

import { dispatchPickSlug, runsLedgerRetire } from './shell'

// A redirect's file descriptor number and its target are no words of the command.

for (const command of [
  'ledger dispatch pick 2>/dev/null kid --json',
  'ledger dispatch pick --json 2>err kid',
  'ledger dispatch pick --json 2> err kid',
  'ledger dispatch pick kid --repo /repo --json 2>&1',
  'ledger dispatch pick >out.json kid --json',
  'ledger dispatch pick >>out.json 2>&1 kid --json',
  'ledger dispatch pick &>out.json kid --json',
  'ledger dispatch pick < /dev/null kid --json',
  '2>/dev/null ledger dispatch pick kid --json',
  'cd /repo && >out.json bin/ledger dispatch pick kid --json',
]) {
  test(`the task of ${JSON.stringify(command)} is kid`, async () => {
    expect(dispatchPickSlug(command)).toBe('kid')
  })
}

test('a number that is a word of its own before a redirect stays a word', async () => {
  expect(dispatchPickSlug('ledger dispatch pick 2 >/dev/null')).toBe('2')
})

test('a redirect does not hide a ledger task retire behind its target', async () => {
  expect(runsLedgerRetire('2>/dev/null ledger task retire kid')).toBe(true)
})
