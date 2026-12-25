// The canvas host of one evaluation run: the real fixture server of v2/server, over a planning store
// that the case seeds, behind the Tailscale Serve name that the sandbox's Ledger install points at.
// `tsx evals/ledger/canvas.ts <directory>`: reads <directory>/seed.json, writes <directory>/port when
// it listens, and runs until it is killed. The store stays in <directory> for the grader to read.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { PlanningStore } from '../../v2/core/planning.js';
import { startFixtureServer } from '../../v2/server/server.js';
import type { Seed } from './lib.js';
import { CANVAS_HOST, CANVAS_LOGIN, seedStore } from './lib.js';

const directory = process.argv[2];
if (!directory) throw Error('usage: canvas.ts <directory>');
const seed = JSON.parse(readFileSync(join(directory, 'seed.json'), 'utf8')) as Seed;

const store = PlanningStore.create(join(directory, 'planning.sqlite'));
seedStore(store, seed);
const { url } = await startFixtureServer(store, '.', 0, { host: CANVAS_HOST, login: CANVAS_LOGIN }, undefined, join(directory, 'timelines'),
  undefined, join(directory, 'worktrees'), join(directory, 'meter-hub.sqlite'), join(directory, 'pr-inbox.sqlite'),
  join(directory, 'work-inbox.sqlite'), join(directory, 'handled.sqlite'), join(directory, 'planning-grants.json'));
writeFileSync(join(directory, 'port'), new URL(url).port);
