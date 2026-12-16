import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { openFixture } from './fixture.js';
import { startFixtureServer } from './server.js';

const { values } = parseArgs({
  options: { 'fixture-dir': { type: 'string' }, port: { type: 'string', default: '0' } },
});
const port = Number(values.port);
if (!/^\d+$/.test(values.port) || port > 65535) throw Error('Expected a port between 0 and 65535');
const directory = values['fixture-dir'] === undefined ?
  mkdtempSync(join(tmpdir(), 'ledger-v2-fixture-')) : resolve(values['fixture-dir']);
const store = openFixture(directory);
try {
  const { server, url } = await startFixtureServer(store, fileURLToPath(new URL('../canvas/dist/', import.meta.url)), port);
  console.log(`Fixture server listening at ${url}\nFixture directory: ${directory}`);
  const stop = () => { server.close(() => store.close()); };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
} catch (error) {
  store.close();
  throw error;
}
