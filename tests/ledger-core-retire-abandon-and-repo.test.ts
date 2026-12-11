import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { snapshot } from './helpers.js';
import { asCli, backlogTask, fakeCheckoutAt, fakeRepository, fakeWorktreeTask, git, home, useFakeGit, LEDGER_BIN, runInProcess, ledgerText, lineWith, ok, putActive, repository, THIS_HOST, worktreeTask, writeLedgerFile } from './ledger-core-fixtures.js';
import { Failure } from '../tools/ledger/failure.js';
import { fileStore } from '../tools/ledger/file-store.js';
import { ledgerPaths } from '../tools/ledger/paths.js';
import { executeRetire, planRetire, readRetire } from '../tools/ledger/retire.js';
import { shellWord, type Context } from '../tools/ledger/write.js';
import { commitOf } from '../tools/ledger/git.js';
import { setup, lockWorktree, read, worktreeOf, archiveFolder, archiveList, today, noPr, failed, needsOperator, retiredOnceLocked, escapeRegExp } from './ledger-core-retire-shared.js';

test('ledger task --help lists abandon, and its own help names the slug, --reason, --dry-run and --force', async (t) => {
  const { h } = setup(t);
  assert.match(ok(await runInProcess(h, h, 'task', '--help')), /^\s+abandon\b/m);
  const stdout = ok(await runInProcess(h, h, 'task', 'abandon', '--help'));
  assert.match(stdout, /^Usage: ledger task abandon \[options\] \[slug\]/m);
  for (const pattern of [/--reason/, /--dry-run/, /--force/]) assert.match(stdout, pattern);
});

test('ledger task abandon refuses a missing, empty or multi-line --reason, and changes nothing', async (t) => {
  const { h, app, addTask } = setup(t);
  addTask({ slug: 'fix-login' });
  const before = snapshot(h);
  for (const reason of [undefined, '', '   ', 'no longer needed\nby anyone']) {
    const ran = await runInProcess(h, app, 'task', 'abandon', 'fix-login', ...(reason === undefined ? [] : ['--reason', reason]));
    assert.notEqual(ran.status, 0, `reason ${JSON.stringify(reason)}; stdout:\n${ran.stdout}`);
    assert.match(ran.stderr, /reason/, `reason ${JSON.stringify(reason)}`);
    assert.deepEqual(snapshot(h), before, `reason ${JSON.stringify(reason)}`);
  }
});

test('ledger task abandon retires a task whose branch is not merged, without --force, and keeps the branch', async (t) => {
  const { h, app, addTask, commit } = setup(t);
  addTask({ slug: 'fix-login' });
  const head = commit(worktreeOf(app, 'fix-login'));
  noPr(h);
  const stdout = ok(await runInProcess(h, app, 'task', 'abandon', 'fix-login', '--reason', 'no longer needed'));
  assert.equal(existsSync(worktreeOf(app, 'fix-login')), false);
  assert.deepEqual(archiveList(h, app), [`${today()}-fix-login.json`]);
  assert.match(stdout, /kept +branch me\/fix-login/);
  assert.doesNotMatch(stdout, /deleted +branch/);
  assert.equal(commitOf(app, 'me/fix-login'), head);
});

test('ledger task abandon with no slug abandons the task of the worktree it runs in', async (t) => {
  const { h, app, addTask, commit } = setup(t);
  addTask({ slug: 'fix-login' });
  commit(worktreeOf(app, 'fix-login'));
  noPr(h);
  ok(await runInProcess(h, worktreeOf(app, 'fix-login'), 'task', 'abandon', '--reason', 'no longer needed'));
  assert.equal(existsSync(worktreeOf(app, 'fix-login')), false);
  assert.deepEqual(archiveList(h, app), [`${today()}-fix-login.json`]);
});

test('ledger task abandon writes "<date> abandoned: <reason>" to the notes of the archived ledger', async (t) => {
  const { h, app, addTask, commit } = setup(t);
  addTask({ slug: 'fix-login' });
  commit(worktreeOf(app, 'fix-login'));
  noPr(h);
  ok(await runInProcess(h, app, 'task', 'abandon', 'fix-login', '--reason', '  the API it fixed was removed  '));
  const archived = read(path.join(archiveFolder(h, app), `${today()}-fix-login.json`));
  assert.match(archived, new RegExp(`^## Notes\\n(?:.*\\n)*${today()} abandoned: the API it fixed was removed$`, 'm'));
});

test('ledger task abandon of a backlog task archives it with the reason', async (t) => {
  const { h, app } = setup(t);
  const file = backlogTask(h, app, { slug: 'later' });
  ok(await runInProcess(h, app, 'task', 'abandon', 'later', '--reason', 'done another way'));
  assert.equal(existsSync(file), false);
  assert.match(read(path.join(archiveFolder(h, app), `${today()}-later.json`)), new RegExp(`^${today()} abandoned: done another way$`, 'm'));
});

test('ledger task abandon refuses uncommitted changes without --force, and --force abandons anyway', async (t) => {
  const { h, app, addTask, status } = setup(t);
  const file = addTask({ slug: 'fix-login' });
  writeFileSync(path.join(worktreeOf(app, 'fix-login'), 'scratch.txt'), 'not committed\n');
  status(worktreeOf(app, 'fix-login'), '?? scratch.txt');
  needsOperator(await runInProcess(h, app, 'task', 'abandon', 'fix-login', '--reason', 'no longer needed'), /1 uncommitted change[^]*--force/);
  assert.ok(existsSync(file));
  assert.deepEqual(archiveList(h, app), []);
  ok(await runInProcess(h, app, 'task', 'abandon', 'fix-login', '--reason', 'no longer needed', '--force'));
  assert.equal(existsSync(worktreeOf(app, 'fix-login')), false);
  assert.deepEqual(archiveList(h, app), [`${today()}-fix-login.json`]);
});

test('ledger task abandon refuses a parent with active children without --force, and --force abandons it', async (t) => {
  const { h, app, addTask } = setup(t);
  const epic = addTask({ slug: 'epic', children: ['- part'] });
  backlogTask(h, app, { slug: 'part', parent: 'epic' });
  needsOperator(await runInProcess(h, app, 'task', 'abandon', 'epic', '--reason', 'no longer needed'), /epic has active children: part\./);
  assert.ok(existsSync(epic));
  assert.deepEqual(archiveList(h, app), []);
  ok(await runInProcess(h, app, 'task', 'abandon', 'epic', '--reason', 'no longer needed', '--force'));
  assert.equal(existsSync(worktreeOf(app, 'epic')), false);
});

test('ledger task abandon --dry-run prints the plan and changes nothing; an unmerged branch is no blocker and is kept', async (t) => {
  const { h, app, addTask, commit } = setup(t);
  addTask({ slug: 'fix-login' });
  commit(worktreeOf(app, 'fix-login'));
  noPr(h);
  const before = snapshot(h);
  const stdout = ok(await runInProcess(h, app, 'task', 'abandon', 'fix-login', '--reason', 'no longer needed', '--dry-run'));
  assert.deepEqual(snapshot(h), before);
  assert.match(stdout, /dry run/i);
  assert.match(lineWith(stdout, `${today()}-fix-login.json`), /archive/);
  assert.match(stdout, /keep the branch me\/fix-login/);
  assert.doesNotMatch(stdout, /delete the branch/);

  const plan = JSON.parse(ok(await runInProcess(h, app, 'task', 'abandon', 'fix-login', '--reason', 'no longer needed', '--dry-run', '--json')));
  assert.deepEqual(snapshot(h), before);
  assert.equal(plan.blocked, false);
  assert.deepEqual(plan.blockers, []);
  assert.ok(plan.steps.some((step: string) => step.startsWith('keep the branch me/fix-login')), plan.steps.join('\n'));
  assert.ok(!plan.steps.some((step: string) => step.startsWith('delete the branch')), plan.steps.join('\n'));
});

test('ledger task abandon --dry-run names uncommitted changes as a blocker and changes nothing', async (t) => {
  const { h, app, addTask, commit, status } = setup(t);
  addTask({ slug: 'fix-login' });
  commit(worktreeOf(app, 'fix-login'));
  writeFileSync(path.join(worktreeOf(app, 'fix-login'), 'scratch.txt'), 'x');
  status(worktreeOf(app, 'fix-login'), '?? scratch.txt');
  noPr(h);
  const before = snapshot(h);
  const plan = JSON.parse(ok(await runInProcess(h, app, 'task', 'abandon', 'fix-login', '--reason', 'no longer needed', '--dry-run', '--json')));
  assert.deepEqual(snapshot(h), before);
  assert.deepEqual(plan.blockers.map(({ kind }: { kind: string }) => kind), ['dirty']);
});

const abandonCommand = `${escapeRegExp(shellWord(LEDGER_BIN))} task abandon`;

test('ledger task abandon names abandon in its refusals: "Not abandoned:", and to abandon it anyway', async (t) => {
  const { h, app, addTask, status } = setup(t);
  addTask({ slug: 'fix-login' });
  writeFileSync(path.join(worktreeOf(app, 'fix-login'), 'scratch.txt'), 'not committed\n');
  status(worktreeOf(app, 'fix-login'), '?? scratch.txt');
  needsOperator(
    await runInProcess(h, app, 'task', 'abandon', 'fix-login', '--reason', 'no longer needed'),
    /^Not abandoned: it has 1 uncommitted change\. Add --force to abandon it anyway\. Uncommitted changes are lost with the worktree\.$/m,
  );
});

test('ledger task abandon names the abandon to run again, with its slug and the same reason quoted as one shell word', async (t) => {
  const { h, app, addTask } = setup(t);
  addTask({ slug: 'fix-login' });
  const worktree = worktreeOf(app, 'fix-login');
  mkdirSync(path.join(worktree, '.claude/logs'));
  symlinkSync('logs', path.join(worktree, '.claude/evidence'));
  const ran = await runInProcess(h, app, 'task', 'abandon', 'fix-login', '--reason', 'no longer needed');
  needsOperator(ran, new RegExp(`^Not abandoned: .*then run ${abandonCommand} fix-login --reason 'no longer needed' again\\.$`, 'm'));
  assert.doesNotMatch(ran.stderr, /task retire/);
});

test('ledger task abandon names abandon in its slug hints', async (t) => {
  const { h, app } = setup(t);
  failed(await runInProcess(h, app, 'task', 'abandon', '--reason', 'no longer needed'), new RegExp(`^No task ledger in or above .*Give a slug: ${abandonCommand} <slug> --reason 'no longer needed'\\.$`, 'm'));
  failed(await runInProcess(h, app, 'task', 'abandon', 'nothing', '--reason', 'gone'), /^No task ledger is named "nothing" .*Nothing was abandoned\./m);
});

/** Abandons the active task `slug`, written as `markdown` with a worktree that is not on this machine: refused, then done with --force. */
async function abandonNotHere(h: string, app: string, slug: string, markdown: string, refusal: RegExp): Promise<void> {
  const file = putActive(h, app, slug, markdown);
  needsOperator(await runInProcess(h, app, 'task', 'abandon', slug, '--reason', 'no longer needed'), refusal);
  assert.doesNotMatch(read(file), /abandoned:/);
  assert.deepEqual(archiveList(h, app), []);
  ok(await runInProcess(h, app, 'task', 'abandon', slug, '--reason', 'no longer needed', '--force'));
  assert.equal(existsSync(file), false);
  assert.deepEqual(archiveList(h, app), [`${today()}-${slug}.json`]);
  assert.match(read(path.join(archiveFolder(h, app), `${today()}-${slug}.json`)), new RegExp(`^${today()} abandoned: no longer needed$`, 'm'));
}

test('ledger task abandon --force of a task whose worktree is on another machine archives it with the note', async (t) => {
  const { h, app } = setup(t);
  const worktree = path.join(h, 'other-machine/app/.claude/worktrees/far');
  await abandonNotHere(h, app, 'far', ledgerText({ slug: 'far', main: app, worktree }), /^Not abandoned: .*may be live on another machine\. Add --force/m);
});

test('ledger task abandon --force of a lost task archives it with the note', async (t) => {
  const { h, app } = setup(t);
  const worktree = worktreeOf(app, 'gone');
  const markdown = ledgerText({ slug: 'gone', main: app, worktree }).replace(`- worktree: ${worktree}\n`, `- worktree: ${worktree}\n- lost: 2026-11-01 — folder ${worktree} not found\n`);
  await abandonNotHere(h, app, 'gone', markdown, /^Not abandoned: it is marked lost since 2026-11-01.*Add --force/m);
});

test('ledger task abandon of a detached HEAD with unmerged commits needs --force, as no branch keeps them and they would be lost', async (t) => {
  const { h, app, addTask, commit, detach } = setup(t);
  addTask({ slug: 'fix-login' });
  const worktree = worktreeOf(app, 'fix-login');
  detach(worktree);
  commit(worktree);
  noPr(h);
  const plan = JSON.parse(ok(await runInProcess(h, app, 'task', 'abandon', 'fix-login', '--reason', 'no longer needed', '--dry-run', '--json')));
  assert.deepEqual(plan.blockers.map(({ kind, forceable }: { kind: string; forceable: boolean }) => ({ kind, forceable })), [{ kind: 'unmerged', forceable: true }]);
  assert.match(plan.blockers[0].reason, /would be lost/);
  needsOperator(await runInProcess(h, app, 'task', 'abandon', 'fix-login', '--reason', 'no longer needed'), /^Not abandoned: .*would be lost\. Add --force to abandon it anyway\./m);
  assert.ok(existsSync(worktree));
  ok(await runInProcess(h, app, 'task', 'abandon', 'fix-login', '--reason', 'no longer needed', '--force'));
  assert.equal(existsSync(worktree), false);
});

test('ledger task abandon --dry-run says abandoning needs --force, and names what cannot be abandoned even with it', async (t) => {
  const { h, app, addTask, status } = setup(t);
  addTask({ slug: 'fix-login' });
  const worktree = worktreeOf(app, 'fix-login');
  writeFileSync(path.join(worktree, 'scratch.txt'), 'not committed\n');
  status(worktree, '?? scratch.txt');
  mkdirSync(path.join(worktree, '.claude/logs'));
  symlinkSync('logs', path.join(worktree, '.claude/evidence'));
  const stdout = ok(await runInProcess(h, app, 'task', 'abandon', 'fix-login', '--reason', 'no longer needed', '--dry-run'));
  assert.match(stdout, /^Abandoning it needs --force: it has 1 uncommitted change\.$/m);
  assert.match(stdout, /^It cannot be abandoned, not even with --force: /m);
  assert.doesNotMatch(stdout, /retir/i);
});

test('ledger task abandon says abandon guesses main when neither origin/HEAD nor gh names the default branch', async (t) => {
  const { h, app, fake, addTask } = setup(t);
  addTask({ slug: 'fix-login' });
  delete fake.state.repos[app].originHead;
  const ran = await runInProcess(h, app, 'task', 'abandon', 'fix-login', '--reason', 'no longer needed', '--dry-run');
  assert.equal(ran.status, 0, ran.stderr);
  assert.match(ran.stderr, /^warning: .*default branch.*Abandon guesses main\.$/m);
});

test('ledger task abandon outside a repository says to run the abandon, with its slug and reason, in the repo of the task', async (t) => {
  const { h } = setup(t);
  const hint = (slug: string): RegExp => new RegExp(`is not inside a git repository\\. Run ${abandonCommand} ${escapeRegExp(slug)} --reason 'no longer needed' in the repo of the task\\.$`, 'm');
  failed(await runInProcess(h, h, 'task', 'abandon', 'fix-login', '--reason', 'no longer needed'), hint('fix-login'));
  failed(await runInProcess(h, h, 'task', 'abandon', '--reason', 'no longer needed'), hint('<slug>'));
});

test('ledger task abandon of a child marks it retired in its parent and copies its report there', async (t) => {
  const { h, app, addTask } = setup(t);
  const epic = addTask({ slug: 'epic', children: ['- part (started 2026-11-01)'] });
  addTask({ slug: 'part', parent: 'epic', report: ['Dropped: done another way.'] });
  ok(await runInProcess(h, app, 'task', 'abandon', 'part', '--reason', 'done another way'));
  const text = read(epic);
  assert.match(text, new RegExp(`^- part \\(retired ${today()}\\)$`, 'm'));
  assert.match(text, /## Child reports\n### part\nDropped: done another way\.\n/);
});

/** The lines of the first section headed `heading`, the ledger's own one, without blank lines; none when it has no such section. */
function sectionLines(markdown: string, heading: string): string[] {
  const lines = markdown.split('\n');
  const start = lines.indexOf(heading);
  if (start === -1) return [];
  const end = lines.findIndex((line, index) => index > start && line.startsWith('## '));
  return lines.slice(start + 1, end === -1 ? undefined : end).filter((line) => line !== '');
}

test("ledger task abandon adds its note to the live ledger's own ## Notes before it archives, and the archive copy holds that noted ledger", async (t) => {
  const { h, app, addTask } = setup(t);
  const file = addTask({ slug: 'fix-login' });
  lockWorktree(app, worktreeOf(app, 'fix-login'));
  failed(await runInProcess(h, app, 'task', 'abandon', 'fix-login', '--reason', 'no longer needed'), /^Could not remove the worktree /m);
  assert.deepEqual(sectionLines(read(file), '## Notes'), [`${today()} abandoned: no longer needed`]);
  assert.equal(read(path.join(archiveFolder(h, app), `${today()}-fix-login.json`)), read(file));
});

test('ledger task abandon run again after a failure, another day with another reason, adds no second note and finds the archive copy it wrote', async (t) => {
  const { h, app, addTask } = setup(t);
  const file = addTask({ slug: 'fix-login' });
  const worktree = worktreeOf(app, 'fix-login');
  lockWorktree(app, worktree);
  failed(await runInProcess(h, app, 'task', 'abandon', 'fix-login', '--reason', 'no longer needed'), /^Could not remove the worktree /m);
  lockWorktree(app, worktree, false);
  const copy = path.join(archiveFolder(h, app), `${today()}-fix-login.json`);
  const noted = read(file).replace(`${today()} abandoned:`, '2000-01-01 abandoned:');
  for (const ledgerFile of [file, copy]) writeLedgerFile(ledgerFile, noted);

  const stdout = ok(await runInProcess(h, app, 'task', 'abandon', 'fix-login', '--reason', 'done another way'));
  assert.match(stdout, /^already archived /m);
  assert.doesNotMatch(stdout, /added the note/);
  assert.equal(existsSync(worktree), false);
  assert.equal(existsSync(file), false);
  assert.deepEqual(archiveList(h, app), [`${today()}-fix-login.json`]);
  assert.equal(read(copy), noted);
  assert.deepEqual(sectionLines(noted, '## Notes'), ['2000-01-01 abandoned: no longer needed']);
});

test('ledger task abandon --dry-run lists adding the note as its first step and changes nothing; a refused abandon adds no note', async (t) => {
  const { h, app, addTask, status } = setup(t);
  addTask({ slug: 'fix-login' });
  const step = `add the note "${today()} abandoned: no longer needed" to the ledger's ## Notes`;
  const before = snapshot(h);
  assert.match(ok(await runInProcess(h, app, 'task', 'abandon', 'fix-login', '--reason', 'no longer needed', '--dry-run')), new RegExp(`^1\\. ${escapeRegExp(step)}$`, 'm'));
  assert.equal(JSON.parse(ok(await runInProcess(h, app, 'task', 'abandon', 'fix-login', '--reason', 'no longer needed', '--dry-run', '--json'))).steps[0], step);
  assert.deepEqual(snapshot(h), before);

  writeFileSync(path.join(worktreeOf(app, 'fix-login'), 'scratch.txt'), 'not committed\n');
  status(worktreeOf(app, 'fix-login'), '?? scratch.txt');
  const dirty = snapshot(h);
  needsOperator(await runInProcess(h, app, 'task', 'abandon', 'fix-login', '--reason', 'no longer needed'), /^Not abandoned: it has 1 uncommitted change\./m);
  assert.deepEqual(snapshot(h), dirty);
});

test('ledger task abandon adds no note and archives nothing when the ledger changes after it was read', (t) => {
  const { h, app } = setup(t);
  const file = backlogTask(h, app, { slug: 'later' });
  asCli(t, h);
  const paths = ledgerPaths(h);
  const context: Context = { paths, cwd: app, store: fileStore(paths) };
  const plan = planRetire(readRetire(context, 'later', { verb: 'abandon', reason: 'done another way' }), { force: false });
  writeFileSync(file, `${read(file)}- a late note\n`);
  assert.throws(
    () => executeRetire(context, plan, { line: () => {}, warn: () => {} }),
    (error) =>
      error instanceof Failure &&
      new RegExp(`^Could not add the note to .*/later\\.md: the ledger changed after it was read\\. Nothing was changed\\. Run ${abandonCommand} later --reason 'done another way' again\\.$`).test(error.message),
  );
  assert.doesNotMatch(read(file), /abandoned:/);
  assert.deepEqual(archiveList(h, app), []);
});

/** When a change reaches the ledger of an abandon: once the store has listed it, as the task and its children are read, or once the plan is made. */
type Moment = 'after reading' | 'after planning';

/** The run of an abandon of the active task `slug`, planned in this process without --force; `meanwhile` changes the store once, at `moment`. */
function abandonWithChange(h: string, app: string, slug: string, moment: Moment, meanwhile: () => void): () => void {
  const paths = ledgerPaths(h);
  const real = fileStore(paths);
  let pending = moment === 'after reading';
  const list = (repo: string) => {
    const listed = real.active.list(repo);
    if (pending && listed.some(({ name }) => name === slug)) {
      pending = false;
      meanwhile();
    }
    return listed;
  };
  const context: Context = { paths, cwd: app, store: { ...real, active: { ...real.active, list } } };
  const plan = planRetire(readRetire(context, slug, { verb: 'abandon', reason: 'no longer needed' }), { force: false });
  assert.equal(plan.blocked, false);
  if (moment === 'after planning') meanwhile();
  return () => executeRetire(context, plan, { line: () => {}, warn: () => {} });
}

function stopsBeforeNote(run: () => void, file: string, slug: string, message?: string): void {
  assert.throws(
    run,
    (error) => {
      assert.ok(error instanceof Failure);
      assert.equal(error.message, `Could not add the note to ${file}: the ledger changed after it was read. Nothing was changed. Run ${shellWord(LEDGER_BIN)} task abandon ${slug} --reason 'no longer needed' again.`);
      return true;
    },
    message,
  );
}

/** The active task `slug` has no note, no archive copy and its worktree still. */
function notAbandoned(h: string, app: string, slug: string, file: string): void {
  assert.doesNotMatch(read(file), /abandoned:/);
  assert.deepEqual(archiveList(h, app), []);
  assert.ok(existsSync(worktreeOf(app, slug)));
}

test('ledger task abandon adds no note, archives nothing and removes nothing when an active ledger changes after it was read', (t) => {
  const { h, app, addTask } = setup(t);
  const file = addTask({ slug: 'fix-login' });
  asCli(t, h);
  for (const moment of ['after planning', 'after reading'] as const) {
    const decision = `- a late decision, ${moment}`;
    stopsBeforeNote(abandonWithChange(h, app, 'fix-login', moment, () => writeLedgerFile(file, `${read(file)}${decision}\n`)), file, 'fix-login', `no failure ${moment}`);
    notAbandoned(h, app, 'fix-login', file);
    assert.ok(read(file).includes(decision), moment);
  }
});

test('ledger task abandon adds no note, archives nothing and removes nothing when another session claims the task after the plan is made', (t) => {
  const { h, app, addTask } = setup(t);
  const file = addTask({ slug: 'fix-login' });
  asCli(t, h);
  const claim = async () => ok(await runInProcess(h, worktreeOf(app, 'fix-login'), 'task', 'claim', '--session', 'other-session'));
  stopsBeforeNote(abandonWithChange(h, app, 'fix-login', 'after planning', claim), file, 'fix-login');
  notAbandoned(h, app, 'fix-login', file);
  assert.match(read(file), /^- claim: session other-session since /m);
});

test('ledger task abandon of a parent that gains a child link after its children were read adds no note, archives nothing and removes nothing without --force; run again, it names the child', async (t) => {
  const { h, app, addTask } = setup(t);
  const epic = addTask({ slug: 'epic' });
  backlogTask(h, app, { slug: 'part', parent: 'epic' });
  asCli(t, h);
  const link = () => writeLedgerFile(epic, read(epic).replace('## Report\n', '## Children\n- part\n\n## Report\n'));
  stopsBeforeNote(abandonWithChange(h, app, 'epic', 'after reading', link), epic, 'epic');
  notAbandoned(h, app, 'epic', epic);
  assert.match(read(epic), /^- part$/m);
  needsOperator(await runInProcess(h, app, 'task', 'abandon', 'epic', '--reason', 'no longer needed'), /^Not abandoned: epic has active children: part\./m);
});

test('ledger task abandon of a parent that gains a child link and another abandon note after it was read adds no note of its own, archives nothing and removes nothing; run again, it names the child', async (t) => {
  const { h, app, addTask } = setup(t);
  const epic = addTask({ slug: 'epic' });
  backlogTask(h, app, { slug: 'part', parent: 'epic' });
  asCli(t, h);
  const other = '2000-01-01 abandoned: done another way';
  const linkAndNote = () => writeLedgerFile(epic, `${read(epic).replace('## Report\n', '## Children\n- part\n\n## Report\n')}\n## Notes\n${other}\n`);
  stopsBeforeNote(abandonWithChange(h, app, 'epic', 'after reading', linkAndNote), epic, 'epic');
  assert.deepEqual(sectionLines(read(epic), '## Notes'), [other]);
  assert.match(read(epic), /^- part$/m);
  assert.deepEqual(archiveList(h, app), []);
  assert.ok(existsSync(worktreeOf(app, 'epic')));
  needsOperator(await runInProcess(h, app, 'task', 'abandon', 'epic', '--reason', 'no longer needed'), /^Not abandoned: epic has active children: part\./m);
});

test('ledger task abandon archives the ledger it read and noted, though its goal changed and changed back after the read: a rerun finds that one copy', async (t) => {
  const { h, app, addTask } = setup(t);
  const file = addTask({ slug: 'fix-login' });
  const worktree = worktreeOf(app, 'fix-login');
  lockWorktree(app, worktree);
  asCli(t, h);
  const original = read(file);
  const run = abandonWithChange(h, app, 'fix-login', 'after reading', () => writeLedgerFile(file, original.replace('Goal of fix-login.', 'Another goal.')));
  writeLedgerFile(file, original);
  assert.throws(run, /Could not remove the worktree /);
  assert.deepEqual(sectionLines(read(file), '## Notes'), [`${today()} abandoned: no longer needed`]);
  assert.equal(read(path.join(archiveFolder(h, app), `${today()}-fix-login.json`)), read(file));

  lockWorktree(app, worktree, false);
  assert.match(ok(await runInProcess(h, app, 'task', 'abandon', 'fix-login', '--reason', 'no longer needed')), /^already archived /m);
  assert.deepEqual(archiveList(h, app), [`${today()}-fix-login.json`]);
  assert.equal(existsSync(worktree), false);
});

test('ledger task abandon adds its note before it archives: an archive write that fails finds the note in the live ledger and leaves no copy', (t) => {
  const { h, app, addTask } = setup(t);
  const file = addTask({ slug: 'fix-login' });
  asCli(t, h);
  const paths = ledgerPaths(h);
  const real = fileStore(paths);
  let atArchive: string | undefined;
  const write = (): void => {
    atArchive = read(file);
    throw new Error('the disk is full');
  };
  const context: Context = { paths, cwd: app, store: { ...real, archive: { ...real.archive, write } } };
  const plan = planRetire(readRetire(context, 'fix-login', { verb: 'abandon', reason: 'no longer needed' }), { force: false });
  assert.throws(() => executeRetire(context, plan, { line: () => {}, warn: () => {} }), /Could not archive fix-login: the disk is full\./);
  assert.deepEqual(sectionLines(atArchive ?? '', '## Notes'), [`${today()} abandoned: no longer needed`]);
  assert.deepEqual(sectionLines(read(file), '## Notes'), [`${today()} abandoned: no longer needed`]);
  assert.deepEqual(archiveList(h, app), []);
  assert.ok(existsSync(worktreeOf(app, 'fix-login')));
});

/**
 * A worktree task with evidence, whose record names this machine, and a retire that archived it and removed its
 * worktree, then stopped, as the store could not delete the active ledger.
 */
function retiredWorktreeRemoved(t: TestContext) {
  const { h, app, addTask } = setup(t);
  const file = addTask({ slug: 'fix-login' });
  writeLedgerFile(file, read(file).replace('- design refs: none\n', `- design refs: none\n- host: ${THIS_HOST}\n`));
  const worktree = worktreeOf(app, 'fix-login');
  mkdirSync(path.join(worktree, '.claude/evidence'));
  writeFileSync(path.join(worktree, '.claude/evidence/red.txt'), 'failing\n');
  asCli(t, h);
  const paths = ledgerPaths(h);
  const real = fileStore(paths);
  const remove = (): boolean => {
    throw new Error('the disk is full');
  };
  const context: Context = { paths, cwd: app, store: { ...real, active: { ...real.active, remove } } };
  const plan = planRetire(readRetire(context, 'fix-login'), { force: false });
  assert.throws(() => executeRetire(context, plan, { line: () => {}, warn: () => {} }), /The worktree is removed and the ledger archived, but the active ledger .* is left: the disk is full\./);
  assert.equal(existsSync(worktree), false);
  return { h, app, file };
}

test('ledger task abandon finishes a retire that archived the task and removed its worktree, as a retire run again does, and says the reason is not saved', async (t) => {
  const { h, app, file } = retiredWorktreeRemoved(t);
  const copy = path.join(archiveFolder(h, app), `${today()}-fix-login.json`);
  const archived = read(copy);
  const before = snapshot(h);
  const plan = JSON.parse(ok(await runInProcess(h, app, 'task', 'abandon', 'fix-login', '--reason', 'no longer needed', '--dry-run', '--json')));
  assert.deepEqual(snapshot(h), before);
  assert.deepEqual(plan.blockers, []);
  assert.deepEqual(plan.steps.slice(0, 2), ['add no note: a retire already archived the ledger, so the reason is not saved', `leave the archive as it is: the ledger is archived already at ${copy}`]);

  const ran = await runInProcess(h, app, 'task', 'abandon', 'fix-login', '--reason', 'no longer needed');
  assert.equal(ran.status, 0, ran.stderr);
  assert.match(ran.stderr, new RegExp(`^warning: the reason is not saved: a retire already archived fix-login to ${escapeRegExp(copy)}, and an archive copy is never changed\\.$`, 'm'));
  assert.doesNotMatch(ran.stderr, /evidence/);
  assert.match(ran.stdout, /^already archived /m);
  assert.equal(existsSync(file), false);
  assert.deepEqual(archiveList(h, app), [`${today()}-fix-login`, `${today()}-fix-login.json`]);
  assert.equal(read(copy), archived);
  assert.equal(read(path.join(archiveFolder(h, app), `${today()}-fix-login/red.txt`)), 'failing\n');
});

test('ledger task abandon after a retire that archived the ledger but could not remove the worktree removes it, keeps the one archive copy as it is, and says the reason is not saved', async (t) => {
  const { h, app, worktree } = await retiredOnceLocked(t);
  const copy = path.join(archiveFolder(h, app), `${today()}-fix-login.json`);
  const archived = read(copy);
  const ran = await runInProcess(h, app, 'task', 'abandon', 'fix-login', '--reason', 'done another way');
  assert.equal(ran.status, 0, ran.stderr);
  assert.match(ran.stderr, /^warning: the reason is not saved: a retire already archived fix-login to /m);
  assert.equal(existsSync(worktree), false);
  assert.deepEqual(archiveList(h, app), [`${today()}-fix-login`, `${today()}-fix-login.json`]);
  assert.equal(read(copy), archived);
  assert.doesNotMatch(archived, /abandoned:/);
  assert.equal(read(path.join(archiveFolder(h, app), `${today()}-fix-login/red.txt`)), 'failing\n');
});

test('ledger task abandon after a retire refuses, as a retire run again does, even with --force, when the worktree has evidence the archive copy lacks, and changes nothing', async (t) => {
  const { h, app, evidence } = await retiredOnceLocked(t);
  writeFileSync(path.join(evidence, 'later.txt'), 'added after the retire\n');
  const before = snapshot(h);
  needsOperator(await runInProcess(h, app, 'task', 'abandon', 'fix-login', '--reason', 'done another way', '--force'), /^Not abandoned: .*fix-login\.json is archived already, but its evidence differs from .*\/\.claude\/evidence\/\./m);
  assert.deepEqual(snapshot(h), before);
});

/** Abandons the child `part` of `epic`, whose report is `report`, which copies that report to the parent; then abandons `epic`. Gives the archived epic. */
async function abandonParentWithReport(t: TestContext, report: string[]): Promise<string> {
  const { h, app, addTask } = setup(t);
  addTask({ slug: 'epic', children: ['- part'] });
  addTask({ slug: 'part', parent: 'epic', report });
  ok(await runInProcess(h, app, 'task', 'abandon', 'part', '--reason', 'superseded'));
  ok(await runInProcess(h, app, 'task', 'abandon', 'epic', '--reason', 'no longer needed'));
  return read(path.join(archiveFolder(h, app), `${today()}-epic.json`));
}

test('ledger task abandon writes its note to the parent ledger, though a child report copied there has an abandoned: line', async (t) => {
  const archived = await abandonParentWithReport(t, ['2026-11-20 abandoned: superseded']);
  assert.deepEqual(sectionLines(archived, '## Notes'), [`${today()} abandoned: no longer needed`]);
  assert.deepEqual(sectionLines(archived, '## Child reports'), ['### part', '2026-11-20 abandoned: superseded']);
});

test("ledger task abandon writes its note to the parent's own ## Notes, not under the last child report copied there", async (t) => {
  const archived = await abandonParentWithReport(t, ['Dropped: done another way.']);
  assert.deepEqual(sectionLines(archived, '## Notes'), [`${today()} abandoned: no longer needed`]);
  assert.deepEqual(sectionLines(archived, '## Child reports'), ['### part', 'Dropped: done another way.']);
});

test('ledger task abandon refuses a reason with a line break before or after it, and changes nothing', async (t) => {
  const { h, app, addTask } = setup(t);
  addTask({ slug: 'fix-login' });
  const before = snapshot(h);
  for (const reason of ['\nno longer needed', 'no longer needed\n', '\r\nno longer needed\r\n']) {
    failed(await runInProcess(h, app, 'task', 'abandon', 'fix-login', '--reason', reason), /^The reason to abandon a task must be one line\.$/m);
    assert.deepEqual(snapshot(h), before, `reason ${JSON.stringify(reason)}`);
  }
});

test('ledger task abandon with an empty reason names its own bin/ledger in the command to run', async (t) => {
  const { h, app, addTask } = setup(t);
  addTask({ slug: 'fix-login' });
  failed(await runInProcess(h, app, 'task', 'abandon', 'fix-login', '--reason', ' '), new RegExp(`^An abandoned task needs a reason: ${abandonCommand} <slug> --reason <text>$`, 'm'));
});

test('ledger task abandon says "Not abandoned:" when active children stop it', async (t) => {
  const { h, app, addTask } = setup(t);
  addTask({ slug: 'epic', children: ['- part'] });
  backlogTask(h, app, { slug: 'part', parent: 'epic' });
  needsOperator(await runInProcess(h, app, 'task', 'abandon', 'epic', '--reason', 'no longer needed'), /^Not abandoned: epic has active children: part\. Retire them first, or pass --force\.$/m);
});

// --- A backlog task of a repo with no checkout, retired by --repo ---

const EXACT = 'github.com/me/exact2';

const KERB = 'github.com/me/kerb-racer';

/** Replaces git and gh on PATH with scripts that leave a mark, for a command that must run neither. */
function markCalls(h: string): string {
  const mark = path.join(h, 'git-or-gh-was-called');
  for (const tool of ['git', 'gh']) {
    const file = path.join(h, 'stub-bin', tool);
    writeFileSync(file, `#!/bin/sh\ntouch ${JSON.stringify(mark)}\nexit 1\n`);
    chmodSync(file, 0o755);
  }
  return mark;
}

/** The operator's case: a child in exact2 whose parent is in kerb-racer, both in the backlog, with neither repo checked out. */
function uncheckedOut(t: TestContext) {
  const h = home(t);
  const [exact, kerb] = [path.join(h, 'repos/exact2'), path.join(h, 'repos/kerb-racer')];
  const store = fileStore(ledgerPaths(h));
  const child = 'ios-silent-and-volume-signals';
  store.backlog.write(EXACT, child, ledgerText({ slug: child, main: exact, branch: child, parent: `ios-game-sound @ ${kerb}`, report: ['Dropped: the game has no sound yet.'] }));
  store.backlog.write(KERB, 'ios-game-sound', ledgerText({ slug: 'ios-game-sound', main: kerb, branch: 'ios-game-sound', children: [`- ${child} @ ${exact}`] }));
  return { h, exact, kerb, store, child };
}

test('ledger retire --repo archives a backlog task of a repo with no checkout, run outside any git repo, and runs neither git nor gh', async (t) => {
  const { h, store, child } = uncheckedOut(t);
  const text = store.backlog.read(EXACT, child)?.text;
  const mark = markCalls(h);
  ok(await runInProcess(h, h, 'task', 'retire', child, '--repo', 'me/exact2'));
  assert.equal(store.backlog.has(EXACT, child), false);
  assert.equal(store.archive.read(EXACT, `${today()}-${child}`)?.text, text);
  assert.equal(existsSync(mark), false, 'git or gh was called');
});

test('ledger retire --repo takes the repo key too, and records the retirement in a parent in another repo with no checkout', async (t) => {
  const { h, exact, kerb, store, child } = uncheckedOut(t);
  const stdout = ok(await runInProcess(h, h, 'task', 'retire', child, '--repo', EXACT));
  const parent = store.backlog.read(KERB, 'ios-game-sound')?.text ?? assert.fail('the parent is gone');
  assert.match(parent, new RegExp(`^- ${child} @ ${exact.replaceAll('/', '\\/')} \\(retired ${today()}\\)$`, 'm'));
  assert.match(parent, new RegExp(`### ${child}@${exact.replaceAll('/', '\\/')}\\nDropped: the game has no sound yet\\.`));
  assert.ok(stdout.split('\n').includes('Hand back to ios-game-sound: continue it in its own session.'), stdout);
});

test('ledger retire --repo --dry-run prints the plan of a backlog task with no checkout and changes nothing', async (t) => {
  const { h, child } = uncheckedOut(t);
  const before = snapshot(h);
  const stdout = ok(await runInProcess(h, h, 'task', 'retire', child, '--repo', 'me/exact2', '--dry-run'));
  assert.deepEqual(snapshot(h), before);
  assert.match(stdout, /dry run/i);
  assert.match(stdout, /delete the backlog ledger /);
  assert.match(stdout, /mark ios-silent-and-volume-signals @ .* retired under ## Children of ios-game-sound/);
});

test('ledger retire --repo refuses an active task and points to ledger store repair --lost', async (t) => {
  const { h, store } = uncheckedOut(t);
  store.active.write(EXACT, 'live', ledgerText({ slug: 'live', main: path.join(h, 'repos/exact2'), worktree: path.join(h, 'repos/exact2/.claude/worktrees/live'), branch: 'live' }));
  const before = snapshot(h);
  needsOperator(await runInProcess(h, h, 'task', 'retire', 'live', '--repo', 'me/exact2'), /ledger store repair .*--lost/);
  assert.deepEqual(snapshot(h), before);
});

test('ledger retire --repo refuses a slug two backlog ledgers of the repo share with exit 6, as a person must rename one', async (t) => {
  const { h, store, child } = uncheckedOut(t);
  store.aliases.add('old-exact2', EXACT);
  store.backlog.write('old-exact2', child, ledgerText({ slug: child, main: path.join(h, 'repos/exact2'), branch: child }));
  const before = snapshot(h);
  needsOperator(await runInProcess(h, h, 'task', 'retire', child, '--repo', 'me/exact2'), new RegExp(`^Several task ledgers are named "${child}"`, 'm'));
  assert.deepEqual(snapshot(h), before);
});

test('ledger retire --repo refuses a short label two repos share with exit 6, as a person must pick the repo', async (t) => {
  const { h, store, child } = uncheckedOut(t);
  store.backlog.write('gitlab.com/me/exact2', child, ledgerText({ slug: child, branch: child }));
  const before = snapshot(h);
  needsOperator(await runInProcess(h, h, 'task', 'retire', child, '--repo', 'me/exact2'), /^--repo me\/exact2 names 2 repos: github\.com\/me\/exact2, gitlab\.com\/me\/exact2\./m);
  assert.deepEqual(snapshot(h), before);
});

test('ledger retire --repo names what it cannot find: a repo the store does not know, or a slug that repo has no task of', async (t) => {
  const { h } = uncheckedOut(t);
  const before = snapshot(h);
  failed(await runInProcess(h, h, 'task', 'retire', 'ios-game-sound', '--repo', 'me/nowhere'), /me\/nowhere/);
  failed(await runInProcess(h, h, 'task', 'retire', 'nothing', '--repo', 'me/exact2'), /^No task ledger is named "nothing" in the repo me\/exact2\./m);
  assert.deepEqual(snapshot(h), before);
});

/** A parent in kerb-racer whose child in exact2 has a ledger that names no main, so only the parent's line says where exact2 is. */
function childWithoutMain(t: TestContext) {
  const { h, exact, kerb, store, child } = uncheckedOut(t);
  store.backlog.write(EXACT, child, ledgerText({ slug: child, branch: child, parent: `ios-game-sound @ ${kerb}`, report: ['Dropped: the game has no sound yet.'] }));
  return { h, exact, store, child };
}

test('ledger retire --repo refuses a parent whose live child in another repo names no main, as a normal retire does', async (t) => {
  const { h } = childWithoutMain(t);
  const before = snapshot(h);
  needsOperator(await runInProcess(h, h, 'task', 'retire', 'ios-game-sound', '--repo', 'me/kerb-racer'), /^ios-game-sound has active children: ios-silent-and-volume-signals @ .*Retire them first, or pass --force\.$/m);
  assert.deepEqual(snapshot(h), before);
});

test('ledger retire --repo marks the parent of a child that names no main as retired', async (t) => {
  const { h, exact, store, child } = childWithoutMain(t);
  ok(await runInProcess(h, h, 'task', 'retire', child, '--repo', 'me/exact2'));
  const parent = store.backlog.read(KERB, 'ios-game-sound')?.text ?? assert.fail('the parent is gone');
  assert.match(parent, new RegExp(`^- ${child} @ ${exact.replaceAll('/', '\\/')} \\(retired ${today()}\\)$`, 'm'));
});

test('ledger retire and abandon do not count .claude/build-folders-pruned as an uncommitted change when .claude is not gitignored', async (t) => {
  // Real git: retire deletes the marker, and git then finds the worktree clean enough to remove without --force.
  const h = home(t);
  const app = repository(h, path.join(h, 'repos/app'));
  worktreeTask(h, app, { slug: 'fix-login' });
  const fixWorktree = worktreeOf(app, 'fix-login');
  mkdirSync(path.join(fixWorktree, '.claude'), { recursive: true });
  const fixMarker = path.join(fixWorktree, '.claude/build-folders-pruned');
  writeFileSync(fixMarker, 'pruned\n');

  const plan = JSON.parse(ok(await runInProcess(h, app, 'task', 'retire', 'fix-login', '--dry-run', '--json')));
  assert.equal(plan.worktree.dirty, 0);
  assert.equal(plan.blocked, false);
  assert.deepEqual(plan.blockers, []);
  assert.equal(existsSync(fixMarker), true);

  ok(await runInProcess(h, app, 'task', 'retire', 'fix-login'));
  assert.equal(existsSync(fixWorktree), false);
  assert.deepEqual(archiveList(h, app), [`${today()}-fix-login.json`]);

  worktreeTask(h, app, { slug: 'drop-login' });
  const dropWorktree = worktreeOf(app, 'drop-login');
  mkdirSync(path.join(dropWorktree, '.claude'), { recursive: true });
  writeFileSync(path.join(dropWorktree, '.claude/build-folders-pruned'), 'pruned\n');

  ok(await runInProcess(h, app, 'task', 'abandon', 'drop-login', '--reason', 'no longer needed'));
  assert.equal(existsSync(dropWorktree), false);
});

test('ledger retire still counts any other uncommitted file alongside .claude/build-folders-pruned, inside or outside .claude', async (t) => {
  const h = home(t);
  const fake = useFakeGit(t);
  const app = fakeRepository(fake, h, path.join(h, 'repos/app'));
  fakeWorktreeTask(fake, h, app, { slug: 'inside' });
  const inside = worktreeOf(app, 'inside');
  mkdirSync(path.join(inside, '.claude'), { recursive: true });
  writeFileSync(path.join(inside, '.claude/build-folders-pruned'), 'pruned\n');
  writeFileSync(path.join(inside, '.claude/extra.txt'), 'keep\n');
  fakeCheckoutAt(fake, inside).checkout.status = ['?? .claude/build-folders-pruned', '?? .claude/extra.txt'];
  needsOperator(await runInProcess(h, app, 'task', 'retire', 'inside'), /^Not retired: it has 1 uncommitted change\. Add --force/m);

  fakeWorktreeTask(fake, h, app, { slug: 'outside' });
  const outside = worktreeOf(app, 'outside');
  mkdirSync(path.join(outside, '.claude'), { recursive: true });
  writeFileSync(path.join(outside, '.claude/build-folders-pruned'), 'pruned\n');
  writeFileSync(path.join(outside, 'scratch.txt'), 'wip\n');
  fakeCheckoutAt(fake, outside).checkout.status = ['?? .claude/build-folders-pruned', '?? scratch.txt'];
  needsOperator(await runInProcess(h, app, 'task', 'retire', 'outside'), /^Not retired: it has 1 uncommitted change\. Add --force/m);
});

test('ledger retire still blocks on an untracked file when status.showUntrackedFiles is no', async (t) => {
  // Real git: --untracked-files=all lists untracked files that the setting hides.
  const h = home(t);
  const app = repository(h, path.join(h, 'repos/app'));
  worktreeTask(h, app, { slug: 'hidden-untracked' });
  const worktree = worktreeOf(app, 'hidden-untracked');
  git(h, worktree, 'config', 'status.showUntrackedFiles', 'no');
  writeFileSync(path.join(worktree, 'draft.txt'), 'wip\n');

  const plan = JSON.parse(ok(await runInProcess(h, app, 'task', 'retire', 'hidden-untracked', '--dry-run', '--json')));
  assert.equal(plan.worktree.dirty, 1);
  assert.equal(plan.blocked, true);

  needsOperator(await runInProcess(h, app, 'task', 'retire', 'hidden-untracked'), /^Not retired: it has 1 uncommitted change\. Add --force/m);
  assert.equal(existsSync(worktree), true);
});

test('ledger retire counts a staged .claude/build-folders-pruned as an uncommitted change in both dry run and real run', async (t) => {
  const h = home(t);
  const fake = useFakeGit(t);
  const app = fakeRepository(fake, h, path.join(h, 'repos/app'));
  fakeWorktreeTask(fake, h, app, { slug: 'staged-marker' });
  const worktree = worktreeOf(app, 'staged-marker');
  mkdirSync(path.join(worktree, '.claude'), { recursive: true });
  writeFileSync(path.join(worktree, '.claude/build-folders-pruned'), 'pruned\n');
  fakeCheckoutAt(fake, worktree).checkout.status = ['A  .claude/build-folders-pruned'];

  const plan = JSON.parse(ok(await runInProcess(h, app, 'task', 'retire', 'staged-marker', '--dry-run', '--json')));
  assert.equal(plan.worktree.dirty, 1);
  assert.equal(plan.blocked, true);

  needsOperator(await runInProcess(h, app, 'task', 'retire', 'staged-marker'), /^Not retired: it has 1 uncommitted change\. Add --force/m);
  assert.equal(existsSync(worktree), true);
});

test('ledger retire of a done task with an unmerged branch retires without --force and keeps the branch', async (t) => {
  const { h, app, addTask, commit } = setup(t);
  addTask({ slug: 'fix-login' });
  const worktree = worktreeOf(app, 'fix-login');
  const head = commit(worktree);
  noPr(h);
  ok(await runInProcess(h, app, 'task', 'done', 'fix-login'));

  const plan = JSON.parse(ok(await runInProcess(h, app, 'task', 'retire', 'fix-login', '--dry-run', '--json')));
  assert.equal(plan.blocked, false);
  assert.deepEqual(plan.blockers, []);

  const stdout = ok(await runInProcess(h, app, 'task', 'retire', 'fix-login'));
  assert.match(stdout, /kept +branch me\/fix-login, because it is not merged/);
  assert.equal(existsSync(worktree), false);
  assert.equal(commitOf(app, 'me/fix-login'), head);
  assert.deepEqual(archiveList(h, app), [`${today()}-fix-login.json`]);
});

test('ledger retire of a task that is not done still refuses an unmerged branch without --force', async (t) => {
  const { h, app, addTask, commit } = setup(t);
  addTask({ slug: 'fix-login' });
  const worktree = worktreeOf(app, 'fix-login');
  commit(worktree);
  noPr(h);

  needsOperator(await runInProcess(h, app, 'task', 'retire', 'fix-login'), /^Not retired: its branch is not merged\. Add --force/m);
  assert.equal(existsSync(worktree), true);
});

test('ledger retire of a done task on a detached HEAD with unmerged commits still refuses without --force', async (t) => {
  const { h, app, addTask, commit, detach } = setup(t);
  addTask({ slug: 'fix-login' });
  const worktree = worktreeOf(app, 'fix-login');
  detach(worktree);
  commit(worktree);
  noPr(h);
  ok(await runInProcess(h, app, 'task', 'done', 'fix-login'));

  const plan = JSON.parse(ok(await runInProcess(h, app, 'task', 'retire', 'fix-login', '--dry-run', '--json')));
  assert.deepEqual(plan.blockers.map(({ kind, forceable }: { kind: string; forceable: boolean }) => ({ kind, forceable })), [{ kind: 'unmerged', forceable: true }]);
  assert.match(plan.blockers[0].reason, /would be lost/);

  needsOperator(await runInProcess(h, app, 'task', 'retire', 'fix-login'), /^Not retired: .*would be lost\. Add --force to retire it anyway\./m);
  assert.equal(existsSync(worktree), true);
  ok(await runInProcess(h, app, 'task', 'retire', 'fix-login', '--force'));
  assert.equal(existsSync(worktree), false);
});
