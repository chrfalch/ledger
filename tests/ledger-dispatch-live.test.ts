import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { openStore } from '../tools/ledger/open-store.js';
import { ledgerPaths } from '../tools/ledger/paths.js';
import { fakeClock, home, ledgerText, ok, putActive, repoFixtures, runInProcessWith, worktreeOf, type Ran } from './ledger-core-fixtures.js';

const now = '2026-12-05T10:00:00.000Z';
const liveFile = (h: string): string => path.join(h, '.claude/ledger-live.json');
const environments = {
  'env-desk': { reachable: true, busy: 2, projects: [{ id: 'p-desk', repoKey: 'github.com/me/app' }] },
  'env-mini': { reachable: false, busy: null, projects: [] },
};
const run = (h: string, cwd: string, ...args: string[]): Promise<Ran> => runInProcessWith(h, cwd, { clock: fakeClock(now) }, ...args);
const writeLive = (h: string, reachable: boolean, writtenAt = now): void =>
  writeFileSync(liveFile(h), JSON.stringify({ writtenAt, here: 'env-desk', environments: { ...environments, 'env-mini': { ...environments['env-mini'], reachable } } }));

test('dispatch live writes the snapshot it is given, stamped with the time it was written', async (t) => {
  const h = home(t);
  const result = JSON.parse(ok(await run(h, h, 'dispatch', 'live', JSON.stringify({ here: 'env-desk', environments }), '--json')));
  assert.equal(result.ok, true);
  assert.deepEqual(JSON.parse(readFileSync(liveFile(h), 'utf8')), { writtenAt: now, here: 'env-desk', environments });
});

test('dispatch live refuses a snapshot of the wrong shape and writes nothing', async (t) => {
  const h = home(t);
  for (const text of ['{', JSON.stringify({ environments }), JSON.stringify({ here: 'env-desk', environments: { 'env-mini': { reachable: 'no' } } })]) {
    const ran = await run(h, h, 'dispatch', 'live', text, '--json');
    assert.notEqual(ran.status, 0, text);
    assert.equal(existsSync(liveFile(h)), false);
  }
});

test('dispatch live keeps the last good reading of each machine in ledger-t3-readings.json, and a later reading that cannot reach one keeps its earlier one', async (t) => {
  const h = home(t);
  const readingsFile = path.join(h, '.claude/ledger-t3-readings.json');
  const later = '2026-12-05T10:04:00.000Z';
  const reachable = { ...environments, 'env-mini': { reachable: true, busy: 1, projects: [] } };
  ok(await run(h, h, 'dispatch', 'live', JSON.stringify({ here: 'env-desk', environments: reachable }), '--json'));
  assert.deepEqual(JSON.parse(readFileSync(readingsFile, 'utf8')), {
    'env-desk': { readAt: now, environment: reachable['env-desk'] },
    'env-mini': { readAt: now, environment: reachable['env-mini'] },
  });

  const desk = { ...environments['env-desk'], busy: 4 };
  ok(await runInProcessWith(h, h, { clock: fakeClock(later) }, 'dispatch', 'live', JSON.stringify({ here: 'env-desk', environments: { ...environments, 'env-desk': desk } }), '--json'));
  assert.deepEqual(JSON.parse(readFileSync(readingsFile, 'utf8')), {
    'env-desk': { readAt: later, environment: desk },
    'env-mini': { readAt: now, environment: reachable['env-mini'] },
  });
});

const withProject = (fields: object) => ({ 'env-desk': { ...environments['env-desk'], projects: [{ id: 'p-desk', repoKey: 'github.com/me/app', ...fields }] } });

test('dispatch live keeps the title, icon and favicon path of a project', async (t) => {
  const h = home(t);
  const fields = { title: 'App', projectIcon: { kind: 'lucide', name: 'rocket', color: '#ff8800' }, faviconPath: 'public/favicon.ico' };
  for (const projectIcon of [fields.projectIcon, { kind: 'emoji', emoji: 'x' }, { kind: 'monogram', text: 'AP' }]) {
    ok(await run(h, h, 'dispatch', 'live', JSON.stringify({ here: 'env-desk', environments: withProject({ ...fields, projectIcon }) }), '--json'));
    assert.deepEqual(JSON.parse(readFileSync(liveFile(h), 'utf8')).environments, withProject({ ...fields, projectIcon }));
  }
});

test('dispatch live refuses a project whose title, icon or favicon path has the wrong type', async (t) => {
  const h = home(t);
  for (const fields of [
    { title: 3 }, { faviconPath: 5 }, { projectIcon: 'rocket' }, { projectIcon: { name: 'rocket' } },
    { projectIcon: { kind: 'svg' } }, { projectIcon: { kind: 'emoji', emoji: 4 } }, { projectIcon: { kind: 'lucide', name: ['rocket'] } },
    { projectIcon: { kind: 'monogram', text: 1 } }, { projectIcon: { kind: 'lucide', color: 0 } },
  ]) {
    const ran = await run(h, h, 'dispatch', 'live', JSON.stringify({ here: 'env-desk', environments: withProject(fields) }), '--json');
    assert.notEqual(ran.status, 0, JSON.stringify(fields));
    assert.equal(existsSync(liveFile(h)), false);
  }
});

test('dispatch live treats a null title, icon or favicon path of a project as absent', async (t) => {
  const h = home(t);
  ok(await run(h, h, 'dispatch', 'live', JSON.stringify({ here: 'env-desk', environments: withProject({ title: null, projectIcon: null, faviconPath: null }) }), '--json'));
  assert.deepEqual(JSON.parse(readFileSync(liveFile(h), 'utf8')).environments, withProject({}));
});

/** A task active on the machine mini, whose host record names the T3 environment env-mini, and its ledger file. */
function awayOnMini(t: TestContext): { h: string; app: string; file: string } {
  const h = home(t);
  const app = repoFixtures(t, h).addRepo(path.join(h, 'repos/app'));
  const mini = path.join(h, 'mini/app');
  const text = ledgerText({ slug: 'away', main: mini, worktree: worktreeOf(mini, 'away'), branch: 'me/away' }).replace('- design refs: none\n', '- design refs: none\n- host: mini\n');
  const file = putActive(h, app, 'away', text);
  const store = openStore(ledgerPaths(h), 'file');
  store.hosts.write({ host: 'mini', environment: 'env-mini', claims: ['away'], repos: {}, writtenAt: now });
  store.close?.();
  return { h, app, file };
}

const awayRow = (listed: { tasks: { slug: string }[] }) => listed.tasks.find(({ slug }) => slug === 'away');

test('a task active on a machine whose T3 environment does not answer shows host offline in list and show', async (t) => {
  const { h, app } = awayOnMini(t);
  writeLive(h, false);

  assert.match(ok(await run(h, app, 'list', '--no-pr-check')), /\baway\s+active on mini — host offline \(mini\)\s/);
  const row = awayRow(JSON.parse(ok(await run(h, app, 'list', '--no-pr-check', '--json'))));
  assert.equal(row && 'hostOffline' in row && row.hostOffline, true);

  assert.match(ok(await run(h, app, 'show', 'away', '--no-pr-check')), /^away is in a worktree on mini — host offline\. This is a read-only copy/m);
  assert.equal(JSON.parse(ok(await run(h, app, 'show', 'away', '--no-pr-check', '--json'))).hostOffline, true);
});

test('ledger go refuses a task on an offline machine, says so, and changes nothing', async (t) => {
  const { h, app, file } = awayOnMini(t);
  writeLive(h, false);
  // Any first read stores the seeded Markdown as a task record, so the record after a read is what go must leave alone.
  ok(await run(h, app, 'list', '--no-pr-check'));
  const before = readFileSync(file, 'utf8');

  const ran = await run(h, app, 'go', 'away', '--session', 'session-1');

  assert.notEqual(ran.status, 0);
  assert.match(ran.stdout + ran.stderr, /away is active on mini, and mini is offline/);
  assert.equal(readFileSync(file, 'utf8'), before);
});

for (const [kind, prepare] of [
  ['no live file', () => undefined],
  ['a stale live file', (h: string) => writeLive(h, false, new Date(Date.parse(now) - 300_001).toISOString())],
  ['a live file where mini answers', (h: string) => writeLive(h, true)],
] as const) {
  test(`with ${kind}, list, show and go treat a task on mini as before`, async (t) => {
    const { h, app } = awayOnMini(t);
    prepare(h);

    assert.match(ok(await run(h, app, 'list', '--no-pr-check')), /\baway\s+active on mini\s/);
    const row = awayRow(JSON.parse(ok(await run(h, app, 'list', '--no-pr-check', '--json'))));
    assert.equal(row !== undefined && 'hostOffline' in row, false);
    assert.match(ok(await run(h, app, 'show', 'away', '--no-pr-check')), /^away is in a worktree on mini\. This is a read-only copy/m);

    const ran = await run(h, app, 'go', 'away', '--session', 'session-1');
    assert.notEqual(ran.status, 0);
    assert.match(ran.stdout + ran.stderr, /Continue the task on mini\./);
    assert.doesNotMatch(ran.stdout + ran.stderr, /offline/);
  });
}
