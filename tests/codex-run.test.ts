import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';

import { REPO } from './helpers.js';

const CODEX_RUN = path.join(REPO, 'bin/codex-run');

const FAKE_CODEX = `#!/bin/bash
case "$FAKE_CODEX" in
  answer) echo "args: $*"; echo "codex answer" ;;
  fail) for i in $(seq 1 50); do echo "line $i"; done; echo "something broke"; exit 3 ;;
  silent) exit 0 ;;
  stdin) echo "args: $*"; cat ;;
  brief) sleep 4; echo "survived" ;;
  sleep) touch "$(dirname "$0")/../codex-started"; sleep 60 ;;
  mark) touch "$(dirname "$0")/../codex-ran"; echo "ran" ;;
esac
`;

interface Sandbox {
  root: string;
  env: NodeJS.ProcessEnv;
  prompt: string;
}

function sandbox(t: TestContext, mode: string, prompt = 'Fix the bug.\n'): Sandbox {
  const root = mkdtempSync(path.join(tmpdir(), 'codex-run-test-'));
  const bin = path.join(root, 'bin');
  const runs = path.join(root, 'runs');
  mkdirSync(bin);
  mkdirSync(runs);
  writeFileSync(path.join(bin, 'codex'), FAKE_CODEX);
  chmodSync(path.join(bin, 'codex'), 0o755);
  const promptFile = path.join(root, 'prompt.md');
  writeFileSync(promptFile, prompt);
  t.after(() => {
    for (const pid of runPids(runs)) {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        // The run already ended.
      }
    }
    rmSync(root, { recursive: true, force: true });
  });
  return {
    root,
    prompt: promptFile,
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH ?? ''}`,
      TMPDIR: runs,
      FAKE_CODEX: mode,
      CODEX_RUN_POLL_SECONDS: '0.1',
      CODEX_RUN_WAIT_SECONDS: '20',
    },
  };
}

function runPids(runs: string): number[] {
  const found = spawnSync('find', [runs, '-name', 'pid'], { encoding: 'utf8' }).stdout.trim();
  // A zero or garbled pid would make process.kill(-pid) signal the test runner's own group.
  return found
    ? found
        .split('\n')
        .map((file) => Number(readFileSync(file, 'utf8').trim()))
        .filter((pid) => Number.isInteger(pid) && pid > 1)
    : [];
}

function codexRun(env: NodeJS.ProcessEnv, ...args: string[]) {
  return spawnSync(CODEX_RUN, args, { env, encoding: 'utf8', timeout: 30_000 });
}

function start(box: Sandbox, ...codexArgs: string[]): string {
  const result = codexRun(box.env, 'start', box.prompt, '--', ...codexArgs);
  assert.equal(result.status, 0, result.stderr);
  const dir = result.stdout.trim();
  assert.ok(existsSync(dir), `start printed an existing run directory: ${JSON.stringify(result.stdout)}`);
  return dir;
}

function pidOf(dir: string): number {
  return Number(readFileSync(path.join(dir, 'pid'), 'utf8').trim());
}

function statusBlock(stdout: string, state: string, exit: string, dir: string): void {
  assert.match(stdout, new RegExp(`^state: ${state}$`, 'm'));
  assert.match(stdout, new RegExp(`^exit: ${exit}$`, 'm'));
  assert.ok(stdout.split('\n').includes(`dir: ${dir}`), stdout);
  assert.match(stdout, /^--- output tail ---$/m);
}

test('a run that answers and exits 0 is done, and wait exits 0', (t) => {
  const box = sandbox(t, 'answer');
  const dir = start(box, 'exec', '-m', 'gpt-6.2-sol');
  const result = codexRun(box.env, 'wait', dir);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  statusBlock(result.stdout, 'done', '0', dir);
  assert.match(result.stdout, /^codex answer$/m);
});

test('a run that exits non-zero is failed, shows the exit status and the end of the output', (t) => {
  const box = sandbox(t, 'fail');
  const dir = start(box, 'exec');
  const result = codexRun(box.env, 'wait', dir);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  statusBlock(result.stdout, 'failed', '3', dir);
  assert.match(result.stdout, /^something broke$/m);
  assert.match(result.stdout, /^line 50$/m);
  assert.doesNotMatch(result.stdout, /^line 1$/m, 'only the end of a long output is shown');
});

test('a run that exits 0 with no output is failed', (t) => {
  const box = sandbox(t, 'silent');
  const dir = start(box, 'exec');
  const result = codexRun(box.env, 'wait', dir);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  statusBlock(result.stdout, 'failed', '0', dir);
});

test('a run whose process was killed is reported killed, without waiting for the cap', (t) => {
  const box = sandbox(t, 'sleep');
  const dir = start(box, 'exec');
  process.kill(-pidOf(dir), 'SIGKILL');
  const began = Date.now();
  const result = codexRun(box.env, 'wait', dir);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  statusBlock(result.stdout, 'killed', '-', dir);
  assert.ok(Date.now() - began < 10_000, 'wait returns once the process is gone');
});

test('Codex reads the prompt from stdin and sees its end', (t) => {
  const box = sandbox(t, 'stdin', 'Rename every widget.\nSecond line of the prompt.\n');
  const dir = start(box, 'exec', '-m', 'gpt-6.2-astra');
  const result = codexRun(box.env, 'wait', dir);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  statusBlock(result.stdout, 'done', '0', dir);
  assert.match(result.stdout, /^args: exec -m gpt-6\.2-astra -$/m);
  assert.match(result.stdout, /^Rename every widget\.$/m);
  assert.match(result.stdout, /^Second line of the prompt\.$/m);
});

test('a run survives the death of the shell that started it, and its whole process group', async (t) => {
  const box = sandbox(t, 'brief');
  const shell = spawn('bash', ['-c', `"${CODEX_RUN}" start "${box.prompt}" -- exec && sleep 60`], {
    env: box.env,
    detached: true,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const dir = await new Promise<string>((resolve, reject) => {
    let printed = '';
    shell.stdout.on('data', (chunk: Buffer) => {
      printed += chunk.toString();
      if (printed.includes('\n')) resolve(printed.trim());
    });
    shell.on('exit', () => reject(new Error(`the shell ended before start printed a directory: ${printed}`)));
  });
  assert.ok(shell.pid !== undefined);
  process.kill(-shell.pid, 'SIGKILL');
  assert.equal(existsSync(path.join(dir, 'done')), false, 'Codex was still running when the group was killed');

  const result = codexRun(box.env, 'wait', dir);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  statusBlock(result.stdout, 'done', '0', dir);
  assert.match(result.stdout, /^survived$/m);
});

test('a run still going at the cap is reported running, start returns at once, and wait exits 2', (t) => {
  const box = sandbox(t, 'sleep');
  const began = Date.now();
  const dir = start(box, 'exec');
  assert.ok(Date.now() - began < 5_000, 'start does not wait for Codex');
  const result = codexRun({ ...box.env, CODEX_RUN_WAIT_SECONDS: '1' }, 'wait', dir);
  assert.equal(result.status, 2, result.stdout + result.stderr);
  statusBlock(result.stdout, 'running', '-', dir);
});

test('a run whose pid now belongs to an unrelated live process is reported killed, not running', (t) => {
  const box = sandbox(t, 'answer');
  const dir = mkdtempSync(path.join(box.env.TMPDIR ?? tmpdir(), 'codex-run.'));
  const stranger = spawn('perl', ['-e', 'sleep 30', '--', `${dir}-copy`], { detached: true, stdio: 'ignore' });
  t.after(() => stranger.kill('SIGKILL'));
  assert.ok(stranger.pid !== undefined);
  writeFileSync(path.join(dir, 'prompt'), 'Fix the bug.\n');
  writeFileSync(path.join(dir, 'output'), '');
  writeFileSync(path.join(dir, 'lock'), '');
  writeFileSync(path.join(dir, 'pid'), `${stranger.pid}\n`);
  const result = codexRun({ ...box.env, CODEX_RUN_WAIT_SECONDS: '1' }, 'wait', dir);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  statusBlock(result.stdout, 'killed', '-', dir);
});

test('a run whose supervising shell died while Codex still runs is reported running', (t) => {
  const box = sandbox(t, 'sleep');
  const dir = start(box, 'exec');
  const started = path.join(box.root, 'codex-started');
  for (let i = 0; i < 100 && !existsSync(started); i++) spawnSync('sleep', ['0.05']);
  assert.ok(existsSync(started), 'fake Codex started');
  process.kill(pidOf(dir), 'SIGKILL');
  const result = codexRun({ ...box.env, CODEX_RUN_WAIT_SECONDS: '1' }, 'wait', dir);
  assert.equal(result.status, 2, result.stdout + result.stderr);
  statusBlock(result.stdout, 'running', '-', dir);
});

test('a run that wrote done but no exit status is failed, and wait still prints its state', (t) => {
  const box = sandbox(t, 'answer');
  const dir = mkdtempSync(path.join(box.root, 'runs', 'codex-run.'));
  writeFileSync(path.join(dir, 'prompt'), 'Fix the bug.\n');
  writeFileSync(path.join(dir, 'output'), 'partial\n');
  writeFileSync(path.join(dir, 'done'), '');
  const result = codexRun(box.env, 'wait', dir);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  statusBlock(result.stdout, 'failed', '\\?', dir);
});

test('wait never sleeps past its cap', (t) => {
  const box = sandbox(t, 'sleep');
  const dir = start(box, 'exec');
  const began = Date.now();
  const result = codexRun({ ...box.env, CODEX_RUN_WAIT_SECONDS: '1', CODEX_RUN_POLL_SECONDS: '0.7' }, 'wait', dir);
  const elapsed = Date.now() - began;
  assert.equal(result.status, 2, result.stdout + result.stderr);
  statusBlock(result.stdout, 'running', '-', dir);
  assert.ok(elapsed >= 900 && elapsed < 1_400, `wait took ${elapsed} ms with a 1 s cap`);
});

test('a dead run is reported killed while another wait probes its lock', async (t) => {
  const box = sandbox(t, 'answer');
  const dir = mkdtempSync(path.join(box.env.TMPDIR ?? tmpdir(), 'codex-run.'));
  writeFileSync(path.join(dir, 'prompt'), 'Fix the bug.\n');
  writeFileSync(path.join(dir, 'output'), '');
  writeFileSync(path.join(dir, 'lock'), '');
  const prober = spawn(
    'perl',
    ['-MFcntl=:flock', '-e', 'open(my $f, "<", $ARGV[0]) or die; flock($f, LOCK_SH) or die; $| = 1; print "locked\\n"; sleep 30', path.join(dir, 'lock')],
    { stdio: ['ignore', 'pipe', 'inherit'] },
  );
  t.after(() => prober.kill('SIGKILL'));
  await new Promise<void>((resolve, reject) => {
    prober.stdout.on('data', () => resolve());
    prober.on('exit', () => reject(new Error('the prober ended before it held the lock')));
  });
  const result = codexRun({ ...box.env, CODEX_RUN_WAIT_SECONDS: '1' }, 'wait', dir);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  statusBlock(result.stdout, 'killed', '-', dir);
});

/** Makes the launcher sleep before it starts the run. Returns a file it makes once the run has ended. */
function delayLauncher(box: Sandbox, seconds: number): string {
  const realPerl = spawnSync('bash', ['-c', 'command -v perl'], { encoding: 'utf8' }).stdout.trim();
  const ended = path.join(box.root, 'launcher-ended');
  writeFileSync(
    path.join(box.root, 'bin', 'perl'),
    `#!/bin/bash\ncase "$*" in *setsid*) sleep ${seconds}; "${realPerl}" "$@"; touch "${ended}"; exit ;; esac\nexec "${realPerl}" "$@"\n`,
  );
  chmodSync(path.join(box.root, 'bin', 'perl'), 0o755);
  return ended;
}

function startTooLate(box: Sandbox): string {
  const result = codexRun({ ...box.env, CODEX_RUN_START_SECONDS: '0.3' }, 'start', box.prompt, '--', 'exec');
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.equal(result.stdout, '');
  const cancelled = /the run was cancelled; see (.+)\/output$/m.exec(result.stderr);
  assert.ok(cancelled, result.stderr);
  return cancelled[1];
}

async function waitForFile(file: string, ms: number): Promise<void> {
  const until = Date.now() + ms;
  while (!existsSync(file)) {
    assert.ok(Date.now() < until, `${file} did not appear within ${ms} ms`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

test('a start that times out before the run begins cancels it, so Codex never runs', async (t) => {
  const box = sandbox(t, 'mark');
  delayLauncher(box, 1.5);
  const dir = startTooLate(box);
  assert.ok(existsSync(path.join(dir, 'claimed')), 'start claimed the run before it gave up');
  await new Promise((resolve) => setTimeout(resolve, 2_500));
  assert.equal(existsSync(path.join(box.root, 'codex-ran')), false, 'Codex ran after start gave up');
});

test('a run that wakes after start gave up loses the claim and ends without running Codex', async (t) => {
  const box = sandbox(t, 'mark');
  const ended = delayLauncher(box, 1.5);
  const dir = startTooLate(box);
  await waitForFile(ended, 10_000);
  assert.ok(existsSync(path.join(dir, 'lock')), 'the run woke up and took its lock');
  assert.equal(existsSync(path.join(dir, 'pid')), false, 'the run wrote pid');
  assert.equal(existsSync(path.join(dir, 'done')), false, 'the run wrote done');
  assert.equal(existsSync(path.join(box.root, 'codex-ran')), false, 'Codex ran after start gave up');
});

test('a missing or unknown subcommand, or missing arguments, print usage and exit 64', (t) => {
  const box = sandbox(t, 'answer');
  for (const args of [[], ['launch'], ['start'], ['start', box.prompt], ['start', box.prompt, '--'], ['start', box.prompt, 'exec'], ['wait']]) {
    const result = codexRun(box.env, ...args);
    assert.equal(result.status, 64, `codex-run ${args.join(' ')}: ${result.stderr}`);
    assert.match(result.stderr, /usage: codex-run/, `codex-run ${args.join(' ')}`);
    assert.equal(result.stdout, '', `codex-run ${args.join(' ')}`);
  }
});
