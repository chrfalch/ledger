import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const { dispatch, roundArgs, roundResult } = await import(new URL('./client.mjs', import.meta.url).href);
const cutoff = '2026-02-01T09:00:00Z';
const args = ['on-call-round', 'Owner/Repo', '--since', cutoff];

test('on-call intent needs explicit routing and precise UTC input before any network read', async () => {
  const run = (...argv: string[]) => dispatch('offline', 'default', argv, '.', 'read-only', {});
  assert.ok((await run('schema')).commands.includes('on-call-round'));
  assert.match((await run('schema', 'on-call-round')).read, /partial/);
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

test('on-call-round history parses exact filters and routes through the signed workflow verb', async t => {
  assert.deepEqual(roundArgs(['on-call-round', 'Owner/Repo', 'history']), {
    action: 'round-history', repo: 'owner/repo',
  });
  assert.deepEqual(roundArgs(['on-call-round', 'Owner/Repo', 'history', '--pr', '55849', '--limit', '20']), {
    action: 'round-history', repo: 'owner/repo', pr: 55849, limit: 20,
  });
  assert.deepEqual(roundArgs(['on-call-round', 'Owner/Repo', 'history', '--pr', '#55849']), {
    action: 'round-history', repo: 'owner/repo', pr: 55849,
  });
  assert.deepEqual(roundArgs(['on-call-round', 'Owner/Repo', 'history', '--pr', 'Owner/Repo#55849']), {
    action: 'round-history', repo: 'owner/repo', pr: 55849,
  });
  assert.deepEqual(
    roundArgs(['on-call-round', 'Owner/Repo', 'history', '--pr', 'https://github.com/Owner/Repo/pull/55849']),
    { action: 'round-history', repo: 'owner/repo', pr: 55849 },
  );
  assert.deepEqual(
    roundArgs([
      'on-call-round', 'Owner/Repo', 'history', '--issue', 'https://github.com/Owner/Repo/issues/42',
      '--round', 'round-1', '--cursor', 'eyJ0IjoxfQ', '--limit', '50',
    ]),
    { action: 'round-history', repo: 'owner/repo', issue: 42, roundId: 'round-1', cursor: 'eyJ0IjoxfQ', limit: 50 },
  );
  for (const bad of [
    ['--pr', '1', '--issue', '2'],
    ['--pr', '0'],
    ['--pr', 'other/repo#55849'],
    ['--pr', 'https://github.com/Owner/Repo/issues/55849'],
    ['--issue', 'https://github.com/Owner/Repo/pull/55849'],
    ['--limit', '0'],
    ['--limit', '101'],
    ['--round', '../bad'],
    ['--cursor', '--limit'],
    ['--pr', '1', '--pr', '2'],
    ['--unknown'],
  ]) {
    assert.throws(() => roundArgs(['on-call-round', 'Owner/Repo', 'history', ...bad]), /schema on-call-round/);
  }
  await assert.rejects(
    dispatch('offline', 'default', ['--space', 'duty', 'on-call-round', 'Owner/Repo', 'history'], '.', 'read-only', {}),
    /all-spaces planning/,
  );

  const root = mkdtempSync(join(tmpdir(), 'round-history-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { privateKey } = generateKeyPairSync('ed25519');
  writeFileSync(join(root, 'planning-key.pem'), privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600 });
  const received: { url: string; verb?: string; argument?: string }[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.url === '/api/spaces') return res.end(JSON.stringify([{ id: 'duty', title: 'On duty', revision: 1 }]));
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      received.push({ url: req.url ?? '', verb: body.command?.verb, argument: body.command?.argument });
      res.end(JSON.stringify({ rounds: [{ id: 'r1', status: 'finished', prs: 1, issues: 0, handoffs: 0 }] }));
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.close(); });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const result = await dispatch(
    'http://127.0.0.1:' + address.port,
    'default',
    ['--space', 'On duty', 'on-call-round', 'Owner/Repo', 'history', '--pr', '55849', '--limit', '20'],
    root,
    'all-spaces-planning',
    {},
  );
  assert.equal(result.rounds.length, 1);
  assert.deepEqual(received, [{
    url: '/api/spaces/duty/proposals',
    verb: 'workflow',
    argument: JSON.stringify({ action: 'round-history', repo: 'owner/repo', pr: 55849, limit: 20 }),
  }]);
});

test('round steps carry the latest token and the order this client knows', () => {
  const token = '12345678-1234-4321-8123-123456789abc', base = ['on-call-round', 'Example/App'];
  assert.deepEqual(roundArgs(base), { repo: 'example/app', action: 'open', order: 3 });
  for (const action of ['continue', 'next', 'post', 'bot', 'close', 'later', 'finish', 'more']) {
    assert.deepEqual(roundArgs([...base, action, token]), { repo: 'example/app', action, token, order: 3 });
    assert.throws(() => roundArgs([...base, action]));
  }
  assert.deepEqual(roundArgs([...base, 'close', token, 'Solved.']), { repo: 'example/app', action: 'close', token, text: 'Solved.', order: 3 });
  assert.equal(roundArgs([...base, 'close', token, '-'], () => 'Solved.\n').text, 'Solved.\n');
  assert.throws(() => roundArgs([...base, 'post', token, 'Other text']), /schema on-call-round/);
  assert.deepEqual(roundArgs([...base, 'close', token, '90', '-'], () => 'Old.'), { repo: 'example/app', action: 'close', token, number: 90, text: 'Old.', order: 3 });
  for (const number of ['0', 'x', '-1']) assert.throws(() => roundArgs([...base, 'close', token, number, 'Old.']), /schema on-call-round/);
  const head = 'a'.repeat(40), record = [...base, 'record', '7', head];
  assert.deepEqual(roundArgs([...base, 'left', '7']), { repo: 'example/app', action: 'left', number: 7, order: 3 });
  assert.deepEqual(roundArgs([...record, 'bot', 'done']), { repo: 'example/app', action: 'record', number: 7, head, part: 'bot', result: 'done', order: 3 });
  assert.equal(roundArgs([...record, 'ci', 'failed', 'HTTP 403']).note, 'HTTP 403');
  assert.equal(roundArgs([...record, 'post', 'started']).result, 'started');
  for (const step of [['post', 'started'], ['close', 'done']]) assert.equal(roundArgs([...record, ...step, 'draft-1']).id, 'draft-1');
  for (const bad of [['post', 'started', 'a b'], ['close', 'yes', 'draft-1'], ['bot', 'started', 'draft-1']]) assert.throws(() => roundArgs([...record, ...bad]), /schema on-call-round/);
  for (const bad of [['draft', 'done'], ['ci', 'failed'], ['ci', 'done', 'extra'], ['merge', 'done'], ['bot', 'approved'], ['bot']])
    assert.throws(() => roundArgs([...record, ...bad]), /schema on-call-round/);
  assert.throws(() => roundArgs([...base, 'record', '7', 'abc', 'bot', 'done']), /schema on-call-round/);
  // Steps of the previous order.
  for (const action of ['setup', 'skip', 'add', 'link', 'offer', 'workflow', 'resume', 'refresh', 'park', 'cancel'])
    assert.throws(() => roundArgs([...base, action, token]), /schema on-call-round/);
  assert.throws(() => roundArgs([...base, '--offset', '20']));
});

test('a question links the card of its pull request', () => {
  const question = { phase: 'question', pullRequest: { url: 'https://github.com/team/garden/pull/1', task: 'round-1' } };
  assert.deepEqual(roundResult(question, 'my garden', 'https://ledger.example/'),
    { ...question, pullRequest: { ...question.pullRequest, card: 'https://ledger.example/#my%20garden?task=round-1' } });
  assert.deepEqual(roundResult({ phase: 'done' }, 'garden'), { phase: 'done' });
});

test('an old host is named as the old one, not this client', () => {
  // Its words, from before it told its own order.
  const old = { phase: 'update-client', authority: 'none', next: 'Stop. This Ledger client is too old for on-call rounds and nothing was changed.' };
  const answer = roundResult(old, 'garden');
  assert.equal(answer.phase, 'update-host');
  assert.match(answer.next, /host is older than this client.*Update the host/i);
  assert.doesNotMatch(answer.next, /client is too old/);
  const newer = { ...old, order: 4 };
  assert.deepEqual(roundResult(newer, 'garden'), newer);
});
