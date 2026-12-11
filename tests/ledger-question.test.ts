import assert from 'node:assert/strict';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fakeClock, fakeRepository, fakeWorktreeTask, home, readLedgerFile, runInProcessWith, useFakeGit, worktreeOf, writeLedgerFile, type Ran } from './ledger-core-fixtures.js';

const T0 = '2026-11-20T10:00:00.000Z';
const later = (minutes: number): string => new Date(Date.parse(T0) + minutes * 60_000).toISOString();
const QUESTION_LINE = /^- question: .*$/m;

/** ~/repos/app with the active task fix-login, in a fake git; `file` is its active record. */
function setup(t: TestContext) {
  const h = home(t);
  const fake = useFakeGit(t);
  const app = fakeRepository(fake, h, path.join(h, 'repos/app'));
  const file = fakeWorktreeTask(fake, h, app, { slug: 'fix-login' });
  const worktree = worktreeOf(app, 'fix-login');
  const run = (cwd: string, now: string, ...args: string[]): Promise<Ran> => runInProcessWith(h, cwd, { clock: fakeClock(now), env: { CLAUDE_CODE_SESSION_ID: '' } }, ...args);
  const question = (now: string, ...args: string[]): Promise<Ran> => run(worktree, now, 'task', 'question', ...args);
  return { h, app, file, worktree, run, question, mark: () => QUESTION_LINE.exec(readLedgerFile(file))?.[0] };
}

function ok(ran: Ran): string {
  assert.equal(ran.status, 0, `stdout:\n${ran.stdout}\nstderr:\n${ran.stderr}`);
  return ran.stdout;
}

function withClaim(file: string, session: string): void {
  const text = readLedgerFile(file);
  writeLedgerFile(file, text.replace('- design refs: none\n', `- design refs: none\n- claim: session ${session} since 2026-11-20T09:00:00Z, active 2026-11-20T09:00:00Z\n`));
}

test('ledger task question open marks a question open under ## Location, since --at, else now', async (t) => {
  const { question, mark } = setup(t);
  assert.equal(ok(await question(T0, 'open', '--at', '2026-11-20T11:00:00+01:00', '--session', 's1')), `fix-login has a question open since ${T0}.\n`);
  assert.equal(mark(), `- question: open since ${T0}`);

  ok(await question(T0, 'close', '--session', 's1'));
  ok(await question(later(3), 'open', '--session', 's1'));
  assert.equal(mark(), `- question: open since ${later(3)}`);
});

test('ledger task question open on an open question keeps the first time', async (t) => {
  const { question, mark } = setup(t);
  ok(await question(T0, 'open', '--session', 's1'));
  assert.equal(ok(await question(later(5), 'open', '--at', later(5), '--session', 's1')), `fix-login has a question open since ${T0} already.\n`);
  assert.equal(mark(), `- question: open since ${T0}`);
});

test('ledger task question close removes the mark, and with no mark succeeds and changes nothing', async (t) => {
  const { file, question, mark } = setup(t);
  const before = readLedgerFile(file);
  assert.equal(ok(await question(T0, 'close', '--session', 's1')), 'fix-login has no question open.\n');
  assert.equal(readLedgerFile(file), before);

  ok(await question(T0, 'open', '--session', 's1'));
  assert.equal(ok(await question(later(1), 'close', '--session', 's1')), 'Closed the open question of fix-login.\n');
  assert.equal(mark(), undefined);
  assert.equal(readLedgerFile(file), before, 'only the question bullet was added and removed');
});

test('ledger task question --json gives the slug, whether it changed the record, and questionOpen while one is open', async (t) => {
  const { question } = setup(t);
  const json = async (...args: string[]): Promise<unknown> => JSON.parse(ok(await question(T0, ...args, '--session', 's1', '--json')));
  assert.deepEqual(await json('open'), { ok: true, slug: 'fix-login', changed: true, questionOpen: T0 });
  assert.deepEqual(await json('open', '--at', later(1)), { ok: true, slug: 'fix-login', changed: false, questionOpen: T0 });
  assert.deepEqual(await json('close'), { ok: true, slug: 'fix-login', changed: true });
  assert.deepEqual(await json('close'), { ok: true, slug: 'fix-login', changed: false });
});

test('ledger task question finds the task --task names from any folder of its repo', async (t) => {
  const { app, run, mark } = setup(t);
  ok(await run(app, T0, 'task', 'question', 'open', '--task', 'fix-login', '--session', 's1'));
  assert.equal(mark(), `- question: open since ${T0}`);
});

test('ledger task question changes nothing on a task another session claims, and says why on stderr', async (t) => {
  const { file, question, mark } = setup(t);
  withClaim(file, 's1');
  ok(await question(T0, 'open', '--session', 's1'));
  const ran = await question(later(1), 'close', '--session', 's2');
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(ran.stdout, '');
  assert.match(ran.stderr, /^ledger task question changed nothing: fix-login is claimed by session s1\./);
  ok(await question(later(1), 'open', '--session', 's2'));
  assert.equal(mark(), `- question: open since ${T0}`);
});

test('ledger task question prints nothing and exits 0 in a folder with no task, and says so with --json, as a hook runs it', async (t) => {
  const { app, run } = setup(t);
  assert.deepEqual(await run(app, T0, 'task', 'question', 'open', '--session', 's1'), { status: 0, stdout: '', stderr: '' });
  const ran = await run(app, T0, 'task', 'question', 'close', '--session', 's1', '--json');
  assert.equal(ran.status, 0, ran.stderr);
  assert.deepEqual(JSON.parse(ran.stdout), { ok: false, error: 'No task in this folder.', task: null });
});

test('ledger task question says on stderr why it changed nothing, and exits 0: a time that is no ISO time with a zone, and no session id', async (t) => {
  const { question, mark } = setup(t);
  const changedNothing = (ran: Ran, reason: string): void => {
    assert.equal(ran.status, 0, ran.stderr);
    assert.equal(ran.stdout, '');
    assert.ok(ran.stderr.startsWith(`ledger task question changed nothing: ${reason}`), ran.stderr);
  };
  changedNothing(await question(T0, 'open', '--at', 'yesterday', '--session', 's1'), '--at takes a time such as 2026-11-20T12:00:00Z, not "yesterday".');
  changedNothing(await question(T0, 'open'), 'No session id: pass --session <id>');
  assert.equal(mark(), undefined);
});

test('a claim by another session clears an open question; a claim again by the same session keeps it', async (t) => {
  const { app, file, run, question, mark } = setup(t);
  withClaim(file, 's1');
  ok(await question(T0, 'open', '--session', 's1'));

  ok(await run(app, later(1), 'task', 'claim', 'fix-login', '--session', 's1'));
  assert.equal(mark(), `- question: open since ${T0}`);

  ok(await run(app, later(2), 'task', 'claim', 'fix-login', '--session', 's2', '--take-over'));
  assert.equal(mark(), undefined);
});

test('ledger go by another session clears an open question', async (t) => {
  const { app, file, run, question, mark } = setup(t);
  withClaim(file, 's1');
  ok(await question(T0, 'open', '--session', 's1'));
  ok(await run(app, later(1), 'go', 'fix-login', '--session', 's2', '--take-over'));
  assert.equal(mark(), undefined);
});

test('a release by the claiming session clears an open question; a release by another session keeps it', async (t) => {
  const { app, file, run, question, mark } = setup(t);
  withClaim(file, 's1');
  ok(await question(T0, 'open', '--session', 's1'));

  ok(await run(app, later(1), 'task', 'release', 'fix-login', '--session', 's2'));
  assert.equal(mark(), `- question: open since ${T0}`);

  ok(await run(app, later(2), 'task', 'release', 'fix-login', '--session', 's1'));
  assert.equal(mark(), undefined);
});

test('ledger task park clears an open question', async (t) => {
  const { app, run, question, mark } = setup(t);
  ok(await question(T0, 'open', '--session', 's1'));
  ok(await run(app, later(1), 'task', 'park', 'fix-login', '--reason', 'later'));
  assert.equal(mark(), undefined);
});

test('ledger task done clears an open question', async (t) => {
  const { app, run, question, mark } = setup(t);
  ok(await question(T0, 'open', '--session', 's1'));
  ok(await run(app, later(1), 'task', 'done', 'fix-login'));
  assert.equal(mark(), undefined);
});

test('ledger list --json gives questionOpen to a task with an open question, and no such key otherwise', async (t) => {
  const { app, run, question } = setup(t);
  const listed = async (): Promise<Record<string, unknown>> => {
    const { tasks } = JSON.parse(ok(await run(app, T0, 'list', '--json', '--no-pr-check'))) as { tasks: Record<string, unknown>[] };
    return tasks.find(({ slug }) => slug === 'fix-login') ?? assert.fail('fix-login is not listed');
  };
  assert.equal('questionOpen' in (await listed()), false);
  ok(await question(T0, 'open', '--session', 's1'));
  assert.equal((await listed()).questionOpen, T0);
});
