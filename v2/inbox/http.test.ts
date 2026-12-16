import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { gzipSync } from 'node:zlib';
import { startInboxHttpFixture } from './http.js';
import { Hub } from './hub.js';
import { day, encode, type Grant, type Note, type Status } from './note.js';

const sender = { host: 'alpha', installation: 'a1' };
const receiver = { host: 'beta', installation: 'b1' };
const stranger = { host: 'gamma', installation: 'c1' };
const replacement = { host: 'beta', installation: 'b2' };
const messages = '/board/messages';

async function fixture(t: TestContext) {
  let time = Date.UTC(2026, 11, 16);
  const db = new DatabaseSync(':memory:');
  const hub = new Hub(db, () => time);
  const enrolled = [sender, receiver, stranger];
  for (const address of enrolled) hub.enroll(address);
  const http = await startInboxHttpFixture(hub, [...enrolled, replacement].map(a => a.installation));
  t.after(async () => {
    await http.close();
    db.close();
  });
  const token = (installation: string) => http.credentials.get(installation)!;
  const headers = (credential?: string) => ({
    'Content-Type': 'application/json',
    ...(credential ? { Authorization: `Bearer ${credential}` } : {}),
  });
  const raw = (path: string, body: BodyInit, credential = token(sender.installation)) =>
    fetch(http.url + path, { method: 'POST', headers: headers(credential), body });
  async function call<T = unknown>(installation: string | undefined, path: string, body?: unknown) {
    const authorization = installation ? token(installation) : undefined;
    const response = await fetch(http.url + path, {
      headers: headers(authorization),
      ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() as T };
  }
  async function ok<T>(installation: string, path: string, body?: unknown): Promise<T> {
    const result = await call<T>(installation, path, body);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    return result.body;
  }
  function note(id: string, text = '/ledger:go example\u0000\n#sync: 🧪'): Note {
    return {
      version: 1, type: 'machine.note', id, createdAt: new Date(time).toISOString(),
      from: { host: sender.host }, to: receiver, payload: { text },
    };
  }
  return { http, hub, token, headers, raw, call, ok, note, advance: (ms: number) => { time += ms; } };
}

// Forward the real request, then close the downstream socket without forwarding
// the hub's reply. The upstream response proves the transition had committed.
async function loseReply(url: string, token: string, path: string, body: unknown) {
  let upstreamStatus: number | undefined;
  const relay = createServer((incoming, outgoing) => {
    const upstream = request(url + incoming.url, {
      method: incoming.method, headers: incoming.headers,
    }, response => {
      upstreamStatus = response.statusCode;
      response.destroy();
      outgoing.destroy();
    });
    upstream.on('error', () => outgoing.destroy());
    incoming.pipe(upstream);
  });
  await new Promise<void>(resolve => relay.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = relay.address() as AddressInfo;
    await assert.rejects(fetch(`http://127.0.0.1:${port}${path}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }), TypeError);
    assert.equal(upstreamStatus, 200);
  } finally {
    await new Promise<void>((resolve, reject) => {
      relay.close(error => error ? reject(error) : resolve());
      relay.closeAllConnections();
    });
  }
}

test('HTTP retry recovers lost acceptance, attempt and receipt replies', async t => {
  const f = await fixture(t);
  const a = sender.installation;
  const b = receiver.installation;
  const { hostname, port } = new URL(f.http.url);
  assert.equal(hostname, '127.0.0.1');
  assert.ok(Number(port) > 0);
  const to = await f.ok(a, '/board/hosts/beta');
  assert.deepEqual(to, receiver);

  const note = f.note('lost');
  const id = `${messages}/${note.id}`;
  const ack = `${id}/ack`;
  f.advance(2_000);
  await loseReply(f.http.url, f.token(a), messages, note);
  f.advance(day - 1);
  const accepted = await f.ok<Status>(a, id);
  assert.equal(accepted.state, 'queued');
  assert.deepEqual(await f.ok(a, messages, note), accepted);
  assert.deepEqual(await f.ok(b, messages), { items: [note], next: null });

  const attempt = { action: 'attempt', digest: encode(note).digest };
  await loseReply(f.http.url, f.token(b), ack, attempt);
  const grant = await f.ok<Grant>(b, ack, attempt);
  assert.ok(grant.token);
  assert.deepEqual(await f.ok(b, `${id}?view=grant`), grant);
  assert.deepEqual(await f.ok(b, messages), { items: [], next: null });

  f.advance(1);
  assert.equal((await f.ok<Status>(a, id)).state, 'unknown');
  assert.equal(await f.ok(b, ack, attempt), null);
  assert.deepEqual(await f.ok(b, `${messages}?view=unresolved`), { items: [note.id], next: null });
  assert.deepEqual(await f.ok(b, `${id}?view=grant`), grant);
  const { id: _, ...binding } = grant;
  const receipt = { action: 'receipt', ...binding, outcome: 'delivered' };
  await loseReply(f.http.url, f.token(b), ack, receipt);
  const delivered = await f.ok<Status>(b, ack, receipt);
  assert.equal(delivered.state, 'delivered');
  assert.deepEqual(await f.ok(a, id), delivered);
  assert.equal('token' in delivered, false);
  assert.deepEqual(await f.ok(b, `${messages}?view=unresolved`), { items: [], next: null });
  assert.equal((await f.call(b, ack, { ...receipt, outcome: 'failed' })).status, 409);
});

test('HTTP credentials bind the sender, recipient and attempted delivery', async t => {
  const f = await fixture(t);
  const a = sender.installation;
  const b = receiver.installation;
  const c = stranger.installation;
  const note = f.note('bound');
  const id = `${messages}/${note.id}`;
  const ack = `${id}/ack`;
  const attempt = { action: 'attempt', digest: encode(note).digest };
  assert.equal((await f.call(undefined, '/board/hosts/beta')).status, 401);
  assert.equal((await f.call(undefined, messages)).status, 401);
  assert.equal((await f.call(undefined, messages, note)).status, 401);
  assert.equal((await f.raw(messages, JSON.stringify(note), 'invalid')).status, 401);
  assert.equal((await f.call(undefined, ack, attempt)).status, 401);
  assert.equal((await f.call(c, messages, note)).status, 403);
  assert.equal((await f.call(a, messages, { ...note, to: stranger, actor: c })).status, 400);
  assert.equal((await f.call(a, messages, { ...note, to: { ...receiver, host: stranger.host } })).status, 403);
  assert.deepEqual(await f.ok(b, messages), { items: [], next: null });
  await f.ok(a, messages, note);

  assert.equal((await f.call(c, id)).status, 403);
  assert.equal((await f.call(c, `${messages}?actor=${b}`)).status, 400);
  assert.deepEqual(await f.ok(c, messages), { items: [], next: null });
  for (const actor of [a, c]) {
    assert.equal((await f.call(actor, ack, attempt)).status, 403);
    assert.equal((await f.call(actor, `${id}?view=grant`)).status, 403);
  }
  const { id: _, ...binding } = await f.ok<Grant>(b, ack, attempt);
  const receipt = { action: 'receipt', ...binding, outcome: 'delivered' };
  assert.equal((await f.call(c, ack, receipt)).status, 403);
  assert.equal((await f.call(b, ack, { ...receipt, installation: c })).status, 409);

  const stale = f.note('stale');
  f.hub.enroll(replacement);
  const next = replacement.installation;
  assert.deepEqual(await f.ok(a, '/board/hosts/beta'), replacement);
  assert.equal((await f.call(a, messages, stale)).status, 403);
  assert.equal((await f.call(b, ack, receipt)).status, 403);
  assert.equal((await f.call(b, messages)).status, 403);
  assert.equal((await f.call(next, id)).status, 403);
  assert.equal((await f.call(next, ack, receipt)).status, 403);
  assert.deepEqual(await f.ok(next, `${messages}?view=unresolved`), { items: [], next: null });
  await f.ok(a, messages, { ...f.note('fresh'), to: replacement });
  assert.deepEqual((await f.ok<{ items: Note[] }>(next, messages)).items.map(n => n.id), ['fresh']);
});

test('HTTP cursors page pending and unresolved mail as rows leave each list', async t => {
  const f = await fixture(t);
  const a = sender.installation;
  const b = receiver.installation;
  const notes = ['n5', 'n2', 'n1', 'n4'].map(id => f.note(id));
  await f.ok(a, messages, { ...f.note('other'), to: stranger });
  for (const note of notes) await f.ok(a, messages, note);
  for (const query of ['limit=101', 'limit=0', 'limit=1&limit=2', 'after=-1', 'after=1e2',
    'after=9007199254740992', 'view=other']) {
    assert.equal((await f.call(b, `${messages}?${query}`)).status, 400, query);
  }
  const first = await f.ok<{ items: Note[]; next: number }>(b, `${messages}?limit=2`);
  assert.deepEqual(first.items, notes.slice(0, 2));
  assert.ok(first.next > 0);
  const grants = [];
  for (const note of first.items) {
    grants.push(await f.ok<Grant>(b, `${messages}/${note.id}/ack`, {
      action: 'attempt', digest: encode(note).digest,
    }));
  }
  const second = await f.ok(b, `${messages}?limit=2&after=${first.next}`);
  assert.deepEqual(second, { items: notes.slice(2), next: null });
  await f.ok(b, `${messages}/${notes[2].id}/ack`, { action: 'attempt', digest: encode(notes[2]).digest });
  f.advance(day);

  const unresolved = `${messages}?view=unresolved&limit=2`;
  const open = await f.ok<{ items: string[]; next: number }>(b, unresolved);
  assert.deepEqual(open.items, notes.slice(0, 2).map(n => n.id));
  assert.ok(open.next > 0);
  const { id, ...binding } = grants[0];
  await f.ok(b, `${messages}/${id}/ack`, { action: 'receipt', ...binding, outcome: 'failed' });
  assert.deepEqual(await f.ok(b, `${unresolved}&after=${open.next}`), { items: [notes[2].id], next: null });
  assert.deepEqual(await f.ok(b, messages), { items: [], next: null });
});

function padded(value: unknown, bytes: number) {
  const json = JSON.stringify(value);
  return json + ' '.repeat(bytes - Buffer.byteLength(json));
}

test('HTTP bounds encoded bodies and decoded UTF-8 text independently', async t => {
  const f = await fixture(t);
  const a = sender.installation;
  const b = receiver.installation;
  const exactControl = f.note('escaped', '\u0000'.repeat(16_384));
  assert.equal((await f.raw(messages, padded(exactControl, 102_400))).status, 200);
  assert.equal((await f.raw(messages, padded(f.note('wire-over'), 102_401))).status, 413);

  function streamed(note: Note, bytes: number) {
    const body = Buffer.from(padded(note, bytes));
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(body.subarray(0, 65_536));
        controller.enqueue(body.subarray(65_536));
        controller.close();
      },
    });
    const options = { method: 'POST', headers: f.headers(f.token(a)), body: stream, duplex: 'half' };
    return fetch(f.http.url + messages, options);
  }
  const exactUnicode = f.note('multibyte', '🧪'.repeat(4_096));
  assert.equal((await streamed(exactUnicode, 102_400)).status, 200);
  assert.equal((await streamed(f.note('stream-over'), 102_401)).status, 413);
  assert.equal((await f.call(a, messages, f.note('text-over', exactUnicode.payload.text + '!'))).status, 413);
  const compressed = await fetch(f.http.url + messages, {
    method: 'POST',
    headers: { ...f.headers(f.token(a)), 'Content-Encoding': 'gzip' },
    body: gzipSync(JSON.stringify(f.note('compressed'))),
  });
  assert.equal(compressed.status, 415);
  assert.equal((await f.raw(messages, '{"broken":')).status, 400);
  assert.deepEqual(await f.ok(b, messages), { items: [exactControl, exactUnicode], next: null });

  const path = `${messages}/${exactControl.id}/ack`;
  const attempt = { action: 'attempt', digest: encode(exactControl).digest };
  assert.equal((await f.raw(path, padded(attempt, 16_385), f.token(b))).status, 413);
  assert.equal((await f.ok<Status>(b, `${messages}/${exactControl.id}`)).state, 'queued');
  assert.equal((await f.raw(path, padded(attempt, 16_384), f.token(b))).status, 200);
});
