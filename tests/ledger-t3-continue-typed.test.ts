import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { continueTypedArgs } from '../mods/ledger/hooks/ledger.js';
import { REPO } from './helpers.js';

// Lives here, not in the mod's tests: `claude plugin test` lets a mod import its own files only. ledger-t3's instructions
// import types from 'claude-code', which this repo's typecheck cannot resolve, so they are read as text.
const instructions = readFileSync(path.join(REPO, 'mods/ledger-t3/hooks/instructions.ts'), 'utf8');
const constant = (name: string): string | undefined => new RegExp(`export const ${name} = '([^']*)'`).exec(instructions)?.[1];

test("ledger-t3's copy of the type-go line it replaces is the line the ledger mod writes under continue: typed", () => {
  const marker = constant('CONTINUE_TYPED');
  const typeGo = constant('CONTINUE_TYPED_FALLBACK');
  assert.ok(marker !== undefined && typeGo !== undefined, 'instructions.ts names CONTINUE_TYPED and CONTINUE_TYPED_FALLBACK');
  assert.equal(`${marker}\n${typeGo}kid`, continueTypedArgs('kid'));
});
