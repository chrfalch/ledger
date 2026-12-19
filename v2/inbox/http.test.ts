import assert from 'node:assert/strict';
import { generateKeyPairSync, privateDecrypt } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { gzipSync } from 'node:zlib';
import { startInboxHttpFixture } from './http.js';
import { InboxHttpClient } from './http-client.js';
import { Hub } from './hub.js';
import { Mailbox } from './mailbox.js';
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
async function dropReply(url: string, call: (relayUrl: string) => Promise<unknown>, error: RegExp | typeof TypeError) {
  let upstreamStatus: number | undefined;
  const relay = createServer((incoming, outgoing) => {
    const upstream = request(url + incoming.url, {
      method: incoming.method, headers: incoming.headers,
    }, response => {
      if (incoming.method !== 'POST') {
        outgoing.writeHead(response.statusCode!, response.headers);
        response.pipe(outgoing);
        return;
      }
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
    await assert.rejects(call(`http://127.0.0.1:${port}`), error);
    assert.equal(upstreamStatus, 200);
  } finally {
    await new Promise<void>((resolve, reject) => {
      relay.close(error => error ? reject(error) : resolve());
      relay.closeAllConnections();
    });
  }
}

function loseReply(url: string, token: string, path: string, body: unknown) {
  return dropReply(url, relayUrl => fetch(relayUrl + path, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }), TypeError);
}

async function durableFixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-inbox-http-'));
  const receiverPath = join(dir, 'receiver');
  let time = Date.UTC(2026, 11, 16);
  const now = () => time;
  async function connect(enroll = false) {
    const hubDb = new DatabaseSync(join(dir, 'hub'));
    const senderDb = new DatabaseSync(join(dir, 'sender'));
    const receiverDb = new DatabaseSync(receiverPath);
    const hub = new Hub(hubDb, now);
    if (enroll) for (const address of [sender, receiver]) hub.enroll(address);
    const http = await startInboxHttpFixture(hub, [sender.installation, receiver.installation]);
    const client = (installation: string, url = http.url) =>
      new InboxHttpClient(url, installation, http.credentials.get(installation)!);
    return {
      hub, http, client, receiverDb,
      sender: new Mailbox(senderDb, sender, now),
      receiver: new Mailbox(receiverDb, receiver, now),
      sendClient: client(sender.installation),
      receiveClient: client(receiver.installation),
      async close() {
        await http.close();
        for (const db of [hubDb, senderDb, receiverDb]) db.close();
      },
    };
  }
  const f = {
    ...await connect(true),
    receiverPath,
    advance(ms: number) { time += ms; },
    async restart() {
      await f.close();
      Object.assign(f, await connect());
    },
    state: async (id: string) => (await f.sendClient.status(sender.installation, id)).state,
    async queue() {
      const id = await f.sender.prepare(f.sendClient, receiver.host, 'Synthetic note 🧪\u0000');
      await f.sender.send(f.sendClient, id);
      return f.sender.outbox().find(row => row.note.id === id)!.note;
    },
  };
  t.after(async () => {
    await f.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return f;
}

test('durable HTTP outbox replays a lost acceptance after restart and delivers all pending pages', async t => {
  const f = await durableFixture(t);
  const a = sender.installation;
  const b = receiver.installation;
  assert.throws(() => new InboxHttpClient('http://192.0.2.1:8080', a, 'x'.repeat(43)), /loopback/);
  const invalid = new InboxHttpClient(f.http.url, a, 'x'.repeat(43));
  await assert.rejects(f.sender.prepare(invalid, receiver.host, 'Synthetic'), { status: 401 });
  assert.deepEqual(f.sender.outbox(), []);

  const id = await f.sender.prepare(f.sendClient, receiver.host, 'Lost acceptance 🧪');
  const [{ note }] = f.sender.outbox();
  f.advance(2_000);
  await dropReply(f.http.url, url => f.sender.send(f.client(a, url), id), /socket hang up/);
  const accepted = await f.sendClient.status(a, id);
  await f.restart();
  assert.deepEqual(f.sender.outbox(), [{ note, acceptance: null }]);
  f.advance(day - 1);
  assert.deepEqual(await f.sender.send(f.sendClient, id), accepted);
  const expected = [note, await f.queue(), await f.queue()];
  await f.receiver.reconnect(f.receiveClient, 1);
  await f.restart();
  await f.receiver.reconnect(f.receiveClient, 1);
  assert.deepEqual(f.receiver.inbox(), expected);
  assert.deepEqual(f.receiver.pendingReceipts(), []);
  assert.deepEqual(await f.receiveClient.pendingPage(b, 0, 1), { items: [], next: null });
  for (const { id } of expected) assert.equal(await f.state(id), 'delivered');
});

for (const late of [false, true]) {
  test(`durable HTTP mailbox recovers paged lost grants ${late ? 'after' : 'before'} expiry`, async t => {
    const f = await durableFixture(t);
    const b = receiver.installation;
    const notes = [await f.queue(), await f.queue()];
    const unjournaled = await f.queue();
    const unmatched = await f.receiveClient.attempt(b, unjournaled.id, encode(unjournaled).digest);
    assert.ok(unmatched);
    const grants = [];
    for (const note of notes) {
      await dropReply(f.http.url, url => f.receiver.receive(f.client(b, url), note), /socket hang up/);
      grants.push((await f.receiveClient.lookup(b, note.id))!);
    }

    if (late) f.advance(day);
    await f.restart();
    assert.deepEqual(f.receiverDb.prepare('SELECT token FROM journal ORDER BY rowid').all().map(row => row.token),
      [null, null]);
    assert.deepEqual(await f.receiveClient.pendingPage(b, 0, 1), { items: [], next: null });
    for (const note of notes) assert.equal(await f.state(note.id), late ? 'unknown' : 'attempting');
    await Promise.all([f.receiver.reconnect(f.receiveClient, 1), f.receiver.reconnect(f.receiveClient, 1)]);
    await f.restart();
    await f.receiver.receive(f.receiveClient, unjournaled);
    await f.receiver.reconnect(f.receiveClient, 1);
    for (const grant of grants) {
      assert.equal(await f.state(grant.id), late ? 'failed' : 'delivered');
      assert.equal(await f.receiveClient.lookup(b, grant.id), undefined);
      assert.equal(f.receiverDb.prepare('SELECT token FROM journal WHERE id = ?').get(grant.id)?.token, grant.token);
    }
    assert.equal(await f.state(unjournaled.id), late ? 'unknown' : 'attempting');
    assert.deepEqual(f.receiver.inbox(), late ? [] : notes);
    assert.deepEqual(f.receiver.pendingReceipts(), []);
  });
}

test('durable HTTP mailbox replays a lost receipt after correcting unknown', async t => {
  const f = await durableFixture(t);
  const b = receiver.installation;
  const note = await f.queue();
  await f.receiver.receive(f.receiveClient, note);
  const receipts = f.receiver.pendingReceipts();
  assert.equal(receipts[0].outcome, 'delivered');
  f.advance(day);
  await f.restart();
  assert.equal(await f.state(note.id), 'unknown');
  await dropReply(f.http.url, url => f.receiver.reconnect(f.client(b, url), 1), /socket hang up/);
  assert.equal(await f.state(note.id), 'delivered');
  await f.restart();
  assert.deepEqual(f.receiver.pendingReceipts(), receipts);
  await f.receiver.reconnect(f.receiveClient, 1);
  await f.receiver.receive(f.receiveClient, note);
  assert.deepEqual(f.receiver.inbox(), [note]);
  assert.deepEqual(f.receiver.pendingReceipts(), []);
  assert.equal(await f.state(note.id), 'delivered');
});

test('HTTP delivery checks the deadline locally after a delayed status and keeps the writer unlocked', async t => {
  const f = await durableFixture(t);
  const note = await f.queue();
  const writer = new DatabaseSync(f.receiverPath);
  t.after(() => writer.close());
  const status = f.hub.status.bind(f.hub);
  t.mock.method(f.hub, 'status', (...args: Parameters<Hub['status']>) => {
    writer.exec('BEGIN IMMEDIATE');
    writer.exec('ROLLBACK');
    const result = status(...args);
    if (result.state === 'attempting') f.advance(day);
    return result;
  });
  await f.receiver.receive(f.receiveClient, note);
  assert.deepEqual(f.receiver.inbox(), []);
  assert.equal(f.receiver.pendingReceipts()[0].outcome, 'failed');
  assert.equal(await f.state(note.id), 'unknown');
  await f.receiver.reconnect(f.receiveClient);
  assert.equal(await f.state(note.id), 'failed');
});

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

test('event stream hints are private to the current installation and contain no note data', async t => {
  const f = await fixture(t);
  await f.ok(sender.installation, messages, f.note('private-id', 'private body'));
  const path = '/board/events';
  assert.equal((await f.call(undefined, path)).status, 401);
  for (const [actor, expected] of [[receiver, 'event: pending\ndata: fetch\n\n'], [stranger, ': connected\n\n']] as const) {
    const response = await fetch(f.http.url + path, {
      headers: f.headers(f.token(actor.installation)), signal: AbortSignal.timeout(5000),
    });
    assert.equal(response.headers.get('content-type'), 'text/event-stream');
    const stream = response.body!.getReader();
    try {
      let frame = '';
      while (!frame.includes('\n\n')) {
        const chunk = await stream.read();
        assert.ok(!chunk.done);
        frame += new TextDecoder().decode(chunk.value);
      }
      assert.equal(frame, expected);
    } finally { await stream.cancel(); }
  }
  f.hub.enroll(replacement);
  assert.equal((await f.call(receiver.installation, path)).status, 403);
});

test('pilot checks Serve identity and wraps only the intended receiver credential', async t => {
  const f = await fixture(t);
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const host = 'mini.example.ts.net:8445';
  const login = 'fixture';
  const server = await startInboxHttpFixture(f.hub, [receiver.installation], {
    host, login, recipient: receiver.installation, key: publicKey, port: 0, seen() {},
  });
  t.after(() => server.close());
  function pair(extra: Record<string, string> = {}) {
    return new Promise<{ status: number; body: string }>((resolve, reject) => {
      request(server.url + '/board/pair', {
        headers: { host, 'tailscale-user-login': login, ...extra },
      }, res => {
        let body = '';
        res.on('data', data => { body += data; });
        res.on('end', () => resolve({ status: res.statusCode!, body }));
      }).on('error', reject).end();
    });
  }
  assert.equal((await pair({ host: 'elsewhere' })).status, 403);
  assert.equal((await pair({ 'tailscale-user-login': 'other' })).status, 403);
  assert.equal((await pair({ origin: 'https://' + host })).status, 403);
  const { status, body } = await pair();
  assert.equal(status, 200);
  const { installation, wrapped } = JSON.parse(body);
  assert.equal(installation, receiver.installation);
  const secret = server.credentials.get(receiver.installation)!;
  assert.ok(!body.includes(secret));
  assert.equal(privateDecrypt({ key: privateKey, oaepHash: 'sha256' }, Buffer.from(wrapped, 'base64')).toString(), secret);
  for (const url of ['http://' + host, 'https://' + host + '/extra', 'https://mini.example.ts.net.invalid:8445']) {
    assert.throws(() => new InboxHttpClient(url, installation, secret), /origin/);
  }
});
