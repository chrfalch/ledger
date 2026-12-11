import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after } from 'node:test';
import { fileStore } from '../tools/ledger/file-store.js';
import { ledgerPaths } from '../tools/ledger/paths.js';
import { freshHome, REPO } from './helpers.js';
import { git, home as fixtureHome, ledgerText, repoKeyOf, repository, worktreeOf } from './ledger-core-fixtures.js';

const EXPECT = '/usr/bin/expect';

export const skip = existsSync(EXPECT) ? false : `${EXPECT} is missing, and these tests need it to drive the wizard through a terminal`;

export const ENTER = '\\r';

export const DOWN = '\\033\\[B';

// A wait that times out fails the run, so a wizard that hangs fails the test instead of stalling it.
const SCRIPT_HEAD = `
set timeout 30
log_user 1
set stty_init "rows 40 cols 120"
proc wait_for {text} {
  expect {
    -ex $text {}
    timeout { puts stderr "TIMEOUT waiting for: $text"; exit 124 }
    eof { puts stderr "EOF waiting for: $text"; exit 125 }
  }
}
spawn bin/deploy
`;

const SCRIPT_TAIL = `
expect {
  eof {}
  timeout { puts stderr "TIMEOUT waiting for the wizard to exit"; exit 124 }
}
lassign [wait] pid spawn_id os_error status
exit $status
`;

// No pause before a key: a clack prompt reads keys before it draws its text (Prompt.prompt in @clack/core), deploy's
// [y/N] reads the terminal line by line, and keys sent at once are read in the order sent.
export function answer(prompt: string, ...keys: string[]): string {
  return [`wait_for {${prompt}}`, ...keys.map((key) => `send -- "${key}"`)].join('\n');
}

export const DEFAULT_SELECTIONS = [
  answer('What do you want to do?', ENTER),
  answer('Which components should deploy install?', ENTER),
  answer('Which agents?', ENTER),
  answer('Which models should the routing rules keep?', ENTER),
];

// The wizard runs `gh extension list`, and gh 2.102 writes $XDG_STATE_HOME/gh/device-id. That file
// is gh's, not deploy's, so it goes outside HOME and the HOME snapshots see only deploy's writes.
const GH_STATE = mkdtempSync(path.join(tmpdir(), 'ledger-gh-state-'));

after(() => rmSync(GH_STATE, { recursive: true, force: true }));

export function wizard(home: string, steps: string[]) {
  const result = spawnSync(EXPECT, ['-c', SCRIPT_HEAD + steps.join('\n') + SCRIPT_TAIL], {
    cwd: REPO,
    env: { ...process.env, HOME: home, GIT_CONFIG_GLOBAL: path.join(home, '.gitconfig'), XDG_STATE_HOME: GH_STATE },
    encoding: 'utf8',
    timeout: 120_000,
  });
  if (result.error) throw result.error;
  return { status: result.status, output: result.stdout + result.stderr };
}

/**
 * A HOME whose old task list names the .claude/ledger.md of a linked worktree of ~/repos/app, from before active records, and
 * with `markdown` a backlog ledger kept as Markdown, from before task records.
 */
export function homeWithUnmovedLedger(t: Parameters<typeof freshHome>[0], markdown = false): { home: string; app: string; file: string; markdownFile: string } {
  const home = fixtureHome(t);
  const app = repository(home, path.join(home, 'repos/app'));
  const folder = worktreeOf(app, 'task');
  git(home, app, 'worktree', 'add', '--quiet', '-b', 'me/task', folder);
  mkdirSync(path.join(folder, '.claude'));
  const file = path.join(folder, '.claude/ledger.md');
  writeFileSync(file, ledgerText({ slug: 'task' }));
  const entry = { repo: repoKeyOf(app), slug: 'task', path: file, branch: 'me/task', status: 'active', main: app, created: '2026-10-01T00:00:00.000Z', updated: '2026-10-01T00:00:00.000Z' };
  writeFileSync(path.join(home, '.claude/ledgers.json'), JSON.stringify([entry]));
  const backlog = fileStore(ledgerPaths(home)).backlog.repoLocation(repoKeyOf(app));
  const markdownFile = path.join(backlog, 'stray.md');
  if (markdown) {
    mkdirSync(backlog, { recursive: true });
    writeFileSync(markdownFile, ledgerText({ slug: 'stray', main: app }));
  }
  return { home, app, file, markdownFile };
}
