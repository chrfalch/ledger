import assert from 'node:assert/strict';
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test, type TestContext } from 'node:test';

import { HELP } from '../mods/ledger/hooks/ledger.js';
import { REPO } from './helpers.js';
import { activeFile, fakeGitForFile, hasLedgerFile, home, runInProcess, ok, readLedgerFile, storeFolder, type Ran } from './ledger-core-fixtures.js';
import { addWorktree, branchExists } from '../tools/ledger/git.js';

const read = (file: string) => readFileSync(path.join(REPO, file), 'utf8').replace(/\s+/g, ' ');

/** A rule section and the named notes after it, as the trim moved most of each section's text into notes. */
const withNotes = (section: string, ...names: string[]) => [section, ...names.map((name) => read(`notes/${name}.md`))].join(' ');

// D81: plain /ledger:task only writes the task, with or without a current ledger; /ledger:go or --start starts it.
test('plain /ledger:task with no current ledger only writes the task and never starts it in this session', () => {
  const task = read('mods/ledger/commands/task.md');
  assert.doesNotMatch(task, /bin\/ledger go|EnterWorktree|no old task to clear|in this session, through the normal pipeline|ledger task gate plan/);
  assert.doesNotMatch(task, /If there is no current ledger/);
  const reply = task.match(/ 6\. Reply with the `start:` line.*/)?.[0] ?? '';
  assert.match(reply, /with or without a current ledger/);
  assert.match(reply, /Never start the task in this session/);
});

test('/ledger:task with a current ledger leaves the task in the backlog and notes it there', () => {
  const reply = read('mods/ledger/commands/task.md').match(/ 6\. Reply with the `start:` line.*/)?.[0] ?? '';
  assert.match(reply, /under its Decisions/);
  assert.match(reply, /`noted` line/);
});

test('/ledger:task says in its frontmatter that it never starts the task', () => {
  const description = read('mods/ledger/commands/task.md').match(/description: (.*?) argument-hint:/)?.[1] ?? '';
  assert.match(description, /backlog ledger/);
  assert.match(description, /this session never starts it/);
  assert.doesNotMatch(description, /at once and continues in this session/);
});

test('/ledger:help says /ledger:task never starts the task', () => {
  const line = HELP.split('\n').find(l => l.startsWith('- `/ledger:task`')) ?? '';
  assert.match(line, /backlog/);
  assert.match(line, /It never starts the task/);
  assert.doesNotMatch(line, /at once and continues in this session/);
});

test('plain ledger task new in a main checkout with no current ledger writes a backlog task, makes no worktree and prints the start line', async (t) => {
  const { h, app, backlogFile, worktreeOf } = kindSetup(t);
  const stdout = ok(await runInProcess(h, app, 'task', 'new', 'fresh'));
  assert.equal(hasLedgerFile(backlogFile('fresh')), true);
  assert.equal(existsSync(worktreeOf('fresh')), false);
  assert.match(stdout, /^start: {3}\/ledger:go fresh$/m);
});

/** The bullet of the named note that opens with `start`, up to the next bullet or heading. */
function checkpointBullet(start: string, note: string): string {
  const text = read(`notes/${note}.md`);
  const from = text.indexOf(`- ${start}`);
  if (from === -1) return '';
  const rest = text.slice(from + 2);
  const end = rest.search(/ - |### /);
  return rest.slice(0, end === -1 ? undefined : end);
}

test('no document says promotion branches from the current main branch', () => {
  for (const file of ['README-v1.md', 'DECISIONS.md', 'docs/usage.md', 'docs/installation.md', 'rules/10-operating-model.md', 'mods/ledger/commands/go.md', 'mods/ledger/commands/task.md']) {
    assert.doesNotMatch(read(file), /current main/, file);
  }
});

test('/ledger:help and the /ledger:all description both mention backlog tasks', () => {
  const line = HELP.split('\n').find(l => l.startsWith('- `/ledger:all`')) ?? '';
  const description = read('mods/ledger/commands/all.md').match(/description: (.*?) (argument-hint:|---)/)?.[1] ?? '';
  assert.match(line, /active, backlog and archived/);
  assert.match(description, /active, backlog and archived/);
});

test('each document names the stored --base first when it describes where promotion branches from', () => {
  for (const file of ['README-v1.md', 'docs/usage.md', 'docs/installation.md']) {
    assert.match(read(file), /`--base`.*?Without one, .*?`origin\/HEAD`.*?Without `origin\/HEAD`/, file);
  }
});

test('the README /ledger:all row describes the one table ledger list prints', () => {
  const row = read('README-v1.md').match(/\| `\/ledger:all[^`]*` \|[^|]*\|/)?.[0] ?? '';
  assert.match(row, /one table .*status: active, parked, backlog or retired\. The title line counts the live tasks: active, parked and backlog\./);
  assert.doesNotMatch(row, /section/);
});

test('the new-work rule makes work outside the ledger goal a new task', () => {
  const bullet = checkpointBullet('Work outside the ledger', 'ledger-checkpoint');
  assert.match(bullet, /Work outside the ledger's goal is a new task \(`\/ledger:task <what the task is>`\)/);
  assert.match(bullet, /If unclear, ask in one line/);
});

test('the usage guide says a backlog task waits for its start: line, with or without an open task', () => {
  const usage = read('docs/usage.md');
  assert.doesNotMatch(usage, /The orchestrator continues there without `\/ledger:go`/);
  assert.doesNotMatch(usage, /`start:` line that a new task prints when another task is open/);
  assert.match(usage, /With or without an open task, the command does not start the new task/);
});

test('the README and the installation guide say /ledger:task never starts the task', () => {
  const readme = read('README-v1.md');
  assert.doesNotMatch(readme, /When no task is open, the session moves into the new worktree and continues there/);
  assert.match(readme, /`\/ledger:task` never starts the task/);
  assert.doesNotMatch(read('docs/installation.md'), /When no task is open, `\/ledger:task` makes them at once/);
  assert.doesNotMatch(read('docs/examples.md'), /No task is open, so the task starts at once/);
});

test('the README no longer says /ledger:update starts a task', () => {
  const readme = read('README-v1.md');
  assert.doesNotMatch(readme, /the same way `\/ledger:task` does/);
  assert.match(readme, /With no ledger in the working directory, the agent creates nothing and tells you to use `\/ledger:task`/);
});

test('/ledger:update with no ledger creates nothing and points to /ledger:task', () => {
  const update = read('mods/ledger/commands/update.md');
  assert.doesNotMatch(update, /cc-task-new/);
  assert.doesNotMatch(update, /`start:` line/);
  assert.doesNotMatch(update, /start a task/i);
  assert.match(update, /If `ledger show` fails, there is no ledger: create nothing\. Tell the operator to use `\/ledger:task <what the task is>`/);
});

test('/ledger:help no longer says /ledger:update starts a task', () => {
  const line = HELP.split('\n').find(l => l.startsWith('- `/ledger:update`')) ?? '';
  assert.match(line, /Write the latest results/);
  assert.doesNotMatch(line, /start a task/);
});

test('the installation guide no longer says /ledger:update starts a task', () => {
  assert.doesNotMatch(read('docs/installation.md'), /When there is no ledger, it starts a task/);
});

const planGate = () => withNotes(read('rules/10-operating-model.md').match(/### Plan gate.*?### /)?.[0] ?? '', 'operating-model', 'parent-tasks');

test('the Plan gate requires a parent task for two or more separately shipped parts, before child work', () => {
  const gate = planGate();
  assert.match(gate, /two or more parts that ship separately/);
  assert.match(gate, /make the parent task and each child task/);
  assert.match(gate, /attach each child task to the parent task/);
  assert.match(gate, /split and the order in the parent task's goal: the `--goal` text of `ledger task new`/);
  assert.match(gate, /before any child work starts/);
});

test('the Plan gate makes the current task the first child task', () => {
  const gate = planGate();
  assert.match(gate, /current task already has a worktree, it becomes the first child task/);
  assert.match(gate, /new parent task with `\/ledger:task <what the task is>`/);
  assert.match(gate, /parent task stays in the backlog, with no worktree/);
});

test('the parent task rule states both directions', () => {
  const bullet = checkpointBullet('**Hard rule:**', 'parent-tasks');
  assert.match(bullet, /a parent task only for work that ships as two or more separate PRs or merges/);
  assert.match(checkpointBullet('**End of task.**', 'end-of-task'), /Retiring a child updates the parent ledger\. Write its `## Report` first\./);
  assert.match(planGate(), /two or more parts that ship separately/);
});

test('the Plan gate asks for approval only for a task with more than three files or a design choice', () => {
  const gate = planGate();
  assert.match(gate, /Get the plan approved only for a task touching more than three files or a design choice\./);
  assert.match(gate, /Other tasks go from the plan straight to red tests\./);
  assert.match(gate, /Then ask with `ledger task gate plan`; its question carries\s+the summary and the step count\./);
  assert.match(gate, /Every plan starts with a plain summary of\s+at most two sentences: `ledger notes plan summary "<text>"`\./);
  assert.match(gate, /so show the full plan before the widget\. If the host has a tool that shows a message in full, you can send the plan with it instead\. Then ask/);
  assert.doesNotMatch(gate, /approval before multi-file or architectural work/);
});

// The finalize question's options come from `ledger task gate finalize`; tests/ledger-gates.test.ts covers them.
test('a finished task ends with a Retire or Keep question, then a tick list of the other options', () => {
  assert.match(checkpointBullet('**Resume.**', 'resume'), /When every plan step is done, run `ledger task gate pr` and its `autonomy\.run`, before any question\./);
  const bullet = checkpointBullet('**End of task.**', 'end-of-task');
  assert.match(bullet, /When a task becomes done, [^]*ask the questions `ledger task gate finalize` prints, in one widget\. Each chosen option is the operator's approval to run it; Keep retires nothing\./);
  assert.match(bullet, /Start the next task, if ticked\./);
  assert.doesNotMatch(bullet, /Finalize <parent>/);
  assert.match(bullet, /Each chosen option is the operator's approval to run it; Keep retires nothing\./);
});

const askingTheOperator = () => withNotes(read('rules/20-writing.md').match(/### Asking the operator.*?## /)?.[0] ?? '', 'asking-the-operator');

test('the writing rule takes the widget of each gate ledger task gate knows from it', () => {
  const section = askingTheOperator();
  assert.match(section, /At a gate that `ledger task gate` knows \(`plan`, `pr`, `merge`, `goal`, `abandon`, `retro` and `finalize` today\), show the question it prints as JSON\. Do not write its options yourself\./);
  assert.match(section, /Write any other gate yourself, with at most three actions, plus Close\./);
});

test('the writing rule gives an approval question the action, "Not yet" and Close', () => {
  const section = askingTheOperator();
  assert.match(section, /Give it three options: the action, labelled with what it does; "Not yet", which stops and waits; and Close, which saves where the task stands and stops\./);
  assert.doesNotMatch(section, /Give it two options/);
});

test('the writing rule states the multi-select Close rule', () => {
  assert.match(askingTheOperator(), /In a multi-select widget, Close ticked with other options runs those options, then stops\. Close ticked alone runs nothing and stops\./);
  assert.match(askingTheOperator(), /At the retro question, Close goes on to the finalize question instead of stopping\./);
});

test('the writing rule asks in plain text during a walkthrough of a document', () => {
  assert.match(askingTheOperator(), /During an operator walkthrough of a document, ask in plain text, one point at a time\. The widget returns at the next gate\./);
});

test('the writing rule starts an open-answer question with ❓ and keeps the walkthrough exception', () => {
  const marks = withNotes(read('rules/20-writing.md').match(/## Result status marks.*?## /)?.[0] ?? '', 'writing-for-humans');
  assert.match(marks, /Start any other question you ask the user with ❓\. Such a question has an open answer, such as a name or a value/);
  assert.match(marks, /except during a walkthrough/);
});

test('the end-of-task retires leave the worktree only when needed and never retire an unmerged branch', () => {
  const bullet = checkpointBullet('**End of task.**', 'end-of-task');
  assert.match(bullet, /`ExitWorktree` with `keep`, if a retire removes this session's worktree\./);
  // The dry run names an unmerged branch as a problem; tests/ledger-core-retire-worktree-safety.test.ts covers the refusal.
  assert.match(bullet, /Stop on any problem it names, and say what is missing\./);
});

test('ticked options run in a fixed order: dry runs, leave the worktree, retires, then /ledger:go', () => {
  const bullet = checkpointBullet('**End of task.**', 'end-of-task');
  const order = ['1. Run `/ledger:retire <slug> --dry-run`', '`ExitWorktree` with `keep`', '3. Retire each ticked task, this task first.', '4. Start the next task, if ticked.'].map(step => bullet.indexOf(step));
  assert.ok(order.every(at => at >= 0), `missing step: ${JSON.stringify(order)}`);
  assert.deepEqual([...order].sort((a, b) => a - b), order);
});

test('an end-of-task retire sends the wake line it prints, with or without T3 Code', () => {
  const bullet = checkpointBullet('**End of task.**', 'end-of-task').replace(/\s+/g, ' ');
  assert.match(bullet, /3\. Retire each ticked task, this task first\. Send any printed wake line\. 4\./);
});

test('the agent retires without --force after a dry run', () => {
  const archiving = withNotes(read('rules/10-operating-model.md').match(/### Archiving a ledger.*?### /)?.[0] ?? '', 'end-of-task');
  assert.match(archiving, /Never pass `--force`/);
  assert.match(archiving, /Retire a parent task only after all its child tasks are retired/);
  const endOfTask = checkpointBullet('**End of task.**', 'end-of-task');
  assert.match(endOfTask, /Run `\/ledger:retire <slug> --dry-run` for each ticked retire\. Stop on any problem it names/);
  assert.doesNotMatch(endOfTask, /Retire this task, then/);
  assert.match(endOfTask, /Ask before you discard any change/);
  assert.match(endOfTask, /Each chosen option is the operator's approval to run it/);
});

test('no rule says only the operator runs a retire', () => {
  for (const file of ['rules/10-operating-model.md', 'rules/90-builds.md']) {
    assert.doesNotMatch(read(file), /retire[^.]*\. The operator types it\./, file);
    assert.doesNotMatch(read(file), /\/ledger:retire <slug>`\. Ask the operator to type it/, file);
  }
});

test('starting or resuming a task shows the operator its task tree', () => {
  assert.match(checkpointBullet('**Resume.**', 'resume'), /If the task has a parent or children, show its tree with `\/ledger:parent <parent>`\./);
});

test('resuming continues from the ledger for go and go <slug>, entering the worktree the hook names', () => {
  const bullet = checkpointBullet('**Resume.**', 'resume');
  assert.match(bullet, /On "go" or `go <slug>`, continue from the ledger's Next step\./);
  assert.match(bullet, /With several ledgers, "go" first asks which task\./);
  assert.match(bullet, /`go <slug>` never asks: the hook resumes or starts it\. Enter the worktree it names with `EnterWorktree`\. If it names none, follow its line\./);
  assert.match(bullet, /Do not re-read files or rerun tests to re-establish state\./);
  assert.doesNotMatch(bullet, /run `\/ledger:go <slug>` yourself/);
});

test('/ledger:help says /ledger:next of a child task hands control back to its parent and names no other child', () => {
  const line = HELP.split('\n').find(l => l.startsWith('- `/ledger:next`')) ?? '';
  assert.match(line, /When every step is done, it first says how to retire the task\./);
  assert.match(line, /For a child task, it hands control back to its parent and names no other child task\./);
  assert.doesNotMatch(line, /names the next child/);
});

test('a finished child task hands back to its parent: it retires itself, sends the wake line and stops', () => {
  const bullet = checkpointBullet('**End of task.**', 'end-of-task').replace(/\s+/g, ' ');
  assert.match(bullet, /Then always ask the questions `ledger task gate finalize` prints/);
  assert.match(bullet, /A child retires, sends any printed wake line and stops; it starts no sibling and finalizes no parent\./);
  assert.match(bullet, /No parent and no child left: say the tree is done\./);
});

test('/ledger:task makes the parent task first for a request with separately shipped parts', () => {
  const split = read('mods/ledger/commands/task.md').match(/two or more parts that ship separately.*? 1\. Pick/)?.[0] ?? '';
  assert.match(split, /parent task's backlog ledger first, then the ledger of each child task/);
  assert.match(split, /The parent task's goal from step 2 also states the split and the order/);
  assert.match(split, /attach each child task in that order/);
  assert.doesNotMatch(split, /into the parent ledger|Edit/);
  assert.match(split, /Add `--repo <repo>` to step 5 for the parent and for each child task/);
  assert.match(split, /When the operator named no repo, `<repo>` is `\.`, the repo of the checkout this session is in\./);
  assert.doesNotMatch(split, /or else the repo key/);
  assert.match(split, /The script prints the key of each task's repo on its `repo:` line\. After each `@` below, `<key>` is that key, never the name the operator said: after an `@`, the script reads a key or a path, never a name\./);
  assert.match(split, /For a task written before, the key is in `bin\/ledger list --json --no-pr-check`: the `currentRepo` of the task's row, or else its `repo`\./);
  assert.match(split, /`bin\/ledger tree add <parent>@<key> <child>@<key>`/);
  assert.match(split, /`bin\/ledger tree order <parent>@<key> <child>@<key>\.\.\.`/);
  assert.match(split, /`bin\/ledger tree depends <child>@<key> <task>@<key>\.\.\.`/);
  assert.match(split, /Never promote the parent task/);
  assert.match(split, /Reply with `\/ledger:go <parent>@<key>` as the start line, with the `<key>` of the parent: it names the parent by its repo\. It starts the first child task\./);
  assert.doesNotMatch(split, /never a task of the same slug/);
  assert.doesNotMatch(split, /@<repo>/);
});

test('/ledger:task selects LLP numbers in a separate step before running the script', () => {
  const task = read('mods/ledger/commands/task.md');
  assert.match(task, / 4\. Before running the script, check the task repo for `llp\/`\..*Pick the LLPs.* 5\. Run the script/);
});

test('/ledger:task runs bin/ledger task, which takes no --refs, and writes picked LLPs on the design refs line', () => {
  const task = readFileSync(path.join(REPO, 'mods/ledger/commands/task.md'), 'utf8');
  const examples = task.split('\n').filter(line => line.includes('/bin/ledger" task new <slug>'));
  assert.equal(examples.length, 1);
  assert.doesNotMatch(task, /--refs/);
  assert.match(task.replace(/\s+/g, ' '), /`- design refs:` line/);
});

test('/ledger:task passes picked LLPs to bin/ledger task with --design-refs, and does not edit the backlog ledger', () => {
  const task = read('mods/ledger/commands/task.md');
  assert.match(task, /`--design-refs[ `]/);
  assert.doesNotMatch(task, /design refs:` line [^.]*\. Use Edit\./);
});

test('/ledger:go makes and starts a new task with one bin/ledger task start --new, and asks the repo it asks', () => {
  const go = read('mods/ledger/commands/go.md');
  assert.match(go, /\/bin\/ledger" task start --new --slug <slug> --kind <kind> --goal '<goal>'/);
  assert.doesNotMatch(go, /--promote|--refs/);
  assert.match(go, /`- design refs:` line/);
  const newTaskSteps = go.slice(go.indexOf('If there is a `new:` line'), go.indexOf('If `ledger:` is `none`'));
  assert.doesNotMatch(newTaskSteps, /task new|<slug>@<key>/);
  assert.match(newTaskSteps, /`--design-refs[ `]/);
  assert.match(newTaskSteps, /Add `--repo` only when the operator named/);
  assert.match(newTaskSteps, /AskUserQuestion, word for word[^]*again with `--repo <the chosen option>`/);
  assert.match(newTaskSteps.replace(/\s+/g, ' '), /`in place`: [^`]*Do not move this session into the worktree: the next session does\./);
  assert.doesNotMatch(newTaskSteps, /EnterWorktree/);
  assert.doesNotMatch(newTaskSteps, /Use Edit/);
});

test('/ledger:task and /ledger:go always pass --kind to ledger task new', () => {
  const go = read('mods/ledger/commands/go.md');
  const newTaskSteps = go.slice(go.indexOf('If there is a `new:` line'), go.indexOf('If `ledger:` is `none`'));
  for (const text of [read('mods/ledger/commands/task.md'), newTaskSteps]) {
    assert.match(text, /`--kind[ `]/);
    for (const kind of ['docs', 'investigation', 'code']) assert.match(text, new RegExp(`\`${kind}\``));
  }
});

test('/ledger:go asks with "I fixed it" after an exit 6 of a new task, as that label keeps the session from clearing', () => {
  const go = read('mods/ledger/commands/go.md');
  const newTaskSteps = go.slice(go.indexOf('If there is a `new:` line'), go.indexOf('If `ledger:` is `none`'));
  assert.match(newTaskSteps, /exits 6[^]*"I fixed it"/);
});

test('/ledger:next and /ledger:close ask the operator with AskUserQuestion, "I fixed it" or "Stop", when the hook passes a needs-operator: line', () => {
  for (const file of ['next.md', 'close.md']) {
    const command = read(`mods/ledger/commands/${file}`);
    const start = command.indexOf('`needs-operator:`');
    assert.ok(start >= 0, `${file} has no needs-operator: section`);
    const section = command.slice(start, command.indexOf('Otherwise', start));
    assert.match(section, /ask the operator with AskUserQuestion/, file);
    assert.match(section, /"I fixed it"[^]*"Stop"/, file);
  }
});

test('/ledger:go and /ledger:next say the lines in the hook code block are the instructions to follow and win over raw command arguments', () => {
  for (const file of ['go.md', 'next.md']) {
    const normalized = read(`mods/ledger/commands/${file}`).replace(/\s+/g, ' ');
    assert.match(normalized, /lines in the hook's code block are the instructions to follow and win over the raw command arguments/i, file);
  }
});

test('no ledger mod command names a removed script', () => {
  for (const file of ['go.md', 'task.md', 'update.md', 'close.md', 'next.md', 'park.md']) {
    assert.doesNotMatch(read(`mods/ledger/commands/${file}`), /cc-task-new|cc-ledger-parent|cc-ledgers|cc-worktree-retire|cc-ledger-dashboard/, file);
  }
});

test('/ledger:task --start writes the task, then follows /ledger:go <slug>@<key> --new-thread, and starts nothing itself before it', () => {
  const task = read('mods/ledger/commands/task.md');
  const start = task.match(/If the request ends with `--start`.*?(?= If the request clearly holds)/)?.[0] ?? '';
  assert.match(start, /run `\/ledger:go <slug>@<key> --new-thread` with the Skill tool, and follow what it says/);
  assert.match(start, /`<key>` is the key the script printed on the `repo:` line for that task\./);
  assert.match(start, /skip step 6/);
  assert.match(start, /Do not start the task or enter its worktree yourself before that run/);
  assert.match(task.match(/argument-hint: (.*?) ---/)?.[1] ?? '', /--start/);
});

// --stack writes the task as active, and a new-thread start takes only a backlog task.
test('/ledger:task refuses --start with --stack in one plain line before it writes the task', () => {
  const task = read('mods/ledger/commands/task.md');
  const start = task.match(/If the request ends with `--start`.*?(?= If the request clearly holds)/)?.[0] ?? '';
  assert.match(start, /also has `--stack`, or the work builds on the current branch, do not write the task/);
  assert.match(start, /Reply in one line that `--start` cannot start a stacked task[^.]*backlog task[^.]*, and stop\./);
  assert.doesNotMatch(task.match(/^--- description: (.*?) argument-hint:/)?.[1] ?? '', /refuse|cannot/);
});

test('/ledger:go documents --new-thread, which goes on here when no plugin takes it', () => {
  const go = read('mods/ledger/commands/go.md');
  assert.match(go.match(/argument-hint: (.*?) ---/)?.[1] ?? '', /--new-thread/);
  assert.match(go, /`--new-thread`[^.]*new session/);
});

test('/ledger:quick does the request here as quick work with no task when the hook lets it run', () => {
  const quick = read('mods/ledger/commands/quick.md');
  assert.match(quick, /^--- description: .*? argument-hint: <request> ---/);
  assert.match(quick, /Make no task and no ledger/);
});

test('/ledger:help lists /ledger:quick and the --start and --new-thread options', () => {
  const line = (command: string) => HELP.split('\n').find(l => l.startsWith(`- \`/ledger:${command}`)) ?? '';
  assert.match(line('quick'), /no task/);
  assert.match(line('task'), /--start/);
  assert.match(line('go'), /--new-thread/);
});

test('rule 10 asks one question for a new task and runs /ledger:quick for quick work, naming no T3 tool', () => {
  const work = read('rules/10-operating-model.md').match(/### New work.*?### /)?.[0] ?? '';
  const labels = ['"Start now (Recommended)"', '"Backlog"'].map(label => work.indexOf(label));
  assert.ok(labels.every(at => at >= 0) && labels[0] < labels[1], `labels at ${labels}`);
  assert.match(work, /"Start now \(Recommended\)"[^.]*\. [^.]*`\/ledger:task <request> --start`/);
  assert.match(work, /"Backlog"[^.]*`\/ledger:task <request>`/);
  assert.match(work, /`\/ledger:quick <request>`/);
  assert.doesNotMatch(work, /T3|t3_/);
});

const { repository, worktreeTask } = fakeGitForFile();

function kindSetup(t: TestContext) {
  const h = home(t);
  copyFileSync(path.join(REPO, 'ledger.template.md'), path.join(h, '.claude/ledger.template.md'));
  const app = repository(h, path.join(h, 'repos/app'));
  writeFileSync(path.join(app, '.git/info/exclude'), '.claude/\n');
  const backlogFile = (slug: string): string => path.join(storeFolder(h, 'ledger-backlog', app), `${slug}.json`);
  const worktreeOf = (slug: string): string => path.join(app, '.claude/worktrees', slug);
  const ledgerOf = (slug: string): string => activeFile(h, app, slug);
  return { h, app, backlogFile, worktreeOf, ledgerOf };
}

const locationOf = (text: string): string[] => (/^## Location\n((?:- .*\n)*)/m.exec(text)?.[1] ?? '').split('\n').filter((line) => line !== '');
const kindsIn = (text: string): string[] => locationOf(text).filter((line) => line.startsWith('- kind:'));

test('ledger task new --kind docs writes - kind: docs as the last ## Location bullet of a backlog task', async (t) => {
  const { h, app, backlogFile } = kindSetup(t);
  ok(await runInProcess(h, app, 'task', 'new', 'docs-task', '--kind', 'docs'));
  const location = locationOf(readLedgerFile(backlogFile('docs-task')));
  assert.deepEqual(location.filter((line) => line.startsWith('- kind:')), ['- kind: docs']);
  assert.equal(location.at(-1), '- kind: docs');
});

test('ledger task new replaces the kind of a template that has a - kind: line', async (t) => {
  const { h, app, backlogFile } = kindSetup(t);
  const template = path.join(h, '.claude/ledger.template.md');
  writeFileSync(template, readFileSync(template, 'utf8').replace(/^(- design refs:.*\n)/m, '$1- kind: investigation\n'));
  ok(await runInProcess(h, app, 'task', 'new', 'docs-task', '--kind', 'docs'));
  ok(await runInProcess(h, app, 'task', 'new', 'plain'));
  assert.deepEqual(kindsIn(readLedgerFile(backlogFile('docs-task'))), ['- kind: docs']);
  assert.deepEqual(kindsIn(readLedgerFile(backlogFile('plain'))), ['- kind: code']);
});

test('ledger task new without --kind writes - kind: code', async (t) => {
  const { h, app, backlogFile } = kindSetup(t);
  ok(await runInProcess(h, app, 'task', 'new', 'plain'));
  assert.deepEqual(kindsIn(readLedgerFile(backlogFile('plain'))), ['- kind: code']);
});

test('ledger task new --stack and --here write the kind given', async (t) => {
  const { h, app, worktreeOf, ledgerOf } = kindSetup(t);
  worktreeTask(h, app, { slug: 'epic' });
  ok(await runInProcess(h, worktreeOf('epic'), 'task', 'new', 'sub', '--stack', '--kind', 'investigation'));
  assert.deepEqual(kindsIn(readLedgerFile(ledgerOf('sub'))), ['- kind: investigation']);
  const side = worktreeOf('side');
  assert.equal(addWorktree(app, side, 'me/side', 'main'), undefined);
  ok(await runInProcess(h, side, 'task', 'new', '--here', '--kind', 'docs'));
  assert.deepEqual(kindsIn(readLedgerFile(ledgerOf('side'))), ['- kind: docs']);
});

test('ledger task new with an unknown --kind fails, names the kinds, and makes no ledger, worktree or branch', async (t) => {
  const { h, app, backlogFile, worktreeOf, ledgerOf } = kindSetup(t);
  const refused = (ran: Ran): void => {
    assert.notEqual(ran.status, 0, ran.stdout);
    for (const kind of ['code', 'docs', 'investigation']) assert.match(ran.stderr, new RegExp(`\\b${kind}\\b`));
  };
  refused(await runInProcess(h, app, 'task', 'new', 'odd', '--kind', 'nonsense'));
  assert.equal(hasLedgerFile(backlogFile('odd')), false);
  worktreeTask(h, app, { slug: 'epic' });
  refused(await runInProcess(h, worktreeOf('epic'), 'task', 'new', 'sub', '--stack', '--kind', 'nonsense'));
  assert.equal(existsSync(worktreeOf('sub')), false);
  assert.equal(branchExists(app, 'sub'), false);
  const side = worktreeOf('side');
  assert.equal(addWorktree(app, side, 'me/side', 'main'), undefined);
  refused(await runInProcess(h, side, 'task', 'new', '--here', '--kind', 'nonsense'));
  assert.equal(hasLedgerFile(ledgerOf('side')), false);
});

test('ledger go keeps the kind of a backlog task in its worktree ledger', async (t) => {
  const { h, app, worktreeOf, ledgerOf } = kindSetup(t);
  ok(await runInProcess(h, app, 'task', 'new', 'docs-task', '--kind', 'docs'));
  ok(await runInProcess(h, app, 'go', 'docs-task'));
  assert.deepEqual(kindsIn(readLedgerFile(ledgerOf('docs-task'))), ['- kind: docs']);
});

test('a task made with --kind docs goes from plan straight to build', async (t) => {
  const { h, app, worktreeOf } = kindSetup(t);
  ok(await runInProcess(h, app, 'task', 'new', 'docs-task', '--kind', 'docs'));
  ok(await runInProcess(h, app, 'go', 'docs-task'));
  const worktree = worktreeOf('docs-task');
  ok(await runInProcess(h, worktree, 'notes', 'stage', 'plan', 'pass'));
  ok(await runInProcess(h, worktree, 'notes', 'stage', 'build', 'pass'));
});
