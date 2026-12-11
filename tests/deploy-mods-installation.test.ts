import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { deployHere, deployHereWithoutClaude } from './deploy-here.js';
import { claudeCalls, claudeLists, failClaude, freshHome, REPO } from './helpers.js';
import { REPO_ARGUMENT, LIST_MARKETPLACES, LIST_PLUGINS, INSTALL_LEDGER, changesState, registeredAt, installed, LEDGER_AT_USER } from './deploy-mods-shared.js';

const ADD = `plugin marketplace add ${REPO_ARGUMENT} --scope user`;

test('the repo ships a marketplace that lists the ledger mod and the ledger-t3 mod', () => {
  const marketplace = JSON.parse(readFileSync(path.join(REPO, '.claude-plugin/marketplace.json'), 'utf8'));
  assert.equal(marketplace.name, 'ledger');
  assert.deepEqual(
    marketplace.plugins.map(({ name, source }: { name: string; source: string }) => ({ name, source })),
    [{ name: 'ledger', source: './mods/ledger' }, { name: 'ledger-t3', source: './mods/ledger-t3' }],
  );
});

test('deploy adds this repo as a marketplace, then installs the ledger mod and nothing else', (t) => {
  const home = freshHome(t);

  const result = deployHere(home);

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(claudeCalls(home), [LIST_MARKETPLACES, ADD, LIST_PLUGINS, INSTALL_LEDGER]);
  assert.match(result.stdout, /^mods {5}installed ledger@ledger \(\/ledger\)$/m);
  assert.doesNotMatch(result.stdout, /worktrees/);
});

test('a second deploy finds the marketplace and the mod and changes neither', (t) => {
  const home = freshHome(t);
  deployHere(home);
  const before = claudeCalls(home).length;

  const result = deployHere(home);

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(claudeCalls(home).slice(before), [LIST_MARKETPLACES, LIST_PLUGINS]);
});

test('--dry-run names the ledger mod and neither adds nor installs', (t) => {
  const home = freshHome(t);

  const result = deployHere(home, '--dry-run');

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(claudeCalls(home).filter(changesState), []);
  assert.match(result.stdout, /^(would )?mods\b.*\bledger\b/m);
});

test('--no-mods runs no claude command and says the step was skipped', (t) => {
  const home = freshHome(t);

  const result = deployHere(home, '--no-mods');

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(claudeCalls(home), []);
  assert.match(result.stdout, /^mods {5}skipped \(--no-mods\)$/m);
});

test('without claude on PATH deploy skips the mods step and succeeds', (t) => {
  const home = freshHome(t);

  const result = deployHereWithoutClaude(home);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^mods {5}skipped/m);
});

for (const step of ['add', 'install'] as const) {
  test(`a failing ${step} fails deploy with a message on stderr`, (t) => {
    const home = freshHome(t);
    failClaude(home, step);

    const result = deployHere(home);

    assert.equal(result.status, 1, result.stdout);
    assert.notEqual(result.stderr.trim(), '');
  });
}

test('--revert runs no claude command and prints how to remove the mods', (t) => {
  const home = freshHome(t);
  deployHere(home);
  const before = claudeCalls(home).length;

  const result = deployHere(home, '--revert');

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(claudeCalls(home).slice(before), []);
  assert.ok(result.stdout.includes('claude plugin uninstall ledger'), result.stdout);
  assert.ok(!result.stdout.includes('worktrees'), result.stdout);
  assert.ok(result.stdout.includes('claude plugin marketplace remove ledger'), result.stdout);
});

test('deploy reports the ledger mod as already installed', (t) => {
  const home = freshHome(t);
  claudeLists(home, { marketplaces: registeredAt(REPO_ARGUMENT), plugins: installed(LEDGER_AT_USER) });

  const result = deployHere(home);

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(claudeCalls(home), [LIST_MARKETPLACES, LIST_PLUGINS]);
  assert.match(result.stdout, /^mods {5}ledger@ledger already installed$/m);
});

// The ledger-t3 mod follows the t3 feature: --t3, --no-t3, or T3 Code found by ~/.t3 or T3CODE_HOME.
const INSTALL_LEDGER_T3 = 'plugin install ledger-t3@ledger --scope user';

const UNINSTALL_LEDGER_T3 = 'plugin uninstall ledger-t3@ledger --scope user';

const LEDGER_T3_AT_USER = { id: 'ledger-t3@ledger', scope: 'user', installPath: path.join(REPO, 'mods/ledger-t3') };

const withT3Found: [string, (t: TestContext) => { home: string; args: string[] }][] = [
  ['--t3', (t) => ({ home: freshHome(t), args: ['--t3'] })],
  [
    'a ~/.t3 folder',
    (t) => {
      const home = freshHome(t);
      mkdirSync(path.join(home, '.t3'));
      return { home, args: [] };
    },
  ],
];

for (const [how, setUp] of withT3Found) {
  test(`with T3 Code on by ${how}, deploy installs the ledger mod, then the ledger-t3 mod`, (t) => {
    const { home, args } = setUp(t);

    const result = deployHere(home, ...args);

    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(claudeCalls(home), [LIST_MARKETPLACES, ADD, LIST_PLUGINS, INSTALL_LEDGER, INSTALL_LEDGER_T3]);
  });
}

for (const [how, args] of [['not found', []], ['turned off by --no-t3', ['--no-t3']]] as const) {
  test(`with T3 Code ${how}, deploy uninstalls the ledger-t3 mod it installed and keeps the ledger mod`, (t) => {
    const home = freshHome(t);
    if (args.length > 0) mkdirSync(path.join(home, '.t3'));
    claudeLists(home, { marketplaces: registeredAt(REPO_ARGUMENT), plugins: installed(LEDGER_AT_USER, LEDGER_T3_AT_USER) });

    const result = deployHere(home, ...args);

    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(claudeCalls(home), [LIST_MARKETPLACES, LIST_PLUGINS, UNINSTALL_LEDGER_T3]);
  });
}

const otherLedgerT3Installs: [string, { id: string; scope: string }[]][] = [
  ['not installed', []],
  ['installed only at project scope', [{ id: 'ledger-t3@ledger', scope: 'project' }]],
];

for (const [how, plugins] of otherLedgerT3Installs) {
  test(`with T3 Code not found and the ledger-t3 mod ${how}, deploy uninstalls nothing`, (t) => {
    const home = freshHome(t);
    claudeLists(home, { marketplaces: registeredAt(REPO_ARGUMENT), plugins: installed(LEDGER_AT_USER, ...plugins) });

    const result = deployHere(home);

    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(claudeCalls(home), [LIST_MARKETPLACES, LIST_PLUGINS]);
  });
}
