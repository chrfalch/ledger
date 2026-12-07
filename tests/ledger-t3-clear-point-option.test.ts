import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { CLEAR_POINT_OPTION } from '../mods/ledger/hooks/ledger.js';
import { REPO } from './helpers.js';

// Lives here, as ledger-t3-continue-typed.test.ts does: a mod's tests import its own files only, and ledger-t3's
// instructions are read as text.
const instructions = readFileSync(path.join(REPO, 'mods/ledger-t3/hooks/instructions.ts'), 'utf8');

test("the clear-point option ledger-t3 matches in a parent's relayed answer is the ledger mod's", () => {
  assert.equal(/export const CLEAR_POINT_OPTION = '([^']*)'/.exec(instructions)?.[1], CLEAR_POINT_OPTION);
});
