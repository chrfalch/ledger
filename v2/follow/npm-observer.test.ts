import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NpmObserver, readNpmObservation } from './npm-observer.js';

const name = '@example/client';
const version = '1.2.3-beta.1';
const minute = 60_000;
function published(integrity = 'sha512-test') {
  return Response.json({ name, versions: { [version]: { version, dist: { integrity } } } },
    { headers: { etag: '"v1"' } });
}

test('one bounded public request covers all versions and readers, including a restart', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'npm-cache-'));
  const path = join(dir, 'plan.sqlite');
  let db = new DatabaseSync(path);
  const reader = new DatabaseSync(path, { readOnly: true });
  t.after(() => { reader.close(); db.close(); rmSync(dir, { recursive: true }); });
  let time = minute, calls = 0;
  assert.equal(readNpmObservation(reader, name, version, time).status, 'unknown');
  const options = { now: () => time, fetch: (async (url, init) => {
    calls++;
    assert.equal(db.isTransaction, false);
    assert.equal(url, 'https://registry.npmjs.org/@example%2Fclient');
    assert.equal(init?.redirect, 'error');
    assert.equal(init?.credentials, 'omit');
    assert.ok(init?.signal);
    if (calls === 1) return published();
    assert.equal(new Headers(init?.headers).get('if-none-match'), '"v1"');
    return new Response(null, { status: 304 });
  }) as typeof fetch };
  const first = new NpmObserver(db, options);
  await Promise.all([first.refresh(name), first.refresh(name, true), new NpmObserver(db, options).refresh(name)]);
  assert.equal(readNpmObservation(reader, name, version, time).status, 'published');
  assert.equal(first.read(name, '1.2.3').status, 'missing');
  assert.throws(() => first.read(name, 'latest'));
  assert.throws(() => first.refresh('https://example.org'));
  db.close();
  db = new DatabaseSync(path);
  const next = new NpmObserver(db, options);
  time += minute;
  await next.refresh(name);
  assert.equal(calls, 1);
  await next.refresh(name, true);
  assert.equal(calls, 2);
  assert.equal(next.read(name, version).checkedAt, time);
  assert.equal(next.read(name, version).integrity, 'sha512-test');
  time += 60 * minute;
  assert.equal(next.read(name, version).status, 'stale');
  assert.equal(readNpmObservation(reader, name, version, time, 'delivery').status, 'published');
  assert.equal(readNpmObservation(reader, name, '1.2.3', time, 'delivery').status, 'stale');
});

test('distinguishes unpublished, outage, withdrawal, altered integrity and reappearance', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  let time = minute;
  const replies = [new Response(null, { status: 404 }), published(), new Response(null, { status: 503 }),
    Response.json({ name: 'wrong', versions: {} }), Response.json({ name, versions: {} }), published('changed'), published()];
  const observer = new NpmObserver(db, { now: () => time, fetch: async () => replies.shift()! });
  for (const expected of ['missing', 'published', 'unavailable', 'unavailable', 'withdrawn', 'changed', 'published']) {
    await observer.refresh(name);
    const evidence = observer.read(name, version);
    assert.equal(evidence.status, expected);
    const durable = expected === 'unavailable' ? 'published' : expected;
    assert.equal(readNpmObservation(db, name, version, time, 'delivery').status, durable);
    if (expected === 'unavailable') {
      assert.ok(evidence.checkedAt! < time);
      assert.equal(evidence.integrity, 'sha512-test');
    }
    time = evidence.nextCheckAt;
  }
});

test('429 retry-after applies globally, including manual requests and restarts', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  let time = minute, calls = 0;
  const options = { now: () => time, fetch: async () => {
    calls++;
    return new Response(null, { status: 429, headers: { 'retry-after': '300' } });
  } };
  await new NpmObserver(db, options).refresh(name);
  time += 4 * minute;
  const next = new NpmObserver(db, options);
  await next.refresh(name, true);
  await next.refresh('other', true);
  assert.equal(calls, 1);
  time += minute;
  await next.refresh('other', true);
  assert.equal(calls, 2);
});

test('different package names share a durable request cap', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  let calls = 0;
  const observer = new NpmObserver(db, { now: () => minute, fetch: async () => {
    calls++;
    throw Error('offline');
  } });
  for (let i = 0; i < 20; i++) await observer.refresh('module-' + i, true);
  assert.equal(calls, 12);
  assert.equal(observer.read('module-0', version).status, 'unavailable');
  assert.equal(observer.read('module-19', version).status, 'unknown');
});

test('invalid and oversized snapshots cannot withdraw previously published versions', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  let time = minute;
  const replies = [
    published(),
    new Response('{}', { headers: { 'content-length': String(100 * 1024 * 1024) } }),
    Response.json({ name, versions: { [version]: { version: 'other' } } }),
    new Response('{"name":'),
  ];
  const observer = new NpmObserver(db, { now: () => time, fetch: async () => replies.shift()! });
  await observer.refresh(name);
  for (const delay of [2, 4, 8]) {
    time += 15 * minute;
    await observer.refresh(name);
    const evidence = observer.read(name, version);
    assert.equal(evidence.status, 'unavailable');
    assert.equal(evidence.checkedAt, minute);
    assert.equal(evidence.nextCheckAt, time + delay * minute);
  }
});

test('reject refresh inside a caller transaction, honour HTTP date pause across packages', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  let calls = 0;
  const observer = new NpmObserver(db, { now: () => minute, fetch: async () => {
    calls++;
    return new Response(null, { status: 503, headers: { 'retry-after': new Date(12 * minute).toUTCString() } });
  } });
  db.exec('BEGIN');
  await assert.rejects(observer.refresh(name), /outside a planning transaction/);
  assert.equal(calls, 0);
  db.exec('ROLLBACK');
  await observer.refresh(name);
  assert.equal(observer.read(name, version).nextCheckAt, 12 * minute);
  await observer.refresh('another');
  assert.equal(calls, 1);
});
