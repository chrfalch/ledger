import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { PlanningStore } from '../core/planning.js';
import { openFixture } from '../server/fixture.js';
import {
  createTree,
  findItems,
  formatTaskLink,
  inspectTree,
  listSpaces,
  resolveItem,
  resolveSpace,
  runLocal,
  updateTree,
  workspace,
} from './workspace.js';

const execFileAsync = promisify(execFile);

function seedMultiSpace(store: PlanningStore) {
  store.apply({ action: 'create-space', operation: 'sp-alpha', spaceId: 'alpha-space', title: 'Alpha Ops' });
  store.apply({ action: 'create-space', operation: 'sp-beta', spaceId: 'beta-space', title: 'Beta Launchpad' });
  store.apply({ action: 'create-space', operation: 'sp-dup1', spaceId: 'ops-west', title: 'Shared Ops' });
  store.apply({ action: 'create-space', operation: 'sp-dup2', spaceId: 'ops-east', title: 'Shared Ops' });

  store.createAndPlace(
    { action: 'create', operation: 'c-epic', id: 'A9EF613B-176E-43BD-85C2-1F4AE61091E4', kind: 'task', title: 'E3 · Manage task trees' },
    'alpha-space',
    'p-epic',
  );
  store.apply({
    action: 'create-row',
    operation: 'r-1',
    parentId: 'A9EF613B-176E-43BD-85C2-1F4AE61091E4',
    rowId: 'row-cli',
    revision: 0,
    title: 'Upgrade trusted CLI',
  });
  store.promoteAndPlace(
    {
      action: 'promote-row',
      operation: 'pr-1',
      parentId: 'A9EF613B-176E-43BD-85C2-1F4AE61091E4',
      rowId: 'row-cli',
      revision: 1,
      childId: 'task-cli',
    },
    'alpha-space',
    'pp-1',
  );
  store.apply({
    action: 'create-row',
    operation: 'r-2',
    parentId: 'A9EF613B-176E-43BD-85C2-1F4AE61091E4',
    rowId: 'row-docs',
    revision: 0,
    title: 'Document install steps',
  });
  store.createAndPlace(
    { action: 'create', operation: 'c-idea', id: 'idea-notes', kind: 'idea', title: 'Draft [v2] planning notes' },
    'alpha-space',
    'p-idea',
  );
  store.createAndPlace(
    { action: 'create', operation: 'c-beta', id: 'beta-root', kind: 'task', title: 'Beta milestone' },
    'beta-space',
    'p-beta',
  );
}

test('the item count of each space is the number of entries in its view', t => {
  const store = PlanningStore.memory();
  t.after(() => store.close());
  seedMultiSpace(store);
  const check = () => {
    const spaces = listSpaces(store);
    for (const { id, itemCount } of spaces) assert.equal(itemCount, store.view(id)!.entries.length, id);
    return new Map(spaces.map(space => [space.id, space.itemCount]));
  };
  assert.equal(check().get('ops-east'), 0);

  const view = store.view('alpha-space')!;
  const { placement } = view.entries.find(entry => entry.item.id === 'idea-notes')!;
  store.apply({ action: 'remove-placement', operation: 'unplace', spaceId: 'alpha-space', itemId: 'idea-notes', revision: placement.revision });
  assert.equal(check().get('alpha-space'), view.entries.length - 1);
});

test('a space created with its first item between the two reads is counted with it', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ledger-counts-'));
  const file = join(dir, 'planning.sqlite');
  const store = PlanningStore.create(file);
  const writer = PlanningStore.open(file);
  t.after(async () => { store.close(); writer.close(); await rm(dir, { recursive: true, force: true }); });
  // Another process creates a space and places its first item in one write.
  const listed = store.listSpaces.bind(store);
  store.listSpaces = () => {
    writer.writeBatch(() => {
      writer.apply({ action: 'create-space', operation: 'space', spaceId: 'fresh', title: 'Fresh' });
      writer.createAndPlace({ action: 'create', operation: 'first', id: 'first', kind: 'task', title: 'First' }, 'fresh', 'place');
    });
    store.listSpaces = listed;
    return listed();
  };
  const spaces = listSpaces(store);
  assert.notEqual(spaces.find(space => space.id === 'fresh')?.itemCount, 0);
  assert.deepEqual(listSpaces(store).map(({ id, itemCount }) => [id, itemCount]), [['fresh', 1]]);
});

test('a placement whose item is gone counts as its view shows it', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ledger-orphan-'));
  const file = join(dir, 'planning.sqlite');
  const store = PlanningStore.create(file);
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  store.apply({ action: 'create-space', operation: 'space', spaceId: 's', title: 'Space' });
  // A writer outside Ledger, with foreign keys off.
  const db = new DatabaseSync(file);
  db.exec('PRAGMA foreign_keys=OFF');
  db.prepare("INSERT INTO placements (spaceId, itemId, revision, folded, bookmarked, removed) VALUES ('s', 'ghost', 1, 0, 0, 0)").run();
  db.close();
  assert.equal(store.view('s')!.entries.length, 0);
  assert.equal(listSpaces(store).find(space => space.id === 's')!.itemCount, 0);
});

test('list spaces and resolve spaces or items by ID, case-insensitive ID, exact title or unique substring', t => {
  const store = PlanningStore.memory();
  t.after(() => store.close());
  seedMultiSpace(store);

  const spaces = listSpaces(store, 'https://mac-mini.example.ts.net:8444/#ignored?task=123');
  assert.equal(spaces.length, 4);
  const alpha = spaces.find(s => s.id === 'alpha-space')!;
  assert.equal(alpha.itemCount, 3);
  assert.equal(alpha.link.fragment, '#alpha-space');
  assert.equal(alpha.link.url, 'https://mac-mini.example.ts.net:8444/#alpha-space');
  assert.equal(alpha.link.markdown, '[Alpha Ops](https://mac-mini.example.ts.net:8444/#alpha-space)');

  assert.equal(resolveSpace(store, 'alpha-space').id, 'alpha-space');
  assert.equal(resolveSpace(store, 'ALPHA-SPACE').id, 'alpha-space');
  assert.equal(resolveSpace(store, 'Alpha Ops').id, 'alpha-space');
  assert.equal(resolveSpace(store, 'Launchpad').id, 'beta-space');
  assert.throws(() => resolveSpace(store, 'Shared Ops'), /Ambiguous workspace.*ops-east.*ops-west/);
  assert.throws(() => resolveSpace(store, 'Ops'), /Ambiguous workspace/);
  assert.throws(() => resolveSpace(store, 'missing'), /Unknown workspace/);

  const view = store.view('alpha-space')!;
  assert.equal(resolveItem(view, 'A9EF613B-176E-43BD-85C2-1F4AE61091E4').item.id, 'A9EF613B-176E-43BD-85C2-1F4AE61091E4');
  assert.equal(resolveItem(view, 'a9ef613b-176e-43bd-85c2-1f4ae61091e4').item.id, 'A9EF613B-176E-43BD-85C2-1F4AE61091E4');
  assert.equal(resolveItem(view, 'Upgrade trusted CLI').item.id, 'task-cli');
  assert.equal(resolveItem(view, 'Manage task trees').item.id, 'A9EF613B-176E-43BD-85C2-1F4AE61091E4');
  assert.throws(() => resolveItem(view, 'missing-card'), /placed/);

  // Ambiguous item titles must fail with candidate details instead of guessing.
  store.createAndPlace(
    { action: 'create', operation: 'c-dup-title', id: 'task-cli-2', kind: 'task', title: 'Upgrade trusted CLI docs' },
    'alpha-space',
    'p-dup-title',
  );
  assert.throws(() => resolveItem(store.view('alpha-space')!, 'trusted CLI'), /Ambiguous item.*task-cli.*task-cli-2/);

  const found = findItems(store, 'Alpha Ops', 'install', 'https://canvas.example/');
  assert.equal(found.matches.length, 1);
  assert.equal(found.matches[0].id, 'A9EF613B-176E-43BD-85C2-1F4AE61091E4');
  assert.deepEqual(found.matches[0].matchedOn, ['row']);
  assert.equal(found.matches[0].matchedRows?.[0].rowId, 'row-docs');
  assert.equal(found.matches[0].link.url, 'https://canvas.example/#alpha-space?task=A9EF613B-176E-43BD-85C2-1F4AE61091E4');
});

test('copyable task links escape Markdown brackets, strip fragments and reject credentials', t => {
  const link = formatTaskLink(
    'alpha-space',
    'idea-notes',
    'Draft [v2] planning notes',
    'https://host.ts.net:8444/#other?task=old',
  );
  assert.equal(link.fragment, '#alpha-space?task=idea-notes');
  assert.equal(link.url, 'https://host.ts.net:8444/#alpha-space?task=idea-notes');
  assert.equal(link.markdown, '[Draft \\[v2\\] planning notes](https://host.ts.net:8444/#alpha-space?task=idea-notes)');

  const fragmentOnly = formatTaskLink('alpha-space', 'idea-notes', 'Draft');
  assert.deepEqual(fragmentOnly, { spaceId: 'alpha-space', itemId: 'idea-notes', fragment: '#alpha-space?task=idea-notes' });

  assert.throws(() => formatTaskLink('alpha-space', 'idea-notes', 'x', 'https://user:pass@host.ts.net/'), /credentials/);
  assert.throws(() => formatTaskLink('alpha-space', 'idea-notes', 'x', 'javascript:alert(1)'), /http\(s\)/);
  assert.throws(() => formatTaskLink('alpha-space', 'idea-notes', 'x', 'file:///tmp/x'), /http\(s\)/);
});

test('inspect tree returns forest, subtree with ancestors, revisions and copyable links', t => {
  const store = PlanningStore.memory();
  t.after(() => store.close());
  seedMultiSpace(store);

  const forest = inspectTree(store, 'Alpha Ops', undefined, 'https://host.ts.net:8444/');
  assert.equal(forest.space.id, 'alpha-space');
  assert.equal(forest.nodeCount, 3);
  assert.equal(forest.roots?.length, 2);
  const epic = forest.roots!.find(n => n.id === 'A9EF613B-176E-43BD-85C2-1F4AE61091E4')!;
  assert.equal(epic.children.length, 1);
  assert.equal(epic.children[0].id, 'task-cli');
  assert.equal(epic.rows.length, 2);
  assert.equal(epic.link.url, 'https://host.ts.net:8444/#alpha-space?task=A9EF613B-176E-43BD-85C2-1F4AE61091E4');

  const childView = inspectTree(store, 'alpha-space', 'Upgrade trusted CLI', 'https://host.ts.net:8444/');
  assert.equal(childView.root?.id, 'task-cli');
  assert.equal(childView.ancestors?.length, 1);
  assert.equal(childView.ancestors?.[0].id, 'A9EF613B-176E-43BD-85C2-1F4AE61091E4');
});

test('create-tree builds nested trees with ref dependencies, guards parentRevision, replays idempotently and rejects cycles before writes', t => {
  const store = PlanningStore.memory();
  t.after(() => store.close());
  seedMultiSpace(store);

  const spec = {
    operation: 'op-create-tree-1',
    spaceRevision: 1,
    root: {
      ref: 'root',
      title: 'Feature rollout',
      requirements: ['runtime.node22'],
      bookmarked: true,
      rows: [{ title: 'Kickoff note' }],
      children: [
        {
          ref: 'step1',
          title: 'Build core',
          rows: [{ title: 'Unit tests', completed: true }],
          children: [{ ref: 'leaf', title: 'Benchmark core' }],
        },
        {
          ref: 'step2',
          title: 'Wire CLI',
          dependsOn: ['step1', 'task-cli'],
        },
      ],
    },
  };

  const created = createTree(store, 'Alpha Ops', spec, 'https://host.ts.net:8444/');
  assert.equal(created.created.length, 4);
  assert.equal(created.tree.title, 'Feature rollout');
  assert.deepEqual(created.tree.requirements, ['runtime.node22']);
  assert.equal(created.tree.placement.bookmarked, true);
  assert.equal(created.tree.children.length, 2);
  assert.equal(created.tree.children[0].children[0].title, 'Benchmark core');
  const step1Id = created.created.find(c => c.ref === 'step1')!.id;
  const step2Node = created.tree.children[1];
  assert.deepEqual(step2Node.dependencyIds, [step1Id, 'task-cli'].sort());
  assert.ok(step2Node.link.markdown?.includes('#alpha-space?task=' + step2Node.id));

  // Exact replay with same operation produces identical IDs without duplicating cards or rows.
  const countBeforeReplay = store.view('alpha-space')!.entries.length;
  const replayed = createTree(store, 'alpha-space', spec, 'https://host.ts.net:8444/');
  assert.equal(store.view('alpha-space')!.entries.length, countBeforeReplay);
  assert.deepEqual(replayed.created.map(c => c.id), created.created.map(c => c.id));

  // Reusing the same operation with different inputs fails.
  assert.throws(
    () => createTree(store, 'alpha-space', { ...spec, root: { ...spec.root, title: 'Mutated title' } }),
    /Operation reused/,
  );

  // Dependency cycle is rejected BEFORE writing any node.
  const beforeCycle = store.view('alpha-space')!.entries.length;
  assert.throws(() => createTree(store, 'alpha-space', {
    operation: 'op-cycle-tree',
    root: {
      title: 'Cyclic root',
      children: [
        { ref: 'a', title: 'Task A', dependsOn: ['b'] },
        { ref: 'b', title: 'Task B', dependsOn: ['a'] },
      ],
    },
  }), /Invalid planning graph/);
  assert.equal(store.view('alpha-space')!.entries.length, beforeCycle);

  // Attaching under an existing parent enforces parentRevision guard.
  assert.throws(() => createTree(store, 'alpha-space', {
    operation: 'op-attach-stale',
    parentId: 'task-cli',
    parentRevision: 99,
    children: [{ title: 'Should not exist' }],
  }), /Stale revision/);
  assert.equal(store.view('alpha-space')!.entries.length, beforeCycle);

  const attached = createTree(store, 'alpha-space', {
    operation: 'op-attach-ok',
    parentId: 'task-cli',
    parentRevision: 1,
    rows: [{ title: 'Inline check' }],
    children: [{ title: 'Sub-CLI task' }],
  });
  assert.equal(attached.tree.id, 'task-cli');
  assert.equal(attached.tree.children.length, 1);
  assert.equal(attached.tree.rows.length, 2);
});

test('update-tree enforces revision guards before partial writes, supports cross-space placement, replays safely and blocks launches', t => {
  const store = PlanningStore.memory();
  t.after(() => store.close());
  seedMultiSpace(store);

  // Multi-step batch where step 2 has a stale revision must NOT apply step 1.
  assert.throws(() => updateTree(store, 'alpha-space', {
    operation: 'op-stale-batch',
    operations: [
      { action: 'rename', id: 'task-cli', revision: 1, title: 'Should roll back' },
      { action: 'edit-row', parentId: 'A9EF613B-176E-43BD-85C2-1F4AE61091E4', rowId: 'row-docs', revision: 9, completed: true },
    ],
  }), /Stale revision/);
  assert.equal(store.get('task-cli')?.title, 'Upgrade trusted CLI');

  // Multi-step valid update: rename, promote idea, edit row, add-child, wire dependency, update layout.
  const updateSpec = {
    operation: 'op-update-1',
    spaceRevision: 1,
    rootId: 'A9EF613B-176E-43BD-85C2-1F4AE61091E4',
    rootRevision: 1,
    operations: [
      { action: 'rename', id: 'task-cli', revision: 1, title: 'Upgrade trusted local CLI' },
      { action: 'promote', id: 'idea-notes', revision: 1 },
      { action: 'edit-row', parentId: 'A9EF613B-176E-43BD-85C2-1F4AE61091E4', rowId: 'row-docs', revision: 1, completed: true },
      { action: 'add-child', parentId: 'A9EF613B-176E-43BD-85C2-1F4AE61091E4', ref: 'verify', title: 'Run focused tests' },
      { action: 'add-dependency', taskId: 'verify', dependsOn: 'task-cli', revision: 0 },
      { action: 'update-placement', itemId: 'task-cli', revision: 1, position: { x: 100, y: 200 }, folded: false, bookmarked: true },
    ],
  };

  const updated = updateTree(store, 'Alpha Ops', updateSpec, 'https://host.ts.net:8444/');
  assert.equal(updated.applied, 7); // add-child emits create-row + promote-and-place
  assert.equal(store.get('task-cli')?.title, 'Upgrade trusted local CLI');
  assert.equal(store.get('idea-notes')?.kind, 'task');
  assert.equal(updated.tree?.children.length, 2);
  assert.equal(updated.tree?.rows.find(r => r.rowId === 'row-docs')?.completed, true);

  // Exact replay of the full update-tree succeeds idempotently.
  const replayed = updateTree(store, 'alpha-space', updateSpec);
  assert.equal(replayed.applied, 7);
  assert.equal(store.get('task-cli')?.revision, 2);

  // Place a shared item from alpha-space into beta-space, then remove it and replay removal safely.
  const shared = updateTree(store, 'Beta Launchpad', {
    operation: 'op-share-1',
    operations: [{ action: 'add-placement', itemId: 'task-cli', revision: 0 }],
  });
  assert.equal(shared.applied, 1);
  assert.ok(store.view('beta-space')!.entries.some(e => e.item.id === 'task-cli'));

  const removeSpec = {
    operation: 'op-unshare-1',
    operations: [{ action: 'remove-placement', itemId: 'task-cli', revision: 1 }],
  };
  updateTree(store, 'beta-space', removeSpec);
  assert.ok(!store.view('beta-space')!.entries.some(e => e.item.id === 'task-cli'));
  // Exact replay of remove-placement succeeds idempotently.
  updateTree(store, 'beta-space', removeSpec);

  // Launch/execution actions are explicitly forbidden everywhere.
  for (const forbidden of ['launch', 'dispatch', 'start', 'execute', 'claim', 'wake']) {
    assert.throws(() => workspace(store, 'alpha-space', forbidden), /does not launch or execute/);
    assert.throws(
      () => workspace(store, 'alpha-space', 'apply', JSON.stringify({ action: forbidden, operation: 'op-x' })),
      /does not launch or execute/,
    );
    assert.throws(
      () => updateTree(store, 'alpha-space', { operation: 'op-bad', operations: [{ action: forbidden }] }),
      /does not launch or execute/,
    );
  }
});

test('bundled plan.mjs stays compatible with existing plan wrapper across arbitrary spaces, stdin and attention cues', async (t: TestContext) => {
  const dir = await mkdtemp(join(tmpdir(), 'ledger-v2-e3-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });

  const dbPath = join(dir, 'planning.sqlite');
  const store = PlanningStore.create(dbPath);
  store.apply({ action: 'create-space', operation: 'sp-default', spaceId: 'ledger-v2', title: 'Ledger v2 development' });
  seedMultiSpace(store);
  store.createAndPlace(
    { action: 'create', operation: 'c-def', id: 'llp11-E3', kind: 'task', title: 'E3 · Manage task trees from T3' },
    'ledger-v2',
    'p-def',
  );
  store.canvases.sync('a'.repeat(32), 'alpha-space');
  store.canvases.sync('b'.repeat(32), 'beta-space');
  store.close();

  // Bundle v2/client/local.ts exactly as documented in install/update instructions.
  const bundlePath = join(dir, 'plan.mjs');
  execFileSync(join(process.cwd(), 'node_modules/.bin/esbuild'), [
    'v2/client/local.ts',
    '--bundle',
    '--platform=node',
    '--format=esm',
    '--packages=external',
    `--outfile=${bundlePath}`,
  ], { stdio: 'pipe' });

  // Create a wrapper script matching the existing installed Ledger-v2-canvas/plan wrapper.
  const wrapperPath = join(dir, 'plan');
  await writeFile(
    wrapperPath,
    `#!/bin/sh\nexec "${process.execPath}" "${bundlePath}" "${dbPath}" ledger-v2 "$@"\n`,
    { mode: 0o700 },
  );
  await chmod(wrapperPath, 0o700);

  const runWrapper = async (args: string[], opts?: { env?: Record<string, string>; input?: string }) => {
    const env = { ...process.env, HOME: dir, T3CODE_THREAD_ID: 'one', ...opts?.env };
    if (opts?.input !== undefined) {
      const stdout = execFileSync(wrapperPath, args, { encoding: 'utf8', env, input: opts.input });
      return JSON.parse(stdout);
    }
    const { stdout } = await execFileAsync(wrapperPath, args, { env });
    return JSON.parse(stdout);
  };

  assert.match((await runWrapper(['schema', 'on-call-round'])).usage, /--since/);
  await assert.rejects(runWrapper(['--space', 'ledger-v2', 'on-call-round', 'other/project',
    '--since', '2026-01-01T00:00:00Z']), /not registered/);
  await assert.rejects(runWrapper(['--space', 'ledger-v2', 'on-call-round', 'other/project',
    '--since', 'yesterday']), /ISO_UTC/);

  // Existing wrapper default space (ledger-v2) works unchanged.
  const defaultShow = await runWrapper(['show', 'llp11-E3']);
  assert.equal(defaultShow.item.id, 'llp11-E3');
  assert.equal(defaultShow.item.kind, 'task');
  assert.equal(defaultShow.space.id, 'ledger-v2');
  assert.equal(defaultShow.link.fragment, '#ledger-v2?task=llp11-E3');

  const beforePreview = await runWrapper(['activity']);
  for (const [verb, body] of [
    ['apply', { action: 'rename', id: 'llp11-E3', title: 'Preview', revision: 1 }],
    ['create-tree', { root: { title: 'Preview' } }],
    ['update-tree', { operations: [{ action: 'create-row', parentId: 'llp11-E3', title: 'Preview' }] }],
  ] as const) {
    const input = JSON.stringify({ operation: 'preview', ...body });
    const preview = await runWrapper([verb, '--dry-run', input]);
    assert.equal(preview.dryRun, true);
    assert.deepEqual(preview.quality, verb === 'apply' ? undefined : { findings: [], truncated: false });
    assert.deepEqual(await runWrapper(['activity']), beforePreview);
    assert.deepEqual(await runWrapper(['show', 'llp11-E3']), defaultShow);
  }

  // Exercise actual generated child IDs and repository metadata rather
  // than asking the operator to identify problems by reading raw JSON.
  const description = (repository: string) => ({
    repository, context: '', goal: '', acceptanceCriteria: '', links: [],
  });
  const nested = await runWrapper(['create-tree', '--dry-run', '-'], { input: JSON.stringify({
    operation: 'preview-adoption',
    root: { title: 'Fix the CLI', description: description('example/cli'), children: [
      { title: 'Adopt release', description: description('example/app') },
      { title: 'Wait for expo-bot review' },
    ] },
  }) });
  assert.deepEqual(nested.quality.findings.map((f: {code: string}) => f.code).sort(),
    ['cross-repository-nesting', 'possible-extra-gate']);
  for (const finding of nested.quality.findings) {
    assert.equal(finding.relatedId, nested.result.tree.id);
    assert.ok(nested.result.tree.children.some((child: {id: string}) => child.id === finding.taskId));
  }
  assert.deepEqual(await runWrapper(['activity']), beforePreview);

  // Existing coordinator report command still works and updates show().updates[0].revision.
  const reportRev = await runWrapper([
    'report',
    JSON.stringify({ itemId: 'llp11-E3', revision: 0, agent: 'Test', stage: 'Working', note: 'Checking E3' }),
  ]);
  assert.equal(reportRev, 1);
  const afterReport = await runWrapper(['show', 'llp11-E3']);
  assert.equal(afterReport.updates?.[0]?.revision, 1);

  const history = () => runWrapper(['report-history', 'llp11-E3']);
  assert.match((await runWrapper(['schema', 'report'])).rules, /Waiting/);
  const correction = JSON.stringify({ itemId: 'llp11-E3', revision: 1, agent: 'Test',
    stage: 'Waiting', note: 'Awaiting maintainer', hideRevisions: [1] });
  assert.deepEqual(await runWrapper(['report', '--dry-run', '-'], { input: correction }), { dryRun: true, result: 2 });
  assert.deepEqual(await history(), afterReport.updates);
  assert.equal(await runWrapper(['report', correction]), 2);
  const corrected = await runWrapper(['show', 'llp11-E3']);
  assert.equal(corrected.updates.length, 1);
  assert.deepEqual(await history(), [{ ...corrected.updates[0], hideRevisions: [1] }, afterReport.updates[0]]);
  await assert.rejects(runWrapper(['--space', 'alpha-space', 'report-history', 'llp11-E3']), /placed task/);

  // List all spaces via existing wrapper.
  const allSpaces = await runWrapper(['spaces']);
  assert.ok(allSpaces.some((s: { id: string }) => s.id === 'alpha-space'));
  assert.ok(allSpaces.some((s: { id: string }) => s.id === 'ledger-v2'));

  // Override default space by title and produce copyable links via LEDGER_V2_CANVAS_URL.
  const linkResult = await runWrapper(
    ['--space', 'Alpha Ops', 'link', 'Manage task trees'],
    { env: { LEDGER_V2_CANVAS_URL: 'https://mac-mini.ts.net:8444/#ledger-v2?task=ignored' } },
  );
  assert.equal(linkResult.spaceId, 'alpha-space');
  assert.equal(linkResult.url, 'https://mac-mini.ts.net:8444/#alpha-space?task=A9EF613B-176E-43BD-85C2-1F4AE61091E4');
  assert.equal(linkResult.children.length, 1);

  // Create a tree in another space using stdin ("-") via existing wrapper.
  const createdViaStdin = await runWrapper(
    ['--space', 'beta-space', '--canvas-url', 'https://mac-mini.ts.net:8444/', 'create-tree', '-'],
    {
      input: JSON.stringify({
        operation: 'op-stdin-1',
        parentId: 'beta-root',
        parentRevision: 1,
        children: [{ title: 'Beta child via stdin' }],
      }),
    },
  );
  assert.equal(createdViaStdin.space.id, 'beta-space');
  assert.equal(createdViaStdin.tree.children[0].title, 'Beta child via stdin');

  await assert.rejects(runWrapper(['highlight', 'task-cli']), /--canvas/);
  const pinned = await runWrapper(['use-canvas', '001']);
  const cue = await runWrapper(['highlight', 'Upgrade trusted CLI']);
  assert.equal(JSON.parse(cue.cue).id, 'task-cli');
  assert.equal((await runWrapper(['--canvas', '2', 'status'])).cue, null);
  assert.equal((await runWrapper(['status'])).reference, pinned.reference);
  await assert.rejects(runWrapper(['selected'], { env: { T3CODE_THREAD_ID: 'two' } }), /--canvas/);
  await assert.rejects(runWrapper(['--canvas', '2@' + pinned.identity, 'selected']), /reassigned/);
  const opened = await runWrapper(['open', 'beta-space']);
  assert.equal(JSON.parse(opened.cue).space, 'beta-space');
  await runWrapper(['forget-canvas']);
  await assert.rejects(runWrapper(['selected']), /--canvas/);

  // --help exits 0 without touching DB.
  const { stdout: helpOut } = await execFileAsync(wrapperPath, ['--help']);
  assert.match(helpOut, /planning only/);

  // Forbidden launch action exits 1 with structured JSON error on stderr.
  await assert.rejects(
    execFileAsync(wrapperPath, ['launch', 'llp11-E3']),
    (err: unknown) => {
      assert.ok(err instanceof Error && 'stderr' in err && 'code' in err);
      assert.equal((err as { code: number }).code, 1);
      const parsed = JSON.parse(String((err as { stderr: string }).stderr));
      assert.match(parsed.error, /does not launch or execute/);
      return true;
    },
  );

  // Direct runLocal without default space also supports `spaces`.
  const directSpaces = runLocal([dbPath, 'spaces']);
  assert.ok('data' in directSpaces && Array.isArray(directSpaces.data));
  assert.equal(directSpaces.data.length, 5);
  for (const action of ['create-space', 'rename-space']) {
    const shape = await runWrapper(['schema', 'apply', action]);
    assert.match(JSON.stringify(shape), /parentSpaceId/);
  }
  const move = JSON.stringify({ action: 'rename-space', spaceId: 'ops-east', title: 'Shared Ops',
    parentSpaceId: 'alpha-space', operation: 'move-ops', revision: 1 });
  const readEast = async () => (await runWrapper(['spaces'])).find((s: {id:string}) => s.id === 'ops-east');
  assert.equal((await runWrapper(['--space', 'ops-east', 'apply', '--dry-run', move])).result.parentSpaceId, 'alpha-space');
  assert.equal((await readEast()).parentSpaceId, undefined);
  await runWrapper(['--space', 'ops-east', 'apply', move]);
  assert.equal((await readEast()).parentSpaceId, 'alpha-space');
  await assert.rejects(runWrapper(['--space', 'Shared Ops', 'list']), /Ambiguous/);
});

test('tree failures roll back earlier commands and receipts, then retry and replay cleanly', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ledger-tree-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'planning.sqlite');
  const store = PlanningStore.create(path);
  t.after(() => store.close());
  seedMultiSpace(store);
  const db = new DatabaseSync(path);
  t.after(() => db.close());
  const count = () => db.prepare('SELECT count(*) AS n FROM events').get()!.n;
  const initial = count();
  const spec = { operation: 'new-tree', root: { id: 'new-root', title: 'Root', rows: [{ title: 'Note' }] } };
  db.exec("CREATE TRIGGER fault BEFORE INSERT ON events WHEN NEW.rowId IS NOT NULL BEGIN SELECT RAISE(ABORT,'fault'); END");
  assert.throws(() => createTree(store, 'alpha-space', spec), /fault/);
  assert.equal(count(), initial);
  assert.equal(store.get('new-root'), undefined);
  assert.equal(store.getPlacement('alpha-space', 'new-root'), undefined);
  db.exec('DROP TRIGGER fault');
  const created = createTree(store, 'alpha-space', spec);
  const afterCreate = count();
  assert.deepEqual(createTree(store, 'alpha-space', spec), created);
  const update = { operation: 'update', rootId: 'new-root', rootRevision: 1, operations: [
    { action: 'rename', id: 'new-root', revision: 1, title: 'Changed' },
    { action: 'rename', id: 'task-cli', revision: 1, title: 'Changed CLI', operation: 'sp-alpha' },
  ] };
  assert.throws(() => updateTree(store, 'alpha-space', update), /reused/);
  assert.equal(count(), afterCreate);
  assert.equal(store.get('new-root')?.revision, 1);
  update.operations[1].operation = 'fresh';
  // Attempt a competing write reservation immediately after the guard read.
  const view = store.view.bind(store);
  const guardRead = t.mock.method(store, 'view', (id: string) => {
    const result = view(id);
    assert.throws(() => db.exec('BEGIN IMMEDIATE'), /locked|busy/i);
    return result;
  }, { times: 1 });
  const updated = updateTree(store, 'alpha-space', update);
  assert.ok(guardRead.mock.callCount() > 0);
  assert.deepEqual(updateTree(store, 'alpha-space', update), updated);
  assert.equal(count(), Number(afterCreate) + 2);

  db.exec('BEGIN IMMEDIATE');
  const start = performance.now();
  assert.throws(() => createTree(store, 'alpha-space', spec), /locked|busy/i);
  assert.ok(performance.now() - start < 3000);
  db.exec('ROLLBACK');
  assert.deepEqual(updateTree(store, 'alpha-space', update), updated);
});

test('update-tree atomically creates release planning parent for shared-layout and baseline while preserving shared canvas placements', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ledger-v2-reparent-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = openFixture(dir);
  t.after(() => store.close());

  const beforeCanvasShared = store.view('canvas')!.entries.find(e => e.item.id === 'shared-layout')!;
  const beforeReleaseShared = store.view('release')!.entries.find(e => e.item.id === 'shared-layout')!;
  const beforeReleaseBaseline = store.view('release')!.entries.find(e => e.item.id === 'baseline')!;

  const desc = { context: 'Shared', goal: 'Keep layout', acceptanceCriteria: 'Verified', links: [] };
  store.apply({ action: 'set-description', operation: 'desc-sl', id: 'shared-layout', revision: 1, description: desc });
  store.apply({ action: 'set-requirements', operation: 'req-bl', id: 'baseline', revision: 1, requirements: ['runtime.node22'] });
  store.report({ spaceId: 'release', itemId: 'baseline', revision: 0, agent: 'Agent', stage: 'Review', review: { reviewer: 'orchestrator', check: 'Compare layout with the fixture', evidence: 'Layout smoke results' }, note: 'Ready' });

  // Stale revision on the second reparent rolls back create-and-place and the first reparent.
  assert.throws(() => updateTree(store, 'release', {
    operation: 'op-group-stale',
    spaceRevision: 1,
    operations: [
      { action: 'create-and-place', ref: 'rp', id: 'release-planning', kind: 'task', title: 'release planning' },
      { action: 'reparent', id: 'shared-layout', revision: 2, parentId: 'rp' },
      { action: 'reparent', id: 'baseline', revision: 1, parentId: 'rp' },
    ],
  }), /Stale revision/);
  assert.equal(store.get('release-planning'), undefined);
  assert.equal(store.get('shared-layout')?.revision, 2);
  assert.equal(store.get('shared-layout')?.parentId, undefined);

  // Cycle in a reparent batch is rejected before writing.
  assert.throws(() => updateTree(store, 'release', {
    operation: 'op-group-cycle',
    operations: [
      { action: 'reparent', id: 'shared-layout', revision: 2, parentId: 'baseline' },
      { action: 'reparent', id: 'baseline', revision: 2, parentId: 'shared-layout' },
    ],
  }), /Invalid planning graph/);
  assert.equal(store.get('shared-layout')?.parentId, undefined);
  assert.equal(store.get('baseline')?.parentId, undefined);

  // Atomic create-and-place + reparent of both existing cards.
  const spec = {
    operation: 'op-group-release',
    spaceRevision: 1,
    operations: [
      { action: 'create-and-place', ref: 'release-planning', kind: 'task', title: 'release planning' },
      { action: 'reparent', id: 'shared-layout', revision: 2, parentId: 'release-planning' },
      { action: 'reparent', id: 'baseline', revision: 2, parentId: 'release-planning' },
    ],
  };
  const result = updateTree(store, 'release', spec, 'https://host.ts.net:8444/');
  assert.equal(result.applied, 3);
  const parentId = (result.receipts[0].receipt as { id: string }).id;

  const tree = inspectTree(store, 'release', parentId);
  assert.equal(tree.root?.title, 'release planning');
  assert.deepEqual(tree.root?.children.map(c => c.id), ['shared-layout', 'baseline']);

  const afterReleaseShared = store.view('release')!.entries.find(e => e.item.id === 'shared-layout')!;
  const afterReleaseBaseline = store.view('release')!.entries.find(e => e.item.id === 'baseline')!;
  assert.equal(afterReleaseShared.item.parentId, parentId);
  assert.deepEqual(afterReleaseShared.item.description, desc);
  assert.deepEqual(afterReleaseShared.placement, beforeReleaseShared.placement);
  assert.equal(afterReleaseBaseline.item.parentId, parentId);
  assert.deepEqual(afterReleaseBaseline.item.requirements, ['runtime.node22']);
  assert.equal(afterReleaseBaseline.updates?.[0]?.stage, 'Review');
  assert.deepEqual(afterReleaseBaseline.placement, beforeReleaseBaseline.placement);

  // Canvas placement of shared-layout stays intact and parent is not added to canvas.
  const canvasView = store.view('canvas')!;
  assert.ok(!canvasView.entries.some(e => e.item.id === parentId));
  const afterCanvasShared = canvasView.entries.find(e => e.item.id === 'shared-layout')!;
  assert.deepEqual(afterCanvasShared.placement, beforeCanvasShared.placement);
  assert.equal(afterCanvasShared.item.parentId, undefined);
  assert.doesNotMatch(JSON.stringify(store.activity('canvas')), new RegExp(`${parentId}|reparent`));

  // Exact replay is idempotent.
  const countBeforeReplay = store.view('release')!.entries.length;
  const replayed = updateTree(store, 'release', spec, 'https://host.ts.net:8444/');
  assert.equal(store.view('release')!.entries.length, countBeforeReplay);
  assert.deepEqual(replayed.receipts, result.receipts);

  // Low-level apply enforces placement in the target workspace.
  assert.throws(
    () => workspace(store, 'canvas', 'apply', JSON.stringify({
      action: 'reparent', operation: 'op-apply-unplaced', id: 'shared-layout', revision: 3, parentId, rowId: 'r-x',
    })),
    /Select an item placed in this workspace/,
  );
  const movedAgain = workspace(store, 'release', 'apply', JSON.stringify({
    action: 'reparent', operation: 'op-apply-ok', id: 'baseline', revision: 3, parentId: 'shared-layout', parentRevision: 3, rowId: 'r-under-sl',
  })) as { parentId?: string };
  assert.equal(movedAgain.parentId, 'shared-layout');
});

test('trusted CLI reads only the explicitly selected task and requires guarded updates', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'selection-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'fixture.db');
  const store = PlanningStore.create(file);
  seedMultiSpace(store);
  store.canvases.sync('a'.repeat(32), 'alpha-space');
  store.close();
  const run = (...args: string[]) => runLocal([file, 'alpha-space', '--canvas', '1', ...args]);
  assert.deepEqual(run('selected'), { data: { revision: 0, itemId: null, task: null } });
  assert.throws(() => run('select', 'task-cli'), /--revision/);
  for (const id of ['idea-notes', 'beta-root', 'Upgrade trusted CLI', 'unknown']) {
    assert.throws(() => run('select', id, '--revision', '0'), /unavailable|Invalid canvas selection/);
  }
  const shown = run('show', 'task-cli');
  assert.ok('data' in shown);
  const selected = { data: { revision: 1, itemId: 'task-cli', task: shown.data } };
  assert.deepEqual(run('select', 'task-cli', '--revision', '0'), selected);
  assert.deepEqual(run('selected'), selected);
  assert.throws(() => run('deselect', '--revision=0'), /Stale revision/);
  assert.deepEqual(run('deselect', '--revision=1'), { data: { revision: 2, itemId: null, task: null } });
});

test('selected-changes survives seeing, scopes tasks and guards exact follow-up across restarts', async t => {
  const { postNotice, see } = await import('../follow/work.js');
  const dir = await mkdtemp(join(tmpdir(), 'selection-events-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const fixture = openFixture(dir);
  fixture.canvases.sync('a'.repeat(32), 'canvas');
  fixture.close();
  const file = join(dir, 'work-inbox.sqlite');
  const run = (...args: string[]) => {
    const result = runLocal([join(dir, 'planning.sqlite'), 'canvas', '--canvas', '1', ...args]);
    if (!('data' in result)) throw Error('Expected data');
    return JSON.parse(JSON.stringify(result.data));
  };
  for (const task of ['shared-layout','keyboard']) {
    postNotice(file, { task, id: task, kind: 'ready', message: task, space: 'canvas' });
  }
  see(file, 1, () => true);
  assert.deepEqual(run('selected-changes').tasks, []);
  run('select', 'shared-layout', 'keyboard', '--revision', '0');
  assert.deepEqual(run('selected').itemIds, ['shared-layout','keyboard']);
  const history = run('selected-changes');
  assert.deepEqual(history.tasks.map((t: { events: { seen: boolean }[] }) => t.events[0].seen), [true,false]);
  const receipt = { canvasIdentity: history.canvasIdentity, task: 'shared-layout', space: 'canvas', revision: history.revision, events: [{ source: 'work', cursor: 1 }] };
  assert.throws(() => run('handled', JSON.stringify({ ...receipt, task: 'keyboard' })), /Unknown task event/);
  assert.equal(run('handled', JSON.stringify(receipt)).handled, 1);
  assert.equal(run('selected-changes').tasks[0].events[0].handled, true);
  assert.equal(run('selected-changes').tasks[1].events[0].seen, false);
  run('select', 'keyboard', '--revision', '1');
  assert.equal(run('selected-changes').tasks.length, 1);
  assert.throws(() => run('handled', JSON.stringify(receipt)), /current selection/);
});

test('review queue includes folded requests once, guards replay and tracks continuous time in review', t => {
  const store = PlanningStore.memory();
  t.after(() => store.close());
  seedMultiSpace(store);
  const root = 'A9EF613B-176E-43BD-85C2-1F4AE61091E4';
  const spaceId = 'alpha-space';
  const review = { reviewer: 'orchestrator' as const, check: 'Check help text', evidence: 'CLI smoke #3' };
  const input = { spaceId, itemId: 'task-cli', agent: 'Test', revision: 0, note: 'Ready', stage: 'Review' as const, review };
  const queue = (id?: string) => workspace(store, spaceId, 'reviews', id) as
    { itemId: string; review: { since: number }; revision: number; legacy: boolean }[];
  for (const bad of [undefined, { ...review, since: 4 }, { ...review, check: ' ' },
    { ...review, reviewer: 'self' }, { ...review, evidence: 'one\ntwo' }, { ...review, check: 'x'.repeat(241) }])
    assert.throws(() => store.report({ ...input, review: bad as typeof review }), /requires reviewer/);
  assert.throws(() => store.report({ ...input, stage: 'Verified' }), /requires reviewer/);
  t.mock.method(Date, 'now', () => 100);
  assert.equal(store.report(input), 1);
  assert.equal(store.report(input), 1);
  assert.throws(() => store.report({ ...input, review: { ...review, reviewer: 'operator' } }), /Stale/);
  store.apply({ action: 'update-placement', itemId: root, spaceId, revision: 1, operation: 'fold',
    folded: true, position: null, bookmarked: false });
  assert.equal(store.view(spaceId)!.entries.find(e => e.item.id === input.itemId)?.updates, undefined);
  assert.deepEqual(queue('E3').map(row => row.itemId), [input.itemId]);
  assert.deepEqual(queue('idea-notes'), []);
  assert.deepEqual(workspace(store, 'beta-space', 'reviews'), []);
  t.mock.method(Date, 'now', () => 200);
  store.report({ ...input, itemId: root });
  for (let revision = 1; revision <= 6; revision++) store.report({ ...input, revision });
  assert.deepEqual(queue().map(r => [r.itemId, r.review.since, r.revision, r.legacy]),
    [[input.itemId, 100, 7, false], [root, 200, 1, false]]);
  store.report({ ...input, revision: 7, stage: 'Working', review: undefined });
  assert.deepEqual(queue(input.itemId), []);
  store.report({ ...input, revision: 8 });
  assert.equal(queue(input.itemId)[0]!.review.since, 200);
});

test('legacy reviews remain readable until assigned with the original start time', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ledger-review-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'store.sqlite');
  const store = PlanningStore.create(file);
  t.after(() => store.close());
  seedMultiSpace(store);
  const base = { spaceId: 'alpha-space', itemId: 'task-cli', agent: 'Test', note: 'Ready' };
  store.report({ ...base, revision: 0, stage: 'Working' });
  const db = new DatabaseSync(file);
  db.exec("UPDATE progress SET stage='Review', at=42");
  db.close();
  assert.equal((workspace(store, base.spaceId, 'reviews') as { legacy: boolean }[])[0]!.legacy, true);
  store.report({ ...base, revision: 1, stage: 'Review', review: {
    reviewer: 'independent', check: 'Read the diff', evidence: 'Revision 2' } });
  const updates = store.view(base.spaceId)!.entries.find(e => e.item.id === base.itemId)!.updates!;
  assert.equal(updates[0]?.review?.since, 42);
  assert.equal(updates[1]?.review, undefined);
});

test('parent role is explicit, guarded, shared by planning reads and reversible', t => {
  const store = PlanningStore.memory();
  t.after(() => store.close());
  seedMultiSpace(store);
  const id = 'A9EF613B-176E-43BD-85C2-1F4AE61091E4';
  const spec = { operation: 'role', operations: [{ action: 'set-container', id, revision: 1, containerOnly: true }] };
  const read = () => inspectTree(store, 'alpha-space').roots!.find(item => item.id === id)!;
  assert.equal(read().containerOnly, undefined);
  const result = updateTree(store, 'alpha-space', spec);
  assert.deepEqual(updateTree(store, 'alpha-space', spec), result);
  assert.equal(read().containerOnly, true);
  assert.throws(() => updateTree(store, 'alpha-space', { ...spec, operation: 'stale-role' }), /Stale/);
  const apply = (containerOnly: unknown) => workspace(store, 'alpha-space', 'apply',
    JSON.stringify({ action: 'set-container', id, revision: 2, operation: 'independent', containerOnly }));
  assert.throws(() => apply('false'), /boolean/);
  apply(false);
  assert.equal(read().containerOnly, false);
  assert.equal(store.get(id)?.revision, 3);
});
