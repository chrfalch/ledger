// Disposable two-machine rehearsal. This process has no T3 or execution adapter.
import assert from 'node:assert/strict';
import { createPublicKey, privateDecrypt, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { Hub } from './hub.js';
import { Mailbox } from './mailbox.js';
import { startInboxHttpFixture } from './http.js';
import { InboxHttpClient } from './http-client.js';

const [mode, origin, login] = process.argv.slice(2);
assert.match(origin, /^https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.ts\.net:[0-9]+$/);
process.umask(0o077);
if (mode === 'hub') {
  assert.ok(login && !existsSync('hub.sqlite') && !existsSync('sender.sqlite'));
  const sender = { host: 'm5-1', installation: randomUUID() };
  const target = { host: 'm5-2', installation: randomUUID() };
  const db = new DatabaseSync('hub.sqlite');
  const hub = new Hub(db, Date.now);
  hub.enroll(sender);
  hub.enroll(target);
  const mailbox = new Mailbox(new DatabaseSync('sender.sqlite'), sender, Date.now);
  const key = createPublicKey({ format: 'der', type: 'spki', key: readFileSync('receiver.der') });
  let seenAt = 0;
  const server = await startInboxHttpFixture(hub, [target.installation], {
    host: new URL(origin).host, login, key, port: 7423, recipient: target.installation,
    seen(actor) { if (actor === target.installation) seenAt = Date.now(); },
  });
  const events: { id: string; at: number; from: string; to: string; state: string }[] = [];
  function record() {
    const machines = [sender, target].map(({ host }, i) => ({
      id: host, lastSeen: i ? seenAt : Date.now(), capabilities: ['machine.note'],
      runningTasks: null, subscriptionRemaining: null,
    })).filter(m => m.lastSeen);
    writeFileSync('fleet.tmp', JSON.stringify({ machines, events }));
    renameSync('fleet.tmp', 'fleet.json');
  }
  try {
    const id = await mailbox.prepare(hub, target.host, 'Ledger v2 inbox rehearsal');
    const queued = await mailbox.send(hub, id);
    assert.equal(queued.state, 'queued');
    assert.equal((await mailbox.send(hub, id)).acceptedAt, queued.acceptedAt);
    let last = '';
    for (let i = 0; i < 1800; i++) {
      const { state } = hub.status(sender.installation, id);
      if (last !== state) {
        events.push({ id, at: Date.now(), from: sender.host, to: target.host, state });
        console.log(id, state);
        last = state;
      }
      record();
      if (state === 'delivered') {
        assert.equal((await mailbox.send(hub, id)).state, 'delivered');
        await delay(20000);
        record();
        break;
      }
      await delay(500);
    }
    assert.equal(last, 'delivered');
  } finally { await server.close(); }
} else {
  assert.ok(mode === 'receive' || mode === 'recover');
  const get = (path: string, token?: string) => fetch(origin + path, {
    redirect: 'error', signal: AbortSignal.timeout(12000),
    headers: token ? { Authorization: 'Bearer ' + token } : {},
  });
  const pair = await get('/board/pair');
  assert.equal(pair.status, 200);
  const { installation, wrapped } = await pair.json() as { installation: string; wrapped: string };
  const credential = privateDecrypt({ key: readFileSync('key.pem'), oaepHash: 'sha256' },
    Buffer.from(wrapped, 'base64')).toString();
  const client = new InboxHttpClient(origin, installation, credential);
  const db = new DatabaseSync('receiver.sqlite');
  const mailbox = new Mailbox(db, { host: 'm5-2', installation }, Date.now);
  const stream = await get('/board/events', credential);
  assert.equal(stream.status, 200);
  const reader = stream.body!.getReader();
  try {
    assert.equal(stream.headers.get('content-type'), 'text/event-stream');
    let frame = '';
    while (!frame.includes('\n\n')) {
      const { done, value } = await reader.read();
      assert.ok(!done, 'Incomplete event frame');
      frame += new TextDecoder().decode(value);
      assert.ok(frame.length <= 1024);
    }
    if (mode === 'receive') {
      assert.match(frame, /event: pending/);
      const page = await client.pendingPage(installation, 0, 100);
      assert.equal(page.items.length, 1);
      await mailbox.receive(client, page.items[0]);
      assert.equal(mailbox.pendingReceipts().length, 1);
      assert.equal((await client.status(installation, page.items[0].id)).state, 'attempting');
    } else {
      await mailbox.reconnect(client);
      await mailbox.reconnect(client);
      assert.equal(mailbox.pendingReceipts().length, 0);
      assert.equal((await client.status(installation, mailbox.inbox()[0].id)).state, 'delivered');
    }
    assert.equal(mailbox.inbox().length, 1);
    console.log(mode, mailbox.inbox()[0].id, 'rows', mailbox.inbox().length, 'receipts pending', mailbox.pendingReceipts().length);
  } finally { await reader.cancel(); db.close(); }
}
