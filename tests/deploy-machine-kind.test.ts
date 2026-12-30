import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import { deployHere } from './deploy-here.js';
import { freshHome, REPO, run, snapshot } from './helpers.js';
import { DEPLOY, driftLines } from './deploy-shared.js';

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
  const result = deployHere(home, '--no-codex', '--no-githooks', ...args);
  assert.equal(result.status, 0, result.stderr);
  return result;
}

test('--kind takes only agent or human; another value fails and writes nothing', (t) => {
  const home = freshHome(t);
  const before = snapshot(home);
  for (const args of [['--kind', 'robot'], ['--kind'], ['--kind=']]) {
    const result = deployHere(home, ...args);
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
  const result = deployHere(home, '--dry-run', '--kind', 'agent');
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

test('a human deploy keeps a gate that your own settings call, as a copy or a link', (t) => {
  for (const place of [(gate: string) => writeFileSync(gate, readFileSync(REPO_GATE)), (gate: string) => symlinkSync(REPO_GATE, gate)]) {
    const home = freshHome(t);
    mkdirSync(path.dirname(liveGate(home)), { recursive: true });
    place(liveGate(home));
    const settingsFile = path.join(home, '.claude/settings.json');
    const settings = existsSync(settingsFile) ? (JSON.parse(readFileSync(settingsFile, 'utf8')) as object) : {};
    writeFileSync(settingsFile, JSON.stringify({ ...settings, hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: `${GATE_COMMAND} --everywhere` }] }] } }));
    for (const args of [['--dry-run', '--kind', 'human'], ['--kind', 'human'], []]) {
      const result = deployed(home, ...args);
      assert.deepEqual(readFileSync(liveGate(home)), readFileSync(REPO_GATE));
      assert.match(result.stdout, /^kept\s+~\/\.claude\/hooks\/chrfalch-gate\.sh/m);
      assert.ok(preToolUseCommands(home).includes(`${GATE_COMMAND} --everywhere`));
    }
  }
});

test('a human deploy reads past hook settings of an odd shape', (t) => {
  for (const hooks of [null, { PreToolUse: {} }, { PreToolUse: [null] }, { PreToolUse: [{ hooks: [{ command: 5 }] }] }]) {
    const home = freshHome(t);
    mkdirSync(path.dirname(liveGate(home)), { recursive: true });
    writeFileSync(liveGate(home), readFileSync(REPO_GATE));
    writeFileSync(path.join(home, '.claude/settings.json'), JSON.stringify({ hooks }));
    deployed(home, '--kind', 'human');
    assert.equal(existsSync(liveGate(home)), false, JSON.stringify(hooks));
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
      const result = deployHere(home, '--no-codex', '--no-githooks', ...kind);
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
  // Spawned, so that the failed policy step is a process that exits non-zero, as in use.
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
  const result = deployHere(home, '--no-githooks', '--kind', 'human');
  assert.equal(result.status, 0, result.stderr);
  const ledger = path.join(home, '.claude/bin/ledger');
  unlinkSync(ledger);
  writeFileSync(ledger, '#!/bin/sh\necho "policy not applied: tui"\necho boom >&2\nexit 3\n', { mode: 0o755 });
  assert.deepEqual(driftLines(home), ['  policy not applied: tui', '  drift check failed: ledger exited 3']);
});
