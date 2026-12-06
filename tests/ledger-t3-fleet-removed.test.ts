import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { REPO } from './helpers.js';

// Lives here, not in the mod's tests: `claude plugin test` gives a test file no filesystem.

test('ledger-t3 has no /ledger-t3:fleet command: /ledger:go of a parent starts its children', () => {
  assert.equal(existsSync(path.join(REPO, 'mods/ledger-t3/commands/fleet.md')), false);
});

test('the dispatch offer of ledger-t3 has no fleet flag', () => {
  const types = readFileSync(path.join(REPO, 'mods/ledger-t3/types/index.d.ts'), 'utf8');
  const offer = /dispatchOffer: \{[^}]*\}/.exec(types)?.[0];
  assert.ok(offer !== undefined, 'the types name no dispatchOffer');
  assert.doesNotMatch(offer, /\bfleet\b/);
});
