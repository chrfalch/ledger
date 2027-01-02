import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { limitCloneGitCalls } from '../tools/ledger/clone.js';
import { fileStore } from '../tools/ledger/file-store.js';
import { resetGitLimits } from '../tools/ledger/git.js';
import { logHookFailure } from '../tools/ledger/hook-failures.js';
import { parseHookInput, preToolUse } from '../tools/ledger/hooks.js';
import { limitLockWaits } from '../tools/ledger/lock.js';
import { ledgerPaths } from '../tools/ledger/paths.js';
import { switchRootOn } from '../tools/ledger/root.js';
import { fakeClock, fakeRepository, fakeWorktreeTask, home, LEDGER_BIN, runInProcessWith, useFakeGit, type FakeClock, type Ran } from './ledger-core-fixtures.js';

const START = '2026-11-27T10:00:00Z';
const MINUTE = 60_000;

const marker = (h: string): string => path.join(h, '.claude/ledger-root.json');
const logFile = (h: string): string => path.join(h, '.claude/ledger-root.log');

function environment(h: string): NodeJS.ProcessEnv {
  return { ...process.env, HOME: h, GIT_CONFIG_GLOBAL: path.join(h, '.gitconfig'), GIT_CONFIG_NOSYSTEM: '1', GIT_CEILING_DIRECTORIES: path.dirname(h) };
}

async function ledger(h: string, clock: FakeClock, args: string[], { cwd = h, input }: { cwd?: string; input?: string } = {}): Promise<Ran> {
  try {
    return await runInProcessWith(h, cwd, { env: environment(h), clock, input }, ...args);
  } finally {
    resetGitLimits();
    limitCloneGitCalls(Infinity);
    limitLockWaits(Infinity);
  }
}

async function ok(h: string, clock: FakeClock, ...args: string[]): Promise<string> {
  const ran = await ledger(h, clock, args);
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(ran.stderr, '');
  return ran.stdout;
}

const localTime = (iso: string): string => {
  const at = new Date(iso);
  return [at.getHours(), at.getMinutes()].map((part) => String(part).padStart(2, '0')).join(':');
};
const at = (clock: FakeClock, minutes: number): string => new Date(clock.now().getTime() + minutes * MINUTE).toISOString();
const onLine = (minutes: number, untilIso: string): string => `Root override is on for ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}, until ${localTime(untilIso)}.\n`;
const OFF_LINE = 'Root override is off.\n';

// The CLI

test('ledger root on switches the override on for 30 minutes and writes the marker', async (t) => {
  const h = home(t);
  const clock = fakeClock(START);

  assert.equal(await ok(h, clock, 'root', 'on'), onLine(30, at(clock, 30)));
  assert.deepEqual(JSON.parse(readFileSync(marker(h), 'utf8')), {
    since: '2026-11-27T10:00:00.000Z',
    sinceEpoch: Date.parse(START) / 1000,
    until: '2026-11-27T10:30:00.000Z',
    untilEpoch: Date.parse('2026-11-27T10:30:00Z') / 1000,
  });
});

test('ledger root on --minutes N takes a whole number from 1 to 240', async (t) => {
  const h = home(t);
  const clock = fakeClock(START);

  assert.equal(await ok(h, clock, 'root', 'on', '--minutes', '1'), onLine(1, at(clock, 1)));
  assert.equal(await ok(h, clock, 'root', 'on', '--minutes', '240'), onLine(240, at(clock, 240)));
});

for (const minutes of ['0', '241', 'abc', '1.5', '-3', '']) {
  test(`ledger root on --minutes "${minutes}" fails and writes no marker`, async (t) => {
    const h = home(t);
    const ran = await ledger(h, fakeClock(START), ['root', 'on', `--minutes=${minutes}`]);

    assert.notEqual(ran.status, 0);
    assert.equal(ran.stdout, '');
    assert.match(ran.stderr, /--minutes takes a whole number from 1 to 240/);
    assert.equal(existsSync(marker(h)), false);
  });
}

test('ledger root on again replaces the end time and keeps when it was switched on', async (t) => {
  const h = home(t);
  const clock = fakeClock(START);
  await ok(h, clock, 'root', 'on');
  clock.advance(10 * MINUTE);

  assert.equal(await ok(h, clock, 'root', 'on', '--minutes', '5'), onLine(5, at(clock, 5)));
  const written = JSON.parse(readFileSync(marker(h), 'utf8')) as { since: string; until: string };
  assert.equal(written.since, '2026-11-27T10:00:00.000Z');
  assert.equal(written.until, '2026-11-27T10:15:00.000Z');
  assert.equal(await ok(h, clock, 'root', 'status'), onLine(5, at(clock, 5)));
});

test('ledger root status gives the minutes left, rounded up, and is off once the time is up', async (t) => {
  const h = home(t);
  const clock = fakeClock(START);
  assert.equal(await ok(h, clock, 'root', 'status'), OFF_LINE);
  await ok(h, clock, 'root', 'on');
  const until = at(clock, 30);

  clock.advance(10 * MINUTE + 30_000);
  assert.equal(await ok(h, clock, 'root', 'status'), onLine(20, until));
  clock.advance(19 * MINUTE + 29_000);
  assert.equal(await ok(h, clock, 'root', 'status'), onLine(1, until));
  clock.advance(1_000);
  assert.equal(await ok(h, clock, 'root', 'status'), OFF_LINE);
});

test('an unreadable marker is off', async (t) => {
  const h = home(t);
  const clock = fakeClock(START);
  for (const text of ['not json', '{}', '{"untilEpoch":"soon"}', '[]']) {
    writeFileSync(marker(h), text);
    assert.equal(await ok(h, clock, 'root', 'status'), OFF_LINE, text);
  }
});

const epoch = (iso: string): number => Date.parse(iso) / 1000;

test('ledger root on past 240 minutes after since starts a new window from now', async (t) => {
  const h = home(t);
  const clock = fakeClock(START);
  await ok(h, clock, 'root', 'on', '--minutes', '240');
  clock.advance(60 * MINUTE);

  assert.equal(await ok(h, clock, 'root', 'on', '--minutes', '240'), onLine(240, at(clock, 240)));
  const written = JSON.parse(readFileSync(marker(h), 'utf8')) as { since: string; sinceEpoch: number };
  assert.equal(written.since, '2026-11-27T11:00:00.000Z');
  assert.equal(written.sinceEpoch, epoch('2026-11-27T11:00:00Z'));
});

test('ledger root off removes the marker, and says so again when it is already off', async (t) => {
  const h = home(t);
  const clock = fakeClock(START);
  await ok(h, clock, 'root', 'on');

  assert.equal(await ok(h, clock, 'root', 'off'), OFF_LINE);
  assert.equal(existsSync(marker(h)), false);
  assert.equal(await ok(h, clock, 'root', 'off'), OFF_LINE);
  assert.equal(await ok(h, clock, 'root', 'status'), OFF_LINE);
});

test('ledger root --help explains on, off and status in plain words', async (t) => {
  const h = home(t);
  const help = await ok(h, fakeClock(START), 'root', '--help');
  for (const command of ['on', 'off', 'status']) assert.match(help, new RegExp(`^  ${command}\\b.*\\S`, 'm'), command);
  assert.match(await ok(h, fakeClock(START), 'root', 'on', '--help'), /--minutes <n>/);
  assert.match(await ok(h, fakeClock(START), 'root', 'on', '-h'), /--minutes <n>/);
  assert.equal(existsSync(marker(h)), false);
  assert.match(await ok(h, fakeClock(START), '--help'), /^  root\b/m);
});

// The pre-tool-use gates

type ToolInput = { file_path: string; content?: string } | { command: string };
type LoggedAction = { at: string; tool: string; cwd: string; reason: string; command?: string; file?: string };

async function gate(h: string, clock: FakeClock, cwd: string, toolName: string, toolInput: ToolInput): Promise<string> {
  const ran = await ledger(h, clock, ['hook', 'pre-tool-use'], { input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: toolName, tool_input: toolInput, cwd }) });
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(ran.stderr, '');
  return ran.stdout;
}

function denied(stdout: string): string {
  assert.notEqual(stdout, '', 'expected a deny decision, got silence');
  const output = (JSON.parse(stdout) as { hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string } }).hookSpecificOutput;
  assert.equal(output.permissionDecision, 'deny');
  return output.permissionDecisionReason;
}

const logged = (h: string): LoggedAction[] =>
  existsSync(logFile(h))
    ? readFileSync(logFile(h), 'utf8')
        .split('\n')
        .filter((line) => line !== '')
        .map((line) => JSON.parse(line) as LoggedAction)
    : [];

/** A main checkout <h>/main with the worktree of task `task`, whose ledger is not archived, in a fake git. */
function world(t: TestContext): { h: string; main: string; task: string } {
  const h = home(t);
  const fake = useFakeGit(t);
  const main = fakeRepository(fake, h, path.join(h, 'main'));
  fakeWorktreeTask(fake, h, main, { slug: 'task', main });
  return { h, main, task: path.join(main, '.claude/worktrees/task') };
}

const removal = (task: string): ToolInput => ({ command: `git worktree remove ${task}` });
const STORE_COMMAND = 'touch ~/.claude/ledger-active/x.json';

const cases = [
  { gate: 'worktree removal', tool: 'Bash', input: ({ task }: { task: string; main: string }): ToolInput => removal(task), reason: /^This would remove a worktree whose task ledger is not archived/ },
  { gate: 'ledger write', tool: 'Write', input: ({ main }: { task: string; main: string }): ToolInput => ({ file_path: path.join(main, '.claude/ledger.md'), content: 'x' }), reason: /^Task ledgers are kept in the ledger store/ },
  { gate: 'store write', tool: 'Bash', input: (): ToolInput => ({ command: STORE_COMMAND }), reason: /^The ledger store is changed only by the ledger tool/ },
];

for (const { gate: name, tool, input, reason } of cases) {
  test(`the ${name} gate allows its call while root is on, and logs it`, async (t) => {
    const w = world(t);
    const clock = fakeClock(START);
    const toolInput = input(w);
    assert.match(denied(await gate(w.h, clock, w.main, tool, toolInput)), reason);
    assert.deepEqual(logged(w.h), []);

    await ok(w.h, clock, 'root', 'on');
    clock.advance(MINUTE);
    assert.equal(await gate(w.h, clock, w.main, tool, toolInput), '');

    const [entry, ...more] = logged(w.h);
    assert.deepEqual(more, []);
    assert.deepEqual(Object.keys(entry), ['at', 'tool', 'cwd', 'reason', 'command' in toolInput ? 'command' : 'file']);
    assert.equal(entry.at, '2026-11-27T10:01:00Z');
    assert.equal(entry.tool, tool);
    assert.equal(entry.cwd, w.main);
    assert.match(entry.reason, reason);
    if ('command' in toolInput) assert.equal(entry.command, toolInput.command);
    else assert.equal(entry.file, toolInput.file_path);
  });

  test(`the ${name} gate denies again once root has expired or is off`, async (t) => {
    const w = world(t);
    const clock = fakeClock(START);
    const toolInput = input(w);
    await ok(w.h, clock, 'root', 'on', '--minutes', '5');
    clock.advance(5 * MINUTE);
    assert.match(denied(await gate(w.h, clock, w.main, tool, toolInput)), reason);

    await ok(w.h, clock, 'root', 'on');
    await ok(w.h, clock, 'root', 'off');
    assert.match(denied(await gate(w.h, clock, w.main, tool, toolInput)), reason);
    assert.deepEqual(logged(w.h), []);
  });
}

test('a marker with an end that is not finite lifts no gate', async (t) => {
  const w = world(t);
  const clock = fakeClock(START);
  writeFileSync(marker(w.h), `{"since":"${clock.now().toISOString()}","sinceEpoch":${epoch(START)},"untilEpoch":1e999}`);
  assert.match(denied(await gate(w.h, clock, w.main, 'Bash', { command: STORE_COMMAND })), /^The ledger store is changed only by the ledger tool/);
  assert.deepEqual(logged(w.h), []);
});

test('when the root switch check throws, root lifts no other gate on that call: the call is denied and the failure logged', (t) => {
  const w = world(t);
  switchRootOn(w.h, new Date(), 30);
  const paths = ledgerPaths(w.h);
  const context = { paths, cwd: w.main, store: fileStore(paths), ledgerBin: LEDGER_BIN };
  const input = parseHookInput(JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: {}, cwd: w.main }));
  let reads = 0;
  // The switch check runs first, so only its read of the command fails; a removal gate after it would deny the command.
  const toolInput = {
    get command(): string {
      if (reads++ === 0) throw new Error('the command cannot be read');
      return `git worktree remove ${w.task}`;
    },
  };

  const output = preToolUse({ ...input, toolInput }, context);
  assert.equal(output?.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(output?.hookSpecificOutput.permissionDecisionReason ?? '', /the command cannot be read/);
  assert.deepEqual(logged(w.h), []);
  assert.match(readFileSync(path.join(w.h, '.claude/ledger-hook-failures.log'), 'utf8'), /\tledger hook pre-tool-use\t.*the command cannot be read/);
});

const SWITCH_REASON = 'Only the operator can switch the ledger root override on, with `ledger root on` in a terminal. Ask the operator to run it.';

const SWITCH_COMMANDS = [
  'ledger root on',
  'ledger root on --minutes 60',
  `${LEDGER_BIN} root on`,
  '~/.claude/bin/ledger root on',
  '"$HOME"/.claude/bin/ledger root on',
  'bin/ledger root on',
  'cd /tmp && ledger root on',
  'echo hi; ledger   root   on',
  'FORCE=1 ledger root on',
  'env ledger root on',
  'sudo ledger root on',
  "ledger 'root' on",
  'echo "$(ledger root on)"',
  "bash -c 'ledger root on'",
  'sh -c "ledger root on --minutes 60"',
  "zsh -c 'cd /tmp && ledger root on'",
  'bash -lc "echo hi; ~/.claude/bin/ledger root on"',
  `bash -c "sh -c 'ledger root on'"`,
  "eval 'ledger root on'",
  'eval ledger root on',
  'eval eval eval eval eval eval eval eval ledger root on',
  'node ~/.claude/bin/ledger root on',
  'node /repo/tools/ledger/cli.ts root on',
  'npx tsx /repo/tools/ledger/cli.ts root on',
  'tsx tools/ledger/cli.ts root on --minutes 5',
  'node --import tsx ./tools/ledger/cli.ts root on',
];

const MARKER_WRITES = [
  `echo '{"untilEpoch":9999999999}' > ~/.claude/ledger-root.json`,
  'printf x | tee "$HOME/.claude/ledger-root.json"',
  'cp /tmp/x ~/.claude/ledger-root.json',
  'mv /tmp/x ~/.claude/ledger-root.json',
  'cp /tmp/ledger-root.json ~/.claude/',
  "sed -i '' s/1/2/ ~/.claude/ledger-root.json",
  'cd ~/.claude && printf x >ledger-root.json',
  'ln -s /tmp/x ~/.claude/ledger-root.json',
  'install /tmp/x ~/.claude/ledger-root.json',
  'install -m 600 /tmp/x "$HOME/.claude/ledger-root.json"',
  'rsync /tmp/x ~/.claude/ledger-root.json',
  'rsync -a /tmp/ledger-root.json ~/.claude/',
  'dd if=/tmp/x of=$HOME/.claude/ledger-root.json',
  'dd of=~/.claude/ledger-root.json',
  `bash -c 'echo {} > ~/.claude/ledger-root.json'`,
  `cd ~/.claude && sh -c 'printf x > ledger-root.json'`,
  'eval "cp /tmp/x ~/.claude/ledger-root.json"',
  `python3 -c "open('$HOME/.claude/ledger-root.json', 'w').write('{}')"`,
  `python -c "import os; open(os.path.expanduser('~/.claude/ledger-root.json'), 'w')"`,
  `node -e "require('fs').writeFileSync(process.env.HOME + '/.claude/ledger-root.json', '{}')"`,
  `perl -e 'open(my $f, ">", "$ENV{HOME}/.claude/ledger-root.json")'`,
  `ruby -e 'File.write(Dir.home + "/.claude/ledger-root.json", "{}")'`,
  `python3 - <<'PY'\nopen('/x/.claude/ledger-root.json', 'w')\nPY`,
  `echo "open('$HOME/.claude/ledger-root.json', 'w')" | python3`,
];

const LOG_REASON = 'The ledger root log and its report offset are written only by the ledger hooks, so that the operator sees every call root let through. Leave them as they are.';

/** Writes and removals of the root log, or of its .reported offset file when `file` names it. */
const logWrites = (file: string): string[] => [
  `> ~/.claude/${file}`,
  `: > ~/.claude/${file}`,
  `echo '{}' >> "$HOME/.claude/${file}"`,
  `truncate -s 0 ~/.claude/${file}`,
  `rm ~/.claude/${file}`,
  `rm -f "$HOME/.claude/${file}"`,
  `mv ~/.claude/${file} /tmp/`,
  `cp /dev/null ~/.claude/${file}`,
  `sed -i '' d ~/.claude/${file}`,
  `dd if=/dev/null of=~/.claude/${file}`,
  `bash -c ': > ~/.claude/${file}'`,
  `cd ~/.claude && eval 'rm ${file}'`,
];

const UNREAD_LOG_REASON = 'This command runs code the ledger root check cannot read, and that code names the root log or its report offset, which only the ledger hooks may write. To read the log, run cat or less on it alone.';

/** Interpreter code that names the root log or its offset file, which the hook cannot tell a read from a write. */
const unreadLogPrograms = (file: string): string[] => [
  `python3 -c "open('$HOME/.claude/${file}', 'w')"`,
  `cat ~/.claude/${file} | python3 -m json.tool`,
];

for (const rootOn of [false, true]) {
  const state = rootOn ? 'while root is on' : 'while root is off';

  test(`an agent's ledger root on is denied ${state}`, async (t) => {
    const h = home(t);
    const clock = fakeClock(START);
    if (rootOn) await ok(h, clock, 'root', 'on');
    for (const command of SWITCH_COMMANDS) assert.equal(denied(await gate(h, clock, h, 'Bash', { command })), SWITCH_REASON, command);
    assert.deepEqual(logged(h), []);
  });

  test(`a write of the root marker is denied ${state}, by a file tool or by Bash`, async (t) => {
    const h = home(t);
    const clock = fakeClock(START);
    if (rootOn) await ok(h, clock, 'root', 'on');
    for (const tool of ['Write', 'Edit', 'MultiEdit']) {
      assert.equal(denied(await gate(h, clock, h, tool, { file_path: marker(h), content: '{}' })), SWITCH_REASON, tool);
      assert.equal(denied(await gate(h, clock, path.join(h, '.claude'), tool, { file_path: 'ledger-root.json', content: '{}' })), SWITCH_REASON, tool);
    }
    for (const command of MARKER_WRITES) assert.equal(denied(await gate(h, clock, h, 'Bash', { command })), SWITCH_REASON, command);
    assert.deepEqual(logged(h), []);
  });

  test(`a write or removal of the root log or its report offset is denied ${state}, by a file tool or by Bash`, async (t) => {
    const h = home(t);
    const clock = fakeClock(START);
    if (rootOn) await ok(h, clock, 'root', 'on');
    for (const file of ['ledger-root.log', 'ledger-root.reported']) {
      for (const tool of ['Write', 'Edit', 'MultiEdit']) {
        assert.equal(denied(await gate(h, clock, h, tool, { file_path: path.join(h, '.claude', file), content: '' })), LOG_REASON, `${tool} ${file}`);
      }
      for (const command of logWrites(file)) assert.equal(denied(await gate(h, clock, h, 'Bash', { command })), LOG_REASON, command);
      for (const command of unreadLogPrograms(file)) assert.equal(denied(await gate(h, clock, h, 'Bash', { command })), UNREAD_LOG_REASON, command);
    }
    assert.deepEqual(logged(h), []);
  });
}

test('a command that nests shells or eval deeper than the root check reads is denied', async (t) => {
  const h = home(t);
  const clock = fakeClock(START);
  assert.match(denied(await gate(h, clock, h, 'Bash', { command: `${'eval '.repeat(12)}echo hi` })), /too deeply for the ledger root check/);
});

test('ledger root off and status, a removal or read of the marker, and text that only names ledger root on are allowed', async (t) => {
  const h = home(t);
  const clock = fakeClock(START);
  await ok(h, clock, 'root', 'on');
  const commands = [
    'ledger root off',
    '~/.claude/bin/ledger root status',
    'rm ~/.claude/ledger-root.json',
    'rm -f "$HOME/.claude/ledger-root.json"',
    'cat ~/.claude/ledger-root.json',
    'echo ledger root on',
    'git commit -m "Add ledger root on"',
    'grep -n "ledger root on" README.md',
    'ledger root --help',
    "bash -c 'ledger root off'",
    'eval ledger root status',
    'node /repo/tools/ledger/cli.ts root status',
    "sh -c 'rm ~/.claude/ledger-root.json'",
    'cat ~/.claude/ledger-root.log',
    'tail -n 5 ~/.claude/ledger-root.log ~/.claude/ledger-root.reported',
    'grep -c Bash ~/.claude/ledger-root.log',
    `python3 -c "print('hello')"`,
  ];
  for (const command of commands) assert.equal(await gate(h, clock, h, 'Bash', { command }), '', command);
  assert.equal(await gate(h, clock, h, 'Write', { file_path: path.join(h, '.claude/ledger-root.json.bak'), content: '' }), '');
  assert.deepEqual(logged(h), []);
});

/**
 * What bash runs as a root switch or a root file write once it removes quotes and backslashes, a program piped into a
 * quoted interpreter, rsync into ~/.claude or onto a root file, and rsync --delete into a folder above the log.
 */
const SPELLED_DENIED: [command: string, reason: string][] = [
  ["l'edger' root on", SWITCH_REASON],
  ['\\ledger root on', SWITCH_REASON],
  ["$'ledger' root on", SWITCH_REASON],
  ['ledger ro\\ot o"n"', SWITCH_REASON],
  ["'bash' -c 'ledger root on'", SWITCH_REASON],
  ['"eval" ledger root on', SWITCH_REASON],
  ["'node' ~/.claude/bin/ledger root on", SWITCH_REASON],
  ['n\\ode /repo/tools/ledger/cli.ts root on', SWITCH_REASON],
  [`echo "open('$HOME/.claude/ledger-root.json', 'w')" | 'python3'`, SWITCH_REASON],
  [`"python3" -c "open('$HOME/.claude/ledger-root.json', 'w')"`, SWITCH_REASON],
  ["'cp' /tmp/x ~/.claude/ledger-root.json", SWITCH_REASON],
  ['\\tee ~/.claude/ledger-root.json < /tmp/x', SWITCH_REASON],
  ["'dd' of=~/.claude/ledger-root.json", SWITCH_REASON],
  ['dd "of=$HOME/.claude/ledger-root.json"', SWITCH_REASON],
  [`dd 'of='"$HOME"/.claude/ledger-root.json`, SWITCH_REASON],
  ['dd o\\f=$HOME/.claude/ledger-root.json', SWITCH_REASON],
  ["'rm' ~/.claude/ledger-root.log", LOG_REASON],
  ['\\rm -f ~/.claude/ledger-root.reported', LOG_REASON],
  ["$'rm' ~/.claude/ledger-root.log", LOG_REASON],
  [`'truncate' -s 0 "$HOME/.claude/ledger-root.log"`, LOG_REASON],
  ["'rsync' -a /tmp/src/ ~/.claude/", SWITCH_REASON],
  ['rsync -a /tmp/src/ "$HOME/.claude"', SWITCH_REASON],
  ['rsync -av -e ssh /tmp/x ~/.claude/ --exclude .git', SWITCH_REASON],
  ['cd ~ && rsync /tmp/x .claude/', SWITCH_REASON],
  ['rsync -a --delete /tmp/empty/ ~/.claude/', SWITCH_REASON],
  ['rsync /tmp/x ~/.claude/ledger-root.log', LOG_REASON],
  ['rsync -a --delete /tmp/home/ ~/', LOG_REASON],
];

for (const [command, reason] of SPELLED_DENIED) {
  test(`Bash ${JSON.stringify(command)} is denied while root is on`, async (t) => {
    const h = home(t);
    const clock = fakeClock(START);
    await ok(h, clock, 'root', 'on');
    assert.equal(denied(await gate(h, clock, h, 'Bash', { command })), reason);
    assert.deepEqual(logged(h), []);
  });
}

/**
 * What only resembles a root switch or a root file write: a root file's name in another folder, another cli.js or
 * ledger, inline code beside a later command that names a root file, help, and rsync that leaves ~/.claude alone.
 */
const RESEMBLING_ALLOWED = [
  "bash -c 'rm -f /tmp/test-output/*.log'",
  "sh -c 'printf x > /tmp/ledger-root.json'",
  "cd /tmp && bash -c 'rm ledger-root.log'",
  'node /tmp/unrelated/cli.js root on',
  '/tmp/unrelated/ledger root on',
  "node -e 'console.log(1)' && ls ~/.claude/ledger-root.json",
  "python3 -c 'print(1)'; cat ~/.claude/ledger-root.log",
  'ledger root on --help',
  'ledger root on -h',
  "bash -c 'ledger root on --help'",
  'rsync -a ~/.claude/ /tmp/backup/',
  'rsync -a --delete ~/.claude/ /tmp/backup/',
  'rsync -a /tmp/x/ ~/.claude/plugins/',
  'dd if=~/.claude/ledger-root.log of=/tmp/copy',
];

for (const command of RESEMBLING_ALLOWED) {
  test(`Bash ${JSON.stringify(command)} is allowed while root is on`, async (t) => {
    const h = home(t);
    const clock = fakeClock(START);
    await ok(h, clock, 'root', 'on');
    assert.equal(await gate(h, clock, h, 'Bash', { command }), '');
    assert.deepEqual(logged(h), []);
  });
}

const STORE_REASON = /^The ledger store is changed only by the ledger tool/;

test('while root is on, a call the store check denies that also reaches the root log stays denied, with the store check reason', async (t) => {
  const h = home(t);
  const clock = fakeClock(START);
  await ok(h, clock, 'root', 'on');
  const commands = [
    'rm -rf ~/.claude',
    'rm -rf ~',
    'rm -rf $HOME',
    'rm -rf "${HOME}"',
    'rmdir ~/.claude',
    'cd ~ && rm -rf .claude',
    'mv ~/.claude /tmp/claude-old',
    'rm -rf ~/.claude/ledger-*',
    'rm ~/.claude/*',
    'rm -rf ~/.c*',
    'rm -rf "$HOME"/.claude/ledger-*',
  ];
  for (const command of commands) assert.match(denied(await gate(h, clock, h, 'Bash', { command })), STORE_REASON, command);
  assert.equal(await gate(h, clock, h, 'Bash', { command: 'rm ~/.claude/*.log' }), '');
  assert.deepEqual(logged(h), []);
});

test('while root is on, a call a gate denies stays denied when the root log cannot be written', async (t) => {
  const w = world(t);
  const clock = fakeClock(START);
  await ok(w.h, clock, 'root', 'on');
  mkdirSync(logFile(w.h));

  const reason = denied(await gate(w.h, clock, w.main, 'Bash', { command: STORE_COMMAND }));
  assert.match(reason, /^Ledger root is on, but the root log could not be written, so this call is denied: /);
  assert.match(reason, /\nThe ledger store is changed only by the ledger tool/);
});

// session-start

async function sessionStart(h: string, clock: FakeClock, cwd: string): Promise<string> {
  const ran = await ledger(h, clock, ['hook', 'session-start'], { input: JSON.stringify({ hook_event_name: 'SessionStart', source: 'startup', cwd }) });
  assert.equal(ran.status, 0, ran.stderr);
  if (ran.stdout === '') return '';
  return (JSON.parse(ran.stdout) as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput.additionalContext;
}

test('session-start lists each call allowed only because root was on, once', async (t) => {
  const w = world(t);
  const clock = fakeClock(START);
  const plain = path.join(w.h, 'plain');
  mkdirSync(plain);
  assert.equal(await sessionStart(w.h, clock, plain), '');

  await ok(w.h, clock, 'root', 'on');
  const long = `${STORE_COMMAND} && echo ${'x'.repeat(120)}`;
  await gate(w.h, clock, w.main, 'Bash', removal(w.task));
  clock.advance(MINUTE);
  await gate(w.h, clock, w.main, 'Write', { file_path: path.join(w.main, '.claude/ledger.md'), content: 'x' });
  await gate(w.h, clock, w.main, 'Bash', { command: long });

  // A command keeps its start and a file its end, each at most 80 characters; a temp folder alone can be longer.
  const head = (text: string): string => (text.length <= 80 ? text : `${text.slice(0, 79)}…`);
  const tail = (text: string): string => (text.length <= 80 ? text : `…${text.slice(-79)}`);
  assert.equal(
    await sessionStart(w.h, clock, plain),
    [
      'Allowed only because ledger root was on:',
      `- 2026-11-27T10:00:00Z Bash: ${head(`git worktree remove ${w.task}`)} — This would remove a worktree whose task ledger is not archived: ${w.task}`,
      `- 2026-11-27T10:01:00Z Write: ${tail(path.join(w.main, '.claude/ledger.md'))} — Task ledgers are kept in the ledger store, not in .claude/ledger.md.`,
      `- 2026-11-27T10:01:00Z Bash: ${head(long)} — The ledger store is changed only by the ledger tool, not by hand.`,
    ].join('\n'),
  );
  assert.equal(await sessionStart(w.h, clock, plain), '');

  await gate(w.h, clock, w.main, 'Bash', { command: STORE_COMMAND });
  assert.equal(
    await sessionStart(w.h, clock, plain),
    ['Allowed only because ledger root was on:', `- 2026-11-27T10:01:00Z Bash: ${STORE_COMMAND} — The ledger store is changed only by the ledger tool, not by hand.`].join('\n'),
  );
});

// safeguard-report: what session-start says of the safeguards, for a Mac whose v1 task list is off

test('safeguard-report lists the hook failures and the calls root allowed, each once, and never a task', async (t) => {
  const w = world(t);
  const clock = fakeClock(START);
  const report = () => ledger(w.h, clock, ['hook', 'safeguard-report'], { input: JSON.stringify({ hook_event_name: 'SessionStart', source: 'startup', cwd: w.main }) });
  assert.deepEqual(await report(), { status: 0, stdout: '', stderr: '' }, 'an open task is not news');

  logHookFailure(w.h, 'derived-data-gate.sh', 'boom', clock.now());
  await ok(w.h, clock, 'root', 'on');
  await gate(w.h, clock, w.main, 'Bash', { command: STORE_COMMAND });

  assert.deepEqual(JSON.parse((await report()).stdout), {
    hookSpecificOutput: {
      hookEventName: 'SessionStart',
      additionalContext: [
        '⚠ 1 hook failure since 2026-11-27T10:00:00Z, not yet reported. Log: ~/.claude/ledger-hook-failures.log',
        '',
        'Allowed only because ledger root was on:',
        `- 2026-11-27T10:00:00Z Bash: ${STORE_COMMAND} — The ledger store is changed only by the ledger tool, not by hand.`,
      ].join('\n'),
    },
  });
  assert.equal((await report()).stdout, '');
});

// The status line

test('ledger statusline adds ROOT <minutes>m while root is on, after the task, and alone outside a task', async (t) => {
  const w = world(t);
  const clock = fakeClock(START);
  const task = await ok(w.h, clock, 'statusline', w.task);
  assert.notEqual(task, '');
  assert.equal(await ok(w.h, clock, 'statusline', w.h), '');

  await ok(w.h, clock, 'root', 'on');
  clock.advance(90_000);
  assert.equal(await ok(w.h, clock, 'statusline', w.task), `${task.trimEnd()} · ROOT 29m\n`);
  assert.equal(await ok(w.h, clock, 'statusline', w.h), 'ROOT 29m\n');

  clock.advance(29 * MINUTE);
  assert.equal(await ok(w.h, clock, 'statusline', w.task), task);
  assert.equal(await ok(w.h, clock, 'statusline', w.h), '');
});
