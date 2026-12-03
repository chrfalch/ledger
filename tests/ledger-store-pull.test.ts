import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { git, home, runInProcess, type Ran } from './ledger-core-fixtures.js';
import { answerGh, ledgerOkHere, machine, plainClone, pushFrom, remote, remoteHead, runHere, setUpHere, type Machine } from './ledger-git-fixtures.js';

/** Machine b set up after a pushed the task `first`; then a pushed the task `later`, which b has not pulled. */
async function behind(t: TestContext): Promise<{ a: Machine; b: Machine; bare: string }> {
  const bare = remote(t);
  const a = machine(t, bare);
  await setUpHere(a);
  await ledgerOkHere(a, 'task', 'new', 'first', '--goal', 'First.');
  await ledgerOkHere(a, 'store', 'sync');
  const b = machine(t, bare);
  answerGh(b.h, { visibility: 'PRIVATE', isEmpty: false });
  await setUpHere(b);
  await ledgerOkHere(a, 'task', 'new', 'later', '--goal', 'Comes later.');
  await ledgerOkHere(a, 'store', 'sync');
  return { a, b, bare };
}

const head = (m: Machine): string => git(m.h, m.clone, 'rev-parse', 'HEAD');

function answer(ran: Ran): Record<string, unknown> {
  const value = JSON.parse(ran.stdout) as Record<string, unknown>;
  assert.equal(value.ok, ran.status === 0, `ok and the exit code disagree; stderr:\n${ran.stderr}`);
  return value;
}

const pull = (m: Machine, ...args: string[]): Promise<Ran> => runHere(m, ['store', 'pull', ...args]);

test('store pull brings in what the remote has, and a second pull finds nothing new', async (t) => {
  const { b, bare } = await behind(t);

  const first = await pull(b, '--json');
  assert.deepEqual(answer(first), { ok: true, changed: true });
  assert.equal(head(b), remoteHead(bare));
  assert.match((await ledgerOkHere(b, 'show', 'later', '--repo', 'app')), /Comes later\./);

  assert.deepEqual(answer(await pull(b, '--json')), { ok: true, changed: false });
  const again = await pull(b);
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /^Nothing to pull: /);
  const quiet = await pull(b, '--quiet');
  assert.deepEqual([quiet.status, quiet.stdout, quiet.stderr], [0, '', '']);
});

test('store pull says what it pulled', async (t) => {
  const { b } = await behind(t);
  const ran = await pull(b);
  assert.equal(ran.status, 0, ran.stderr);
  assert.match(ran.stdout, /^Pulled the ledger commits of https:\/\/github\.com\/me\/ledgers\.git\.\n$/);
});

/** The clone path of the backlog record of `first`. */
function firstRecord(m: Machine): string {
  const record = git(m.h, m.clone, 'ls-files', '--', 'backlog').split('\n').find((file) => file.endsWith('/first.json')) ?? '';
  assert.notEqual(record, '', 'first has no backlog record');
  return record;
}

test('store pull commits no local edit and pushes nothing: a ledger changed here and not committed stays so, and the remote keeps its commit', async (t) => {
  const { b, bare } = await behind(t);
  const record = firstRecord(b);
  const ours = path.join(b.clone, record);
  writeFileSync(ours, readFileSync(ours, 'utf8').replace('First.', 'First, changed here.'));
  const pushed = remoteHead(bare);

  assert.deepEqual(answer(await pull(b, '--json')), { ok: true, changed: true });
  assert.equal(remoteHead(bare), pushed);
  assert.equal(head(b), pushed);
  assert.equal(git(b.h, b.clone, 'status', '--porcelain'), `M ${record}`);
  assert.match(readFileSync(ours, 'utf8'), /First, changed here\./);
});

test('store pull rebases the commits made here onto the remote and pushes none of them', async (t) => {
  const { b, bare } = await behind(t);
  // A write in git storage commits to the clone; with no background sync in these runs, nothing pushes it.
  await ledgerOkHere(b, 'task', 'new', 'here', '--goal', 'Made here.');
  const pushed = remoteHead(bare);
  assert.equal(git(b.h, b.clone, 'rev-list', '--count', 'HEAD', '--not', 'refs/remotes/origin/main'), '1');

  assert.deepEqual(answer(await pull(b, '--json')), { ok: true, changed: true });
  assert.equal(remoteHead(bare), pushed);
  assert.equal(git(b.h, b.clone, 'rev-parse', 'HEAD~1'), pushed);
  assert.equal(git(b.h, b.clone, 'status', '--porcelain'), '');
  assert.match(await ledgerOkHere(b, 'show', 'here', '--repo', 'app'), /Made here\./);
});

test('a pull that cannot complete leaves the clone as it was, exits 6 for a person to act and says why', async (t) => {
  const { a, b } = await behind(t);
  const record = firstRecord(b);
  const other = plainClone(a);
  const theirs = path.join(other, record);
  writeFileSync(theirs, readFileSync(theirs, 'utf8').replace('First.', 'First, changed on the other machine.'));
  pushFrom(a, other, 'Change first');
  const ours = path.join(b.clone, record);
  writeFileSync(ours, readFileSync(ours, 'utf8').replace('First.', 'First, changed here.'));
  const [headBefore, textBefore] = [head(b), readFileSync(ours, 'utf8')];

  for (const args of [['--json'], []]) {
    const ran = await pull(b, ...args);
    assert.equal(ran.status, 6, ran.stdout);
    const said = args.length === 0 ? ran.stderr : String(answer(ran).error);
    assert.match(said, /first\.json/, said);
    if (args.length > 0) assert.deepEqual(Object.keys(answer(ran)).sort(), ['error', 'needsOperator', 'ok']);
    assert.equal(head(b), headBefore);
    assert.equal(readFileSync(ours, 'utf8'), textBefore);
    assert.equal(existsSync(path.join(b.clone, '.git/rebase-merge')), false);
    assert.equal(existsSync(path.join(b.clone, '.git/MERGE_HEAD')), false);
  }
});

for (const storage of ['file', 'sqlite'] as const) {
  test(`with ${storage} storage, store pull does nothing and says that the store does not sync`, async (t) => {
    const h = home(t);
    writeFileSync(path.join(h, '.claude/ledger-settings.json'), JSON.stringify({ storage }));

    const ran = await runInProcess(h, h, 'store', 'pull');
    assert.equal(ran.status, 0, ran.stderr);
    assert.match(ran.stdout, new RegExp(`${storage} storage, which does not sync`));
    assert.deepEqual(answer(await runInProcess(h, h, 'store', 'pull', '--json')), { ok: true, changed: false });
    assert.equal(existsSync(path.join(h, '.claude/ledger-data')), false);
  });
}
