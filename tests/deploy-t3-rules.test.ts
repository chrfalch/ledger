import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import { DeployError, detectT3, parseDeployArguments } from '../tools/deploy.js';
import { freshHome, REPO, run, snapshot } from './helpers.js';
import { DEPLOY, markdownNames, rulesIn, ruleHashes, T3_TEXT, t3TextIn } from './deploy-shared.js';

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
