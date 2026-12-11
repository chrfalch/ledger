import assert from 'node:assert/strict';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { ledgerOk, remoteFiles, remoteText, type Machine } from './ledger-git-fixtures.js';
import { parentAndChild, startOnB, backlogKid, archivedKid, activeKid, meterKid, ASKED, syncedMeter } from './ledger-git-sync-rebase-shared.js';

test('ledger store sync keeps each event both machines appended to the meter log of one task, once, and leaves the ledger as it was', (t) => {
  const { a, b, bare } = parentAndChild(t);
  const kid = remoteText(bare, backlogKid);
  ledgerOk(b, 'task', 'meter', 'question', '--task', 'kid', '--asked', '2030-06-15T11:00:00Z');
  ledgerOk(b, 'store', 'sync');
  ledgerOk(a, 'task', 'meter', 'question', '--task', 'kid', '--asked', '2030-06-15T10:00:00Z');
  ledgerOk(a, 'task', 'meter', 'question', '--task', 'kid', '--asked', '2030-06-15T11:00:00Z');

  assert.deepEqual(syncedMeter({ a, bare }), ASKED);
  assert.equal(remoteText(bare, backlogKid), kid);
});

test('ledger store sync keeps the meter events appended here to a backlog task the other machine retired, and its archive copy as that machine made it', (t) => {
  const { a, b, bare } = parentAndChild(t);
  ledgerOk(b, 'task', 'meter', 'question', '--task', 'kid', '--asked', '2030-06-15T11:00:00Z');
  ledgerOk(b, 'task', 'retire', 'kid');
  ledgerOk(b, 'store', 'sync');
  const archived = remoteText(bare, archivedKid());
  ledgerOk(a, 'task', 'meter', 'question', '--task', 'kid', '--asked', '2030-06-15T10:00:00Z');

  assert.deepEqual(syncedMeter({ a, bare }), ASKED);
  assert.equal(remoteText(bare, archivedKid()), archived);
  assert.equal(remoteFiles(bare).includes(backlogKid), false);
});

test('ledger store sync keeps the meter events appended here to a backlog task the other machine started', (t) => {
  const { a, b, bare } = parentAndChild(t);
  startOnB(b);
  ledgerOk(b, 'task', 'meter', 'question', '--task', 'kid', '--asked', '2030-06-15T11:00:00Z');
  ledgerOk(b, 'store', 'sync');
  ledgerOk(a, 'task', 'meter', 'question', '--task', 'kid', '--asked', '2030-06-15T10:00:00Z');

  assert.deepEqual(syncedMeter({ a, bare }), ASKED);
  assert.ok(remoteFiles(bare).includes(activeKid));
});

test('ledger store sync keeps each meter event both machines appended to a retired task, while the archive copy both changed keeps the remote bytes', (t) => {
  const { a, b, bare } = parentAndChild(t);
  ledgerOk(a, 'task', 'meter', 'question', '--task', 'kid', '--asked', '2030-06-15T10:00:00Z');
  ledgerOk(a, 'task', 'retire', 'kid');
  ledgerOk(a, 'store', 'sync');
  ledgerOk(b, 'store', 'sync');
  const changeOn = (m: Machine, by: string, at: string): void => {
    const copy = path.join(m.clone, archivedKid());
    writeFileSync(copy, readFileSync(copy, 'utf8').replace('"Child."', `"Changed on ${by}."`));
    appendFileSync(path.join(m.clone, meterKid), `${JSON.stringify({ kind: 'question', at })}\n`);
  };
  changeOn(b, 'B', '2030-06-15T11:00:00.000Z');
  ledgerOk(b, 'store', 'sync');
  const archived = remoteText(bare, archivedKid());
  assert.match(archived, /Changed on B\./, 'B pushed no change of the archive copy, so the sync of A merges none');
  changeOn(a, 'A', '2030-06-15T12:00:00.000Z');

  assert.deepEqual(syncedMeter({ a, bare }), [...ASKED, { kind: 'question', at: '2030-06-15T12:00:00.000Z' }]);
  assert.equal(remoteText(bare, archivedKid()), archived, 'the archive copy changed here won over the remote one');
});
