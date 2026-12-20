// Run with a standalone SQLite backup, never an open database with a WAL:
// node --import tsx v2/integration/siri-rehearsal.ts /path/to/backup.sqlite
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { workspace } from '../client/workspace.js';
import { displayStage, readyForVerification } from '../core/parent-progress.js';
import { PlanningStore } from '../core/planning.js';
import { parseReference } from '../follow/reference.js';
import { FollowStore } from '../follow/store.js';
import { observedPrs } from '../server/pr-inbox.js';

const space = 'siri-ai';

export function rehearseSiri(backup: string) {
  if (existsSync(backup + '-wal') || existsSync(backup + '-journal'))
    throw Error('Supply a standalone SQLite backup');
  const dir = mkdtempSync(join(tmpdir(), 'siri-rehearsal-'));
  const file = join(dir, 'planning.sqlite');
  const inboxFile = join(dir, 'observations.sqlite');
  let plan: PlanningStore | undefined;
  let db: DatabaseSync | undefined;
  try {
    copyFileSync(backup, file);
    plan = PlanningStore.open(file);
    db = new DatabaseSync(inboxFile);
    return simulate(plan, new FollowStore(db), inboxFile);
  } finally {
    db?.close();
    plan?.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

function simulate(store: PlanningStore, inbox: FollowStore, inboxFile: string) {
  const before = store.view(space)!;
  assert.equal(before.entries.length, 9);
  const root = before.entries.find(e => !e.item.parentId)!;
  const children = root.rows!.filter(row => row.promoted)
    .map(row => before.entries.find(e => e.item.id === row.childId)!);
  assert.equal(new Set(children.map(e => e.item.id)).size, 8);
  const stack = children.slice(3, 7);
  const docs = children[7];
  assert.equal(displayStage(root), 'Working');
  assert.equal(displayStage(docs), undefined);
  assert.deepEqual(docs.dependencyIds, [stack[3].item.id]);
  assert.deepEqual(stack.map(displayStage), Array(4).fill('Waiting'));
  assert.deepEqual(store.readPrRequirements(space), { links: [], handoffs: [] });
  const apply = (command: object) => workspace(store, space, 'apply', JSON.stringify(command), { inboxFile });
  const snapshot = () => store.canvasSnapshot(space, links => observedPrs(inboxFile, links))!;
  const current = (id: string) => snapshot().entries.find(e => e.item.id === id)!;
  let at = Date.now() - 1_000;
  const pulls = stack.map(({ item }, i) => {
    const { repo, number, url } = parseReference(item.description!.pullRequest!);
    const pr = { repoId: 'fixture-repo', repo, number };
    const base = i ? stack[i - 1].item.description!.branch! : 'fixture-main';
    assert.ok(base);
    inbox.follow(pr);
    function observe(state: 'draft' | 'closed' | 'open' | 'merged') {
      inbox.observe(pr, { at: ++at, head: String(i + 1).repeat(40), base,
        state: state === 'draft' ? 'open' : state, draft: state === 'draft', merged: state === 'merged',
        title: item.title, checks: 'PENDING', comments: 'none', reviews: 'none' });
    }
    observe('draft');
    return { pr, url, base, observe, taskId: item.id };
  });
  function register() {
    for (const { taskId, pr, base } of pulls) {
      apply({ action: 'link-pr', taskId, pr, kind: 'delivery', base, operation: 'link-' + taskId, revision: 0 });
      apply({ action: 'set-pr-handoff', taskId, localWorkComplete: true, operation: 'local-' + taskId, revision: 0 });
    }
    const graph = snapshot();
    assert.equal(graph.prNodes?.length, 4);
    for (const { pr, taskId } of pulls) {
      const node: import('../core/pr-graph.js').PrNode = graph.prNodes!.find(n => n.number === pr.number)!;
      assert.equal(node.state, 'draft');
      assert.deepEqual(node.links, [{ taskId, condition: 'merge' }]);
    }
  }
  store.preview(register);
  assert.deepEqual(store.readPrRequirements(space), { links: [], handoffs: [] });
  assert.deepEqual(snapshot(), before);
  store.writeBatch(register);
  const unchanged = () => store.view(space)!.entries.map(({delivery, completion, ...entry}) => entry);
  assert.deepEqual(unchanged(), before.entries.map(({delivery, completion, ...entry}) => entry));
  const parent = () => current(root.item.id);
  const fourth = pulls[3];
  const requirement = () => current(fourth.taskId).delivery!.requirements[0].outcome;
  assert.equal(displayStage(parent()), 'Working');
  const role = (containerOnly: boolean) => apply({ action: 'set-container', id: root.item.id,
    revision: root.item.revision, operation: 'role-' + containerOnly, containerOnly });
  store.preview(() => {
    role(false);
    fourth.observe('closed');
    assert.equal(requirement(), 'blocked');
    assert.equal(displayStage(parent()), 'Working');
  });
  store.preview(() => {
    role(true);
    assert.equal(displayStage(parent()), 'Blocked');
    fourth.observe('open');
    assert.equal(requirement(), 'waiting');
    assert.equal(displayStage(parent()), 'Waiting');
    inbox.gap(fourth.pr, ++at);
    assert.equal(requirement(), 'unknown');
    assert.equal(readyForVerification(parent()), false);
    for (const pull of pulls) pull.observe('merged');
    assert.equal(requirement(), 'satisfied');
    assert.ok(pulls.every(p => displayStage(current(p.taskId)) === 'Verified'));
    assert.equal(parent().completion?.eligible, false);
    assert.equal(parent().childrenProgress?.verified, 7);
    assert.equal(displayStage(current(docs.item.id)), undefined);
    assert.equal(displayStage(current(fourth.taskId)), 'Verified');
    assert.equal(parent().updates?.[0].stage, 'Working');
  });
  // Compare the entire planning projection, including placement, dependency
  // revisions, ordered rows, descriptions, history and original report states.

  assert.deepEqual(unchanged(), before.entries.map(({delivery, completion, ...entry}) => entry));
  return { tasks: before.entries.length, orderedChildren: children.length, urls: pulls.map(p => p.url),
    syntheticEvidence: true, previewRolledBack: true, planningUnchanged: true,
    independentParent: 'Working', containerAfterReopen: 'Waiting', verifiedAfterMerge: 7,
    docsUnlockedBy: fourth.taskId, explicitContainer: root.item.containerOnly ?? null };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.length !== 3) throw Error('Expected a standalone SQLite backup path');
  console.log(JSON.stringify(rehearseSiri(process.argv[2]), null, 2));
}
