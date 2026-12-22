import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { PlanningStore } from './planning.js';
import { applyPrRequirement, readPrRequirements, type PrCommand } from './pr-requirements.js';

const key = { forge: 'github.com', repoId: 'R_1', number: 7 } as const;
const pr = { ...key, repo: 'Org/Repo' };
const link = {
  action: 'link-pr',
  operation: 'link',
  taskId: 't',
  spaceId: 's',
  revision: 0,
  pr,
  kind: 'delivery',
} as const;
const detach = { action: 'unlink-pr', operation: 'unlink', taskId: 't', spaceId: 's', revision: 1, pr: key } as const;

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-pr-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'planning.sqlite');
  const store = PlanningStore.create(file);
  for (const spaceId of ['s', 'other'])
    store.apply({ action: 'create-space', spaceId, title: spaceId, operation: spaceId });
  for (const id of ['t', 'u', 'idea'])
    store.createAndPlace(
      {
        action: 'create',
        id,
        title: id,
        kind: id === 'idea' ? 'idea' : 'task',
        operation: id,
        description: {
          context: '',
          goal: '',
          acceptanceCriteria: '',
          links: [],
          pullRequest: 'https://github.com/org/repo/pull/7',
        },
      },
      's',
      'place-' + id,
    );
  store.apply({ action: 'add-placement', spaceId: 'other', itemId: 't', revision: 0, operation: 'share' });
  store.close();
  const apply = (input: PrCommand) => PlanningStore.withSnapshot(file, true, (db) => applyPrRequirement(db, input));
  const read = (spaceId = 's', taskId?: string) =>
    PlanningStore.withSnapshot(file, false, (db) => readPrRequirements(db, spaceId, taskId));
  return { file, apply, read };
}

test('ordinary URLs stay passive, delivery defaults to merge and receipts survive reopen and detach', (t) => {
  const { file, apply, read } = fixture(t);
  assert.deepEqual(read(), { links: [], handoffs: [] });
  const result = apply(link);
  assert.deepEqual(result, {
    taskId: 't',
    revision: 1,
    pr: { ...pr, repo: 'org/repo' },
    kind: 'delivery',
    condition: 'merge',
    removed: false,
  });
  assert.deepEqual(apply({ ...link, condition: 'merge' }), result);
  assert.throws(() => apply({ ...link, condition: 'checks' }), /reused/);
  assert.throws(() => apply({ ...link, spaceId: 'other' }), /reused/);
  assert.throws(() => apply({ ...link, operation: 'second', spaceId: 'other' }), /Stale/);
  assert.deepEqual(read('other').links, [result]);
  const receipt = apply(detach);
  assert.deepEqual(apply(link), result);
  assert.deepEqual(read().links, [{ ...result, revision: 2, removed: true }]);
  assert.throws(() => apply({ ...detach, revision: 2, operation: 'again' }), /active/);
  const next = apply({ ...link, revision: 2, operation: 'reattach', kind: 'tracking' });
  assert.deepEqual(next, { ...result, revision: 3, kind: 'tracking', condition: null });
  assert.deepEqual(apply(detach), receipt);
  assert.deepEqual(read().links, [next]);
  PlanningStore.withSnapshot(file, false, (db) =>
    assert.equal(db.prepare('SELECT count(*) n FROM pr_events').get()!.n, 3),
  );
});

test('shared PR, renamed repo and different repo with same number remain scoped to placed tasks', (t) => {
  const { apply, read, file } = fixture(t);
  apply(link);
  apply({ ...link, operation: 'share-pr', taskId: 'u', pr: { ...pr, repo: 'org/new' }, condition: 'approval' });
  apply({ ...link, operation: 'second-pr', pr: { ...pr, repo: 'org/other', repoId: 'R_2' }, condition: 'checks' });
  assert.deepEqual(
    read().links.map((l) => [l.taskId, l.pr.repo, l.condition]),
    [
      ['t', 'org/new', 'merge'],
      ['u', 'org/new', 'approval'],
      ['t', 'org/other', 'checks'],
    ],
  );
  assert.equal(read('other').links.length, 2);
  assert.equal(read('s', 't').links[0].pr.repo, 'org/new');
  assert.equal(read('other', 't').links[0].pr.repo, 'org/repo');
  assert.throws(() => read('other', 'u'), /placed/);
  apply(detach);
  assert.equal(read('s', 'u').links[0].condition, 'approval');
  assert.deepEqual(
    read('other')
      .links.filter((l) => !l.removed)
      .map((l) => l.pr.repoId),
    ['R_2'],
  );
  const store = PlanningStore.open(file);
  store.apply({ action: 'remove-placement', operation: 'hide', spaceId: 's', itemId: 't', revision: 1 });
  store.close();
  assert.throws(() => apply(link), /placed/);
  assert.equal(read().links.length, 1);
  assert.equal(read('other').links.length, 2);
});

test('explicit handoff has independent revision, survives relinking, and rolls back with failed writes', (t) => {
  const { file, read, apply } = fixture(t);
  const handoff = {
    action: 'set-pr-handoff',
    taskId: 't',
    spaceId: 's',
    localWorkComplete: true,
    revision: 0,
    operation: 'done',
  } as const;
  assert.throws(
    () =>
      PlanningStore.withSnapshot(file, true, (db) => {
        applyPrRequirement(db, handoff);
        applyPrRequirement(db, { ...link, revision: 7 });
      }),
    /Stale/,
  );
  assert.deepEqual(read(), { links: [], handoffs: [] });
  apply(link);
  assert.deepEqual(read().handoffs, []);
  const done = apply(handoff);
  apply({ ...link, revision: 1, operation: 'condition', condition: 'review' });
  assert.deepEqual(read('other').handoffs, [done]);
  assert.throws(() => apply({ ...handoff, localWorkComplete: false, operation: 'resume' }), /Stale/);
  apply({ ...handoff, localWorkComplete: false, operation: 'resume', revision: 1 });
  assert.deepEqual(read().handoffs, [{ taskId: 't', localWorkComplete: false, revision: 2 }]);
});

test('reject unknown keys, ambiguous conditions, invalid identities, ideas and archived spaces', (t) => {
  const { file, apply, read } = fixture(t);
  for (const patch of [
    { kind: 'tracking', condition: 'merge' },
    { kind: 'other' },
    { condition: 'green' },
    { condition: null },
    { taskId: 'idea' },
    { taskId: 'missing' },
    { revision: -1 },
    { agent: 'secret' },
    { action: 'unsupported' },
    ...[{ repoId: '' }, { number: 0 }, { number: 1.5 }, { repo: 'bad' }, { forge: 'example' }, { extra: 'secret' }].map(
      (p) => ({ pr: { ...pr, ...p } }),
    ),
  ])
    assert.throws(() => apply({ ...link, ...patch } as PrCommand));
  assert.deepEqual(read().links, []);
  apply(link);
  PlanningStore.withSnapshot(file, true, (db) =>
    db.exec("CREATE TABLE removed_spaces(id TEXT PRIMARY KEY); INSERT INTO removed_spaces VALUES ('s')"),
  );
  assert.throws(() => read(), /removed/);
  assert.throws(() => apply(link), /removed/);
  assert.equal(read('other').links.length, 1);
});

test('store preview rolls back PR links, handoffs and retry receipts together', t => {
  const { file } = fixture(t);
  const store = PlanningStore.open(file);
  t.after(() => store.close());
  store.preview(() => {
    store.applyPrRequirement(link);
    store.applyPrRequirement({ action: 'set-pr-handoff', operation: 'local', taskId: 't',
      spaceId: 's', revision: 0, localWorkComplete: true });
    assert.equal(store.readPrRequirements('other', 't').links[0].condition, 'merge');
    assert.equal(store.readPrRequirements('other', 't').handoffs[0].localWorkComplete, true);
  });
  assert.deepEqual(store.readPrRequirements('s'), { links: [], handoffs: [] });
  store.applyPrRequirement({ ...link, kind: 'tracking' });
  assert.equal(store.readPrRequirements('s').links[0].condition, null);
});

test('a stacked delivery needs a merge condition and its final base', (t) => {
  const { apply, read } = fixture(t);
  for (const bad of [{ stacked: true }, { base: 'main', stacked: false }, { base: 'main', stacked: true, condition: 'review' },
    { kind: 'tracking', stacked: true }])
    assert.throws(() => apply({ ...link, ...bad } as PrCommand), /stacked link|Tracking links/);
  const tracking = apply({ ...link, kind: 'tracking' });
  assert.equal(tracking.revision, 1);
  apply({ ...link, operation: 'convert', revision: 1, base: 'main', stacked: true });
  const [stored] = read().links;
  assert.deepEqual([stored.kind, stored.condition, stored.base, stored.stacked], ['delivery', 'merge', 'main', true]);
  apply({ ...link, operation: 'plain', revision: 2, base: 'main' });
  assert.equal(read().links[0].stacked, undefined);
});
