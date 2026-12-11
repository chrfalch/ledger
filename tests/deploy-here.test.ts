import assert from 'node:assert/strict';
import { lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { deployHere, deployHereWithoutClaude } from './deploy-here.js';
import { DEPLOY } from './deploy-shared.js';
import { freshHome, run, runWithoutClaude } from './helpers.js';
import { git, home as fixtureHome, ledgerText, repository, worktreeOf } from './ledger-core-fixtures.js';

type Ran = { status: number | null; stdout: string; stderr: string };

/** What a run printed and left in `home`, with `home` and the times it wrote, in a backup folder name or a log, written alike. */
function outcome(home: string, { status, stdout, stderr }: Ran) {
  const plain = (text: string): string =>
    text
      .replaceAll(home, '<home>')
      .replaceAll(encodeURIComponent(home), '<home>')
      .replace(/deploy-\d{4}-\d{2}-\d{2}-\d{6}/g, 'deploy-<time>')
      .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/g, '<time>');
  const files: Record<string, string> = {};
  const visit = (directory: string): void => {
    for (const name of readdirSync(directory).sort()) {
      const entry = path.join(directory, name);
      const stat = lstatSync(entry);
      const key = plain(path.relative(home, entry));
      if (stat.isSymbolicLink()) files[key] = `link ${plain(readlinkSync(entry))}`;
      else if (stat.isDirectory()) visit(entry);
      else files[key] = plain(readFileSync(entry, 'utf8'));
    }
  };
  visit(home);
  return { status, stdout: plain(stdout), stderr: plain(stderr), files };
}

/** A HOME whose old task list names the .claude/ledger.md of a linked worktree, which a deploy moves into the ledger store. */
function homeWithUnmovedLedger(t: TestContext): string {
  const home = fixtureHome(t);
  const app = repository(home, path.join(home, 'repos/app'));
  const folder = worktreeOf(app, 'task');
  git(home, app, 'worktree', 'add', '--quiet', '-b', 'me/task', folder);
  mkdirSync(path.join(folder, '.claude'));
  const file = path.join(folder, '.claude/ledger.md');
  writeFileSync(file, ledgerText({ slug: 'task' }));
  const entry = { repo: 'x', slug: 'task', path: file, branch: 'me/task', status: 'active', main: app, created: '2026-10-01T00:00:00.000Z', updated: '2026-10-01T00:00:00.000Z' };
  writeFileSync(path.join(home, '.claude/ledgers.json'), JSON.stringify([entry]));
  return home;
}

const cases: [string, (t: TestContext) => string, string[], boolean][] = [
  ['a dry run', freshHome, ['--dry-run'], true],
  ['a deploy, with the mods it installs through claude and the ledger it runs', freshHome, ['--no-codex'], true],
  ['an unknown agent, which fails', freshHome, ['--agents', 'nobody'], true],
  ['--migrate, which moves a ledger through bin/ledger', homeWithUnmovedLedger, ['--migrate'], false],
];

for (const [name, makeHome, args, withClaude] of cases) {
  test(`deploy in this process prints, exits and writes as bin/deploy does: ${name}`, (t) => {
    const [spawnedHome, hereHome] = [makeHome(t), makeHome(t)];
    const spawned = withClaude ? run(spawnedHome, DEPLOY, ...args) : runWithoutClaude(spawnedHome, DEPLOY, ...args);
    const here = withClaude ? deployHere(hereHome, ...args) : deployHereWithoutClaude(hereHome, ...args);
    assert.deepEqual(outcome(hereHome, here), outcome(spawnedHome, spawned));
  });
}

test('deploy in this process leaves the environment, working folder, exit code and output streams of this process as they were', (t) => {
  const before = { env: { ...process.env }, cwd: process.cwd(), exitCode: process.exitCode, stdout: process.stdout.write, stderr: process.stderr.write };
  deployHere(freshHome(t), '--agents', 'nobody');
  deployHere(freshHome(t), '--dry-run');
  assert.deepEqual({ env: { ...process.env }, cwd: process.cwd(), exitCode: process.exitCode, stdout: process.stdout.write, stderr: process.stderr.write }, before);
});
