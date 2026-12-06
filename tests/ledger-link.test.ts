import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { Failure } from '../tools/ledger/failure.js';
import { fileStore } from '../tools/ledger/file-store.js';
import { ledgerPaths } from '../tools/ledger/paths.js';
import { readLinkBase, settingsFile } from '../tools/ledger/settings.js';
import { markdownTaskLink, taskLink } from '../tools/ledger/task-link.js';
import { archivedTask, backlogTask, fakeClock, home, ok, putActive, repoFixtures, repoKeyOf, runInProcess, runInProcessWith, worktreeOf, type Ran } from './ledger-core-fixtures.js';

const BASE = 'http://localhost:7420';

const settings = (h: string, value: object): void => writeFileSync(settingsFile(h), JSON.stringify(value));
const withLinkBase = (h: string): void => settings(h, { linkBase: BASE });

// --- readLinkBase ---

test('readLinkBase gives undefined without a settings file or without the key', (t) => {
  const h = home(t);
  assert.equal(readLinkBase(h), undefined);
  settings(h, { storage: 'file' });
  assert.equal(readLinkBase(h), undefined);
});

test('readLinkBase gives an http or https address as written, without one trailing slash', (t) => {
  const h = home(t);
  for (const [written, read] of [
    ['http://localhost:7420', 'http://localhost:7420'],
    ['http://localhost:7420/', 'http://localhost:7420'],
    ['https://tasks.example.com/ledger/', 'https://tasks.example.com/ledger'],
    ['https://tasks.example.com/ledger', 'https://tasks.example.com/ledger'],
  ]) {
    settings(h, { linkBase: written });
    assert.equal(readLinkBase(h), read, written);
  }
});

test('readLinkBase fails on a value that is no absolute http or https address without query or hash, and names the settings file', (t) => {
  const h = home(t);
  for (const bad of ['localhost:7420', '/tasks', 'ftp://host', 'http://localhost:7420/?tab=graph', 'http://localhost:7420/#top', 'http://', '', 7420, null]) {
    settings(h, { linkBase: bad });
    assert.throws(
      () => readLinkBase(h),
      (error: unknown) => error instanceof Failure && error.message.includes('"linkBase"') && error.message.includes('~/.claude/ledger-settings.json'),
      JSON.stringify(bad),
    );
  }
});

// --- taskLink ---

test('taskLink opens the task graph on the task, with repo, tab and task in that order', () => {
  assert.equal(taskLink(BASE, 'github.com/me/app', 'solo'), 'http://localhost:7420/?repo=github.com%2Fme%2Fapp&tab=graph&task=solo');
  assert.equal(taskLink('https://host/ledger', '/Users/me/repos/tool', 'fix-it'), 'https://host/ledger/?repo=%2FUsers%2Fme%2Frepos%2Ftool&tab=graph&task=fix-it');
});

test('markdownTaskLink is the slug as a Markdown link to taskLink', () => {
  assert.equal(markdownTaskLink(BASE, 'github.com/me/app', 'solo'), `[solo](${taskLink(BASE, 'github.com/me/app', 'solo')})`);
});

// --- ledger link ---

/** The repo app with the active task solo, and the backlog task idea under the keys github.com/me/app and gitlab.com/me/app. */
function linkWorld(t: TestContext) {
  const h = home(t);
  const { addRepo, addTask } = repoFixtures(t, h);
  const app = addRepo(path.join(h, 'repos/app'));
  addTask(app, { slug: 'solo' });
  const store = fileStore(ledgerPaths(h));
  store.backlog.write('github.com/me/app', 'idea', '# Task ledger — idea\n');
  store.backlog.write('gitlab.com/me/app', 'idea', '# Task ledger — idea\n');
  return { h, app, store };
}

const sameFailure = (ran: Ran, shown: Ran): void => {
  assert.notEqual(shown.status, 0);
  assert.equal(ran.status, shown.status, ran.stderr);
  assert.equal(ran.stderr, shown.stderr);
  assert.equal(ran.stdout, '');
};

test('ledger link <slug> prints the task of this repo as a Markdown link', async (t) => {
  const { h, app } = linkWorld(t);
  withLinkBase(h);
  assert.equal(ok(await runInProcess(h, app, 'link', 'solo')), `${markdownTaskLink(BASE, repoKeyOf(app), 'solo')}\n`);
});

test('ledger link <slug>@<path> finds the task in the checkout at that path', async (t) => {
  const { h, app } = linkWorld(t);
  withLinkBase(h);
  assert.equal(ok(await runInProcess(h, h, 'link', `solo@${app}`)), `${markdownTaskLink(BASE, repoKeyOf(app), 'solo')}\n`);
});

test('ledger link <slug>@<key> finds the task under that repo key, and links it under the key an alias stands for', async (t) => {
  const { h, store } = linkWorld(t);
  withLinkBase(h);
  assert.equal(ok(await runInProcess(h, h, 'link', 'idea@gitlab.com/me/app')), '[idea](http://localhost:7420/?repo=gitlab.com%2Fme%2Fapp&tab=graph&task=idea)\n');
  store.backlog.write('old-app', 'moved', '# Task ledger — moved\n');
  store.aliases.add('old-app', 'github.com/me/app');
  assert.equal(ok(await runInProcess(h, h, 'link', 'moved@github.com/me/app')), '[moved](http://localhost:7420/?repo=github.com%2Fme%2Fapp&tab=graph&task=moved)\n');
  assert.equal(ok(await runInProcess(h, h, 'link', 'idea@old-app')), '[idea](http://localhost:7420/?repo=github.com%2Fme%2Fapp&tab=graph&task=idea)\n');
});

test('ledger link fails on an unknown slug as ledger show does, with its message and exit code', async (t) => {
  const { h, app } = linkWorld(t);
  withLinkBase(h);
  sameFailure(await runInProcess(h, app, 'link', 'nope'), await runInProcess(h, app, 'show', 'nope'));
  sameFailure(await runInProcess(h, h, 'link', 'nope@github.com/me/app'), await runInProcess(h, h, 'show', 'nope', '--repo', 'github.com/me/app'));
});

test('ledger link fails on a repo label two repos share as ledger show does: exit 6 for a person to pick one', async (t) => {
  const { h } = linkWorld(t);
  withLinkBase(h);
  const ran = await runInProcess(h, h, 'link', 'idea@me/app');
  assert.equal(ran.status, 6, ran.stderr);
  sameFailure(ran, await runInProcess(h, h, 'show', 'idea', '--repo', 'me/app'));
});

test('ledger link without linkBase exits 3 and says to set it or run ledger serve install', async (t) => {
  const { h, app } = linkWorld(t);
  const ran = await runInProcess(h, app, 'link', 'solo');
  assert.equal(ran.status, 3, ran.stderr);
  assert.equal(ran.stdout, '');
  for (const named of ['"linkBase"', '~/.claude/ledger-settings.json', 'ledger serve install']) assert.ok(ran.stderr.includes(named), `${named} in ${ran.stderr}`);
});

test('ledger link fails on a linkBase that is no address, naming the settings file', async (t) => {
  const { h, app } = linkWorld(t);
  settings(h, { linkBase: 'localhost:7420' });
  const ran = await runInProcess(h, app, 'link', 'solo');
  assert.equal(ran.status, 1);
  assert.match(ran.stderr, /"linkBase" in ~\/\.claude\/ledger-settings\.json/);
});

test('ledger link --url prints only the URL, and --json the slug, repo, URL and Markdown link', async (t) => {
  const { h, app } = linkWorld(t);
  withLinkBase(h);
  const url = taskLink(BASE, repoKeyOf(app), 'solo');
  assert.equal(ok(await runInProcess(h, app, 'link', 'solo', '--url')), `${url}\n`);
  assert.deepEqual(JSON.parse(ok(await runInProcess(h, app, 'link', 'solo', '--json'))), { ok: true, slug: 'solo', repo: repoKeyOf(app), url, markdown: `[solo](${url})` });
});

// --- list, show and the session start ---

/** app with the backlog parent plan, its active child step and the active task solo. */
function listWorld(t: TestContext) {
  const h = home(t);
  const { addRepo, addTask } = repoFixtures(t, h);
  const app = addRepo(path.join(h, 'repos/app'));
  backlogTask(h, app, { slug: 'plan', children: ['- step'] });
  addTask(app, { slug: 'step', parent: 'plan' });
  addTask(app, { slug: 'solo' });
  const link = (slug: string): string => markdownTaskLink(BASE, repoKeyOf(app), slug);
  return { h, app, link };
}

test('ledger list writes each task name as a Markdown link with linkBase, and changes nothing else', async (t) => {
  const { h, app, link } = listWorld(t);
  const plain = ok(await runInProcess(h, app, 'list', '--no-pr-check'));
  withLinkBase(h);
  const linked = ok(await runInProcess(h, app, 'list', '--no-pr-check'));

  const [heading, ...rest] = linked.split('\n');
  assert.equal(heading, plain.split('\n')[0]);
  const row = (slug: string): string | undefined => rest.find((line) => line.includes(`[${slug}](`));
  assert.match(row('solo') ?? '', new RegExp(`^app\\s+${escape(link('solo'))}\\s+active\\s`));
  assert.match(row('plan') ?? '', new RegExp(`^app\\s+${escape(link('plan'))}\\s+in progress`));
  assert.match(row('step') ?? '', new RegExp(`^app\\s+↳ ${escape(link('step'))}\\s+active\\s+${escape(link('plan'))}\\s`));
  const squeezed = (text: string): string => text.replace(/ +/g, ' ');
  assert.equal(squeezed(linked.replace(/\[([a-z-]+)\]\([^)]*\)/g, '$1')), squeezed(plain));
});

const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

test('ledger list --json gives each task its link only with linkBase', async (t) => {
  const { h, app } = listWorld(t);
  type Row = { slug: string; link?: string };
  const rows = async (): Promise<Row[]> => (JSON.parse(ok(await runInProcess(h, app, 'list', '--json', '--no-pr-check'))) as { tasks: Row[] }).tasks;
  for (const row of await rows()) assert.equal('link' in row, false, row.slug);
  withLinkBase(h);
  const linked = await rows();
  assert.equal(linked.length, 3);
  for (const row of linked) assert.equal(row.link, taskLink(BASE, repoKeyOf(app), row.slug));
});

test('ledger show writes the task name of the title line as a Markdown link with linkBase, and the rest of the ledger as it is', async (t) => {
  const { h, app, link } = listWorld(t);
  const plain = ok(await runInProcess(h, app, 'show', 'solo', '--no-pr-check'));
  assert.match(plain, /^# Task ledger — solo\n/);
  withLinkBase(h);
  assert.equal(ok(await runInProcess(h, app, 'show', 'solo', '--no-pr-check')), plain.replace('# Task ledger — solo', `# Task ledger — ${link('solo')}`));
  assert.equal(ok(await runInProcess(h, worktreeOf(app, 'solo'), 'show', '--no-pr-check')), plain.replace('# Task ledger — solo', `# Task ledger — ${link('solo')}`));
});

test('ledger show links the slug of a task called ledger, not the word in the title', async (t) => {
  const { h, app } = listWorld(t);
  putActive(h, app, 'ledger', '# Task ledger — ledger\n\n## Goal\nA goal.\n');
  withLinkBase(h);
  assert.match(ok(await runInProcess(h, app, 'show', 'ledger', '--no-pr-check')), new RegExp(`^# Task ledger — ${escape(markdownTaskLink(BASE, repoKeyOf(app), 'ledger'))}$`, 'm'));
});

test('ledger show --json gives the link only with linkBase', async (t) => {
  const { h, app } = listWorld(t);
  const shown = async (): Promise<{ link?: string; text: string }> => JSON.parse(ok(await runInProcess(h, app, 'show', 'plan', '--json', '--no-pr-check')));
  const plain = await shown();
  assert.equal('link' in plain, false);
  withLinkBase(h);
  const linked = await shown();
  assert.equal(linked.link, taskLink(BASE, repoKeyOf(app), 'plan'));
  assert.equal(linked.text, plain.text);
});

async function sessionStart(h: string, cwd: string): Promise<string> {
  const input = JSON.stringify({ hook_event_name: 'SessionStart', source: 'startup', cwd, session_id: 'this-session' });
  const ran = await runInProcessWith(h, h, { clock: fakeClock('2026-11-24T10:05:00Z'), input }, 'hook', 'session-start');
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(ran.stderr, '');
  return (JSON.parse(ran.stdout) as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput.additionalContext;
}

test('the session start in a task folder links the task in its header and on the Where line, a parent too, only with linkBase', async (t) => {
  const { h, app, link } = listWorld(t);
  const folder = worktreeOf(app, 'step');
  const plain = await sessionStart(h, folder);
  assert.match(plain, /^Task step in /);
  assert.match(plain, /^Where: plan › \*\*step\*\*$/m);
  withLinkBase(h);
  const linked = await sessionStart(h, folder);
  assert.equal(
    linked,
    plain
      .replace(/^Task step /, `Task ${link('step')} `)
      .replace('Where: plan › **step**', `Where: ${link('plan')} › **${link('step')}**`)
      .replace('Then: hand back to plan.', `Then: hand back to ${link('plan')}.`),
  );
});

test('the session start outside a task folder links the head of each open tree, only with linkBase', async (t) => {
  const { h, app, link } = listWorld(t);
  const plain = await sessionStart(h, app);
  assert.match(plain, /^- plan /m);
  assert.match(plain, /^- solo active$/m);
  withLinkBase(h);
  assert.equal(await sessionStart(h, app), plain.replace(/^- plan /m, `- ${link('plan')} `).replace(/^- solo active$/m, `- ${link('solo')} active`));
});

test('the session start with a broken linkBase still reports, with plain names, and logs the problem', async (t) => {
  const { h, app } = listWorld(t);
  const plain = await sessionStart(h, app);
  settings(h, { linkBase: 'localhost:7420' });
  assert.equal(await sessionStart(h, app), plain);
  assert.match(readFileSync(path.join(h, '.claude/ledger-hook-failures.log'), 'utf8'), /"linkBase" in ~\/\.claude\/ledger-settings\.json/);
});

test('readLinkBase fails on a parenthesis, which would end or unbalance the Markdown link around it', (t) => {
  const h = home(t);
  for (const bad of ['http://localhost:7420/a)b', 'http://localhost:7420/(a', 'https://host/ledger)']) {
    settings(h, { linkBase: bad });
    assert.throws(() => readLinkBase(h), (error: unknown) => error instanceof Failure && error.message.includes('"linkBase"'), bad);
  }
});

/** app with the backlog parent plan of step, and the task part of app under the backlog parent epic of the repo tool. */
function crossRepoListWorld(t: TestContext) {
  const h = home(t);
  const { addRepo, addTask } = repoFixtures(t, h);
  const app = addRepo(path.join(h, 'repos/app'));
  const tool = addRepo(path.join(h, 'repos/tool'));
  backlogTask(h, tool, { slug: 'epic', children: [`- part @ ${app}`] });
  addTask(app, { slug: 'part', parent: `epic @ ${tool}` });
  backlogTask(h, app, { slug: 'plan', children: ['- step'] });
  addTask(app, { slug: 'step', parent: 'plan' });
  return { h, app, tool };
}

const squeezed = (text: string): string => text.replace(/ +/g, ' ');
const unlinked = (text: string): string => text.replace(/\[([a-z-]+)\]\([^)]*\)/g, '$1');

test('ledger list with linkBase links the parent column to the parent in its own repo', async (t) => {
  const { h, app, tool } = crossRepoListWorld(t);
  const plain = ok(await runInProcess(h, app, 'list', '--no-pr-check'));
  assert.match(plain, /^app\s+↳ part\s.*\sepic \(tool\)\s/m);
  withLinkBase(h);
  const linked = ok(await runInProcess(h, app, 'list', '--no-pr-check'));
  const row = (slug: string): string => linked.split('\n').find((line) => line.includes(`[${slug}](`)) ?? '';
  assert.match(row('part'), new RegExp(`\\s${escape(markdownTaskLink(BASE, repoKeyOf(tool), 'epic'))} \\(tool\\)\\s`));
  assert.match(row('step'), new RegExp(`\\s${escape(markdownTaskLink(BASE, repoKeyOf(app), 'plan'))}\\s`));
  assert.equal(squeezed(unlinked(linked)), squeezed(plain));
});

test('ledger list with linkBase links the leftover copy on its footnote line, and keeps the command plain', async (t) => {
  const h = home(t);
  const { addRepo } = repoFixtures(t, h);
  const app = addRepo(path.join(h, 'repos/app'));
  backlogTask(h, app, { slug: 'kid' });
  archivedTask(h, app, '2026-11-01', { slug: 'kid', main: app });
  const footnote = '† kid is a leftover copy of the retired task 2026-11-01-kid. Delete it with: ledger task discard kid';
  const plain = ok(await runInProcess(h, app, 'list', '--no-pr-check'));
  assert.ok(plain.includes(footnote), plain);
  withLinkBase(h);
  const linked = ok(await runInProcess(h, app, 'list', '--no-pr-check'));
  assert.ok(linked.includes(footnote.replace('† kid ', `† ${markdownTaskLink(BASE, repoKeyOf(app), 'kid')} `)), linked);
});

test('ledger list and show with a linkBase that is no address write plain names, give no link field and exit 0', async (t) => {
  const { h, app } = listWorld(t);
  const run = async (args: string[]): Promise<string> => {
    const ran = await runInProcess(h, app, ...args);
    assert.equal(ran.status, 0, ran.stderr);
    assert.equal(ran.stderr, '');
    return ran.stdout;
  };
  const commands = [
    ['list', '--no-pr-check'],
    ['list', '--json', '--no-pr-check'],
    ['show', 'plan', '--no-pr-check'],
    ['show', 'plan', '--json', '--no-pr-check'],
  ];
  const plain: string[] = [];
  for (const args of commands) plain.push(await run(args));
  settings(h, { linkBase: 'localhost:7420' });
  for (const [index, args] of commands.entries()) assert.equal(await run(args), plain[index], args.join(' '));
});

/** The task part of the repo app under epic of the repo tool, whose other children are shipped, active, and later, in the backlog; `withChild` gives part its own child sub in tool. */
function siblingWorld(t: TestContext, { withChild = false } = {}) {
  const h = home(t);
  const { addRepo, addTask } = repoFixtures(t, h);
  const app = addRepo(path.join(h, 'repos/app'));
  const tool = addRepo(path.join(h, 'repos/tool'));
  backlogTask(h, tool, { slug: 'epic', children: [`- part @ ${app}`, '- shipped', '- later'] });
  addTask(app, { slug: 'part', parent: `epic @ ${tool}`, ...(withChild ? { children: [`- sub @ ${tool}`] } : {}) });
  addTask(tool, { slug: 'shipped', parent: 'epic' });
  backlogTask(h, tool, { slug: 'later', parent: 'epic' });
  if (withChild) backlogTask(h, tool, { slug: 'sub', parent: `part @ ${app}` });
  const inApp = (slug: string): string => markdownTaskLink(BASE, repoKeyOf(app), slug);
  const inTool = (slug: string): string => markdownTaskLink(BASE, repoKeyOf(tool), slug);
  return { h, folder: worktreeOf(app, 'part'), inApp, inTool };
}

test('the session start with linkBase links each sibling and the parent it hands back to, in their own repo', async (t) => {
  const { h, folder, inApp, inTool } = siblingWorld(t);
  const plain = await sessionStart(h, folder);
  assert.match(plain, /^Siblings: shipped active, later backlog$/m);
  assert.match(plain, /^Then: hand back to epic\.$/m);
  withLinkBase(h);
  const linked = await sessionStart(h, folder);
  assert.equal(
    linked,
    plain
      .replace(/^Task part /, `Task ${inApp('part')} `)
      .replace(/^Where: epic › \*\*part\*\*$/m, `Where: ${inTool('epic')} › **${inApp('part')}**`)
      .replace('Siblings: shipped active, later backlog', `Siblings: ${inTool('shipped')} active, ${inTool('later')} backlog`)
      .replace('Then: hand back to epic.', `Then: hand back to ${inTool('epic')}.`),
  );
});

test('the session start with linkBase links the next child on the Then line, in its own repo', async (t) => {
  const { h, folder, inTool } = siblingWorld(t, { withChild: true });
  const plain = await sessionStart(h, folder);
  const then = plain.split('\n').find((line) => line.startsWith('Then:')) ?? '';
  assert.equal(then, 'Then: sub (backlog)');
  withLinkBase(h);
  const linked = (await sessionStart(h, folder)).split('\n').find((line) => line.startsWith('Then:'));
  assert.equal(linked, `Then: ${inTool('sub')} (backlog)`);
});
