import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';

const { dispatch } = await import(new URL('./client.mjs', import.meta.url).href);
const cutoff = '2026-02-01T09:00:00Z';
const args = ['on-call-round', 'Owner/Repo', '--since', cutoff];

test('on-call intent needs explicit routing and precise UTC input before any network read', async () => {
  const run = (...argv: string[]) => dispatch('offline', 'default', argv, '.', 'read-only', {});
  assert.ok((await run('schema')).commands.includes('on-call-round'));
  assert.match((await run('schema', 'on-call-round')).coverage, /partial/);
  await assert.rejects(run(...args), /explicitly/);
  await assert.rejects(run('--canvas', '042', ...args), /explicitly/);
  for (const invalid of [
    args.slice(0, 2), [...args, '--commit'], ['on-call-round', '../owner/repo', '--since', cutoff],
    ...['2025-02-29T00:00:00Z', '9999-01-01T00:00:00Z', 'yesterday', '2024-01-01T01:00:00+01:00']
      .map(stamp => [...args.slice(0, 3), stamp]),
  ]) await assert.rejects(run('--space', 'trial', ...invalid), /schema on-call-round/);
});

test('preview uses one guarded GET after space resolution and preserves incomplete evidence', async t => {
  const since = Date.parse(cutoff);
  const preview = {
    space: 'duty', repo: 'owner/repo', since, until: since + 10000, authority: 'none', complete: false,
    gaps: ['budget'], requests: 6, queue: [], changes: [{ taskId: 'one' }],
  };
  let reply: unknown = preview;
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(req.method + ' ' + req.url);
    res.setHeader('content-type', 'application/json');
    if (req.url === '/api/spaces') return res.end(JSON.stringify([{ id: 'duty', title: 'On duty', revision: 1 }]));
    if (req.headers['x-ledger-fixture'] !== '1') return res.writeHead(403).end();
    res.end(JSON.stringify(reply));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.close(); });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const run = () => dispatch('http://127.0.0.1:' + address.port, 'default',
    ['--space', 'On duty', ...args], '.', 'read-only', { CODEX_THREAD_ID: 'unrelated' });
  assert.deepEqual(await run(), preview);
  assert.deepEqual(requests, ['GET /api/spaces', 'GET /api/spaces/duty/on-call-round?repo=owner%2Frepo&since=' + since]);
  for (const change of [{ space: 'other' }, { authority: 'write' }, { repo: 'other/one' }, { since: 1 }, { complete: true }, { queue: null }]) {
    reply = { ...preview, ...change };
    await assert.rejects(run(), /Incompatible/);
  }
  reply = { ...preview, complete: true, gaps: [] };
  assert.deepEqual(await run(), reply);
});
