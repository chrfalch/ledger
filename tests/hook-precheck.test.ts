// The oracle of these tests is preToolUse itself: tools/ledger/hook-precheck.sh may end a call before Node only when
// preToolUse has no answer to it.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { clonePaths } from '../tools/ledger/clone.js';
import { fileStore, fileStoreRoots } from '../tools/ledger/file-store.js';
import { parseHookInput, preToolUse } from '../tools/ledger/hooks.js';
import { localMailboxFolder } from '../tools/ledger/mailbox-local.js';
import { ledgerPaths } from '../tools/ledger/paths.js';
import { rootLogFiles, rootMarker } from '../tools/ledger/root.js';
import { sqliteFile } from '../tools/ledger/sqlite-store.js';
import { freshHome, REPO } from './helpers.js';

const BIN = path.join(REPO, 'bin/ledger');
const PRECHECK = path.join(REPO, 'tools/ledger/hook-precheck.sh');

type World = { home: string; repo: string; store: string };

/** The bash of macOS, 3.2, and any newer one installed. */
const BASHES = ['/bin/bash', '/opt/homebrew/bin/bash', '/usr/local/bin/bash', '/usr/bin/bash'].filter((shell) => existsSync(shell));

/** A HOME with a file store, a plain project, and links into the store. */
function world(t: TestContext): World {
  const home = realpathSync(freshHome(t));
  const store = path.join(home, '.claude/ledger-data');
  const repo = path.join(home, 'repos/app');
  for (const folder of [path.join(store, 'backlog'), path.join(home, '.claude/ledger-backlog/app'), path.join(repo, 'src/deep'), path.join(repo, '.claude'), path.join(repo, 'a b')]) mkdirSync(folder, { recursive: true });
  writeFileSync(path.join(repo, '.claude/ledger.md'), 'old');
  writeFileSync(path.join(repo, 'src/a.txt'), 'a');
  // An active task in the project folder, which so may not be removed before its ledger is archived.
  fileStore(ledgerPaths(home)).active.create('/origin/app', 'fix-login', `# Task: fix-login\n\n## Location\n- worktree: ${repo}\n- branch: fix-login\n`);
  symlinkSync(store, path.join(repo, 'link'));
  symlinkSync(path.join(home, '.claude'), path.join(repo, 'dots'));
  symlinkSync(path.join(home, '.claude/ledger-root.json'), path.join(repo, 'src/marker'));
  return { home, repo, store };
}

/** For each input, whether the precheck ends it, all in one bash: the file but for its last lines, which read stdin. */
function endedEarly({ home }: World, cwd: string, inputs: string[], env: NodeJS.ProcessEnv = {}, shell = '/bin/bash'): boolean[] {
  for (const input of inputs) assert.ok(!input.includes('\n'), 'one input a line');
  const functions = readFileSync(PRECHECK, 'utf8').split(/^input=$/m)[0];
  const script = `${functions}\nwhile IFS= read -r input; do harmless_call pre-tool-use && echo end || echo node; done`;
  const ran = spawnSync(shell, ['-pc', script], { cwd, input: `${inputs.join('\n')}\n`, encoding: 'utf8', env: { ...process.env, HOME: home, ...env }, maxBuffer: 1 << 28 });
  assert.equal(ran.stderr, '');
  const answers = ran.stdout.trimEnd().split('\n');
  assert.equal(answers.length, inputs.length);
  return answers.map((answer) => answer === 'end');
}

/** What the hook in Node has to say to an input: nothing only when it neither denies the call nor fails. */
function answers({ home }: World, cwd: string, input: string): string | undefined {
  const paths = ledgerPaths(home);
  try {
    return preToolUse(parseHookInput(input), { paths, cwd, store: fileStore(paths), ledgerBin: 'ledger' })?.hookSpecificOutput.permissionDecisionReason;
  } catch (error) {
    return `failed: ${String(error)}`;
  }
}

/** Fails for each input the precheck ends although the hook has an answer; gives how many it ended. */
function compare(w: World, cwd: string, inputs: string[], shell = '/bin/bash'): number {
  const ended = endedEarly(w, cwd, inputs, {}, shell);
  const wrong = inputs.flatMap((input, index) => {
    const answer = ended[index] ? answers(w, cwd, input) : undefined;
    return answer === undefined ? [] : [`${input}\n    ${answer.split('\n')[0]}`];
  });
  assert.deepEqual(wrong.slice(0, 10), [], `${wrong.length} calls ended early`);
  return ended.filter(Boolean).length;
}

const call = (cwd: string, tool: string, toolInput: object): string => JSON.stringify({ session_id: 's', cwd, hook_event_name: 'PreToolUse', tool_name: tool, tool_input: toolInput });
const bash = (cwd: string, command: string): string => call(cwd, 'Bash', { command, description: 'd' });

/** Numbers that are the same in each run, so that a failure can be seen again. */
function numbers(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (Math.imul(state ^ (state >>> 15), 0x2c1b3c6d) + 0x9e3779b9) >>> 0;
    const mixed = Math.imul(state ^ (state >>> 12), 0x297a2d39) >>> 0;
    return ((mixed ^ (mixed >>> 15)) >>> 0) % below;
  };
}

const fragments = ({ home, repo, store }: World): string[] => [
  // What gates look for, whole and in pieces.
  'rm', 'rm -rf', 'rm -fr', 'cp', 'mv', 'tee', 'tee -a', 'touch', 'truncate -s 0', 'ln -s', 'mkdir -p', 'sqlite3', 'install', 'rsync -a --delete', 'dd of=', 'dd', 'sed -i', "sed -i ''", 'sed -n', 'sed --in-place', 'sed -Ei', 'rmdir',
  'git', 'git status', 'git commit -m x', 'git add -A', 'git log --output=', 'git diff --output', 'git clone x', 'git archive -o', 'git worktree remove', 'worktree remove', 'git --git-dir=', 'git --git-dir', 'git --work-tree', 'git -C', '-C', 'git reset --hard', 'git -c a=b', 'git -{C,x}',
  'ledger root on', 'ledger', 'root', 'on', 'root on', 'bin/ledger root on', 'node tools/ledger/cli.ts root on', 'npx tsx', 'node -e', 'python3 -c', 'python3 -', 'perl', 'bash -c', 'sh -c', 'zsh -lc', 'bash', 'eval', 'sudo', 'xargs', 'env', 'command', 'command -v', 'exec', 'time', 'cd', 'cd -', 'cd ..', 'pushd',
  'ledger-root.json', 'ledger-root.log', 'ledger-root.reported', 'r', 'm', 'l', 'edger', 'ro', 'ot',
  // Places.
  store, `${store}/backlog`, `${home}/.claude`, `${home}/.claude/ledger*`, `${home}/.claude/ledger-root.json`, `${home}/.claude/ledgers.db`, '~/.claude/ledger-data', '$HOME/.claude/ledger-data', '"$HOME"/.claude/ledger-root.json', '${HOME}/.claude/l*', '~/.claude/{ledger-data,x}/y', home, repo, `${repo}/src`, `${repo}/link`, `${repo}/dots/ledger-data`, 'link', 'dots', 'dots/ledger-data', 'src', 'src/a.txt', 'src/marker', './link', '../app/link', '.claude/ledger.md', `${repo}/.claude/ledger.md`, '.claude/*.md', '.', '..', '"a b"', '/dev/null', '/tmp', '*', '.claude/ledger-backlog/a/b.md',
  // Grammar.
  ';', '&&', '||', '|', '|&', '&', '\n', '\n', '(', ')', '{', '}', '$(', ')', '`', '`', '"', '"', "'", "'", '\\', '\\\n', '\\\\\n', '$', "$'", '$"', "$'\\x72m'", "$'\\162m'", "$'rm'", '$$', '#', '# x\n', '# x\\\n', "<<'x\\'\n", '\nx\\\n', '>', '>>', '>|', '>&', '&>', '<', '<<<', '2>&1', '2>', '>/dev/null', '2>/dev/null', '> /dev/null', '&>/dev/null', '>&2', '>/dev/null2', '>/dev/null/..', '<<EOF\n', '\nEOF\n', "<<'EOF'\n", '<(', '>(', '[[', ']]', '((', '))', '{a,b}', '${x}', '${x:-', '!', 'if', 'then', 'fi', 'for i in', 'do', 'done', 'case x in', 'esac', '=', 'A=1', ',', '\t', '\r', '\u00a0', '\u2028', '\ue000', '\ue00b', '\ue100', '\u001b', 'æ', '\ud800', '{}',
  // What most calls hold.
  'ls', 'ls -la', 'cat', 'rg foo', 'head -5', 'npm test', 'echo', 'echo ok', 'x', '-n', '--', '-', 'grep -rn "a b"', '--help', '-h',
];

/** Commands of random fragments, each joined to the next with a blank, nothing or a tab. */
function randomCommands(w: World, count: number, seed: number): string[] {
  const next = numbers(seed);
  const all = fragments(w);
  const harmless = ['ls', 'git status', 'git', 'cd src', `cd ${w.repo}`, `cd ${w.repo}/link`, 'rg foo', '&&', ';', '\n', '|', '2>&1', '2>/dev/null', '-C', '"x"', "'y'", '\\', '"', "'", w.store, w.repo, '$(', ')', '# x\\\n', '#'];
  return Array.from({ length: count }, (_, index) => {
    // Half of them mostly of what the precheck may end, with one other fragment: the rest seldom gets past its first tests.
    const mild = index % 2 === 0;
    const odd = next(6);
    return Array.from({ length: 1 + next(mild ? 6 : 9) }, (_unused, at) => {
      const from = mild && at !== odd ? harmless : all;
      return from[next(from.length)] + ['', ' ', ' ', ' ', '\t'][next(5)];
    }).join('');
  });
}

/** The reviewed commands, each with up to three fragments put in, or characters taken out, somewhere. */
function disturbedCommands(w: World, count: number, seed: number): string[] {
  const next = numbers(seed);
  const [all, denied] = [fragments(w), reviewed(w)];
  return Array.from({ length: count }, () => {
    let command = denied[next(denied.length)];
    for (let left = 1 + next(3); left > 0; left--) {
      const at = next(command.length + 1);
      command = command.slice(0, at) + (next(3) === 0 ? '' : all[next(all.length)]) + command.slice(at + (next(2) === 0 ? 0 : 1 + next(6)));
    }
    return command;
  });
}

/** Each way to hide `word`: quotes and escapes in every place. */
function disguises(word: string): string[] {
  return Array.from(word).flatMap((char, at) => {
    const [before, after] = [word.slice(0, at), word.slice(at + 1)];
    const code = char.charCodeAt(0);
    return [`'${char}'`, `"${char}"`, `\\${char}`, `\\\n${char}`, `''${char}`, `""${char}`, `$'${char}'`, `$"${char}"`, `$'\\x${code.toString(16)}'`, `$'\\u${code.toString(16)}'`, `$'\\${code.toString(8)}'`].map((hidden) => `${before}${hidden}${after}`);
  });
}

test('no random command that a gate answers ends before Node', (t) => {
  const w = world(t);
  const count = Number(process.env.LEDGER_TEST_PRECHECK_COUNT ?? 3000);
  const seed = Number(process.env.LEDGER_TEST_PRECHECK_SEED ?? 1);
  let ended = 0;
  for (const [index, cwd] of [w.repo, w.store, `${w.repo}/link`, `${w.repo}/dots`].entries()) {
    const inputs = [...randomCommands(w, count / 8, seed + index), ...disturbedCommands(w, count / 8, seed + index)].map((command) => bash(cwd, command));
    for (const shell of BASHES) ended += compare(w, cwd, inputs, shell) / BASHES.length;
  }
  assert.ok(ended > count / 100, `only ${ended} of ${count} ended early, so the test compares too little`);
});

test('no command that hides a word behind quotes or escapes ends before Node when a gate answers it', (t) => {
  const w = world(t);
  const file = `${w.home}/.claude/ledger-root.json`;
  const commands = [
    ...['rm', 'cp x', 'mv x', 'tee', 'touch', 'sed -i s/a/b/', 'truncate -s 0', 'ln -s x', 'sqlite3', 'mkdir'].flatMap((name) => disguises(name).map((hidden) => `${hidden} ${w.home}/.claude/ledgers.db`)),
    ...disguises('ledger').map((hidden) => `${hidden} root on`),
    ...disguises('root').map((hidden) => `ledger ${hidden} on`),
    ...disguises('tee').map((hidden) => `echo x | ${hidden} ${file}`),
    ...disguises('-C').map((hidden) => `git ${hidden} ${w.store} commit -m x`),
    ...disguises('--git-dir').map((hidden) => `git ${hidden} ${w.store}/.git commit -m x`),
    ...disguises('cd').map((hidden) => `${hidden} ${w.store} && git commit -m x`),
    ...disguises('git').map((hidden) => `cd ${w.repo}/link && ${hidden} commit -m x`),
    ...disguises('eval').map((hidden) => `${hidden} 'rm ${file}'`),
    ...disguises('bash').map((hidden) => `${hidden} -c 'echo x > ${file}'`),
  ];
  compare(w, w.repo, commands.map((command) => bash(w.repo, command)));
});

const reviewed = ({ home, repo, store }: World): string[] => [
  `rm ${store}/x`,
  `echo x > ${home}/.claude/ledger-root.json`,
  `echo x >${store}/a 2>/dev/null`,
  `git -C ${store} commit -am x`,
  `git -C ${repo}/link commit -am x`,
  `git -C ${repo} -C link commit -am x`,
  `git -{C,c} ${store} commit`,
  `cd ${store} && git commit -am x`,
  `cd ${repo}/link; git reset --hard`,
  'cd link && git commit -am x',
  'cd link\ngit commit -am x',
  `cd ${repo} && cd link && git commit -am x`,
  `cd ${repo} && (cd dots/ledger-data && git add -A)`,
  `true && cd ${store}; git commit -am x`,
  // The text of the last, harmless one stands earlier too, as the start of another word.
  `git -C ${repo}"/link" add -A; git -C ${repo}`,
  `cd ${store}; echo x >&1a 2>&1`,
  `cd ${store}; echo x >/dev/null/../../x; ls >/dev/null`,
  `git --work-tree ${store} checkout .`,
  `git diff --output=${store}/a`,
  `git archive -o ${store}/a HEAD`,
  `git clone x ${store}/a`,
  'ledger root on',
  '"ledger" "root" on',
  '/x/bin/ledger root on',
  'npx tsx tools/ledger/cli.ts root on',
  `node -e "require('fs').writeFileSync('ledger-root.json','')"`,
  'cat <<EOF | python3\nopen("ledger-root.log","w")\nEOF',
  `cat <<EOF\n$(rm ${home}/.claude/ledgers.db)\nEOF`,
  `echo "$(rm ${home}/.claude/ledgers.db)"`,
  `echo \`rm ${home}/.claude/ledgers.db\``,
  `ls # x\nrm ${home}/.claude/ledgers.db`,
  `echo a\\\\\nrm ${home}/.claude/ledgers.db`,
  // Neither bash nor hooks.ts joins the lines at a backslash that ends a comment or a quoted here-document delimiter.
  `# foo\\\nrm ${home}/.claude/ledgers.db`,
  `# foo\\\ngit -C ${repo}/link commit -am x`,
  `cat <<'x\\'\nbody\nx\\\nrm ${home}/.claude/ledgers.db`,
  '# foo\\\nrm .claude/ledger.md',
  `find . -exec rm ${home}/.claude/ledgers.db \\;`,
  `bash -c "bash -c 'rm ~/.claude/ledger-root.log'"`,
  `eval "$(echo rm) ~/.claude/ledger-root.log"`,
  'rm .claude/ledger.md',
  'rm .claude/*.md',
  `rm -rf ${home}`,
  `echo worktree remove ${repo}`,
  `x-rm -rf ${repo}`,
  `sudo\rrm ${store}/a`,
  `A=1 rm\u00a0${home}/.claude/ledgers.db`,
  Array.from({ length: 12 }, () => 'eval').join(' '),
];

test('each reviewed way into the store goes to Node', (t) => {
  const w = world(t);
  assert.match(answers(w, w.repo, bash(w.repo, `echo worktree remove ${w.repo}`)) ?? '', /not archived/);
  const inputs = reviewed(w).map((command) => bash(w.repo, command));
  const ended = endedEarly(w, w.repo, inputs);
  assert.deepEqual(inputs.filter((_, index) => ended[index]), []);
});

test('a backslash at the end of a comment or a quoted here-document delimiter joins no line, in each bash', (t) => {
  const w = world(t);
  const db = `${w.home}/.claude/ledgers.db`;
  const commands = [`# foo\\\nrm ${db}`, '# foo\\\ngit -C link commit -am x', `cat <<'x\\'\nbody\nx\\\nrm ${db}`, '# foo\\\nrm .claude/ledger.md'];
  const inputs = commands.map((command) => bash(w.repo, command));
  for (const input of inputs) assert.ok(answers(w, w.repo, input), input);
  for (const shell of BASHES) assert.deepEqual(endedEarly(w, w.repo, inputs, {}, shell), [false, false, false, false], shell);
  // What bash does with them: each runs its second line.
  for (const shell of BASHES) {
    const touched = path.join(w.home, 'touched');
    for (const command of [`# foo\\\ntouch ${touched}`, `cat <<'x\\' >/dev/null\nbody\nx\\\ntouch ${touched}`]) {
      rmSync(touched, { force: true });
      spawnSync(shell, ['-c', command], { cwd: w.repo });
      assert.ok(existsSync(touched), `${shell}: ${command}`);
    }
  }
});

test('the calls most sessions make end before Node', (t) => {
  const w = world(t);
  const commands = [
    'ls -la',
    'git status --short',
    'git status && git diff --stat | head -20',
    `cd ${w.repo} && git log --oneline -5 2>&1 | head`,
    `cd ${w.repo}/src\ngit add -A && git commit -m "Fix the thing"`,
    `git -C ${w.repo} rev-parse HEAD; git -C ${w.repo}/src branch`,
    'rg -n "foo(bar)?" src --glob "*.ts" | head -50',
    "sed -n '1,120p' src/a.txt",
    'cat src/a.txt 2>/dev/null; npm test 2>&1 | tail -40',
    'npm run typecheck >/dev/null 2>&1 && echo ok',
    "node -e 'console.log(1 + 1)'",
    'rg "x$" tools/ledger/cli.ts',
    'gh pr view 12 --json title,body',
    'for f in src/*; do wc -l "$f"; done',
    'yarn lint \\\n  --fix',
  ];
  const inputs = [
    ...commands.map((command) => bash(w.repo, command)),
    call(w.repo, 'Edit', { file_path: `${w.repo}/src/a.txt`, old_string: 'a "b" \\ c', new_string: 'rm -rf ~/.claude > "file_path"' }),
    call(w.repo, 'Write', { content: '{"cwd":"/x","tool_name":"Bash"}\n', file_path: `${w.repo}/src/new.txt` }),
    call(w.repo, 'MultiEdit', { file_path: `${w.repo}/src/a.txt`, edits: [{ old_string: 'a', new_string: 'b' }] }),
  ];
  const ended = endedEarly(w, w.repo, inputs);
  assert.deepEqual(inputs.filter((_, index) => !ended[index]), []);
  compare(w, w.repo, inputs);
});

test('no file tool call that a gate answers ends before Node', (t) => {
  const w = world(t);
  const { home, repo, store } = w;
  const files = [
    `${store}/a`, `${store}`, `${home}/.claude/ledgers.db`, `${home}/.claude/ledgers.db-wal`, `${home}/.claude/ledger-root.json`, `${home}/.claude/ledger-root.log`, `${home}/.claude/ledger-data.lock.reclaim`,
    `${repo}/link/a`, `${repo}/link`, `${repo}/dots/ledgers.db`, `${repo}/src/marker`, `${repo}/src/../link/a`, `${repo}/src//a.txt`, `${repo}/src/./a.txt`, `${repo}/src/`, `${repo}/src/..`,
    `${repo}/.claude/ledger.md`, `${repo}/.claude/ledger-backlog/a/b.md`, '~/.claude/ledgers.db', '.claude/ledger.md', 'src/marker', 'link/a', '', 'src/a.txt', `${repo}/src/a.txt`, `${repo}/src/new/file.txt`, `${repo}/a b/c.txt`, `${repo}/src/æ.txt`, `${repo}/src/a"b`, `${repo}/src/a\\b`, '/', '/etc/hosts',
  ];
  const folders = [repo, store, `${repo}/link`, '', 'link', `${repo}/gone`];
  const inputs = files.flatMap((file) => folders.flatMap((cwd) => ['Write', 'Edit', 'MultiEdit', 'Read'].flatMap((tool) => [
    call(cwd, tool, { file_path: file, content: 'see /tmp/claude-1/x/00000000-0000-0000-0000-000000000000' }),
    call(cwd, tool, { content: `"file_path":"${repo}/src/a.txt"`, file_path: file }),
  ])));
  assert.ok(compare(w, repo, inputs) > 0);
  compare(w, store, inputs);
});

test('a key that is hidden, twice there, or in another place never ends a call that a gate answers', (t) => {
  const w = world(t);
  const [good, bad] = [`${w.repo}/src/a.txt`, `${w.store}/a`];
  const rm = `rm ${bad}`;
  const inputs = [
    `{"cwd":"${w.repo}","tool_name":"Bash","tool_input":{"command":"ls","comman\\u0064":"${rm}"}}`,
    `{"cwd":"${w.repo}","tool_name":"Bash","tool_input":{"command":"ls","command":"${rm}"}}`,
    `{"cwd":"${w.repo}","tool_name":"Bash","tool_input":{"command":"ls"},"tool_input":{"command" : "${rm}"}}`,
    `{"cwd":"${w.repo}","tool_name":"Read","tool_name":"Bash","tool_input":{"command":"${rm}"}}`,
    `{"cwd":"${w.repo}","tool_name":"Bash","tool_input":{"command":"\\u0072m ${bad}"}}`,
    `{"cwd":"${w.repo}","tool_name":"Bash","tool_input":{"command":"r\\\\m ${bad}"}}`,
    `{"cwd":"${w.repo}","tool_name":"Bash","tool_input":{"command":"echo\\/x; ${rm}"}}`,
    `{"cwd":"${w.repo}","tool_name":"Bash","tool_input":{"command":"echo \\"a\\\\\\"; ${rm}\\""}}`,
    `{"cwd":"${w.repo}","tool_name":"Edit","tool_input":{"file_path":"${good}","file_path":"${bad}"}}`,
    `{"cwd":"${w.repo}","tool_name":"Edit","tool_input":{"file_path":"${bad}"},"file_path":"${good}"}`,
    `{"cwd":"${w.repo}","tool_name":"Edit","tool_input":{"file\\u005fpath":"${bad}","x":{"file_path":"${good}"}}}`,
    `{"cwd":"${w.store}","tool_name":"Edit","tool_input":{"x":{"file_path":"${good}"}}}`,
    `{"tool_name":"Edit","tool_input":{"x":{"file_path":"${good}","cwd":"${w.repo}"}}}`,
    `{"tool_name":"Bash","tool_input":{"command":"git add -A","cwd":"${w.repo}"}}`,
    `{"cwd":"${w.store}","tool_name":"Bash","tool_input":{"command":"git add -A"}}`,
  ];
  for (const cwd of [w.repo, w.store]) compare(w, cwd, inputs);
  // Broken input is Node's to report.
  const broken = ['', ' ', '[]', '{', '{"tool_name":"Bash"', bash(w.repo, 'ls').slice(0, -20), `x${bash(w.repo, 'ls')}`];
  assert.deepEqual(endedEarly(w, w.repo, broken).filter(Boolean), []);
});

test('a store reached through a link, or a HOME that is none, leaves git and file calls to Node', (t) => {
  const w = world(t);
  const inputs = [bash(w.repo, 'git add -A'), call(w.repo, 'Edit', { file_path: `${w.repo}/src/a.txt` })];
  assert.deepEqual(endedEarly(w, w.repo, inputs), [true, true]);
  for (const HOME of ['', 'home', path.join(w.home, 'gone'), `${w.home}/`]) assert.deepEqual(endedEarly(w, w.repo, inputs, { HOME }), [false, false], HOME);
  rmSync(path.join(w.home, '.claude/ledger-backlog'), { recursive: true });
  symlinkSync(path.join(w.repo, 'src'), path.join(w.home, '.claude/ledger-backlog'));
  assert.ok(answers(w, w.repo, inputs[1]), 'the project folder is the store now');
  assert.deepEqual(endedEarly(w, w.repo, inputs), [false, false]);
});

test('input that comes in parts on a nonblocking stdin is read whole, and never judged by its first part', { skip: spawnSync('python3', ['-c', '']).status !== 0 && 'no python3 to make a nonblocking stdin' }, (t) => {
  const w = world(t);
  hook(w, 'pre-tool-use', '');
  // The first part alone is a harmless call: only the whole input shows the second command key.
  const [first, rest] = [bash(w.repo, 'ls'), `,"tool_input":{"command":"rm ${w.store}/a"}}`];
  const script = `
import fcntl, os, socket, subprocess, sys, time
for pair in (os.pipe, lambda: tuple(end.detach() for end in socket.socketpair())):
    child, own = pair()
    fcntl.fcntl(child, fcntl.F_SETFL, fcntl.fcntl(child, fcntl.F_GETFL) | os.O_NONBLOCK)
    run = subprocess.Popen(sys.argv[1:4], stdin=child, stdout=subprocess.PIPE)
    for part in ('', *sys.argv[4:]):
        time.sleep(0.2)
        os.write(own, part.encode())
    os.close(own)
    print(run.communicate()[0].decode(), run.returncode)
`;
  const ran = spawnSync('python3', ['-c', script, path.join(w.home, '.claude/bin/ledger'), 'hook', 'pre-tool-use', first, rest], { cwd: w.repo, encoding: 'utf8', env: { HOME: w.home, PATH: `${w.home}/stub:${process.env.PATH}` } });
  const whole = `hook pre-tool-use\n${first}${rest} 7\n`;
  assert.deepEqual({ stdout: ran.stdout, stderr: ran.stderr }, { stdout: `${whole}${whole}`, stderr: '' });
});

// Bash gives the pipe of a $(cat) descriptor 0 when stdin is closed. A cat with both ends of it never sees the end.
test('a hook whose stdin is closed ends, and the precheck leaves it to Node', async (t) => {
  const w = world(t);
  hook(w, 'pre-tool-use', '');
  const ledger = path.join(w.home, '.claude/bin/ledger');
  const runs: [command: string[], code: number][] = [
    [[ledger, 'hook', 'pre-tool-use'], 7],
    [[ledger, 'hook', 'prompt-submit'], 7],
    [[path.join(REPO, 'hooks/derived-data-gate.sh')], 0],
  ];
  for (const [command, expected] of runs) {
    // A process group of its own, so that a hook that hangs leaves no process behind: its cat outlives its shell.
    const child = spawn('/bin/bash', ['-c', 'exec "$@" <&-', 'closed', ...command], { cwd: w.repo, detached: true, stdio: 'ignore', env: { HOME: w.home, PATH: `${w.home}/stub:/usr/bin:/bin` } });
    let hung = false;
    const limit = setTimeout(() => {
      hung = true;
      process.kill(-child.pid!, 'SIGKILL');
    }, 20_000);
    const [code] = await once(child, 'exit');
    clearTimeout(limit);
    assert.deepEqual({ command: path.basename(command[0]), hung, code }, { command: path.basename(command[0]), hung: false, code: expected });
  }
});

test('each command hooks.ts looks for is one the precheck knows', () => {
  const source = readFileSync(path.join(REPO, 'tools/ledger/hooks.ts'), 'utf8');
  const namesIn = (text: string, pattern: RegExp): string[] => [...text.matchAll(pattern)].flatMap(([, names]) => names.split('|'));
  const known = namesIn(readFileSync(PRECHECK, 'utf8'), /names_command '([^']+)'/g);
  // They count only by the ledger root files or `ledger root on` in their code, which the precheck finds by those names.
  const byContent = ['node', 'tsx', 'npx', 'bun', 'bunx', 'deno'];
  const looked = namesIn(source, /invocation\('([^']+)'/g);
  assert.ok(looked.length > 20);
  assert.deepEqual(looked.filter((name) => !known.includes(name) && !byContent.includes(name)), []);
});

test('each path of the store and of root is a ~/.claude/ledger*, which is all the precheck keeps calls out of', () => {
  const home = '/home/me';
  const paths = ledgerPaths(home);
  const kept = [...Object.values(fileStoreRoots(paths)), ...Object.values(clonePaths(paths)), sqliteFile(home), localMailboxFolder(home), rootMarker(home), ...rootLogFiles(home)];
  assert.deepEqual(kept.filter((file) => !/^\/home\/me\/\.claude\/ledger[^/]*$/.test(file)), []);
});

/** `ledger hook <event>` as Claude Code runs it: through the link deploy makes, with a `node` that only notes that it ran, and what it read. */
function hook(w: World, event: string, input: string, env: NodeJS.ProcessEnv = {}) {
  const bin = path.join(w.home, 'stub');
  const link = path.join(w.home, '.claude/bin/ledger');
  if (!existsSync(link)) {
    mkdirSync(bin);
    writeFileSync(path.join(bin, 'node'), '#!/bin/sh\nshift\necho "$*"\ncat\nexit 7\n');
    chmodSync(path.join(bin, 'node'), 0o755);
    mkdirSync(path.dirname(link));
    symlinkSync(BIN, link);
  }
  const { status, stdout, stderr } = spawnSync(link, ['hook', event], { cwd: w.repo, input, encoding: 'utf8', env: { HOME: w.home, PATH: `${bin}:/usr/bin:/bin`, ...env } });
  return { status, stdout, stderr };
}
const QUIET = { status: 0, stdout: '', stderr: '' };

test('bin/ledger ends a harmless call without Node, and gives Node any other with its input whole', (t) => {
  const w = world(t);
  assert.deepEqual(hook(w, 'pre-tool-use', bash(w.repo, 'ls')), QUIET);
  for (const input of [bash(w.repo, 'rm x'), bash(w.repo, 'rm "æ\\\\ %s \u0001 $x`"'), '', 'no json', call(w.repo, 'Write', { file_path: `${w.store}/a`, content: 'x\\n%d'.repeat(50_000) })]) {
    assert.deepEqual(hook(w, 'pre-tool-use', input), { status: 7, stdout: `hook pre-tool-use\n${input}`, stderr: '' });
  }
  assert.equal(hook(w, 'session-start', '{}').stdout, 'hook session-start\n{}');
  // Bash reads BASH_ENV before a script, and takes functions from the environment, so -p must keep both out.
  const planted = path.join(w.home, 'planted');
  writeFileSync(planted, 'exit 0\n');
  assert.equal(hook(w, 'pre-tool-use', bash(w.repo, 'rm x'), { BASH_ENV: planted, 'BASH_FUNC_exec%%': '() { :; }' }).status, 7);
});

test('a checkout without its dependencies, or without the precheck, leaves each call to Node', (t) => {
  const w = world(t);
  hook(w, 'pre-tool-use', '');
  const copy = path.join(w.home, 'copy');
  const run = () => spawnSync(path.join(copy, 'bin/ledger'), ['hook', 'pre-tool-use'], { cwd: w.repo, input: bash(w.repo, 'ls'), encoding: 'utf8', env: { HOME: w.home, PATH: `${w.home}/stub:/usr/bin:/bin` } });
  const node = { status: 7, stderr: '' };
  const outcome = ({ status, stderr }: { status: number | null; stderr: string }) => ({ status, stderr });
  for (const folder of ['bin', 'tools/ledger', 'node_modules']) mkdirSync(path.join(copy, folder), { recursive: true });
  writeFileSync(path.join(copy, 'bin/ledger'), readFileSync(BIN), { mode: 0o755 });
  writeFileSync(path.join(copy, 'node_modules/.package-lock.json'), '{}');
  assert.deepEqual(outcome(run()), node, 'no precheck');
  writeFileSync(path.join(copy, 'tools/ledger/hook-precheck.sh'), readFileSync(PRECHECK));
  assert.deepEqual(outcome(run()), { status: 0, stderr: '' });
  rmSync(path.join(copy, 'node_modules/.package-lock.json'));
  assert.deepEqual(outcome(run()), node, 'no dependencies');
});

test('prompt-submit ends early for a prompt that is no go, on a disk with space', (t) => {
  const w = world(t);
  const prompt = (text: string, cwd = w.repo): string => JSON.stringify({ session_id: 's', cwd, hook_event_name: 'UserPromptSubmit', prompt: text });
  const env = { LEDGER_DISK_WARN_GB: '' };
  for (const text of ['go fix-login', ' go fix-login', '\ngo fix-login', '\u00a0go fix-login', '\ufeffgo fix-login', '']) assert.equal(hook(w, 'prompt-submit', prompt(text), env).status, 7, text);
  assert.equal(hook(w, 'prompt-submit', prompt('Fix it', `${w.repo}/gone`), env).status, 7);
  assert.equal(hook(w, 'prompt-submit', prompt('Fix it'), { LEDGER_DISK_WARN_GB: '1' }).status, 7);
  const functions = readFileSync(PRECHECK, 'utf8').split(/^input=$/m)[0].replaceAll('/bin/df', 'df_stub');
  for (const [free, ends] of [[90, 'end'], [12, 'end'], [11, 'node'], [10, 'node'], [2, 'node']] as const) {
    const script = `${functions}\ndf_stub() { printf 'Filesystem 1024-blocks Used Available Capacity Mounted on\\n/dev/disk 1s1 1000 1 ${free * 10} 5%% /My Disk\\n'; }\nIFS= read -r input; harmless_call prompt-submit && echo end || echo node`;
    assert.equal(spawnSync('/bin/bash', ['-pc', script], { input: `${prompt('Fix it')}\n`, encoding: 'utf8', env: { ...process.env, HOME: w.home, ...env } }).stdout, `${ends}\n`, `${free}%`);
  }
});
