import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { applyJson } from '../tools/apply-policy.js';
import { driftIssues } from '../tools/ledger/drift.js';
import { readMachineKind } from '../tools/ledger/settings.js';
import { git, home, runInProcessWith } from './ledger-core-fixtures.js';
import { REPO } from './helpers.js';

const POLICY = path.join(REPO, 'settings.policy.json');
const AGENT_POLICY = path.join(REPO, 'settings.policy.agent.json');
const GATE = '"$HOME"/.claude/hooks/chrfalch-gate.sh';
const KIND_NOT_SET = 'machine kind not set: run bin/deploy --kind agent or --kind human';

type Json = Record<string, unknown>;

const settingsPath = (h: string): string => path.join(h, '.claude/settings.json');
const localSettingsPath = (h: string): string => path.join(h, '.claude/settings.local.json');
const readJson = (file: string): Json => JSON.parse(readFileSync(file, 'utf8')) as Json;

function editSettings(h: string, edit: (settings: Json) => void, file = settingsPath(h)): void {
  const settings = readJson(file);
  edit(settings);
  writeFileSync(file, JSON.stringify(settings, null, 2));
}

function setKind(h: string, machineKind: unknown): void {
  writeFileSync(path.join(h, '.claude/ledger-settings.json'), JSON.stringify({ host: 'mini-m4', machineKind }));
}

function linkAgentHook(h: string): void {
  mkdirSync(path.join(h, '.claude/hooks'), { recursive: true });
  symlinkSync(path.join(REPO, 'hooks/agent/chrfalch-gate.sh'), path.join(h, '.claude/hooks/chrfalch-gate.sh'));
}

/** A HOME whose settings hold the policy as deploy applies it for `kind`, with the agent hook linked on an agent Mac. */
function deployedHome(t: TestContext, kind: 'agent' | 'human'): string {
  const h = home(t);
  const backup = path.join(h, 'backup');
  applyJson(POLICY, settingsPath(h), backup, false, kind === 'agent' ? { overlayPath: AGENT_POLICY } : {});
  setKind(h, kind);
  if (kind === 'agent') linkAgentHook(h);
  return h;
}

/** The issues of `h`, with a checkout that has no origin, so the behind-origin check stays silent. */
const issues = (h: string, options: Parameters<typeof driftIssues>[2] = {}): string[] => driftIssues(h, REPO, { checkout: h, ...options });

for (const kind of ['agent', 'human'] as const) {
  test(`a Mac of kind ${kind} with the policy applied has no drift`, (t) => {
    assert.deepEqual(issues(deployedHome(t, kind)), []);
  });
}

test('machineKind reads as agent or human; any other value, or none, reads as unset', (t) => {
  const h = home(t);
  assert.equal(readMachineKind(h), undefined);
  for (const kind of ['agent', 'human'] as const) {
    setKind(h, kind);
    assert.equal(readMachineKind(h), kind);
  }
  for (const other of ['Agent', 'robot', '', 1, null, true]) {
    setKind(h, other);
    assert.equal(readMachineKind(h), undefined, JSON.stringify(other));
  }
});

test('a Mac with no machine kind, or one of no known kind, is told to set it, and is held to the base policy', (t) => {
  for (const kind of [undefined, 'robot']) {
    const h = deployedHome(t, 'human');
    setKind(h, kind);
    assert.deepEqual(issues(h), [KIND_NOT_SET]);
  }
});

test('each policy allow rule absent from the live allow rules is named, and a retired one still there too', (t) => {
  const h = deployedHome(t, 'human');
  editSettings(h, (settings) => {
    const permissions = settings.permissions as { allow: string[] };
    permissions.allow = [...permissions.allow.filter((rule) => rule !== 'Bash(ledger go:*)' && rule !== 'mcp__argent'), 'Bash(ledger old:*)'];
  });
  assert.deepEqual(issues(h, { retiredAllowRules: new Set(['Bash(ledger old:*)']) }), [
    'allow rule missing: Bash(ledger go:*)',
    'allow rule missing: mcp__argent',
    'retired allow rule still present: Bash(ledger old:*)',
  ]);
});

test('a policy hook command absent from its live event is named, also when another entry of the event is there', (t) => {
  const h = deployedHome(t, 'human');
  editSettings(h, (settings) => {
    const hooks = settings.hooks as Record<string, unknown[]>;
    hooks.SessionStart = hooks.SessionStart.slice(0, 1);
    delete hooks.PermissionDenied;
  });
  assert.deepEqual(issues(h), [
    'hook missing: PermissionDenied "$HOME"/.claude/hooks/logged.sh denied-read-retry.sh',
    'hook missing: SessionStart "$HOME"/.claude/bin/ledger hook safeguard-report',
  ]);
});

test('an agent Mac without the gate hook in its settings or linked is told both', (t) => {
  const h = deployedHome(t, 'human');
  setKind(h, 'agent');
  editSettings(h, (settings) => {
    settings.enabledPlugins = { 'ledger@ledger': false, 'ledger-t3@ledger': false, 'mac-use@mac-use-skills': true };
    settings.extraKnownMarketplaces = readJson(AGENT_POLICY).extraKnownMarketplaces;
  });
  assert.deepEqual(issues(h), [`hook missing: PreToolUse ${GATE}`, 'agent hook not linked: chrfalch-gate.sh']);
});

test('an agent Mac whose gate is a copy, not a link into the repo, is told it is not linked', (t) => {
  const h = deployedHome(t, 'agent');
  const gate = path.join(h, '.claude/hooks/chrfalch-gate.sh');
  unlinkSync(gate);
  writeFileSync(gate, readFileSync(path.join(REPO, 'hooks/agent/chrfalch-gate.sh')));
  assert.deepEqual(issues(h), ['agent hook not linked: chrfalch-gate.sh']);
});

test('a non-agent Mac whose settings still run the gate hook is told so', (t) => {
  const h = deployedHome(t, 'human');
  editSettings(h, (settings) => {
    const hooks = settings.hooks as Record<string, unknown[]>;
    hooks.PreToolUse = [{ matcher: 'Bash', hooks: [{ type: 'command', command: GATE }] }, ...hooks.PreToolUse];
  });
  assert.deepEqual(issues(h), [`agent hook present on a non-agent Mac: ${GATE}`]);
});

test('an agent Mac whose gate entry has another matcher is told the hook is missing', (t) => {
  const h = deployedHome(t, 'agent');
  editSettings(h, (settings) => {
    const hooks = settings.hooks as Record<string, Json[]>;
    hooks.PreToolUse = hooks.PreToolUse.map((entry) => (JSON.stringify(entry).includes('chrfalch-gate') ? { ...entry, matcher: 'Edit' } : entry));
  });
  assert.deepEqual(issues(h), [`hook missing: PreToolUse ${GATE}`]);
});

test('a human Mac that runs the gate hook under any event is told so', (t) => {
  const h = deployedHome(t, 'human');
  editSettings(h, (settings) => {
    (settings.hooks as Record<string, unknown[]>).PostToolUse = [{ matcher: 'Edit', hooks: [{ type: 'command', command: GATE }] }];
  });
  assert.deepEqual(issues(h), [`agent hook present on a non-agent Mac: ${GATE}`]);
});

test('a Mac with no machine kind that runs the gate hook is only told to set its kind', (t) => {
  const h = deployedHome(t, 'human');
  setKind(h, undefined);
  editSettings(h, (settings) => {
    const hooks = settings.hooks as Record<string, unknown[]>;
    hooks.PreToolUse = [{ matcher: 'Bash', hooks: [{ type: 'command', command: GATE }] }, ...hooks.PreToolUse];
  });
  assert.deepEqual(issues(h), [KIND_NOT_SET]);
});

/** A HOME of kind human with the policy applied from a repo whose policy also sets deny and ask rules and a permission mode. */
function permissionsPolicyHome(t: TestContext): { h: string; drift: () => string[] } {
  const h = home(t);
  const repo = path.join(h, 'repo');
  mkdirSync(repo);
  const policy = readJson(POLICY);
  policy.permissions = { ...(policy.permissions as Json), deny: ['Bash(rm -rf:*)'], ask: ['Bash(git push:*)'], defaultMode: 'acceptEdits' };
  writeFileSync(path.join(repo, 'settings.policy.json'), JSON.stringify(policy));
  writeFileSync(path.join(repo, 'settings.policy.agent.json'), readFileSync(AGENT_POLICY));
  applyJson(path.join(repo, 'settings.policy.json'), settingsPath(h), path.join(h, 'backup'));
  setKind(h, 'human');
  return { h, drift: () => driftIssues(h, repo, { checkout: h }) };
}

test('a policy that sets a permission mode, applied, is no drift', (t) => {
  assert.deepEqual(permissionsPolicyHome(t).drift(), []);
});

test('the deny and ask rules and the permission mode a policy sets are compared exactly', (t) => {
  const { h, drift } = permissionsPolicyHome(t);
  editSettings(h, (settings) => {
    const permissions = settings.permissions as Json;
    permissions.deny = ['Bash(rm -rf:*)', 'Bash(sudo:*)'];
    delete permissions.ask;
    permissions.defaultMode = 'plan';
  });
  assert.deepEqual(drift(), [
    'policy not applied: permissions.deny',
    'policy not applied: permissions.ask',
    'policy not applied: permissions.defaultMode',
    'permission mode set on this Mac: permissions.defaultMode=plan',
  ]);
});

test('a policy key whose live value differs is named, compared exactly and not as a substring', (t) => {
  const h = deployedHome(t, 'agent');
  editSettings(h, (settings) => {
    settings.tui = 'compact';
    (settings.statusLine as Json).command = '"$HOME"/.claude/hooks/statusline.sh --wide';
    (settings.attribution as Json).extra = 'kept';
    settings.enabledPlugins = { 'ledger@ledger': false, 'ledger-t3@ledger': false, 'mac-use@mac-use-skills': false, 'other@x': true };
  });
  assert.deepEqual(issues(h), ['policy not applied: statusLine', 'policy not applied: tui', 'policy not applied: enabledPlugins']);
});

test('a permission mode set in settings.json or settings.local.json is named with its value', (t) => {
  const h = deployedHome(t, 'human');
  editSettings(h, (settings) => {
    settings.skipDangerousModePermissionPrompt = true;
  });
  writeFileSync(localSettingsPath(h), JSON.stringify({ permissions: { defaultMode: 'bypassPermissions' } }));
  assert.deepEqual(issues(h), [
    'permission mode set on this Mac: skipDangerousModePermissionPrompt=true',
    'permission mode set on this Mac: permissions.defaultMode=bypassPermissions',
  ]);
});

test('local allow rules that are not in the policy are named, ten at most, then how many more', (t) => {
  const h = deployedHome(t, 'human');
  const local = Array.from({ length: 12 }, (_, index) => `Bash(tool${index}:*)`);
  writeFileSync(localSettingsPath(h), JSON.stringify({ permissions: { allow: ['Bash(ledger go:*)', ...local] } }));
  assert.deepEqual(issues(h), [
    ...local.slice(0, 10).map((rule) => `local allow rule could move into the policy: ${rule}`),
    'and 2 more local allow rules',
  ]);
});

/** A checkout of its own whose origin/main, as last fetched, is `behind` commits ahead of HEAD. */
function checkoutBehind(t: TestContext, behind: number, { originHead = true } = {}): { h: string; checkout: string } {
  const h = deployedHome(t, 'human');
  const checkout = path.join(h, 'ledger');
  git(h, h, 'init', '--quiet', '--initial-branch=main', checkout);
  for (let index = 0; index <= behind; index++) git(h, checkout, 'commit', '--quiet', '--allow-empty', '-m', `commit ${index}`);
  git(h, checkout, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  if (originHead) git(h, checkout, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
  git(h, checkout, 'reset', '--quiet', '--hard', `HEAD~${behind}`);
  return { h, checkout };
}

test('a ledger checkout behind the origin ref it last fetched is named with the count', (t) => {
  for (const [behind, text] of [[3, '3 commits'], [1, '1 commit']] as const) {
    const { h, checkout } = checkoutBehind(t, behind);
    assert.deepEqual(driftIssues(h, REPO, { checkout }), [`ledger checkout is ${text} behind origin/main (as of the last fetch)`]);
  }
});

test('a ledger checkout level with origin, or with no origin ref, is not named', (t) => {
  const level = checkoutBehind(t, 0);
  assert.deepEqual(driftIssues(level.h, REPO, { checkout: level.checkout }), []);
  const noOrigin = checkoutBehind(t, 2, { originHead: false });
  assert.deepEqual(driftIssues(noOrigin.h, REPO, { checkout: noOrigin.checkout }), []);
});

test('a ledger checkout behind the upstream of its branch is named with that ref, not origin/HEAD', (t) => {
  const { h, checkout } = checkoutBehind(t, 0);
  git(h, checkout, 'remote', 'add', 'origin', path.join(h, 'nowhere'));
  git(h, checkout, 'switch', '--quiet', '-c', 'feature');
  for (const index of [1, 2]) git(h, checkout, 'commit', '--quiet', '--allow-empty', '-m', `feature ${index}`);
  git(h, checkout, 'update-ref', 'refs/remotes/origin/feature', 'HEAD');
  git(h, checkout, 'branch', '--quiet', '--set-upstream-to=origin/feature');
  git(h, checkout, 'reset', '--quiet', '--hard', 'HEAD~2');
  assert.deepEqual(driftIssues(h, REPO, { checkout }), ['ledger checkout is 2 commits behind origin/feature (as of the last fetch)']);
});

/** The lines `ledger drift` printed, without the one on this checkout, which depends on how far behind origin it is. */
const printed = (stdout: string): string[] => stdout.split('\n').filter((line) => line !== '' && !line.startsWith('ledger checkout is '));

test('ledger drift prints one issue a line and exits 0', async (t) => {
  const h = deployedHome(t, 'human');
  setKind(h, undefined);
  editSettings(h, (settings) => {
    settings.tui = 'compact';
  });
  const ran = await runInProcessWith(h, h, {}, 'drift');
  assert.equal(ran.status, 0, ran.stderr);
  assert.deepEqual(printed(ran.stdout), ['policy not applied: tui', KIND_NOT_SET]);
});

test('ledger drift prints one line when it cannot check, and still exits 0', async (t) => {
  const h = deployedHome(t, 'human');
  writeFileSync(settingsPath(h), '{ not json');
  const ran = await runInProcessWith(h, h, {}, 'drift');
  assert.equal(ran.status, 0, ran.stderr);
  assert.match(ran.stdout, /^drift check failed: .+\n$/);
  assert.equal(ran.stderr, '');
});
