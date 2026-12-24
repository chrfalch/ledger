import { observedPrs } from './pr-inbox.js';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { settleRounds } from '../rounds/session.js';
import { startNpmObserver } from '../follow/npm-tick.js';
import { openFixture } from './fixture.js';
import { startFixtureServer } from './server.js';

const { values } = parseArgs({
  options: {
    'serve-host': { type: 'string' }, 'serve-login': { type: 'string' },
    'fixture-dir': { type: 'string' }, 'fleet-file': { type: 'string' },
    port: { type: 'string', default: '0' },
  },
});
const port = Number(values.port);
if (!/^\d+$/.test(values.port) || port > 65535) throw Error('Expected a port between 0 and 65535');
const host = values['serve-host'];
const login = values['serve-login'];
if ((host !== undefined || login !== undefined) && (!host || !login)) {
  throw Error('Supply both --serve-host and --serve-login');
}
const directory = values['fixture-dir'] === undefined ?
  mkdtempSync(join(tmpdir(), 'ledger-v2-fixture-')) : resolve(values['fixture-dir']);
const store = openFixture(directory);
try {
  const { server, url } = await startFixtureServer(store, fileURLToPath(new URL('../canvas/dist/', import.meta.url)), port,
    host && login ? { host, login, trial: values['fixture-dir'] === undefined } : undefined, values['fleet-file'], join(directory, 'timelines'), join(directory, 'planning.sqlite.attention'),
    join(directory, 'worktrees'), join(directory, 'meter-hub.sqlite'), join(directory, 'pr-inbox.sqlite'), join(directory, 'work-inbox.sqlite'), join(directory, 'handled.sqlite'),
    join(directory, 'planning-grants.json'));
  console.log(`Fixture server listening at ${url}\nFixture directory: ${directory}`);
  const inboxFile = join(directory, 'pr-inbox.sqlite');
  const stopNpm = host && login && values['fixture-dir'] !== undefined
    ? startNpmObserver(join(directory, 'planning.sqlite'), () => store.listSpaces().map(s => s.id), space => {
      store.settleCompletion(space, links => observedPrs(inboxFile, links));
      settleRounds({ store, inboxFile }, space);
    }) : undefined;
  const stop = () => { stopNpm?.(); server.close(() => store.close()); };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
} catch (error) {
  store.close();
  throw error;
}
