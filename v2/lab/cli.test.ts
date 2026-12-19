import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { promisify } from 'node:util';

test('lab CLI pins scope, sends a single authenticated command and fails closed', async t => {
  const dir = mkdtempSync(tmpdir() + '/ledger-lab-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = dir + '/config', file = dir + '/data';
  const token = randomUUID(), scope = { run: 'r', operation: 'o', revision: 1 };
  const calls: unknown[] = [];
  let mode = 'ok';
  const server = createServer(async (req, res) => {
    assert.equal(req.method, 'POST');
    assert.equal(req.url, '/lab');
    assert.equal(req.headers.authorization, 'Bearer ' + token);
    let body = '';
    for await (const chunk of req) body += chunk;
    calls.push(JSON.parse(body));
    if (mode === 'drop') return res.destroy();
    if (mode === 'redirect') res.writeHead(307, { location: '/lab' });
    if (mode === 'reject') res.writeHead(409);
    res.end(JSON.stringify(mode === 'reject' ? { error: 'stale' } : { version: 2 }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.close(); });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const url = 'http://127.0.0.1:' + address.port;
  const save = (endpoint = url) => writeFileSync(config,
    JSON.stringify({ ...scope, token, url: endpoint }), { mode: 0o600 });
  const cli = (...args: string[]) => promisify(execFile)(process.execPath,
    ['--import', 'tsx', 'v2/lab/cli.ts', ...args]);
  const fails = (...args: string[]) => assert.rejects(cli(...args),
    e => e instanceof Error && 'code' in e && e.code === 1 && 'stdout' in e && !e.stdout &&
      'stderr' in e && typeof e.stderr === 'string' && !e.stderr.includes(token));
  save();
  assert.deepEqual(JSON.parse((await cli(config, 'run')).stdout), { version: 2 });
  const write = { expected: 2, request: randomUUID(), data: {} };
  writeFileSync(file, JSON.stringify({ ...write, action: 'revoke', run: 'other' }));
  await cli(config, 'consume', file);
  assert.deepEqual(calls, [{ ...scope, action: 'run' }, { ...scope, action: 'consume', ...write }]);
  for (mode of ['reject', 'drop', 'redirect']) await fails(config, 'consume', file);
  assert.equal(calls.length, 5);
  await fails(config, 'consume');
  await fails(config, 'run', file);
  symlinkSync(config, dir + '/link');
  await fails(dir + '/link', 'run');
  chmodSync(config, 0o644);
  await fails(config, 'run');
  chmodSync(config, 0o600);
  save('http://localhost.example.invalid');
  await fails(config, 'run');
  save(url.replace('127.', 'user@127.'));
  await fails(config, 'run');
  assert.equal(calls.length, 5);
});
