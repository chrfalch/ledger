import assert from 'node:assert/strict';
import { lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { runLedger } from '../tools/deploy.js';
import { deployHere, deployHereWith, deployHereWithoutClaude, ledgerWorker } from './deploy-here.js';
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
      .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/g, '<time>')
      // A git reflog line's time: the two runs can fall in different seconds.
      .replace(/> \d{9,} [+-]\d{4}(?=[\t\n])/g, '> <time>');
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

test('deploy in this process leaves the environment, working folder, stdin, exit code, output streams and commands of this process as they were', (t) => {
  const state = () => ({
    env: { ...process.env },
    cwd: process.cwd(),
    stdin: Object.getOwnPropertyDescriptor(process, 'stdin'),
    exitCode: process.exitCode,
    stdout: process.stdout.write,
    stderr: process.stderr.write,
  });
  const before = state();
  deployHere(freshHome(t), '--agents', 'nobody');
  deployHere(freshHome(t), '--dry-run');
  const broken = deployHereWith(freshHome(t), { ledger: () => { throw new Error('the ledger broke'); } }, '--migrate');
  assert.deepEqual({ status: broken.status, stderr: broken.stderr }, { status: 1, stderr: 'the ledger broke\n' });
  assert.deepEqual(state(), before);
  // Deploy runs bin/ledger as a command again: the worker would answer with no pid.
  assert.notEqual(runLedger(freshHome(t), ['--help']).pid, 0);
});

const STUB_LEDGER = new URL('./fixtures/ledger-worker-stub.mjs', import.meta.url).href;

for (const [how, reason] of [['exit', /the ledger worker exited/], ['throw', /the stub ledger threw/]] as const) {
  test(`a ledger worker that stops in a command (${how}) fails that command at once, and the next command gets a fresh worker`, async (t) => {
    const ledger = ledgerWorker({ module: STUB_LEDGER, timeoutMs: 20_000 });
    const home = freshHome(t);
    assert.equal(ledger(home, ['first']).stdout, 'ran first\n');
    const start = performance.now();
    assert.throws(() => ledger(home, [how]), reason);
    assert.equal(ledger(home, ['next']).stdout, 'ran next\n');
    assert.ok(performance.now() - start < 10_000, `took ${Math.round(performance.now() - start)} ms`);
    // The stopped worker's own error event reaches this thread after the calls. Unheard, it would fail the test file.
    await new Promise((resolve) => setImmediate(resolve));
  });
}
