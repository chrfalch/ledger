import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { KEPT_SECONDS } from '../tools/ledger/kept-statusline.js';
import { activeFile, commandEnv, git, home, LEDGER_BIN, putActive, worktreeOf } from './ledger-core-fixtures.js';
import { REPO } from './helpers.js';

// @ref LLP 0000#hooks — hooks/statusline.sh shows the task without Node where git or a kept answer settles it. Each test
// compares it with what `ledger statusline` prints for the same folder at that moment.

const ledgerMd = (slug: string, location: string[], children: string[] = []): string =>
  [`# Task ledger — ${slug}`, '', '## Goal', 'A goal.', '', '## Location', ...location, '', ...(children.length === 0 ? [] : ['## Children', ...children, '']), '## Next step', 'Go on.', ''].join('\n');

type World = { h: string; main: string; folder: string; env: NodeJS.ProcessEnv };

/** A repo with one linked worktree, in which the task `fix-login` is active, and a ledger that notes each start. */
function world(t: TestContext): World {
  const h = home(t);
  const main = path.join(h, 'app');
  mkdirSync(main);
  git(h, main, 'init', '--quiet', '-b', 'main');
  git(h, main, 'commit', '--quiet', '--allow-empty', '-m', 'initial');
  const folder = worktreeOf(main, 'fix-login');
  git(h, main, 'worktree', 'add', '--quiet', '-b', 'fix-login', folder);
  mkdirSync(path.join(h, '.claude/bin'), { recursive: true });
  writeFileSync(path.join(h, '.claude/bin/ledger'), `#!/bin/sh\necho start >> "$HOME/starts"\nexec '${LEDGER_BIN}' "$@"\n`, { mode: 0o755 });
  const w = { h, main, folder, env: { ...commandEnv(h), GIT_CONFIG_NOSYSTEM: '1', GIT_CEILING_DIRECTORIES: path.dirname(h) } };
  record(w, 'fix-login');
  return w;
}

function record({ h, main, folder }: World, slug: string, location: string[] = [], children: string[] = []): void {
  rmSync(activeFile(h, main, slug), { force: true });
  putActive(h, main, slug, ledgerMd(slug, [`- main: ${main}`, `- worktree: ${folder}`, ...location], children));
}

/** The task part the status line shows for `folder`, and how many times it started ledger. */
function refresh({ h, env }: World, folder: string, extra: NodeJS.ProcessEnv = {}): { task: string; starts: number } {
  rmSync(path.join(h, 'starts'), { force: true });
  const ran = spawnSync('/bin/bash', [path.join(REPO, 'hooks/statusline.sh')], { cwd: folder, env: { ...env, ...extra }, input: JSON.stringify({ cwd: folder }), encoding: 'utf8' });
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(ran.stderr, '');
  const starts = existsSync(path.join(h, 'starts')) ? readFileSync(path.join(h, 'starts'), 'utf8').trim().split('\n').length : 0;
  return { task: /\x1b\[0;35m(.*?)\x1b\[0m/.exec(ran.stdout)?.[1] ?? '', starts };
}

function asked({ h, env }: World, folder: string): string {
  const ran = spawnSync(LEDGER_BIN, ['statusline', folder], { cwd: h, env, encoding: 'utf8' });
  assert.equal(ran.status, 0, ran.stderr);
  return ran.stdout.trimEnd();
}

/** Refreshes twice after a change: the first shows what ledger says now, and only with `starts` starts of it, and so does the second, with `then`. */
function shows(w: World, folder: string, task: string, starts: number, then = 0): void {
  assert.equal(asked(w, folder), task);
  assert.deepEqual(refresh(w, folder), { task, starts });
  assert.deepEqual(refresh(w, folder), { task, starts: then });
}

/** `lines` with each line that `changed` numbers replaced. */
const replaced = (lines: string[], changed: Record<number, string>): string[] => lines.map((line, index) => changed[index] ?? line);

const keptFolder = ({ h }: World): string => path.join(h, '.claude/state/ledger-statusline');
const keptFile = (w: World): string => path.join(keptFolder(w), readdirSync(keptFolder(w))[0]);

test('a refresh starts no ledger in a main checkout, a subfolder of it, a bare repo or outside a repo', (t) => {
  const w = world(t);
  const [sub, plain, bare] = ['app/src', 'plain', 'bare.git'].map((name) => path.join(w.h, name));
  for (const folder of [sub, plain, bare]) mkdirSync(folder);
  git(w.h, bare, 'init', '--quiet', '--bare');
  for (const folder of [w.main, sub, plain, bare]) shows(w, folder, '', 0);
  assert.equal(existsSync(keptFolder(w)), false);
});

test('while root is on every refresh asks ledger, and a marker whose end has passed asks nothing', (t) => {
  const w = world(t);
  shows(w, w.folder, 'fix-login · plan', 1);
  const marker = path.join(w.h, '.claude/ledger-root.json');
  const second = Math.floor(Date.now() / 1000);
  const write = (sinceEpoch: number, untilEpoch: number) => writeFileSync(marker, JSON.stringify({ sinceEpoch, untilEpoch }));

  write(second - 60, second + 1770);
  for (const [folder, task] of [[w.folder, 'fix-login · plan · ROOT'], [w.main, 'ROOT']] as const) {
    for (let time = 0; time < 2; time++) {
      const shown = refresh(w, folder);
      assert.equal(shown.starts, 1);
      assert.match(shown.task, new RegExp(`^${task} (29|30)m$`));
    }
  }
  write(second - 60, second - 1);
  shows(w, w.main, '', 0);
  assert.deepEqual(refresh(w, w.folder), { task: 'fix-login · plan', starts: 0 });
  writeFileSync(marker, 'not json');
  shows(w, w.main, '', 1, 1);
});

test('the answer for a linked worktree is asked again after each change that decides it, and only then', (t) => {
  const w = world(t);
  const claude = path.join(w.h, '.claude');
  shows(w, w.folder, 'fix-login · plan', 1);

  record(w, 'fix-login', ['- stage: build']);
  shows(w, w.folder, 'fix-login · build', 1);
  record(w, 'fix-login', ['- stage: build', '- status: blocked 2026-11-20 — waiting']);
  shows(w, w.folder, 'fix-login · build · blocked', 1);

  // Two records of one folder: ledger names neither, and such an error is never kept.
  record(w, 'other');
  shows(w, w.folder, '', 1, 1);
  rmSync(activeFile(w.h, w.main, 'other'));
  shows(w, w.folder, 'fix-login · build · blocked', 1);

  const settings = path.join(claude, 'ledger-settings.json');
  const before = existsSync(settings) ? readFileSync(settings, 'utf8') : undefined;
  writeFileSync(settings, '{"storage":"sqlite"}');
  shows(w, w.folder, '', 1, 1);
  // Without the file all is as when the answer was made, so that answer holds again.
  if (before === undefined) rmSync(settings);
  else writeFileSync(settings, before);
  shows(w, w.folder, 'fix-login · build · blocked', before === undefined ? 0 : 1);

  // The repo of the record is no longer that of the checkout, so the task is elsewhere; that is never kept.
  git(w.h, w.main, 'remote', 'add', 'origin', 'https://github.com/acme/other.git');
  shows(w, w.folder, '', 1, 1);
  git(w.h, w.main, 'remote', 'remove', 'origin');
  shows(w, w.folder, 'fix-login · build · blocked', 1);

  // The time of a modification can be set back, as by a restored backup; the time of a change cannot.
  const file = activeFile(w.h, w.main, 'fix-login');
  const restored = path.join(w.h, 'restored.json');
  writeFileSync(restored, readFileSync(file, 'utf8').replace('"build"', '"review"'));
  utimesSync(restored, 1, 1);
  renameSync(restored, file);
  shows(w, w.folder, 'fix-login · review · blocked', 1);
});

test('a worktree with no task keeps that answer until a record names it', (t) => {
  const w = world(t);
  const folder = worktreeOf(w.main, 'free');
  git(w.h, w.main, 'worktree', 'add', '--quiet', '-b', 'free', folder);
  shows(w, folder, '', 1);
  record({ ...w, folder }, 'free');
  shows(w, folder, 'free · plan', 1);
});

test('an answer that can change with the clock alone is not kept: a parent waits on the live claims of its children', (t) => {
  const w = world(t);
  record(w, 'fix-login', ['- thread: 11111111-1111-4111-8111-111111111111', '- environment: env-a'], ['- part']);
  shows(w, w.folder, 'fix-login · plan', 1, 1);
});

test('a kept answer ends, and one of another environment, format or time is not shown', (t) => {
  const w = world(t);
  shows(w, w.folder, 'fix-login · plan', 1);
  const file = keptFile(w);
  const lines = readFileSync(file, 'utf8').split('\n');
  assert.equal(Number(lines[2]) - Number(lines[1]), KEPT_SECONDS);
  assert.equal(refresh(w, w.folder, { GIT_CONFIG_COUNT: '0' }).starts, 1);

  const second = Math.floor(Date.now() / 1000);
  const changes: [string, (kept: string[]) => string[]][] = [
    ['its end has passed', (kept) => replaced(kept, { 1: String(second - 400), 2: String(second - 100) })],
    ['it is from the future', (kept) => replaced(kept, { 1: String(second + 100), 2: String(second + 400) })],
    ['its format is another', (kept) => replaced(kept, { 0: 'ledger statusline 0' })],
    ['a line is no input', (kept) => [...kept.slice(0, -1), 'odd', '']],
    ['it names no input', (kept) => [...kept.slice(0, 5), '']],
    ['it is cut short', (kept) => kept.slice(0, 3)],
    ['an input is gone', (kept) => [...kept.slice(0, -1), `+${w.h}/gone`, '']],
    ['an input that was missing is there', (kept) => [...kept.slice(0, -1), `-${w.main}`, '']],
  ];
  for (const [name, change] of changes) {
    refresh(w, w.folder);
    const kept = replaced(readFileSync(file, 'utf8').split('\n'), { 4: 'wrong' });
    writeFileSync(file, change(kept).join('\n'));
    assert.deepEqual(refresh(w, w.folder), { task: 'fix-login · plan', starts: 1 }, name);
  }
  // The same change to the text alone is shown, so each case above was refused for its own reason.
  writeFileSync(file, replaced(readFileSync(file, 'utf8').split('\n'), { 4: 'wrong' }).join('\n'));
  assert.deepEqual(refresh(w, w.folder), { task: 'wrong', starts: 0 });
});

test('a store with a symbolic link in it is asked each time, and an input or a folder that cannot be used costs only time', (t) => {
  const w = world(t);
  const settings = path.join(w.h, '.claude/ledger-settings.json');
  rmSync(settings, { force: true });
  symlinkSync(path.join(w.h, 'nowhere'), settings);
  shows(w, w.folder, 'fix-login · plan', 1, 1);
  rmSync(settings);
  const link = path.join(w.h, '.claude/ledger-active/linked');
  symlinkSync(path.join(w.h, 'nowhere'), link);
  shows(w, w.folder, 'fix-login · plan', 1, 1);
  rmSync(link);
  mkdirSync(path.join(w.h, '.claude/state'), { recursive: true });
  writeFileSync(keptFolder(w), 'a file, not a folder');
  shows(w, w.folder, 'fix-login · plan', 1, 1);
});

test('keeping an answer removes those of folders no session has shown for a day', (t) => {
  const w = world(t);
  shows(w, w.folder, 'fix-login · plan', 1);
  const old = path.join(keptFolder(w), 'old');
  writeFileSync(old, '');
  utimesSync(old, new Date(), new Date(Date.now() - 25 * 60 * 60 * 1000));
  record(w, 'fix-login', ['- stage: build']);
  shows(w, w.folder, 'fix-login · build', 1);
  assert.deepEqual(readdirSync(keptFolder(w)), [path.basename(keptFile(w))]);
});
