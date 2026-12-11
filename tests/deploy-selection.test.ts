import assert from 'node:assert/strict';
import { existsSync, lstatSync, readdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import { deployHere } from './deploy-here.js';
import { freshHome, REPO } from './helpers.js';
import { markdownNames, rulesIn, agentsIn } from './deploy-shared.js';

test('filtered deploy generates only the requested rules and models', (t) => {
  const home = freshHome(t);

  deployHere(home);
  deployHere(home, '--no-argent', '--models', 'opus-5.5,sonnet-5.5');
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

  deployHere(home);
  deployHere(home, '--no-argent', '--models', 'opus-5.5,sonnet-5.5');
  deployHere(home);
  assert.deepEqual(
    rulesIn(home),
    allRules,
    'a later full deploy restores the dropped rule',
  );
});

test('--revert removes deployed rules, agents, and manifest', (t) => {
  const home = freshHome(t);
  deployHere(home);
  deployHere(home, '--no-argent', '--models', 'opus-5.5,sonnet-5.5');
  deployHere(home);

  const result = deployHere(home, '--revert');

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

  deployHere(home);
  assert.ok(
    readFileSync(claudeMd, 'utf8') === 'MY OWN CONTRACT\n' &&
      !lstatSync(claudeMd).isSymbolicLink(),
    'a CLAUDE.md of your own survives a deploy untouched',
  );
});

test('deploy retires an old CLAUDE.md symlink into the repository', (t) => {
  const home = freshHome(t, true);
  const claudeMd = path.join(home, '.claude', 'CLAUDE.md');

  deployHere(home);
  unlinkSync(claudeMd);
  symlinkSync(path.join(REPO, 'CLAUDE.md'), claudeMd);
  const result = deployHere(home);
  assert.ok(
    !existsSync(claudeMd) && result.stdout.includes('retire'),
    `an old CLAUDE.md symlink into this repo is retired: ${result.stdout.slice(-200)}`,
  );
});

test('--agents deploys only the named agents', (t) => {
  const home = freshHome(t);

  const selected = deployHere(home, '--agents', 'runner,reviewer');
  assert.deepEqual(
    { status: selected.status, agents: agentsIn(home) },
    { status: 0, agents: ['reviewer', 'runner'] },
    `--agents deploys only the agents named: ${selected.stderr}`,
  );
});

test('--agents rejects an unknown agent name', (t) => {
  const home = freshHome(t);
  deployHere(home, '--agents', 'runner,reviewer');

  const unknownAgent = deployHere(home, '--agents', 'no-such-agent');
  assert.ok(
    unknownAgent.status !== 0 && unknownAgent.stderr.includes('unknown agent'),
    '--agents rejects an unknown name',
  );
});

test('--models rejects an unknown model name', (t) => {
  const home = freshHome(t);
  deployHere(home, '--agents', 'runner,reviewer');
  deployHere(home, '--agents', 'no-such-agent');

  const unknownModel = deployHere(home, '--models', 'no-such-model');
  assert.ok(
    unknownModel.status !== 0 && unknownModel.stderr.includes('unknown feature'),
    '--models rejects an unknown name',
  );
});

test('nonterminal deploy refuses to replace an owned file', (t) => {
  const home = freshHome(t);
  const owned = path.join(home, '.claude', 'ledger.template.md');
  deployHere(home, '--agents', 'runner,reviewer');
  unlinkSync(owned);
  writeFileSync(owned, 'MINE\n');

  const refused = deployHere(home);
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
  deployHere(home, '--agents', 'runner,reviewer');
  unlinkSync(owned);
  writeFileSync(owned, 'MINE\n');
  deployHere(home);

  const forced = deployHere(home, '--force');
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
