import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { test, type TestContext } from 'node:test';

import { DeployError, detectT3, parseDeployArguments } from '../tools/deploy.js';
import { fileStore } from '../tools/ledger/file-store.js';
import { ledgerPaths } from '../tools/ledger/paths.js';
import { freshHome, REPO, run, runWithoutClaude, snapshot } from './helpers.js';
import { git, home as fixtureHome, ledgerText, repoKeyOf, repository, worktreeOf } from './ledger-core-fixtures.js';

const DEPLOY = [path.join(REPO, 'bin/deploy')] as const;

test('plain deploy links the ledger and codex-run terminal commands', (t) => {
  const home = freshHome(t);
  const result = run(home, DEPLOY);
  assert.equal(result.status, 0, result.stderr);
  const command = path.join(home, '.local/bin/ledger');
  assert.ok(lstatSync(command).isSymbolicLink());
  assert.equal(readlinkSync(command), path.join(REPO, 'bin/ledger'));
  assert.equal(readlinkSync(path.join(home, '.local/bin/codex-run')), path.join(REPO, 'bin/codex-run'));
});

test('--dry-run names the ledger terminal link without creating it', (t) => {
  const home = freshHome(t);
  const result = run(home, DEPLOY, '--dry-run');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /link\s+~\/\.local\/bin\/ledger/);
  assert.equal(existsSync(path.join(home, '.local/bin/ledger')), false);
});

test('deploy reports a missing terminal command directory on PATH', (t) => {
  const home = freshHome(t);
  const directory = path.join(home, '.local/bin');
  for (const dry of [false, true]) {
    for (const suffix of [undefined, directory, `${directory}///`]) {
      const searchPath = (process.env.PATH ?? '').split(':')
        .filter((entry) => entry.replace(/\/+$/, '') !== directory);
      if (suffix !== undefined) searchPath.push(suffix);
      const result = spawnSync(DEPLOY[0], dry ? ['--dry-run'] : [], {
        cwd: REPO,
        env: { ...process.env, HOME: home, PATH: searchPath.join(':'), GIT_CONFIG_GLOBAL: path.join(home, '.gitconfig') },
        encoding: 'utf8',
      });
      assert.equal(result.status, 0, result.stderr);
      if (suffix === undefined) {
        assert.match(result.stdout, /^path\s+~\/\.local\/bin is not on PATH; add to your shell profile: export PATH="\$HOME\/\.local\/bin:\$PATH"$/m);
      } else assert.doesNotMatch(result.stdout, /not on PATH/);
    }
  }
});

test('--revert removes the ledger and codex-run terminal links', (t) => {
  const home = freshHome(t);
  assert.equal(run(home, DEPLOY).status, 0);
  const command = path.join(home, '.local/bin/ledger');
  assert.ok(lstatSync(command).isSymbolicLink());
  assert.ok(lstatSync(path.join(home, '.local/bin/codex-run')).isSymbolicLink());
  const result = run(home, DEPLOY, '--revert');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(lstatSync(command, { throwIfNoEntry: false }), undefined);
  assert.equal(lstatSync(path.join(home, '.local/bin/codex-run'), { throwIfNoEntry: false }), undefined);
});

test('ledger ownership: own file survives revert when the prompt is declined', async (t) => {
  if (process.platform !== 'darwin') return t.skip('requires macOS script');
  const home = freshHome(t);
  const command = path.join(home, '.local/bin/ledger');
  mkdirSync(path.dirname(command), { recursive: true });
  writeFileSync(command, 'MINE\n');

  // script rejects Node's socket stdio, so cat gives it plain pipes on both sides.
  const child = spawn('/bin/sh', ['-c', 'cat | script -q /dev/null "$0" --no-codex | cat', DEPLOY[0]], {
    cwd: REPO,
    env: { ...process.env, HOME: home, GIT_CONFIG_GLOBAL: path.join(home, '.gitconfig') },
  });
  let stdout = '';
  let answered = false;
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    stdout += chunk;
    if (!answered && stdout.includes('[y/N]')) {
      answered = true;
      child.stdin.end('N\n');
    }
  });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('deploy prompt timed out after 60 seconds'));
    }, 60_000);
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('close', () => {
      clearTimeout(timer);
      resolve();
    });
  });
  assert.ok(stdout.includes('[y/N]'), 'the ownership prompt appeared');
  let manifest = '';
  try {
    manifest = readFileSync(path.join(home, '.claude/.ledger-manifest'), 'utf8');
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
  }
  assert.ok(!manifest.includes(command), 'declined own file must not be in the manifest');
  const reverted = run(home, DEPLOY, '--revert');
  assert.equal(reverted.status, 0, reverted.stderr);
  assert.ok(lstatSync(command).isFile());
  assert.equal(readFileSync(command, 'utf8'), 'MINE\n');
});

test('ledger ownership: nonterminal deploy refuses a foreign symlink', (t) => {
  const home = freshHome(t);
  const command = path.join(home, '.local/bin/ledger');
  const target = path.join(home, 'foreign-ledger');
  mkdirSync(path.dirname(command), { recursive: true });
  writeFileSync(target, 'FOREIGN\n');
  symlinkSync(target, command);

  const refused = run(home, DEPLOY);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /--force/);
  assert.equal(readlinkSync(command), target);
});

test('--dry-run after a filtered deploy does not report selected rules as removed', (t) => {
  const home = freshHome(t);
  const deployed = run(home, DEPLOY, '--no-codex');
  assert.equal(deployed.status, 0, deployed.stderr);

  const dry = run(home, DEPLOY, '--dry-run');
  assert.equal(dry.status, 0, dry.stderr);
  assert.doesNotMatch(dry.stdout, /^remove/m);
});

test('ledger ownership: first deploy accepts a symlink through a repo alias', (t) => {
  const home = freshHome(t);
  const alias = path.join(home, 'repo-alias');
  const command = path.join(home, '.local/bin/ledger');
  symlinkSync(REPO, alias, 'dir');
  mkdirSync(path.dirname(command), { recursive: true });
  symlinkSync(path.join(alias, 'bin/ledger'), command);

  const deployed = run(home, DEPLOY);
  assert.equal(deployed.status, 0, deployed.stderr);
  assert.equal(readlinkSync(command), path.join(REPO, 'bin/ledger'));
});

test('ledger ownership: dry-run reports REPLACE for a foreign symlink', (t) => {
  const home = freshHome(t);
  const command = path.join(home, '.local/bin/ledger');
  const target = path.join(home, 'foreign-ledger');
  mkdirSync(path.dirname(command), { recursive: true });
  writeFileSync(target, 'FOREIGN\n');
  symlinkSync(target, command);

  const dry = run(home, DEPLOY, '--dry-run');
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /^REPLACE\s+~\/\.local\/bin\/ledger/m);
});

test('ledger ownership: force backs up a foreign symlink before replacing it', (t) => {
  const home = freshHome(t);
  const command = path.join(home, '.local/bin/ledger');
  const target = path.join(home, 'foreign-ledger');
  mkdirSync(path.dirname(command), { recursive: true });
  writeFileSync(target, 'FOREIGN\n');
  symlinkSync(target, command);

  const forced = run(home, DEPLOY, '--force');
  assert.equal(forced.status, 0, forced.stderr);
  assert.equal(readlinkSync(command), path.join(REPO, 'bin/ledger'));
  const backups = path.join(home, '.claude/backups');
  assert.ok(existsSync(backups), 'creates a backup directory');
  assert.ok(readdirSync(backups).some((deployment) => {
    if (!deployment.startsWith('deploy-')) return false;
    const saved = path.join(backups, deployment, '.local/bin/ledger');
    return lstatSync(saved, { throwIfNoEntry: false })?.isSymbolicLink()
      && readlinkSync(saved) === target;
  }), 'preserves the original symlink target in the backup');
});

test('ledger ownership: previous manifest permits silent symlink replacement', (t) => {
  const home = freshHome(t);
  const command = path.join(home, '.local/bin/ledger');
  mkdirSync(path.dirname(command), { recursive: true });
  symlinkSync(path.join(home, 'old-repo/bin/ledger'), command);
  writeFileSync(path.join(home, '.claude/.ledger-manifest'), `${command}\n`);

  const deployed = run(home, DEPLOY);
  assert.equal(deployed.status, 0, deployed.stderr);
  assert.doesNotMatch(deployed.stdout, /\[y\/N\]/);
  assert.equal(readlinkSync(command), path.join(REPO, 'bin/ledger'));
  const backups = path.join(home, '.claude/backups');
  assert.ok(!existsSync(backups) || readdirSync(backups).every((deployment) =>
    lstatSync(path.join(backups, deployment, '.local/bin/ledger'), { throwIfNoEntry: false }) === undefined,
  ));
});

function markdownNames(directory: string): string[] {
  if (!existsSync(directory)) return [];
  return readdirSync(directory)
    .filter((name) => name.endsWith('.md'))
    .sort();
}

function rulesIn(home: string): string[] {
  return markdownNames(path.join(home, '.claude', 'rules'));
}

function agentsIn(home: string): string[] {
  return markdownNames(path.join(home, '.claude', 'agents')).map((name) =>
    path.parse(name).name,
  );
}

function ruleHashes(): Record<string, string> {
  return Object.fromEntries(
    markdownNames(path.join(REPO, 'rules')).map((name) => [
      name,
      createHash('sha256')
        .update(readFileSync(path.join(REPO, 'rules', name)))
        .digest('hex'),
    ]),
  );
}

test('--dry-run leaves the temporary home unchanged', (t) => {
  const home = freshHome(t);
  const before = snapshot(home);

  run(home, DEPLOY, '--dry-run');

  assert.deepEqual(snapshot(home), before, '--dry-run changed nothing on disk');
});

test('a filtered --dry-run leaves the temporary home unchanged', (t) => {
  for (const flags of [['--no-codex'], ['--no-argent'], ['--no-antigravity'], ['--no-stacks'], ['--agents', 'runner'], ['--models', 'opus-5.5']]) {
    const home = freshHome(t);
    const before = snapshot(home);

    const result = run(home, DEPLOY, '--dry-run', ...flags);

    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(snapshot(home), before, `--dry-run ${flags.join(' ')} changed nothing on disk`);
  }
});

test('a filtered --dry-run that fails removes its temporary rules directory', (t) => {
  const home = freshHome(t);
  const temp = mkdtempSync(path.join(tmpdir(), 'ledger-tmpdir-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));

  const result = spawnSync(DEPLOY[0], ['--dry-run', '--models', 'unknown'], {
    cwd: REPO,
    env: { ...process.env, HOME: home, GIT_CONFIG_GLOBAL: path.join(home, '.gitconfig'), TMPDIR: temp },
    encoding: 'utf8',
  });

  assert.notEqual(result.status, 0, result.stdout);
  // tsx keeps its own tsx-<uid> directory in TMPDIR, so only deploy's entries are checked.
  assert.deepEqual(readdirSync(temp).filter((name) => name.startsWith('ledger-')), []);
});

const T3_TEXT = ['delegate_task', 'T3', 'gemini-4-neon', 'Antigravity'];

/** Every deployed rule and note, joined. */
function rulesAndNotesIn(home: string): string {
  return ['rules', 'notes']
    .flatMap((folder) => markdownNames(path.join(home, '.claude', folder)).map((name) => readFileSync(path.join(home, '.claude', folder, name), 'utf8')))
    .join('\n');
}

/** The T3-only phrases found in the deployed rules and notes, with line breaks read as spaces. */
function t3TextIn(home: string): string[] {
  const blob = rulesAndNotesIn(home).replace(/\s+/g, ' ');
  return T3_TEXT.filter((phrase) => blob.includes(phrase));
}

function runWithT3Home(home: string, t3Home: string, ...args: string[]) {
  return spawnSync(DEPLOY[0], args, {
    cwd: REPO,
    env: { ...process.env, HOME: home, GIT_CONFIG_GLOBAL: path.join(home, '.gitconfig'), T3CODE_HOME: t3Home },
    encoding: 'utf8',
  });
}

test('detectT3 finds T3 Code by a ~/.t3 folder or a non-empty T3CODE_HOME, and nothing else', (t) => {
  const home = freshHome(t);
  assert.equal(detectT3({}, home), false);
  assert.equal(detectT3({ T3CODE_HOME: '' }, home), false);
  assert.equal(detectT3({ T3CODE_HOME: '/elsewhere/t3' }, home), true);

  writeFileSync(path.join(home, '.t3'), '');
  assert.equal(detectT3({}, home), false, 'a ~/.t3 file is not T3 Code');

  unlinkSync(path.join(home, '.t3'));
  mkdirSync(path.join(home, '.t3'));
  assert.equal(detectT3({}, home), true);
});

test('plain deploy writes every rule as a file of its own, without T3 text where T3 Code is not found, and creates no CLAUDE.md', (t) => {
  const home = freshHome(t);
  const allRules = markdownNames(path.join(REPO, 'rules'));

  const result = run(home, DEPLOY);
  const deployedRules = rulesIn(home);

  assert.deepEqual(
    { status: result.status, rules: deployedRules },
    { status: 0, rules: allRules },
    `deploy writes every rule file: ${JSON.stringify(deployedRules)} ${result.stderr}`,
  );
  assert.deepEqual(
    deployedRules.filter((name) => !lstatSync(path.join(home, '.claude', 'rules', name)).isFile()),
    [],
    'every rule is a regular file, not a symlink',
  );
  assert.deepEqual(t3TextIn(home), []);
  assert.deepEqual(
    deployedRules.filter((name) => readFileSync(path.join(home, '.claude', 'rules', name), 'utf8').includes('<!--')),
    [],
    'no marker survives into a deployed rule',
  );
  assert.ok(
    !existsSync(path.join(home, '.claude', 'CLAUDE.md')),
    'the repo does not create a CLAUDE.md',
  );
});

test('plain deploy keeps the T3 text where ~/.t3 is a folder or T3CODE_HOME is set', (t) => {
  const byFolder = freshHome(t);
  mkdirSync(path.join(byFolder, '.t3'));
  const folder = run(byFolder, DEPLOY);
  assert.equal(folder.status, 0, folder.stderr);
  assert.deepEqual(t3TextIn(byFolder), T3_TEXT);

  const byVariable = freshHome(t);
  const variable = runWithT3Home(byVariable, path.join(byVariable, 'somewhere'));
  assert.equal(variable.status, 0, variable.stderr);
  assert.deepEqual(t3TextIn(byVariable), T3_TEXT);
});

test('--no-t3 drops the T3 text where T3 Code is found, and --t3 keeps it where it is not', (t) => {
  const found = freshHome(t);
  mkdirSync(path.join(found, '.t3'));
  const dropped = run(found, DEPLOY, '--no-t3');
  assert.equal(dropped.status, 0, dropped.stderr);
  assert.deepEqual(t3TextIn(found), []);

  const variable = freshHome(t);
  assert.equal(runWithT3Home(variable, '/elsewhere/t3', '--no-t3').status, 0);
  assert.deepEqual(t3TextIn(variable), []);

  const missing = freshHome(t);
  const kept = run(missing, DEPLOY, '--t3');
  assert.equal(kept.status, 0, kept.stderr);
  assert.deepEqual(t3TextIn(missing), T3_TEXT);
});

test('--t3 and --no-t3 together are refused', (t) => {
  const home = freshHome(t);
  const result = run(home, DEPLOY, '--t3', '--no-t3');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /--t3.*--no-t3|--no-t3.*--t3/);
  assert.deepEqual(rulesIn(home), []);
});

test('--no-t3 wins over --models naming t3 or gemini-4-neon', (t) => {
  const home = freshHome(t);
  mkdirSync(path.join(home, '.t3'));
  const result = run(home, DEPLOY, '--no-t3', '--models', 'opus-5.5,gemini-4-neon,t3');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(t3TextIn(home), []);
});

// With --models opus-5.5,t3 the rules hold no T3 text at all, as only the Antigravity models carry it.
test('deploy says it left the T3 parts out only when T3 Code is off, and the rules it wrote then lack them, --models t3 included', (t) => {
  for (const [args, t3On] of [[[], false], [['--t3'], true], [['--models', 'opus-5.5,t3'], true], [['--models', 'opus-5.5, t3'], true]] as const) {
    const home = freshHome(t);
    const result = run(home, DEPLOY, ...args);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.includes('T3 Code not found'), !t3On, args.join(' ') || 'no flags');
    if (!t3On) assert.deepEqual(t3TextIn(home), [], 'no flags');
    else if (args[0] === '--t3') assert.deepEqual(t3TextIn(home), T3_TEXT, '--t3');
  }
});

test('deploy refuses a ~/.claude/rules that resolves into the repository rules, and writes nothing', (t) => {
  const home = freshHome(t);
  symlinkSync(path.join(REPO, 'rules'), path.join(home, '.claude', 'rules'));
  const before = ruleHashes();
  const homeBefore = snapshot(home);

  for (const args of [[], ['--force'], ['--dry-run']]) {
    const result = run(home, DEPLOY, ...args);
    assert.equal(result.status, 1, `${args.join(' ')}: ${result.stdout}${result.stderr}`);
    assert.match(result.stderr, /~\/\.claude\/rules resolves to .*\/rules, this repo's own rules/);
    assert.deepEqual(ruleHashes(), before, `${args.join(' ')} leaves the repository rules alone`);
    assert.deepEqual(snapshot(home), homeBefore, `${args.join(' ')} writes nothing in the home`);
  }
});

test('deploy refuses a ~/.claude/rules that reaches the repository rules by another spelling, as a case-insensitive volume allows', (t) => {
  const sources = statSync(path.join(REPO, 'rules'));
  const upper = statSync(path.join(REPO, 'RULES'), { throwIfNoEntry: false });
  if (upper?.dev !== sources.dev || upper.ino !== sources.ino) return t.skip('the repository is on a case-sensitive volume');
  const home = freshHome(t);
  symlinkSync(path.join(REPO, 'RULES'), path.join(home, '.claude', 'rules'));
  const before = ruleHashes();
  const homeBefore = snapshot(home);

  // The plain run goes first: should the guard miss this alias, it stops at exit 6 before --force can overwrite the sources.
  for (const args of [[], ['--force'], ['--dry-run']]) {
    const result = run(home, DEPLOY, ...args);
    assert.equal(result.status, 1, `${args.join(' ')}: ${result.stdout}${result.stderr}`);
    assert.match(result.stderr, /this repo's own rules/);
    assert.deepEqual(ruleHashes(), before, `${args.join(' ')} leaves the repository rules alone`);
    assert.deepEqual(snapshot(home), homeBefore, `${args.join(' ')} writes nothing in the home`);
  }
});

test('--migrate refuses --t3 and --no-t3', () => {
  for (const flag of ['--t3', '--no-t3']) {
    assert.throws(() => parseDeployArguments(['--migrate', flag]), (error: unknown) => error instanceof DeployError && error.message.includes(flag));
  }
});

test('a rule file of your own that the manifest does not name is asked about, refused without a terminal, and backed up with --force', (t) => {
  const home = freshHome(t);
  const rules = path.join(home, '.claude', 'rules');
  mkdirSync(rules);
  const own = path.join(rules, '10-operating-model.md');
  writeFileSync(own, 'MINE\n');
  const foreign = path.join(rules, '20-writing.md');
  writeFileSync(path.join(home, 'my-writing.md'), 'FOREIGN\n');
  symlinkSync(path.join(home, 'my-writing.md'), foreign);

  const dry = run(home, DEPLOY, '--dry-run');
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /^REPLACE\s+~\/\.claude\/rules\/10-operating-model\.md\s+\(a file of your own: deploy would ask, then back it up\)$/m);
  assert.match(dry.stdout, /^REPLACE\s+~\/\.claude\/rules\/20-writing\.md\s+\(a file of your own: deploy would ask, then back it up\)$/m);

  const refused = run(home, DEPLOY);
  assert.equal(refused.status, 6, refused.stderr);
  assert.match(refused.stderr, /10-operating-model\.md is a file of your own, not a symlink[^]*--force/);
  assert.equal(readFileSync(own, 'utf8'), 'MINE\n');

  const forced = run(home, DEPLOY, '--force');
  assert.equal(forced.status, 0, forced.stderr);
  assert.ok(lstatSync(own).isFile() && readFileSync(own, 'utf8') !== 'MINE\n', 'the rule is replaced by the generated copy');
  assert.ok(lstatSync(foreign).isFile(), 'the foreign link is replaced by the generated copy');
  const backups = path.join(home, '.claude', 'backups');
  const saved = (name: string): string[] => readdirSync(backups)
    .map((deployment) => path.join(backups, deployment, '.claude', 'rules', name))
    .filter((file) => lstatSync(file, { throwIfNoEntry: false }) !== undefined);
  assert.deepEqual(saved('10-operating-model.md').map((file) => readFileSync(file, 'utf8')), ['MINE\n']);
  assert.deepEqual(saved('20-writing.md').map((file) => readlinkSync(file)), [path.join(home, 'my-writing.md')]);
  assert.equal(readFileSync(path.join(home, 'my-writing.md'), 'utf8'), 'FOREIGN\n', 'the link target is left alone');
});

test('a refusal over a rule file of your own leaves no other rule copied', (t) => {
  const home = freshHome(t);
  const rules = path.join(home, '.claude', 'rules');
  mkdirSync(rules);
  const last = markdownNames(path.join(REPO, 'rules')).at(-1) ?? '';
  writeFileSync(path.join(rules, last), 'MINE\n');

  const refused = run(home, DEPLOY);
  assert.equal(refused.status, 6, refused.stderr);
  assert.deepEqual(rulesIn(home), [last]);
  assert.equal(readFileSync(path.join(rules, last), 'utf8'), 'MINE\n');
});

test('a refusal over a file of your own outside the rules writes nothing, and the deploy after it is cleared goes through', (t) => {
  for (const own of ['.claude/ledger.template.md', '.config/git/hooks/post-rewrite']) {
    const home = freshHome(t);
    const file = path.join(home, own);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, 'MINE\n');
    symlinkSync(path.join(REPO, 'ledger.template.md'), path.join(home, '.claude', 'CLAUDE.md'));
    const before = snapshot(home);

    const refused = run(home, DEPLOY);
    assert.equal(refused.status, 6, refused.stderr);
    assert.ok(refused.stderr.includes(`~/${own} is a file of your own`), refused.stderr);
    assert.deepEqual(snapshot(home), before, `a refusal over ~/${own} writes nothing`);

    unlinkSync(file);
    const deployed = run(home, DEPLOY);
    assert.equal(deployed.status, 0, `after clearing ~/${own}: ${deployed.stderr}`);
    assert.deepEqual(rulesIn(home), markdownNames(path.join(REPO, 'rules')));
  }
});

test('deploy replaces the rule symlinks of an older plain deploy with files, and leaves the repository sources alone', (t) => {
  const home = freshHome(t);
  const rules = path.join(home, '.claude', 'rules');
  mkdirSync(rules);
  const linked = markdownNames(path.join(REPO, 'rules')).map((name) => {
    symlinkSync(path.join(REPO, 'rules', name), path.join(rules, name));
    return path.join(rules, name);
  });
  writeFileSync(path.join(home, '.claude', '.ledger-manifest'), `${linked.join('\n')}\n`);
  const before = ruleHashes();

  const dry = run(home, DEPLOY, '--dry-run');
  assert.equal(dry.status, 0, dry.stderr);
  assert.doesNotMatch(dry.stdout, /^REPLACE/m);

  const result = run(home, DEPLOY);
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /\[y\/N\]/);
  assert.deepEqual(ruleHashes(), before, 'deploy does not write through the old links into the repo');
  assert.deepEqual(linked.filter((file) => !lstatSync(file).isFile()), []);
  assert.deepEqual(t3TextIn(home), []);
});

/** Each file a `backed up` line of deploy names, as printed, mapped to the file it says it saved it to. */
function backedUp(home: string, stdout: string): Record<string, string> {
  return Object.fromEntries([...stdout.matchAll(/^backed up (\S+) to ~(\S+)/gm)].map(([, file, saved]) => [file, `${home}${saved}`]));
}

/** The names of the rule files in every deploy backup folder of this HOME. */
function rulesBackedUp(home: string): string[] {
  const backups = path.join(home, '.claude', 'backups');
  return existsSync(backups) ? readdirSync(backups).flatMap((folder) => markdownNames(path.join(backups, folder, '.claude', 'rules'))) : [];
}

test('deploy backs up a rule copy edited since it wrote it, says where, then replaces it, and --dry-run names it and writes nothing', (t) => {
  const home = freshHome(t);
  assert.equal(run(home, DEPLOY).status, 0);
  const rule = path.join(home, '.claude', 'rules', '20-writing.md');
  const generated = readFileSync(rule, 'utf8');
  const edited = `${generated}A line of my own.\n`;
  writeFileSync(rule, edited);
  const before = snapshot(home);

  // --models changes the routing rule, which is no edit: only the rule edited by hand may be backed up.
  const dry = run(home, DEPLOY, '--dry-run', '--models', 'opus-5.5');
  assert.equal(dry.status, 0, dry.stderr);
  assert.deepEqual(dry.stdout.split('\n').filter((line) => line.startsWith('REPLACE')), [
    'REPLACE  ~/.claude/rules/20-writing.md   (it may hold edits of your own: deploy would back it up)',
  ]);
  assert.deepEqual(snapshot(home), before, '--dry-run writes nothing');

  const deployed = run(home, DEPLOY, '--models', 'opus-5.5');
  assert.equal(deployed.status, 0, deployed.stderr);
  const saved = backedUp(home, deployed.stdout);
  assert.deepEqual(Object.keys(saved), ['~/.claude/rules/20-writing.md'], deployed.stdout);
  assert.match(saved['~/.claude/rules/20-writing.md'], /\/\.claude\/backups\/deploy-[^/]+\/\.claude\/rules\/20-writing\.md$/);
  assert.equal(readFileSync(saved['~/.claude/rules/20-writing.md'], 'utf8'), edited);
  assert.deepEqual(rulesBackedUp(home), ['20-writing.md']);
  assert.equal(readFileSync(rule, 'utf8'), generated, 'the edited copy is replaced');
});

test('with a manifest from before rule hashes, deploy backs up a rule copy only where it differs from the copy it writes, and never a link', (t) => {
  const home = freshHome(t);
  assert.equal(run(home, DEPLOY).status, 0);
  rmSync(path.join(home, '.claude', '.ledger-manifest.sha256'), { force: true });
  const rules = path.join(home, '.claude', 'rules');
  unlinkSync(path.join(rules, '10-operating-model.md'));
  symlinkSync(path.join(REPO, 'rules', '10-operating-model.md'), path.join(rules, '10-operating-model.md'));
  writeFileSync(path.join(rules, '20-writing.md'), 'MY OWN WRITING RULES\n');

  const deployed = run(home, DEPLOY);
  assert.equal(deployed.status, 0, deployed.stderr);
  assert.deepEqual(Object.keys(backedUp(home, deployed.stdout)), ['~/.claude/rules/20-writing.md'], deployed.stdout);
  assert.deepEqual(rulesBackedUp(home), ['20-writing.md']);
});

test('--revert after a deploy that backed up an edited rule copy removes the manifest and its rule hashes, and puts the edited copy back', (t) => {
  const home = freshHome(t);
  assert.equal(run(home, DEPLOY).status, 0);
  const rule = path.join(home, '.claude', 'rules', '20-writing.md');
  writeFileSync(rule, 'MY OWN WRITING RULES\n');
  assert.equal(run(home, DEPLOY).status, 0);

  const reverted = run(home, DEPLOY, '--revert');
  assert.equal(reverted.status, 0, reverted.stderr);
  assert.deepEqual(readdirSync(path.join(home, '.claude')).filter((name) => name.startsWith('.ledger-manifest')), []);
  assert.deepEqual(rulesIn(home), ['20-writing.md']);
  assert.equal(readFileSync(rule, 'utf8'), 'MY OWN WRITING RULES\n');
});

test('a deploy that no longer selects an edited rule copy backs it up before it removes it, and removes an unedited one without a backup', (t) => {
  const home = freshHome(t);
  assert.equal(run(home, DEPLOY).status, 0);
  writeFileSync(path.join(home, '.claude', 'rules', '80-ui-automation.md'), 'MY OWN UI RULES\n');

  const narrowed = run(home, DEPLOY, '--no-argent');
  assert.equal(narrowed.status, 0, narrowed.stderr);
  assert.deepEqual(Object.keys(backedUp(home, narrowed.stdout)), ['~/.claude/rules/80-ui-automation.md'], narrowed.stdout);
  assert.deepEqual(rulesBackedUp(home), ['80-ui-automation.md']);
  assert.ok(!rulesIn(home).includes('80-ui-automation.md'));

  const unedited = freshHome(t);
  assert.equal(run(unedited, DEPLOY).status, 0);
  const plain = run(unedited, DEPLOY, '--no-argent');
  assert.equal(plain.status, 0, plain.stderr);
  assert.deepEqual(rulesBackedUp(unedited), []);
});

/** Runs deploy while ~/.local/bin is read-only, so its link into that folder fails, then makes the folder writable again. */
function deployWithReadOnlyBin(home: string, ...args: string[]) {
  const bin = path.join(home, '.local', 'bin');
  mkdirSync(bin, { recursive: true });
  chmodSync(bin, 0o555);
  try {
    return run(home, DEPLOY, ...args);
  } finally {
    chmodSync(bin, 0o755);
  }
}

test('a link that fails after the rule copies are written exits with its error and still records what deploy wrote, so the deploy after the fix goes through', (t) => {
  if (process.getuid?.() === 0) return t.skip('root writes into a read-only folder');
  const home = freshHome(t);

  const failed = deployWithReadOnlyBin(home);
  assert.equal(failed.status, 1, `${failed.stdout}${failed.stderr}`);
  assert.match(failed.stderr, /Permission denied/);
  assert.deepEqual(rulesIn(home), markdownNames(path.join(REPO, 'rules')), 'the rule copies were written before the link failed');
  const manifest = path.join(home, '.claude', '.ledger-manifest');
  assert.ok(existsSync(manifest), 'the failed deploy leaves a manifest');
  const recorded = readFileSync(manifest, 'utf8').split('\n');
  const written = [...rulesIn(home).map((name) => path.join(home, '.claude', 'rules', name)), path.join(home, '.claude', 'ledger.template.md')];
  assert.deepEqual(written.filter((file) => !recorded.includes(file)), [], 'the manifest names every file the failed deploy wrote');

  const retried = run(home, DEPLOY);
  assert.equal(retried.status, 0, retried.stderr);
});

test('a deploy that fails partway keeps what the deploy before it recorded, and the rule copies it wrote are not taken for edits', (t) => {
  if (process.getuid?.() === 0) return t.skip('root writes into a read-only folder');
  const home = freshHome(t);
  assert.equal(run(home, DEPLOY).status, 0);
  unlinkSync(path.join(home, '.local', 'bin', 'ledger'));

  // --no-argent leaves the UI automation rule of the deploy before in place, unwritten.
  const failed = deployWithReadOnlyBin(home, '--no-argent');
  assert.equal(failed.status, 1, `${failed.stdout}${failed.stderr}`);

  const full = run(home, DEPLOY);
  assert.equal(full.status, 0, full.stderr);
  assert.deepEqual(backedUp(home, full.stdout), {}, full.stdout);
});

test('filtered deploy generates only the requested rules and models', (t) => {
  const home = freshHome(t);

  run(home, DEPLOY);
  run(home, DEPLOY, '--no-argent', '--models', 'opus-5.5,sonnet-5.5');
  const deployedRules = rulesIn(home);

  assert.ok(
    !deployedRules.includes('80-ui-automation.md'),
    `--no-argent drops the UI automation rule: ${JSON.stringify(deployedRules)}`,
  );
  assert.ok(
    deployedRules.length > 0 &&
      !deployedRules.some((name) =>
        lstatSync(path.join(home, '.claude', 'rules', name)).isSymbolicLink(),
      ),
    'a filtered deploy writes real files, not links',
  );
  const routing = readFileSync(
    path.join(home, '.claude', 'rules', '40-model-routing.md'),
    'utf8',
  );
  assert.ok(
    !routing.includes('fable-5') &&
      !routing.includes('gpt-6.2-astra') &&
      routing.includes('opus-5.5'),
    '--models drops the rows not asked for',
  );
  assert.ok(!routing.includes('<!--'), 'no marker survives into a generated rule');
});

test('full deploy after a filtered deploy restores dropped rules', (t) => {
  const home = freshHome(t);
  const allRules = markdownNames(path.join(REPO, 'rules'));

  run(home, DEPLOY);
  run(home, DEPLOY, '--no-argent', '--models', 'opus-5.5,sonnet-5.5');
  run(home, DEPLOY);
  assert.deepEqual(
    rulesIn(home),
    allRules,
    'a later full deploy restores the dropped rule',
  );
});

test('--revert removes deployed rules, agents, and manifest', (t) => {
  const home = freshHome(t);
  run(home, DEPLOY);
  run(home, DEPLOY, '--no-argent', '--models', 'opus-5.5,sonnet-5.5');
  run(home, DEPLOY);

  const result = run(home, DEPLOY, '--revert');

  assert.deepEqual(
    {
      status: result.status,
      rules: rulesIn(home),
      agents: agentsIn(home),
      manifestExists: existsSync(path.join(home, '.claude', '.ledger-manifest')),
    },
    { status: 0, rules: [], agents: [], manifestExists: false },
    `--revert removes the rules and the manifest: ${result.stderr}`,
  );
});

test("deploy preserves a teammate's own CLAUDE.md", (t) => {
  const home = freshHome(t, true);
  const claudeMd = path.join(home, '.claude', 'CLAUDE.md');

  run(home, DEPLOY);
  assert.ok(
    readFileSync(claudeMd, 'utf8') === 'MY OWN CONTRACT\n' &&
      !lstatSync(claudeMd).isSymbolicLink(),
    'a CLAUDE.md of your own survives a deploy untouched',
  );
});

test('deploy retires an old CLAUDE.md symlink into the repository', (t) => {
  const home = freshHome(t, true);
  const claudeMd = path.join(home, '.claude', 'CLAUDE.md');

  run(home, DEPLOY);
  unlinkSync(claudeMd);
  symlinkSync(path.join(REPO, 'CLAUDE.md'), claudeMd);
  const result = run(home, DEPLOY);
  assert.ok(
    !existsSync(claudeMd) && result.stdout.includes('retire'),
    `an old CLAUDE.md symlink into this repo is retired: ${result.stdout.slice(-200)}`,
  );
});

test('--agents deploys only the named agents', (t) => {
  const home = freshHome(t);

  const selected = run(home, DEPLOY, '--agents', 'runner,reviewer');
  assert.deepEqual(
    { status: selected.status, agents: agentsIn(home) },
    { status: 0, agents: ['reviewer', 'runner'] },
    `--agents deploys only the agents named: ${selected.stderr}`,
  );
});

test('--agents rejects an unknown agent name', (t) => {
  const home = freshHome(t);
  run(home, DEPLOY, '--agents', 'runner,reviewer');

  const unknownAgent = run(home, DEPLOY, '--agents', 'no-such-agent');
  assert.ok(
    unknownAgent.status !== 0 && unknownAgent.stderr.includes('unknown agent'),
    '--agents rejects an unknown name',
  );
});

test('--models rejects an unknown model name', (t) => {
  const home = freshHome(t);
  run(home, DEPLOY, '--agents', 'runner,reviewer');
  run(home, DEPLOY, '--agents', 'no-such-agent');

  const unknownModel = run(home, DEPLOY, '--models', 'no-such-model');
  assert.ok(
    unknownModel.status !== 0 && unknownModel.stderr.includes('unknown feature'),
    '--models rejects an unknown name',
  );
});

test('nonterminal deploy refuses to replace an owned file', (t) => {
  const home = freshHome(t);
  const owned = path.join(home, '.claude', 'ledger.template.md');
  run(home, DEPLOY, '--agents', 'runner,reviewer');
  unlinkSync(owned);
  writeFileSync(owned, 'MINE\n');

  const refused = run(home, DEPLOY);
  assert.ok(
    refused.status === 6 &&
      refused.stderr.includes('--force') &&
      readFileSync(owned, 'utf8') === 'MINE\n',
    'refuses to replace a file of your own without a terminal, with exit 6',
  );
});

test('--force replaces an owned file and backs it up after refusal', (t) => {
  const home = freshHome(t);
  const owned = path.join(home, '.claude', 'ledger.template.md');
  run(home, DEPLOY, '--agents', 'runner,reviewer');
  unlinkSync(owned);
  writeFileSync(owned, 'MINE\n');
  run(home, DEPLOY);

  const forced = run(home, DEPLOY, '--force');
  const backups = path.join(home, '.claude', 'backups');
  const preserved = readdirSync(backups).some((deployment) => {
    if (!deployment.startsWith('deploy-')) return false;
    const backup = path.join(backups, deployment, '.claude', 'ledger.template.md');
    return existsSync(backup) && readFileSync(backup, 'utf8') === 'MINE\n';
  });
  assert.ok(
    forced.status === 0 && lstatSync(owned).isSymbolicLink() && preserved,
    '--force replaces it and backs it up',
  );
});

function geminiProse(home: string) {
  const deployed = rulesAndNotesIn(home);
  return { neonRow: /^\| gemini-4-neon /m.test(deployed), delegateTask: deployed.includes('delegate_task') };
}

test('a filtered deploy keeps Gemini through Antigravity only with T3 Code, and --no-antigravity drops it', (t) => {
  const withT3 = (): string => {
    const home = freshHome(t);
    mkdirSync(path.join(home, '.t3'));
    return home;
  };
  const kept = withT3();
  run(kept, DEPLOY, '--no-argent');
  assert.deepEqual(geminiProse(kept), { neonRow: true, delegateTask: true });

  const dropped = withT3();
  const result = run(dropped, DEPLOY, '--no-antigravity');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /rules    generated with their notes, not linked/);
  assert.deepEqual(geminiProse(dropped), { neonRow: false, delegateTask: false });

  const withoutT3 = freshHome(t);
  run(withoutT3, DEPLOY, '--no-argent');
  assert.deepEqual(geminiProse(withoutT3), { neonRow: false, delegateTask: false });
});

test('--no-codex omits Codex agents and prose', (t) => {
  const home = freshHome(t);

  run(home, DEPLOY, '--no-codex');
  const mechanics = readFileSync(
    path.join(home, '.claude', 'rules', '60-subagent-mechanics.md'),
    'utf8',
  );
  const deployedAgents = agentsIn(home);

  assert.deepEqual(
    {
      agents: deployedAgents,
      hasCodexRunner: deployedAgents.includes('codex-runner'),
      hasCodexExec: mechanics.includes('codex exec'),
      hasCodexCli: mechanics.includes('Codex CLI'),
    },
    {
      agents: ['fable-implementer', 'opus-implementer', 'researcher', 'reviewer', 'runner', 'ui-runner'],
      hasCodexRunner: false,
      hasCodexExec: false,
      hasCodexCli: false,
    },
    `--no-codex drops its agents and its prose: ${JSON.stringify(deployedAgents)}`,
  );
});

test('plain deploy links every agent, the Codex agents included', (t) => {
  const home = freshHome(t);

  const result = run(home, DEPLOY);
  const deployedAgents = agentsIn(home);

  assert.deepEqual(
    { status: result.status, agents: deployedAgents },
    {
      status: 0,
      agents: [
        'astra-implementer',
        'astra-reviewer',
        'codex-runner',
        'fable-implementer',
        'opus-implementer',
        'researcher',
        'reviewer',
        'runner',
        'sol-implementer',
        'ui-runner',
      ],
    },
    `deploy links every agent: ${JSON.stringify(deployedAgents)} ${result.stderr}`,
  );
  assert.ok(
    lstatSync(path.join(home, '.claude', 'agents', 'codex-runner.md')).isSymbolicLink(),
    'codex-runner is linked, not generated',
  );
});

test('filtered deploy over linked rules does not modify repository sources', (t) => {
  const home = freshHome(t);
  const rules = path.join(home, '.claude', 'rules');
  mkdirSync(rules);
  const linked = markdownNames(path.join(REPO, 'rules')).map((name) => {
    symlinkSync(path.join(REPO, 'rules', name), path.join(rules, name));
    return path.join(rules, name);
  });
  writeFileSync(path.join(home, '.claude', '.ledger-manifest'), `${linked.join('\n')}\n`);
  const before = ruleHashes();

  const result = run(home, DEPLOY, '--models', 'opus-5.5');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(linked.filter((file) => !lstatSync(file).isFile()), [], 'every linked rule is now a file');
  const after = ruleHashes();
  const changed = Object.keys(before).filter((name) => before[name] !== after[name]);

  assert.deepEqual(
    after,
    before,
    `a filtered deploy does not write through the symlinks into the repo: ${JSON.stringify(changed)}`,
  );
});

test('narrow deployment leaves no rule references to undeployed agent lanes', (t) => {
  const home = freshHome(t);
  run(
    home,
    DEPLOY,
    '--agents',
    'opus-implementer',
    '--models',
    'opus-5.5',
    '--no-codex',
    '--no-argent',
    '--no-stacks',
  );
  const blob = rulesIn(home)
    .map((name) => readFileSync(path.join(home, '.claude', 'rules', name), 'utf8'))
    .join('');
  const allAgents = [
    'researcher',
    'runner',
    'ui-runner',
    'opus-implementer',
    'fable-implementer',
    'sol-implementer',
    'astra-implementer',
    'astra-reviewer',
    'codex-runner',
    'reviewer',
  ];
  const dangling = allAgents.filter(
    (agent) => agent !== 'opus-implementer' && blob.includes(`\`${agent}\``),
  );

  assert.deepEqual(
    dangling,
    [],
    `no rule names a lane that was not deployed: ${JSON.stringify(dangling)}`,
  );
});

test('deploy installs usage hooks and preserves the prompt ledger hook', (t) => {
  const home = freshHome(t);
  const result = run(home, DEPLOY, '--no-codex', '--no-githooks');
  assert.equal(result.status, 0, result.stderr);
  for (const name of ['statusline.sh', 'usage-pace.sh', 'logged.sh']) {
    const file = path.join(home, '.claude/hooks', name);
    assert.ok(lstatSync(file).isSymbolicLink());
    assert.ok(lstatSync(path.join(REPO, 'hooks', name)).mode & 0o111);
  }
  const settings = JSON.parse(readFileSync(path.join(home, '.claude/settings.json'), 'utf8'));
  assert.equal(settings.statusLine.command, '"$HOME"/.claude/hooks/statusline.sh');
  const commands = settings.hooks.UserPromptSubmit.flatMap((entry: { hooks: { command: string }[] }) => entry.hooks.map((hook) => hook.command));
  assert.ok(commands.includes('"$HOME"/.claude/bin/ledger hook prompt-submit'));
  assert.ok(commands.includes('"$HOME"/.claude/hooks/logged.sh usage-pace.sh'));
});

test('deploy links bin/ledger into ~/.claude/bin and wires the ledger hooks to it, not to the bash scripts', (t) => {
  const home = freshHome(t);
  const result = run(home, DEPLOY, '--no-codex', '--no-githooks');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readlinkSync(path.join(home, '.claude/bin/ledger')), path.join(REPO, 'bin/ledger'));
  type Entry = { matcher?: string; hooks: { command: string }[] };
  const settings = JSON.parse(readFileSync(path.join(home, '.claude/settings.json'), 'utf8')) as { hooks: Record<string, Entry[]> };
  const wired = Object.fromEntries(
    Object.entries(settings.hooks).map(([event, entries]) => [event, entries.flatMap(({ matcher, hooks }) => hooks.map(({ command }) => `${matcher ?? '*'}: ${command}`))]),
  );
  const ledger = '"$HOME"/.claude/bin/ledger hook';
  assert.deepEqual(wired, {
    PreToolUse: ['Bash: "$HOME"/.claude/hooks/logged.sh derived-data-gate.sh', `Write|Edit|MultiEdit|Bash: ${ledger} pre-tool-use`],
    PermissionDenied: ['Bash|Read|Grep|Glob|NotebookRead: "$HOME"/.claude/hooks/logged.sh denied-read-retry.sh'],
    PreCompact: [`*: ${ledger} pre-compact`],
    SessionStart: ['startup|resume|clear|fork: "$HOME"/.claude/hooks/logged.sh deploy-drift.sh', `*: ${ledger} session-start`],
    UserPromptSubmit: [`*: ${ledger} prompt-submit`, '*: "$HOME"/.claude/hooks/logged.sh usage-pace.sh'],
  });
});

/** A ~/.claude/hooks the manifest fully lists: a link to a repo hook that is gone, a file of your own, and a link of your own. */
function staleHooks(home: string) {
  const hooks = path.join(home, '.claude/hooks');
  const retired = path.join(hooks, 'retired-gate.sh');
  const ownFile = path.join(hooks, 'my-own-hook.sh');
  const ownLink = path.join(hooks, 'my-linked-hook.sh');
  const ownTarget = path.join(home, 'my-hooks/my-linked-hook.sh');
  mkdirSync(hooks, { recursive: true });
  symlinkSync(path.join(REPO, 'hooks/retired-gate.sh'), retired);
  writeFileSync(ownFile, '#!/bin/bash\n');
  symlinkSync(ownTarget, ownLink);
  writeFileSync(path.join(home, '.claude/.ledger-manifest'), `${[retired, ownFile, ownLink].join('\n')}\n`);
  return { retired, ownFile, ownLink, ownTarget };
}

test('deploy removes a manifest hook link into the repo whose hook is gone, and keeps a file or a link of your own', (t) => {
  const home = freshHome(t);
  const { retired, ownFile, ownLink, ownTarget } = staleHooks(home);

  const result = run(home, DEPLOY, '--no-codex', '--no-githooks');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(lstatSync(retired, { throwIfNoEntry: false }), undefined);
  assert.equal(readFileSync(ownFile, 'utf8'), '#!/bin/bash\n');
  assert.equal(readlinkSync(ownLink), ownTarget);
  assert.ok(!readFileSync(path.join(home, '.claude/.ledger-manifest'), 'utf8').includes(retired));
});

test('--dry-run names a manifest hook link whose hook is gone, and removes nothing', (t) => {
  const home = freshHome(t);
  const { retired } = staleHooks(home);

  const dry = run(home, DEPLOY, '--dry-run', '--no-codex', '--no-githooks');
  assert.equal(dry.status, 0, dry.stderr);
  assert.deepEqual(dry.stdout.split('\n').filter((line) => line.startsWith('remove ')), ['remove   ~/.claude/hooks/retired-gate.sh   (no longer in the repo)']);
  assert.ok(lstatSync(retired).isSymbolicLink());
});

test('deploy removes a manifest notes link into the repo whose note is gone, and keeps a file or a link of your own', (t) => {
  const home = freshHome(t);
  const notes = path.join(home, '.claude/notes');
  const retired = path.join(notes, 'retired-reference.md');
  const ownFile = path.join(notes, 'my-own-note.md');
  const ownLink = path.join(notes, 'my-linked-note.md');
  const ownTarget = path.join(home, 'my-notes/my-linked-note.md');
  mkdirSync(notes, { recursive: true });
  symlinkSync(path.join(REPO, 'notes/retired-reference.md'), retired);
  writeFileSync(ownFile, '# Mine\n');
  symlinkSync(ownTarget, ownLink);
  writeFileSync(path.join(home, '.claude/.ledger-manifest'), `${[retired, ownFile, ownLink].join('\n')}\n`);

  const dry = run(home, DEPLOY, '--dry-run', '--no-codex', '--no-githooks');
  assert.equal(dry.status, 0, dry.stderr);
  assert.deepEqual(dry.stdout.split('\n').filter((line) => line.startsWith('remove ')), ['remove   ~/.claude/notes/retired-reference.md   (no longer in the repo)']);
  assert.ok(lstatSync(retired).isSymbolicLink());

  const result = run(home, DEPLOY, '--no-codex', '--no-githooks');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(lstatSync(retired, { throwIfNoEntry: false }), undefined);
  assert.equal(readFileSync(ownFile, 'utf8'), '# Mine\n');
  assert.equal(readlinkSync(ownLink), ownTarget);
  assert.ok(!readFileSync(path.join(home, '.claude/.ledger-manifest'), 'utf8').includes(retired));
});

/**
 * The issue lines of the drift hook's message, without the one on how far this checkout is behind origin, which depends on
 * when the tests run.
 */
function driftLines(home: string): string[] {
  const { stdout } = run(home, [path.join(home, '.claude/hooks/deploy-drift.sh')]);
  if (stdout === '') return [];
  const { systemMessage } = JSON.parse(stdout) as { systemMessage: string };
  const [header, ...lines] = systemMessage.split('\n').filter((line) => line !== '');
  assert.equal(
    header,
    'ledger: ~/.claude differs from the ledger repo. bin/deploy fixes links, rules and policy entries; check the rest by hand.',
  );
  return lines.filter((line) => !line.startsWith('  ledger checkout is '));
}

test('the drift hook reports a deployed hook link whose hook left the repo', (t) => {
  const home = freshHome(t);
  const deployed = run(home, DEPLOY, '--no-githooks', '--kind', 'human');
  assert.equal(deployed.status, 0, deployed.stderr);
  assert.deepEqual(driftLines(home), [], 'a fresh deploy has no drift');

  symlinkSync(path.join(REPO, 'hooks/retired-gate.sh'), path.join(home, '.claude/hooks/retired-gate.sh'));
  assert.deepEqual(driftLines(home), ['  stale link: .claude/hooks/retired-gate.sh']);
});

test('the drift hook adds what ledger drift prints, and skips it without the ledger command', (t) => {
  const home = freshHome(t);
  const deployed = run(home, DEPLOY, '--no-githooks');
  assert.equal(deployed.status, 0, deployed.stderr);
  assert.deepEqual(driftLines(home), ['  machine kind not set: run bin/deploy --kind agent or --kind human']);
  unlinkSync(path.join(home, '.claude/bin/ledger'));
  assert.deepEqual(driftLines(home), []);
});

// --- The machine kind ---

const GATE_COMMAND = '"$HOME"/.claude/hooks/chrfalch-gate.sh';
const REPO_GATE = path.join(REPO, 'hooks/agent/chrfalch-gate.sh');
const ledgerSettings = (home: string): string => path.join(home, '.claude/ledger-settings.json');
const liveGate = (home: string): string => path.join(home, '.claude/hooks/chrfalch-gate.sh');

function preToolUseCommands(home: string): string[] {
  const settings = JSON.parse(readFileSync(path.join(home, '.claude/settings.json'), 'utf8')) as { hooks: { PreToolUse: { hooks: { command: string }[] }[] } };
  return settings.hooks.PreToolUse.flatMap((entry) => entry.hooks.map((hook) => hook.command));
}

function deployed(home: string, ...args: string[]) {
  const result = run(home, DEPLOY, '--no-codex', '--no-githooks', ...args);
  assert.equal(result.status, 0, result.stderr);
  return result;
}

test('--kind takes only agent or human; another value fails and writes nothing', (t) => {
  const home = freshHome(t);
  const before = snapshot(home);
  for (const args of [['--kind', 'robot'], ['--kind'], ['--kind=']]) {
    const result = run(home, DEPLOY, ...args);
    assert.notEqual(result.status, 0, args.join(' '));
    assert.match(result.stderr, /--kind/);
  }
  assert.deepEqual(snapshot(home), before);
});

test('--kind agent saves the kind beside the other settings, links the agent hooks, and wires the gate', (t) => {
  const home = freshHome(t);
  writeFileSync(ledgerSettings(home), JSON.stringify({ storage: 'file', host: 'mini-m4' }));
  deployed(home, '--kind', 'agent');
  assert.deepEqual(JSON.parse(readFileSync(ledgerSettings(home), 'utf8')), { storage: 'file', host: 'mini-m4', machineKind: 'agent' });
  assert.equal(readlinkSync(liveGate(home)), REPO_GATE);
  assert.ok(readFileSync(path.join(home, '.claude/.ledger-manifest'), 'utf8').split('\n').includes(liveGate(home)));
  assert.equal(preToolUseCommands(home).filter((command) => command === GATE_COMMAND).length, 1);
});

test('deploy without --kind uses the saved kind', (t) => {
  const home = freshHome(t);
  writeFileSync(ledgerSettings(home), JSON.stringify({ machineKind: 'agent' }));
  deployed(home);
  assert.equal(readlinkSync(liveGate(home)), REPO_GATE);
  assert.ok(preToolUseCommands(home).includes(GATE_COMMAND));
});

test('--dry-run --kind agent writes nothing, the kind included', (t) => {
  const home = freshHome(t);
  const before = snapshot(home);
  const result = run(home, DEPLOY, '--dry-run', '--kind', 'agent');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /link\s+~\/\.claude\/hooks\/chrfalch-gate\.sh/);
  assert.deepEqual(snapshot(home), before);
});

test('an agent deploy replaces a copy of the gate equal to the repo one with a link, and backs the copy up', (t) => {
  const home = freshHome(t);
  mkdirSync(path.dirname(liveGate(home)), { recursive: true });
  writeFileSync(liveGate(home), readFileSync(REPO_GATE));
  deployed(home, '--kind', 'agent');
  assert.equal(readlinkSync(liveGate(home)), REPO_GATE);
  const backups = readdirSync(path.join(home, '.claude/backups'));
  assert.equal(backups.length, 1);
  assert.deepEqual(readFileSync(path.join(home, '.claude/backups', backups[0]!, '.claude/hooks/chrfalch-gate.sh')), readFileSync(REPO_GATE));
});

test('an agent deploy leaves a gate that differs from the repo one, says so, and still exits 0', (t) => {
  const home = freshHome(t);
  mkdirSync(path.dirname(liveGate(home)), { recursive: true });
  writeFileSync(liveGate(home), '#!/bin/bash\n# my own gate\n');
  const result = deployed(home, '--kind', 'agent');
  assert.equal(readFileSync(liveGate(home), 'utf8'), '#!/bin/bash\n# my own gate\n');
  assert.match(result.stdout, /^warning\s+~\/\.claude\/hooks\/chrfalch-gate\.sh differs from hooks\/agent\/chrfalch-gate\.sh/m);
  assert.ok(!readFileSync(path.join(home, '.claude/.ledger-manifest'), 'utf8').split('\n').includes(liveGate(home)), 'a file of your own went into the manifest');
});

test('a human deploy after an agent deploy removes the gate link and the gate hook, and keeps a gate file of your own', (t) => {
  const home = freshHome(t);
  deployed(home, '--kind', 'agent');
  const result = deployed(home, '--kind', 'human');
  assert.match(result.stdout, /^removed\s+~\/\.claude\/hooks\/chrfalch-gate\.sh/m);
  assert.equal(lstatSync(liveGate(home), { throwIfNoEntry: false }), undefined);
  assert.ok(!preToolUseCommands(home).includes(GATE_COMMAND));
  assert.equal(JSON.parse(readFileSync(ledgerSettings(home), 'utf8')).machineKind, 'human');

  writeFileSync(liveGate(home), '#!/bin/bash\n');
  deployed(home);
  assert.equal(readFileSync(liveGate(home), 'utf8'), '#!/bin/bash\n');
});

test('a human deploy removes a gate that links into any ledger checkout or equals the repo copy, and warns about any other', (t) => {
  const cases: [string, (gate: string) => void, boolean][] = [
    ['a link into another checkout', (gate) => symlinkSync('/elsewhere/ledger/hooks/agent/chrfalch-gate.sh', gate), true],
    ['a copy equal to the repo one', (gate) => writeFileSync(gate, readFileSync(REPO_GATE)), true],
    ['a file of your own', (gate) => writeFileSync(gate, '#!/bin/bash\n# mine\n'), false],
    ['a link elsewhere', (gate) => symlinkSync('/elsewhere/mac-mini-setup/chrfalch-gate.sh', gate), false],
    ['a link into a folder whose name only ends in hooks', (gate) => symlinkSync('/elsewhere/myhooks/agent/chrfalch-gate.sh', gate), false],
  ];
  for (const [what, place, removed] of cases) {
    const home = freshHome(t);
    mkdirSync(path.dirname(liveGate(home)), { recursive: true });
    place(liveGate(home));
    const result = deployed(home, '--kind', 'human');
    assert.equal(lstatSync(liveGate(home), { throwIfNoEntry: false }) === undefined, removed, what);
    assert.match(result.stdout, removed ? /^removed\s+~\/\.claude\/hooks\/chrfalch-gate\.sh$/m : /^warning\s+~\/\.claude\/hooks\/chrfalch-gate\.sh /m, what);
  }
});

test('a deploy with no machine kind leaves the gate link and the gate hook as they are, and merges no overlay', (t) => {
  const home = freshHome(t);
  deployed(home, '--kind', 'agent');
  writeFileSync(ledgerSettings(home), '{}');
  const settingsFile = path.join(home, '.claude/settings.json');
  const settings = JSON.parse(readFileSync(settingsFile, 'utf8')) as { enabledPlugins: Record<string, boolean> };
  delete settings.enabledPlugins['mac-use@mac-use-skills'];
  writeFileSync(settingsFile, JSON.stringify(settings));
  deployed(home);
  assert.equal(readlinkSync(liveGate(home)), REPO_GATE);
  assert.ok(readFileSync(path.join(home, '.claude/.ledger-manifest'), 'utf8').split('\n').includes(liveGate(home)), 'the gate link left the manifest');
  assert.equal(preToolUseCommands(home).filter((command) => command === GATE_COMMAND).length, 1);
  assert.equal(Object.hasOwn(JSON.parse(readFileSync(settingsFile, 'utf8')).enabledPlugins, 'mac-use@mac-use-skills'), false);

  const fresh = freshHome(t);
  deployed(fresh);
  assert.equal(lstatSync(liveGate(fresh), { throwIfNoEntry: false }), undefined, 'a Mac of no kind got the gate');
});

for (const [what, text, mode] of [['is not JSON', '{ not json', 0o644], ['holds no JSON object', '[]', 0o644], ['cannot be read', '{}', 0o000]] as const) {
  test(`deploy stops before it writes anything when ledger-settings.json ${what}, and names the file`, (t) => {
    const home = freshHome(t);
    writeFileSync(ledgerSettings(home), text);
    for (const kind of [[], ['--kind', 'agent']]) {
      const before = snapshot(home);
      chmodSync(ledgerSettings(home), mode);
      const result = run(home, DEPLOY, '--no-codex', '--no-githooks', ...kind);
      chmodSync(ledgerSettings(home), 0o644);
      assert.notEqual(result.status, 0, kind.join(' '));
      assert.match(result.stderr, /\.claude\/ledger-settings\.json/);
      assert.deepEqual(snapshot(home), before);
    }
  });
}

test('--kind saves the kind in a HOME with no ~/.claude yet', (t) => {
  const home = freshHome(t);
  rmSync(path.join(home, '.claude'), { recursive: true });
  deployed(home, '--kind', 'human');
  assert.equal(JSON.parse(readFileSync(ledgerSettings(home), 'utf8')).machineKind, 'human');
});

test('a deploy whose policy step fails saves no machine kind', (t) => {
  const home = freshHome(t);
  writeFileSync(path.join(home, '.claude/settings.json'), '{ not json');
  const result = run(home, DEPLOY, '--no-codex', '--no-githooks', '--kind', 'agent');
  assert.notEqual(result.status, 0);
  assert.equal(existsSync(ledgerSettings(home)), false);
});

test('bin/deploy refuses a bad --kind before it runs git or npm', (t) => {
  const home = freshHome(t);
  const checkout = path.join(home, 'checkout');
  mkdirSync(path.join(checkout, 'bin'), { recursive: true });
  for (const file of ['bin/deploy', 'bin/package.json']) writeFileSync(path.join(checkout, file), readFileSync(path.join(REPO, file)));
  const fakes = path.join(home, 'fakes');
  const calls = path.join(home, 'calls');
  mkdirSync(fakes);
  for (const tool of ['git', 'npm']) writeFileSync(path.join(fakes, tool), `#!/bin/sh\necho "${tool} $*" >> "${calls}"\nexit 1\n`, { mode: 0o755 });
  for (const args of [['--kind', 'robot'], ['--kind'], ['--kind=']]) {
    const result = spawnSync(process.execPath, [path.join(checkout, 'bin/deploy'), ...args], {
      cwd: checkout,
      env: { ...process.env, HOME: home, PATH: `${fakes}:${process.env.PATH ?? ''}`, DEPLOY_PULL_CHECK: '1' },
      encoding: 'utf8',
    });
    assert.notEqual(result.status, 0, args.join(' '));
    assert.match(result.stderr, /^deploy: --kind takes agent or human/m, args.join(' '));
  }
  assert.equal(existsSync(calls) ? readFileSync(calls, 'utf8') : '', '');
});

test('the drift hook names a failed ledger drift with its exit code', (t) => {
  const home = freshHome(t);
  const result = run(home, DEPLOY, '--no-githooks', '--kind', 'human');
  assert.equal(result.status, 0, result.stderr);
  const ledger = path.join(home, '.claude/bin/ledger');
  unlinkSync(ledger);
  writeFileSync(ledger, '#!/bin/sh\necho "policy not applied: tui"\necho boom >&2\nexit 3\n', { mode: 0o755 });
  assert.deepEqual(driftLines(home), ['  policy not applied: tui', '  drift check failed: ledger exited 3']);
});

/** A HOME whose old task list names the .claude/ledger.md of a linked worktree of ~/repos/app, from before active records. */
function homeWithUnmovedLedger(t: TestContext, markdown = ledgerText({ slug: 'task' })) {
  const home = fixtureHome(t);
  const app = repository(home, path.join(home, 'repos/app'));
  const folder = worktreeOf(app, 'task');
  git(home, app, 'worktree', 'add', '--quiet', '-b', 'me/task', folder);
  mkdirSync(path.join(folder, '.claude'));
  const file = path.join(folder, '.claude/ledger.md');
  writeFileSync(file, markdown);
  const entry = { repo: 'x', slug: 'task', path: file, branch: 'me/task', status: 'active', main: app, created: '2026-10-01T00:00:00.000Z', updated: '2026-10-01T00:00:00.000Z' };
  writeFileSync(path.join(home, '.claude/ledgers.json'), JSON.stringify([entry]));
  return { home, file, folder, app };
}

test('deploy moves each .claude/ledger.md into the ledger store once, and prints what moved', (t) => {
  const { home, file, folder } = homeWithUnmovedLedger(t);

  const deployed = runWithoutClaude(home, DEPLOY, '--no-codex');

  assert.equal(deployed.status, 0, deployed.stderr);
  assert.match(deployed.stdout, /^ledgers +moved .*\.claude\/ledger\.md to active app task/m);
  assert.equal(existsSync(file), false);
  assert.ok(fileStore(ledgerPaths(home)).active.byWorktree(folder), 'no active record names the worktree');
});

test('deploy --dry-run moves no .claude/ledger.md', (t) => {
  const { home, file } = homeWithUnmovedLedger(t);

  const deployed = runWithoutClaude(home, DEPLOY, '--dry-run', '--no-codex');

  assert.equal(deployed.status, 0, deployed.stderr);
  assert.ok(existsSync(file));
});

test('a deploy whose move of the ledgers leaves one says so, names the command to run again, and still exits 0', (t) => {
  const { home, file } = homeWithUnmovedLedger(t, '## Goal\nA ledger whose heading names no slug.\n');

  const deployed = runWithoutClaude(home, DEPLOY, '--no-codex');

  assert.equal(deployed.status, 0, deployed.stderr);
  assert.match(deployed.stdout, /^ledgers +left .*its heading names no task slug/m);
  assert.match(deployed.stdout, /ledger store migrate --active/);
  assert.ok(existsSync(file));
});

/** Adds a backlog ledger kept as Markdown, from before task records, to the store of `home`, for the repo at `app`. */
function addMarkdownBacklogLedger(home: string, app: string): string {
  const location = fileStore(ledgerPaths(home)).backlog.repoLocation(repoKeyOf(app));
  mkdirSync(location, { recursive: true });
  const file = path.join(location, 'stray.md');
  writeFileSync(file, ledgerText({ slug: 'stray', main: app }));
  return file;
}

test('--migrate runs each pending move, prints what moved, and deploys no files', (t) => {
  const { home, file, folder, app } = homeWithUnmovedLedger(t);
  const markdown = addMarkdownBacklogLedger(home, app);

  const migrated = runWithoutClaude(home, DEPLOY, '--migrate');

  assert.equal(migrated.status, 0, migrated.stderr);
  assert.match(migrated.stdout, /^ledgers +moved .*\.claude\/ledger\.md to active app task/m);
  assert.match(migrated.stdout, /^ledgers +converted backlog .* stray/m);
  assert.equal(existsSync(file), false);
  assert.equal(existsSync(markdown), false);
  assert.ok(fileStore(ledgerPaths(home)).active.byWorktree(folder), 'no active record names the worktree');
  assert.equal(existsSync(path.join(home, '.local/bin/ledger')), false);
  assert.equal(existsSync(path.join(home, '.claude/.ledger-manifest')), false);
});

test('--migrate --dry-run prints the pending moves and changes nothing', (t) => {
  const { home, file } = homeWithUnmovedLedger(t);
  const before = snapshot(home);

  const migrated = runWithoutClaude(home, DEPLOY, '--migrate', '--dry-run');

  assert.equal(migrated.status, 0, migrated.stderr);
  assert.ok(migrated.stdout.split('\n').some((line) => line.includes(`${file} → active app task`)), migrated.stdout);
  assert.doesNotMatch(migrated.stdout, /^ledgers +moved/m);
  assert.deepEqual(snapshot(home), before);
});

test('--migrate moves every task it can, names each task that stays and why, exits 6 as the move left one for a person, and never runs a move with nothing it can do', (t) => {
  const { home, app, file } = homeWithUnmovedLedger(t);
  const stuck = worktreeOf(app, 'stuck');
  git(home, app, 'worktree', 'add', '--quiet', '-b', 'me/stuck', stuck);
  mkdirSync(path.join(stuck, '.claude'));
  writeFileSync(path.join(stuck, '.claude/ledger.md'), '## Goal\nA ledger whose heading names no slug.\n');

  const migrated = runWithoutClaude(home, DEPLOY, '--migrate');

  assert.equal(migrated.status, 6, migrated.stdout);
  assert.equal(existsSync(file), false);
  assert.match(migrated.stdout, /^ledgers +moved .* to active app task/m);
  assert.match(migrated.stdout, /^moves +active +.*stuck.* stays: its heading names no task slug/m);
  assert.doesNotMatch(migrated.stdout, /Convert (repo keys|backlog and archive)/);
});

/**
 * A HOME with three finished tasks under folder names whose repo is gone or unknown, as a second machine has them: notes
 * with no ledger, a ledger whose main is `.`, and one whose main is gone and carries a note. With `stuck`, also a backlog
 * ledger whose main is gone, which needs a person; with `movable`, also a backlog ledger of the live repo ~/repos/app.
 */
function homeWithFinishedLeftovers(t: TestContext, { stuck = false, movable = false } = {}) {
  const home = fixtureHome(t);
  const store = fileStore(ledgerPaths(home));
  const notes = store.archive.evidenceLocation('expo', '2026-10-14-core-only-evidence');
  mkdirSync(notes, { recursive: true });
  writeFileSync(path.join(notes, 'red.txt'), 'failing\n');
  store.archive.write('jev-sim-controller', '2026-10-12-keychain-keys', ledgerText({ slug: 'keychain-keys', main: '.' }));
  const gone = path.join(home, 'repos/react-native-netinfo/react-native-netinfo');
  mkdirSync(path.dirname(gone), { recursive: true });
  store.archive.write('react-native-netinfo', '2026-10-28-spm-package', ledgerText({ slug: 'spm-package', main: `${gone} (lib fork clone; ledger moved here 2026-10-27, operator option 1)` }));
  if (stuck) store.backlog.write('react-native-netinfo', 'later', ledgerText({ slug: 'later', main: gone }));
  if (movable) store.backlog.write('app', 'next', ledgerText({ slug: 'next', main: repository(home, path.join(home, 'repos/app')) }));
  return { home, gone };
}

const FINISHED = ['2026-10-14-core-only-evidence', '2026-10-12-keychain-keys', '2026-10-28-spm-package'];

const finishedLines = (gone: string): string[] => [
  'moves    3 finished tasks stay under their old repo folder name, as that folder is gone or unknown. Nothing to do: they stay readable in the archive.',
  'moves    expo/2026-10-14-core-only-evidence: notes of a finished task whose ledger is not in the store',
  'moves    jev-sim-controller/2026-10-12-keychain-keys: its saved main checkout "." is a relative path, so its repo folder cannot be recovered',
  `moves    react-native-netinfo/2026-10-28-spm-package: its repo folder ${gone} is gone`,
];

for (const dry of [false, true]) {
  test(`--migrate${dry ? ' --dry-run' : ''} names the finished tasks that stay under a gone folder name as nothing to do, and exits 0`, (t) => {
    const { home, gone } = homeWithFinishedLeftovers(t);

    const migrated = runWithoutClaude(home, DEPLOY, '--migrate', ...(dry ? ['--dry-run'] : []));

    assert.equal(migrated.status, 0, migrated.stdout);
    assert.deepEqual(migrated.stdout.trimEnd().split('\n'), finishedLines(gone));
  });
}

test('--migrate names the tasks that need a person apart from the finished tasks that stay, and exits 6 as it can move none', (t) => {
  const { home, gone } = homeWithFinishedLeftovers(t, { stuck: true });

  const migrated = runWithoutClaude(home, DEPLOY, '--migrate');

  assert.equal(migrated.status, 6, migrated.stdout);
  assert.deepEqual(migrated.stdout.trimEnd().split('\n'), [
    'moves    1 task needs a person to move it:',
    `moves    repo-ids backlog react-native-netinfo/later stays: its repo folder ${gone} is gone`,
    ...finishedLines(gone),
    'Nothing deploy can move: each task above stays for the reason it names.',
  ]);
});

test('--migrate --dry-run names the tasks that need a person and exits 0, as it moves nothing anyway', (t) => {
  const { home } = homeWithFinishedLeftovers(t, { stuck: true });

  const migrated = runWithoutClaude(home, DEPLOY, '--migrate', '--dry-run');

  assert.equal(migrated.status, 0, migrated.stdout);
  assert.match(migrated.stdout, /^moves {4}1 task needs a person to move it:$/m);
});

test('--migrate that moves a task names each task that stays once, under one line for the finished ones, and exits 6 as one still needs a person', (t) => {
  const { home } = homeWithFinishedLeftovers(t, { movable: true, stuck: true });

  const migrated = runWithoutClaude(home, DEPLOY, '--migrate');

  assert.equal(migrated.status, 6, migrated.stdout);
  const lines = migrated.stdout.split('\n');
  assert.match(migrated.stdout, /^ledgers +moved backlog app\/next to /m);
  for (const name of [...FINISHED, 'react-native-netinfo/later']) assert.equal(lines.filter((line) => line.includes(name)).length, 1, `${name}:\n${migrated.stdout}`);
  assert.equal(lines.filter((line) => /\d+ finished tasks? /.test(line)).length, 1, migrated.stdout);
});

test('runMoves, as the wizard runs it, exits 6 as --migrate does when a task its last check names still needs a person', (t) => {
  const { home } = homeWithFinishedLeftovers(t, { movable: true, stuck: true });
  const deployModule = JSON.stringify(path.join(REPO, 'tools/deploy.ts'));

  const ran = runWithoutClaude(home, [process.execPath, '--import', 'tsx', '--input-type=module', '-e', `const { runMoves } = await import(${deployModule}); process.exitCode = runMoves(process.env.HOME);`]);

  assert.equal(ran.status, 6, ran.stdout + ran.stderr);
  assert.match(ran.stdout, /^ledgers +moved backlog app\/next to /m);
});

test('--migrate words its leftovers as ledger store migrate --pending does', (t) => {
  const { home } = homeWithFinishedLeftovers(t, { stuck: true });

  const pending = runWithoutClaude(home, [path.join(REPO, 'bin/ledger')], 'store', 'migrate', '--pending');
  const migrated = runWithoutClaude(home, DEPLOY, '--migrate', '--dry-run');

  assert.equal(pending.status, 0, pending.stderr);
  const unindented = (lines: string[]): string[] => lines.filter((line) => !line.startsWith(' '));
  assert.deepEqual(
    unindented(migrated.stdout.trimEnd().split('\n').filter((line) => /^moves +\d/.test(line)).map((line) => line.replace(/^moves +/, ''))),
    unindented(pending.stdout.trimEnd().split('\n')),
  );
  assert.deepEqual(
    migrated.stdout.split('\n').filter((line) => FINISHED.some((name) => line.includes(name))).map((line) => line.replace(/^moves +/, '')),
    pending.stdout.split('\n').filter((line) => FINISHED.some((name) => line.includes(name))).map((line) => line.trim()),
  );
});

for (const dry of [false, true]) {
  test(`plain deploy${dry ? ' --dry-run' : ''} prints nothing for finished tasks that stay under a gone folder name`, (t) => {
    const { home } = homeWithFinishedLeftovers(t);

    const deployed = runWithoutClaude(home, DEPLOY, '--no-codex', ...(dry ? ['--dry-run'] : []));

    assert.equal(deployed.status, 0, deployed.stderr);
    assert.doesNotMatch(deployed.stdout, /^moves /m);
    assert.doesNotMatch(deployed.stdout, /keychain-keys|spm-package|core-only-evidence/);
  });
}

/**
 * Runs deploy --migrate against a stub bin/ledger: --pending lists one records move, and the move exits `status`. After
 * the move, --pending lists nothing, unless `sticky`; with `once`, it lists nothing after its first answer.
 */
function migrateWithStubLedger(t: TestContext, status: number, { sticky = false, once = false } = {}) {
  const repo = mkdtempSync(path.join(tmpdir(), 'ledger-stub-repo-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  mkdirSync(path.join(repo, 'bin'));
  const move = { kind: 'records', from: 'Markdown backlog app stray', to: 'task record', auto: true };
  writeFileSync(path.join(repo, 'bin/pending.json'), JSON.stringify({ moves: [move] }));
  writeFileSync(path.join(repo, 'bin/status'), String(status));
  if (sticky) writeFileSync(path.join(repo, 'bin/sticky'), '');
  if (once) writeFileSync(path.join(repo, 'bin/once'), '');
  const nothing = `echo '{"moves":[]}' > "$here/pending.json"`;
  writeFileSync(
    path.join(repo, 'bin/ledger'),
    [
      '#!/bin/sh',
      'here=$(dirname "$0")',
      'case "$*" in',
      `  *--pending*) cat "$here/pending.json"; if [ -e "$here/once" ]; then ${nothing}; fi ;;`,
      `  *) echo "ran $*"; if [ ! -e "$here/sticky" ]; then ${nothing}; fi; exit "$(cat "$here/status")" ;;`,
      'esac',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  const ran = deployMigrate(t, repo);
  return { ...ran, moved: /^ledgers +ran store migrate --records$/m.test(ran.stdout) };
}

/** Runs deploy --migrate with the bin/ledger of `repo`. */
function deployMigrate(t: TestContext, repo: string) {
  const deployModule = JSON.stringify(path.join(REPO, 'tools/deploy.ts'));
  return spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `const { main } = await import(${deployModule}); main(['--migrate']);`], {
    cwd: REPO,
    env: { ...process.env, HOME: freshHome(t), DEPLOY_REPO: repo },
    encoding: 'utf8',
  });
}

/** What `ledger store migrate --pending --json` prints, and the code it exits with. */
type Check = { status: number; stdout: string };

const refusal = (status: number): Check => ({ status, stdout: JSON.stringify({ ok: false, error: 'the check stopped', ...(status === 6 ? { needsOperator: true } : {}) }) });

/**
 * A stub bin/ledger for deploy --migrate: --pending lists a move of each kind in `pending` that has not run, or answers
 * `check` when it is set; each move exits with its kind's status in `exits`, 0 by default, and from then on --pending
 * answers `checkAfterMove` when that is set. Gives deploy's run and the kinds whose move it ran, in order.
 */
function migrateWithScriptedLedger(t: TestContext, script: { pending: string[]; exits?: Record<string, number>; check?: Check; checkAfterMove?: Check }) {
  const repo = mkdtempSync(path.join(tmpdir(), 'ledger-stub-repo-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  mkdirSync(path.join(repo, 'bin'));
  writeFileSync(path.join(repo, 'bin/script.json'), JSON.stringify({ exits: {}, ...script }));
  writeFileSync(
    path.join(repo, 'bin/stub.cjs'),
    [
      "const fs = require('node:fs');",
      "const file = require('node:path').join(__dirname, 'script.json');",
      "const script = JSON.parse(fs.readFileSync(file, 'utf8'));",
      'const args = process.argv.slice(2);',
      "if (args.includes('--pending')) {",
      "  const check = script.check ?? { status: 0, stdout: JSON.stringify({ moves: script.pending.map((kind) => ({ kind, from: `${kind} task`, to: 'its new place', auto: true })) }) };",
      '  process.stdout.write(check.stdout);',
      '  process.exitCode = check.status;',
      '} else {',
      '  const kind = args[args.length - 1].slice(2);',
      "  console.log(`ran ${args.join(' ')}`);",
      '  script.pending = script.pending.filter((each) => each !== kind);',
      '  if (script.checkAfterMove) script.check = script.checkAfterMove;',
      '  fs.writeFileSync(file, JSON.stringify(script));',
      '  process.exitCode = script.exits[kind] ?? 0;',
      '}',
      '',
    ].join('\n'),
  );
  writeFileSync(path.join(repo, 'bin/ledger'), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} "$(dirname "$0")/stub.cjs" "$@"\n`, { mode: 0o755 });
  const ran = deployMigrate(t, repo);
  return { ...ran, moved: [...ran.stdout.matchAll(/^ledgers +ran store migrate --(\S+)$/gm)].map(([, kind]) => kind) };
}

test('--migrate exits 0 when a move exits 1 and leaves nothing it could move', (t) => {
  const ran = migrateWithStubLedger(t, 1);
  assert.equal(ran.status, 0, ran.stdout);
  assert.ok(ran.moved, ran.stdout);
});

test('--migrate exits 1 when a move exits above 1, and says so', (t) => {
  const ran = migrateWithStubLedger(t, 2);
  assert.equal(ran.status, 1, ran.stdout);
  assert.ok(ran.moved, ran.stdout);
  assert.match(ran.stdout, /ledger store migrate --records exited 2/);
});

test('--migrate exits 6 when a move exits 6, as a task it left needs a person, and calls no move failed', (t) => {
  const ran = migrateWithStubLedger(t, 6);
  assert.equal(ran.status, 6, ran.stdout);
  assert.ok(ran.moved, ran.stdout);
  assert.doesNotMatch(ran.stdout, /exited 6/);
});

test('--migrate exits 6, and runs no move, when the check for moves exits 6, as a person must act first', (t) => {
  const ran = migrateWithScriptedLedger(t, { pending: ['records'], check: refusal(6) });
  assert.equal(ran.status, 6, ran.stdout);
  assert.deepEqual(ran.moved, []);
  assert.match(ran.stdout, /could not check for moves: the check stopped/);
});

test('--migrate exits 1, not 0, when the check for moves fails another way or exits 0 with no list', (t) => {
  for (const check of [refusal(1), refusal(2), { status: 0, stdout: 'no JSON' }]) {
    const ran = migrateWithScriptedLedger(t, { pending: ['records'], check });
    assert.equal(ran.status, 1, `${JSON.stringify(check)}\n${ran.stdout}`);
    assert.deepEqual(ran.moved, []);
  }
});

test('--migrate exits 6 when a move exits 6 and a check after it fails, before the next kind or at the end', (t) => {
  for (const kind of ['repo-ids', 'records']) {
    const ran = migrateWithScriptedLedger(t, { pending: [kind], exits: { [kind]: 6 }, checkAfterMove: refusal(1) });
    assert.equal(ran.status, 6, `${kind}\n${ran.stdout}`);
    assert.deepEqual(ran.moved, [kind]);
    assert.match(ran.stdout, /could not check for moves: the check stopped/);
  }
});

test('--migrate exits 6 when one move exits 6 and another breaks, in either order, and names the one that broke', (t) => {
  for (const exits of [{ 'repo-ids': 6, records: 2 }, { 'repo-ids': 2, records: 6 }]) {
    const ran = migrateWithScriptedLedger(t, { pending: ['repo-ids', 'records'], exits });
    assert.equal(ran.status, 6, `${JSON.stringify(exits)}\n${ran.stdout}`);
    assert.deepEqual(ran.moved, ['repo-ids', 'records']);
    assert.match(ran.stdout, new RegExp(`ledger store migrate --${exits['repo-ids'] === 2 ? 'repo-ids' : 'records'} exited 2`));
  }
});

test('--migrate exits 1 when a move it ran is still to do after the run', (t) => {
  const ran = migrateWithStubLedger(t, 0, { sticky: true });
  assert.equal(ran.status, 1, ran.stdout);
  assert.ok(ran.moved, ran.stdout);
  assert.match(ran.stdout, /^moves +records +Markdown backlog app stray → task record$/m);
});

test('--migrate checks again before each kind, and runs no move the fresh check no longer lists', (t) => {
  const ran = migrateWithStubLedger(t, 0, { once: true });
  assert.equal(ran.status, 0, ran.stdout);
  assert.ok(!ran.moved, ran.stdout);
});

test('plain deploy moves the .claude/ledger.md files, then names the other pending moves and how to run them', (t) => {
  const { home, file, app } = homeWithUnmovedLedger(t);
  const markdown = addMarkdownBacklogLedger(home, app);

  const deployed = runWithoutClaude(home, DEPLOY, '--no-codex');

  assert.equal(deployed.status, 0, deployed.stderr);
  assert.equal(existsSync(file), false);
  assert.ok(existsSync(markdown), 'deploy converted the Markdown ledger without being asked');
  assert.ok(deployed.stdout.split('\n').some((line) => line.includes('Markdown backlog app stray → task record')), deployed.stdout);
  assert.doesNotMatch(deployed.stdout, /\.claude\/ledger\.md → /);
  assert.match(deployed.stdout, /deploy --migrate to move them\./);
});

test('plain deploy with no other pending moves gives no --migrate hint', (t) => {
  const { home } = homeWithUnmovedLedger(t);
  const deployed = runWithoutClaude(home, DEPLOY, '--no-codex');
  assert.equal(deployed.status, 0, deployed.stderr);
  assert.doesNotMatch(deployed.stdout, /--migrate/);
});

test('deploy --dry-run lists the moves still to do', (t) => {
  const { home, file } = homeWithUnmovedLedger(t);

  const deployed = runWithoutClaude(home, DEPLOY, '--dry-run', '--no-codex');

  assert.equal(deployed.status, 0, deployed.stderr);
  assert.match(deployed.stdout, /^moves +still to do:$/m);
  assert.ok(deployed.stdout.split('\n').some((line) => line.includes(`${file} → active app task`)), deployed.stdout);
});
