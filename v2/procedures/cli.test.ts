import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { run } from './cli.js';

const expo = ['alice', 'expo/expo', 'reviewer', 'colleague'];
const rn = ['alice', 'facebook/react-native', 'codeowner', 'internal'];
const head = 'a'.repeat(40);
function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'procedures-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = join(dir, 'local.sqlite');
  run([db, 'init']);
  function scope(...parts: string[]) {
    const call = (cmd: string, ...args: string[]) => run([db, cmd, ...parts, ...args]);
    function ticket(cmd: string, ...args: string[]) {
      const result = call(cmd, ...args);
      assert.ok('ticket' in result && result.ticket);
      return result.ticket;
    }
    return { call, ticket, ok: (id: string) => call('decide', id, 'OK') };
  }
  return { db, scope };
}

test('Expo colleague procedure is opt-in, isolated by operator, role and context', t => {
  const { scope } = fixture(t);
  const a = scope(...expo);
  const propose = () => a.ticket('propose', 'expo-bot', 'wait-review');
  const cancelled = propose();
  a.call('decide', cancelled, 'Cancel');
  assert.throws(() => a.ok(cancelled), /already recorded/);
  const suggest = ['suggest', 'expo/expo#42', head] as const;
  assert.deepEqual(a.call(...suggest), { scope: expo, suggestion: null });
  const save = propose();
  for (const index of [0, 2, 3]) {
    const other = scope(...expo.map((s,i) => i === index ? 'sdk' : s));
    assert.throws(() => other.ok(save), /Unknown/);
  }
  a.ok(save);
  assert.throws(() => a.call('suggest', 'facebook/react-native#42', head), /Different repository/);
  assert.throws(() => a.call('propose', 'auto-merge'));
  const first = a.ticket(...suggest);
  const second = a.ticket(...suggest);
  assert.notEqual(first, second);
  const result = a.ok(first);
  assert.ok('offer' in result && result.offer?.target?.head === head);
  assert.equal(result.offer.target.url, 'https://github.com/expo/expo/pull/42');
  assert.ok('authority' in result && result.authority === 'none');
  assert.throws(() => a.call('decide', first, 'yes'));
  a.call('decide', second, 'Cancel');
});

test('RN codeowner revision fencing, stale restore, rollback and pinned decision replay', t => {
  const a = fixture(t).scope(...rn);
  const pending = a.ticket('propose', 'triage');
  const first = a.ticket('propose', 'review', 'approvals');
  a.ok(first);
  assert.throws(() => a.ok(pending), /changed/);
  const suggest = () => a.ticket('suggest', 'facebook/react-native#17', head);
  const earlier = suggest();
  const pinned = a.ok(earlier);
  const stale = suggest();
  const restore = a.ticket('rollback', '0');
  a.ok(a.ticket('propose', 'rereview', 'reply', 'approvals'));
  assert.throws(() => a.ok(stale), /changed/);
  assert.throws(() => a.ok(restore), /changed/);
  a.ok(a.ticket('rollback', '1'));
  assert.deepEqual(a.ok(earlier), { ...pinned, replay: true });
  assert.throws(() => a.ok(stale), /changed/);
  const history = a.call('history');
  assert.ok('history' in history && history.history);
  assert.equal(history.history.length, 3);
  assert.deepEqual(history.current, { version: 3, restoredFrom: 1, steps: ['review', 'approvals'] });
  a.ok(a.ticket('rollback', '0'));
  assert.deepEqual(a.call('suggest', 'facebook/react-native#17', head), { scope: rn, suggestion: null });
});

test('CLI reopens private store and prints scoped choices', t => {
  const {db} = fixture(t);
  assert.equal(statSync(db).mode & 0o077, 0);
  assert.throws(() => run([db, 'init']), /EEXIST/);
  const call = (action: string, ...args: string[]) => JSON.parse(execFileSync(process.execPath,
    ['--import', 'tsx', 'v2/procedures/cli.ts', db, action, ...expo, ...args], { encoding: 'utf8' }));
  const result = call('propose', 'triage');
  assert.deepEqual(result.choices, ['OK', 'Cancel']);
  assert.deepEqual(result.preview, ['Summarize checks and outstanding feedback']);
  call('decide', result.ticket, 'OK');
  assert.equal(call('history').current.version, 1);
});
