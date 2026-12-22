import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { inspectPrLinks } from '../client/pr-links.js';
import { PlanningStore } from '../core/planning.js';
import { FollowStore, type Observation } from '../follow/store.js';
import { github } from './github.js';

test('a tracking link to a stacked PR becomes a delivery that follows the PR into main', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-stacked-'));
  const store = PlanningStore.create(join(dir, 'planning.sqlite'));
  const inboxFile = join(dir, 'pr-inbox.sqlite');
  const db = new DatabaseSync(inboxFile);
  t.after(() => {
    store.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  store.apply({ action: 'create-space', operation: 's', spaceId: 's', title: 'S', repositories: ['org/app'] });
  store.createAndPlace({ action: 'create', id: 't', operation: 't', kind: 'task', title: 'T' }, 's', 'place');
  const inbox = new FollowStore(db);
  const pr = { repoId: 'R_1', repo: 'org/app', number: 2 };
  let at = Date.now() - 10_000;
  const see = (patch: Partial<Observation>) =>
    inbox.observe(pr, { at: ++at, head: 'a'.repeat(40), state: 'open', draft: false, merged: false,
      base: 'parent', checks: 'SUCCESS', reviews: 'r', comments: 'c', ...patch });
  inbox.follow(pr);
  see({});
  const send = (input: object, dry = false) =>
    github({ store, inboxFile }, 's', 'me', { action: 'link-pr', taskId: 't', ref: 'org/app#2', ...input }, dry);
  send({ operation: 'track', revision: 0, kind: 'tracking' });
  const edit = { operation: 'convert', revision: 1, kind: 'delivery', base: 'main', stacked: true };
  assert.throws(() => send({ ...edit, stacked: undefined }), /base differs/);
  assert.throws(() => send({ ...edit, operation: 'x', base: undefined }), /Invalid/);
  assert.throws(() => send({ ...edit, operation: 'x', condition: 'review' }), /Invalid/);
  assert.equal((send({ ...edit, operation: 'dry' }, true) as { status: string }).status, 'preview');
  const receipt = send({ ...edit, operation: 'stacked' }) as { status: string; base: string; finalBase: string };
  assert.deepEqual([receipt.status, receipt.base, receipt.finalBase], ['linked', 'parent', 'main']);
  assert.equal((send({ ...edit, operation: 'stacked' }) as { status: string }).status, 'linked');
  assert.throws(() => send({ ...edit, operation: 'stacked', stacked: undefined }), /reused/);
  const outcome = () => {
    const [link] = inspectPrLinks(store, 's', 't', inboxFile).links;
    return 'evidence' in link && 'outcome' in link.evidence ? link.evidence.outcome : undefined;
  };
  assert.equal(outcome(), 'waiting');
  see({ base: 'main' });
  assert.equal(outcome(), 'waiting');
  see({ base: 'main', state: 'merged', merged: true });
  assert.equal(outcome(), 'satisfied');
});
