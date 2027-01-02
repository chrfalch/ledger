// Proves foreign hooks and local keys survive, policy keys apply, repeat runs
// change nothing, and absent settings are created from the policy alone.
import assert from 'node:assert/strict';
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { applyJson, applyToml, RETIRED_ALLOW_RULES } from '../tools/apply-policy.js';
import { freshHome, REPO, run } from './helpers.js';

const APPLY_POLICY = [process.execPath, '--import', 'tsx', 'tools/apply-policy.ts'] as const;
const POLICY = path.join(REPO, 'settings.policy.json');
const AGENT_POLICY = path.join(REPO, 'settings.policy.agent.json');
const LIVE = {
  model: 'sonnet',
  permissions: { allow: ['mcp__argent'] },
  tui: 'compact',
  hooks: {
    PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo mine' }] }],
    SessionStart: [{ hooks: [{ type: 'command', command: 'echo my start hook' }] }],
  },
};

function readSettings(target: string): Record<string, unknown> {
  const value: unknown = JSON.parse(readFileSync(target, 'utf8'));
  assert.ok(typeof value === 'object' && value !== null && !Array.isArray(value));
  return value as Record<string, unknown>;
}

function hookEntries(settings: Record<string, unknown>, event: string): unknown[] {
  const hooks = settings.hooks;
  assert.ok(typeof hooks === 'object' && hooks !== null && !Array.isArray(hooks), 'hooks missing');
  const entries: unknown = (hooks as Record<string, unknown>)[event];
  assert.ok(Array.isArray(entries), `hooks.${event} missing`);
  return entries;
}

function policyReport(stdout: string): { changed: string[]; kept: string[] } {
  const applied = /^claude   policy keys applied: (.+)$/m.exec(stdout);
  assert.ok(applied, `Missing Claude policy report: ${stdout}`);
  const kept = /^         left alone: (.+)$/m.exec(stdout);
  return {
    changed: applied[1] === 'already current' ? [] : applied[1].split(', '),
    kept: kept ? kept[1].split(', ') : [],
  };
}

test('settings.json is replaced whole, never written in place, and keeps its mode', (t) => {
  const home = freshHome(t);
  const target = path.join(home, '.claude/settings.json');
  const before = JSON.stringify(LIVE);
  writeFileSync(target, before);
  chmodSync(target, 0o600);
  // A second name of the old file: a write in place would show here, as it would to a session that reads it meanwhile.
  const oldFile = path.join(home, 'old-settings.json');
  linkSync(target, oldFile);

  applyJson(POLICY, target, path.join(home, 'backup'));

  assert.equal(readFileSync(oldFile, 'utf8'), before);
  assert.ok(hookEntries(readSettings(target), 'PreToolUse').length > 1);
  assert.equal(statSync(target).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(path.dirname(target)), ['settings.json']);
});

for (const [what, existing] of [['its target', true], ['a target that does not exist yet', false]] as const) {
  test(`a settings.json that is a symbolic link stays one, and ${what} is written whole`, (t) => {
    const home = freshHome(t);
    const link = path.join(home, '.claude/settings.json');
    const target = path.join(home, 'dotfiles/settings.json');
    const oldFile = path.join(home, 'old-settings.json');
    mkdirSync(path.dirname(target));
    if (existing) {
      writeFileSync(target, JSON.stringify(LIVE));
      linkSync(target, oldFile);
    }
    unlinkSync(link);
    symlinkSync('../dotfiles/settings.json', link);

    applyJson(POLICY, link, path.join(home, 'backup'));

    assert.ok(lstatSync(link).isSymbolicLink());
    assert.ok(lstatSync(target).isFile());
    assert.ok(hookEntries(readSettings(target), 'PreToolUse').length > 0);
    assert.deepEqual(readdirSync(path.dirname(target)), ['settings.json']);
    if (existing) assert.equal(readFileSync(oldFile, 'utf8'), JSON.stringify(LIVE));
  });
}

test('policy merge preserves foreign hooks and local keys while applying owned keys', (t) => {
  const home = freshHome(t);
  const target = path.join(home, '.claude/settings.json');
  writeFileSync(target, JSON.stringify(LIVE, null, 2));
  const result = run(home, APPLY_POLICY, '--backup-dir', path.join(home, 'backup'), '--no-codex');
  assert.equal(result.status, 0, result.stderr);
  const out = readSettings(target);
  const policy = readSettings(POLICY);
  assert.deepEqual(
    hookEntries(out, 'PreToolUse'),
    [...LIVE.hooks.PreToolUse, ...hookEntries(policy, 'PreToolUse')],
    'FOREIGN HOOK LOST OR ALTERED',
  );
  assert.deepEqual(hookEntries(out, 'SessionStart'), [...LIVE.hooks.SessionStart, ...hookEntries(policy, 'SessionStart')], 'SessionStart lost a hook');
  assert.equal(out.model, 'sonnet', 'local model lost');
  const added = policyAllow().filter((rule) => !LIVE.permissions.allow.includes(rule as string));
  assert.deepEqual(out.permissions, { allow: [...LIVE.permissions.allow, ...added] }, 'local permissions lost');
  assert.equal(out.tui, 'fullscreen', 'tui not applied');
  assert.ok(existsSync(path.join(home, 'backup/.claude/settings.json')), 'no backup written');
  assert.ok(policyReport(result.stdout).changed.includes('hooks.PreToolUse'), 'owned gates not reported as applied');
});

function applyToHooks(t: TestContext, hooks: Record<string, unknown[]>): Record<string, unknown> {
  const home = freshHome(t);
  const target = path.join(home, '.claude/settings.json');
  writeFileSync(target, JSON.stringify({ hooks }, null, 2));
  const result = run(home, APPLY_POLICY, '--backup-dir', path.join(home, 'backup'), '--no-codex');
  assert.equal(result.status, 0, result.stderr);
  return readSettings(target);
}

const GATE = '"$HOME"/.claude/hooks/logged.sh derived-data-gate.sh';
const RETRY = '"$HOME"/.claude/hooks/logged.sh denied-read-retry.sh';

test('a group that mixes an owned command with a prompt hook is yours and survives unchanged', (t) => {
  const mixed = {
    matcher: 'Bash',
    hooks: [{ type: 'command', command: GATE }, { type: 'prompt', prompt: 'Is this command safe?' }],
  };
  const out = applyToHooks(t, { PreToolUse: [mixed] });
  const policy = readSettings(POLICY);
  assert.deepEqual(hookEntries(out, 'PreToolUse'), [mixed, ...hookEntries(policy, 'PreToolUse')]);
});

test('an owned command under your own matcher survives unchanged', (t) => {
  const ownMatcher = { matcher: 'Bash|Edit', hooks: [{ type: 'command', command: GATE }] };
  const out = applyToHooks(t, { PreToolUse: [ownMatcher] });
  const policy = readSettings(POLICY);
  assert.deepEqual(hookEntries(out, 'PreToolUse'), [ownMatcher, ...hookEntries(policy, 'PreToolUse')]);
});

test('foreign entries keep their order and owned entries follow them', (t) => {
  const policy = readSettings(POLICY);
  const foreignPreToolUse = [
    { matcher: 'Edit', hooks: [{ type: 'command', command: 'echo first' }] },
    { matcher: 'Bash', hooks: [{ type: 'command', command: GATE }, { type: 'command', command: 'echo mine' }] },
    { hooks: [{ type: 'command', command: 'echo third' }] },
  ];
  const foreignPermissionDenied = [
    { matcher: 'Read', hooks: [{ type: 'command', command: RETRY }] },
    { matcher: 'Bash', hooks: [{ type: 'command', command: 'echo denied' }] },
  ];
  const out = applyToHooks(t, {
    PreToolUse: [foreignPreToolUse[0]!, ...hookEntries(policy, 'PreToolUse'), ...foreignPreToolUse.slice(1)],
    PermissionDenied: foreignPermissionDenied,
  });
  assert.deepEqual(hookEntries(out, 'PreToolUse'), [...foreignPreToolUse, ...hookEntries(policy, 'PreToolUse')]);
  assert.deepEqual(hookEntries(out, 'PermissionDenied'), [
    ...foreignPermissionDenied,
    ...hookEntries(policy, 'PermissionDenied'),
  ]);
});

const commandHook = (command: string) => ({ type: 'command', command });
const commandsOf = (entries: unknown[]): string[] => (entries as { hooks: { command?: string }[] }[]).flatMap(({ hooks }) => hooks.map(({ command }) => command ?? ''));

/** The hooks the policy wired before `ledger hook` replaced the bash ledger hooks. */
const BASH_LEDGER_HOOKS = {
  PreToolUse: [
    { matcher: 'Bash', hooks: [commandHook(GATE), commandHook('"$HOME"/.claude/hooks/worktree-gate.sh')] },
    { matcher: 'Write|Edit|MultiEdit|Bash', hooks: [commandHook('"$HOME"/.claude/hooks/ledger-gate.sh')] },
  ],
  PreCompact: [{ hooks: [commandHook('"$HOME"/.claude/hooks/ledger-list.sh pre-compact')] }],
  SessionStart: [
    { matcher: 'startup|resume|clear|fork', hooks: [commandHook('"$HOME"/.claude/hooks/deploy-drift.sh')] },
    { hooks: [commandHook('"$HOME"/.claude/hooks/ledger-list.sh')] },
  ],
  UserPromptSubmit: [
    { hooks: [commandHook('"$HOME"/.claude/hooks/ledger-list.sh prompt-submit')] },
    { hooks: [commandHook('"$HOME"/.claude/hooks/usage-pace.sh')] },
  ],
};

test('settings from the bash ledger hooks end with each ledger hook once, as ledger hook, and no duplicate gate', (t) => {
  const out = applyToHooks(t, BASH_LEDGER_HOOKS);
  const policy = readSettings(POLICY);
  assert.equal((out.hooks as Record<string, unknown>).PreCompact, undefined, 'the v1 task list is off');
  for (const event of ['PreToolUse', 'SessionStart', 'UserPromptSubmit']) assert.deepEqual(hookEntries(out, event), hookEntries(policy, event), event);
  assert.deepEqual(commandsOf(hookEntries(out, 'PreToolUse')), [GATE, '"$HOME"/.claude/bin/ledger hook pre-tool-use']);
  assert.deepEqual(
    commandsOf(hookEntries(out, 'UserPromptSubmit')).filter((command) => command.includes('ledger')),
    ['"$HOME"/.claude/bin/ledger hook prompt-submit'],
  );
});

test('removing the bash ledger hooks keeps your own hooks, also in an entry that held one of them', (t) => {
  const mine = { matcher: 'Bash', hooks: [commandHook('echo mine')] };
  const shared = { matcher: 'Edit', hooks: [commandHook('"$HOME"/.claude/hooks/ledger-gate.sh'), commandHook('echo also mine')] };
  const out = applyToHooks(t, { PreToolUse: [mine, shared], UserPromptSubmit: [{ hooks: [commandHook('echo prompt')] }] });
  const policy = readSettings(POLICY);
  assert.deepEqual(hookEntries(out, 'PreToolUse'), [mine, { matcher: 'Edit', hooks: [commandHook('echo also mine')] }, ...hookEntries(policy, 'PreToolUse')]);
  assert.deepEqual(hookEntries(out, 'UserPromptSubmit'), [{ hooks: [commandHook('echo prompt')] }, ...hookEntries(policy, 'UserPromptSubmit')]);
});

test('the inline scripts of the September policy go, also from an entry that holds a hook of yours', (t) => {
  const september = (readSettings(path.join(REPO, 'tests/fixtures/policy-2026-09-17.json')).hooks) as Record<'PreCompact' | 'SessionStart', { hooks: unknown[] }[]>;
  const mine = commandHook('L=$(ls .claude/ledger.md); echo mine');
  const out = applyToHooks(t, { PreCompact: september.PreCompact, SessionStart: [{ hooks: [...september.SessionStart[0].hooks, mine] }] });
  assert.equal((out.hooks as Record<string, unknown>).PreCompact, undefined);
  assert.deepEqual(hookEntries(out, 'SessionStart'), [{ hooks: [mine] }, ...hookEntries(readSettings(POLICY), 'SessionStart')]);
});

test('a hook of yours inside a SessionStart entry of the policy stays, and each policy hook is wired once', (t) => {
  const policy = hookEntries(readSettings(POLICY), 'SessionStart') as { matcher?: string; hooks: unknown[] }[];
  const mine = commandHook('echo mine');
  const out = applyToHooks(t, { SessionStart: policy.map((entry) => ({ ...entry, hooks: [...entry.hooks, mine] })) });
  assert.deepEqual(hookEntries(out, 'SessionStart'), [...policy.map((entry) => ({ ...entry, hooks: [mine] })), ...policy]);
});

test('settings from before logged.sh end with each hook script once, run through logged.sh', (t) => {
  const unwrapped = (name: string) => commandHook(`"$HOME"/.claude/hooks/${name}`);
  const out = applyToHooks(t, {
    PreToolUse: [{ matcher: 'Bash', hooks: [unwrapped('derived-data-gate.sh')] }],
    PermissionDenied: [{ matcher: 'Bash|Read|Grep|Glob|NotebookRead', hooks: [unwrapped('denied-read-retry.sh')] }],
    SessionStart: [{ matcher: 'startup|resume|clear|fork', hooks: [unwrapped('deploy-drift.sh')] }],
    UserPromptSubmit: [{ hooks: [unwrapped('usage-pace.sh'), commandHook('echo mine')] }],
  });
  const policy = readSettings(POLICY);
  for (const event of ['PreToolUse', 'PermissionDenied', 'SessionStart']) assert.deepEqual(hookEntries(out, event), hookEntries(policy, event), event);
  assert.deepEqual(hookEntries(out, 'UserPromptSubmit'), [{ hooks: [commandHook('echo mine')] }, ...hookEntries(policy, 'UserPromptSubmit')]);
  const scripts = Object.keys(out.hooks as object).flatMap((event) => commandsOf(hookEntries(out, event))).filter((command) => command.includes('/.claude/hooks/'));
  assert.deepEqual(scripts.sort(), ['denied-read-retry.sh', 'deploy-drift.sh', 'derived-data-gate.sh', 'usage-pace.sh'].map((name) => `"$HOME"/.claude/hooks/logged.sh ${name}`));
});

test('applying policy a second time reports no changes', (t) => {
  const home = freshHome(t);
  const target = path.join(home, '.claude/settings.json');
  writeFileSync(target, JSON.stringify(LIVE, null, 2));
  const first = run(home, APPLY_POLICY, '--backup-dir', path.join(home, 'backup'), '--no-codex');
  assert.equal(first.status, 0, first.stderr);
  const before = readFileSync(target, 'utf8');
  const second = run(home, APPLY_POLICY, '--backup-dir', path.join(home, 'backup2'), '--no-codex');
  assert.equal(second.status, 0, second.stderr);
  assert.deepEqual(policyReport(second.stdout).changed, [], 'second run not idempotent');
  assert.equal(readFileSync(target, 'utf8'), before);
});

test('absent settings are created from policy with all keys changed and none kept', (t) => {
  const home = freshHome(t);
  const target = path.join(home, '.claude/settings.json');
  unlinkSync(target);
  const result = run(home, APPLY_POLICY, '--backup-dir', path.join(home, 'backup3'), '--no-codex');
  assert.equal(result.status, 0, result.stderr);
  const report = policyReport(result.stdout);
  const policy = readSettings(POLICY);
  assert.deepEqual(report.changed.sort(), Object.keys(policy).sort());
  assert.deepEqual(report.kept, []);
  assert.deepEqual(readSettings(target), policy);
});

test('policy CLI preserves dry-run and required or skipped Codex reports', (t) => {
  const home = freshHome(t);
  const policy = JSON.parse(readFileSync(POLICY, 'utf8')) as Record<string, unknown>;
  const target = path.join(home, '.claude/settings.json');
  writeFileSync(target, '{}\n');
  const backupDirectory = path.join(home, 'backup');
  const claude = `claude   policy keys would apply: ${Object.keys(policy).sort().join(', ')}\n`;
  const optional = run(home, APPLY_POLICY, '--backup-dir', backupDirectory, '--dry-run');
  assert.equal(optional.status, 0, optional.stderr);
  assert.equal(optional.stdout, `${claude}codex    skipped (no ~/.codex/config.toml; pass --codex to require it)\n`);
  assert.equal(optional.stderr, '');
  const required = run(home, APPLY_POLICY, '--backup-dir', backupDirectory, '--dry-run', '--codex');
  assert.equal(required.status, 1);
  assert.equal(required.stdout, claude);
  assert.equal(required.stderr, `codex    ERROR: ${path.join(home, '.codex/config.toml')} not found\n`);
  const skipped = run(home, APPLY_POLICY, '--backup-dir', backupDirectory, '--dry-run', '--codex', '--no-codex');
  assert.equal(skipped.status, 0, skipped.stderr);
  assert.equal(skipped.stdout, `${claude}codex    skipped (--no-codex)\n`);
  assert.equal(readFileSync(target, 'utf8'), '{}\n');
  assert.equal(existsSync(backupDirectory), false);
});

function temporaryDirectory(t: TestContext): string {
  const directory = mkdtempSync(path.join(tmpdir(), 'apply-policy-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test('JSON output preserves merged values and backup metadata', (t) => {
  const directory = temporaryDirectory(t);
  const policy = path.join(directory, 'policy.json');
  const target = path.join(directory, 'live.json');
  const backupDirectory = path.join(directory, 'backup');
  const original = '{"7":"😀","é":{"3":false},"untouched":1.0}\n';
  writeFileSync(policy, '{"é":{"10":"☃","2":1.0},"owned":true}\n');
  writeFileSync(target, original);
  chmodSync(target, 0o640);
  const timestamp = new Date('2020-02-03T04:05:06.000Z');
  utimesSync(target, timestamp, timestamp);

  const [changed, kept] = applyJson(policy, target, backupDirectory);

  assert.deepEqual(changed, ['owned', 'é.10', 'é.2']);
  assert.deepEqual(kept, ['7', 'untouched', 'é.3']);
  assert.deepEqual(readSettings(target), {
    '7': '😀',
    é: { '3': false, '10': '☃', '2': 1 },
    untouched: 1,
    owned: true,
  });
  const backup = path.join(backupDirectory, path.basename(target));
  assert.equal(readFileSync(backup, 'utf8'), original);
  assert.equal(statSync(backup).mode & 0o777, 0o640);
  assert.equal(statSync(backup).mtimeMs, timestamp.getTime());
});

test('JSON dry run reports changes without writing or backing up', (t) => {
  const directory = temporaryDirectory(t);
  const policy = path.join(directory, 'policy.json');
  const target = path.join(directory, 'live.json');
  const backupDirectory = path.join(directory, 'backup');
  writeFileSync(policy, '{"missing":null,"changed":2}\n');
  writeFileSync(target, '{"changed":1}\n');

  assert.deepEqual(applyJson(policy, target, backupDirectory, true), [['changed'], []]);
  assert.equal(readFileSync(target, 'utf8'), '{"changed":1}\n');
  assert.equal(existsSync(backupDirectory), false);
});

function policyAllow(): unknown[] {
  const permissions = readSettings(POLICY).permissions;
  assert.ok(typeof permissions === 'object' && permissions !== null && !Array.isArray(permissions), 'policy permissions missing');
  const allow: unknown = (permissions as Record<string, unknown>).allow;
  assert.ok(Array.isArray(allow) && allow.length > 0, 'policy permissions.allow missing');
  return allow;
}

const OWN_PERMISSIONS = {
  allow: ['Bash(git status)', 'Bash(ledger notes:*)'],
  deny: ['Bash(rm:*)'],
  defaultMode: 'acceptEdits',
};

function applyToOwnPermissions(t: TestContext): string {
  const directory = temporaryDirectory(t);
  const target = path.join(directory, 'settings.json');
  writeFileSync(target, JSON.stringify({ permissions: OWN_PERMISSIONS }, null, 2));
  applyJson(POLICY, target, path.join(directory, 'backup'));
  return target;
}

test('absent settings get the policy allow rules', (t) => {
  const target = path.join(temporaryDirectory(t), 'settings.json');
  applyJson(POLICY, target, path.join(path.dirname(target), 'backup'));
  assert.deepEqual(readSettings(target).permissions, { allow: policyAllow() });
});

test('policy allow rules follow your own, once each, and your other permissions stay', (t) => {
  const permissions = readSettings(applyToOwnPermissions(t)).permissions;
  const added = policyAllow().filter((rule) => !OWN_PERMISSIONS.allow.includes(rule as string));
  assert.deepEqual(permissions, { ...OWN_PERMISSIONS, allow: [...OWN_PERMISSIONS.allow, ...added] });
});

test('applying allow rules a second time changes nothing and keeps your own rules', (t) => {
  const target = applyToOwnPermissions(t);
  const before = readFileSync(target, 'utf8');
  const [changed] = applyJson(POLICY, target, path.join(path.dirname(target), 'backup2'));
  assert.deepEqual(changed, []);
  assert.equal(readFileSync(target, 'utf8'), before);
  const permissions = readSettings(target).permissions as Record<string, unknown>;
  assert.deepEqual((permissions.allow as unknown[]).slice(0, 2), OWN_PERMISSIONS.allow);
});

// An exact list, so a new rule is a deliberate choice: retire, worktrees, store, tree changes and deploy must keep asking.
test('policy allow rules are exactly the everyday ledger commands', () => {
  const task = ['new', 'go', 'claim', 'touch', 'release', 'park', 'unpark', 'block', 'unblock', 'pr', 'done', 'show', 'list', 'archive', 'gate', 'waiting'];
  assert.deepEqual(policyAllow(), [
    'Bash(ledger notes:*)',
    'Bash(ledger go:*)',
    'Bash(ledger list:*)',
    'Bash(ledger show:*)',
    ...task.map((command) => `Bash(ledger task ${command}:*)`),
    'Bash(ledger tree show:*)',
    'Bash(ledger tree next:*)',
    'Bash(ledger tree ready:*)',
    'Bash(ledger --help)',
    'Bash(ledger task --help)',
    'Bash(ledger tree --help)',
    ...['thread_read', 'thread_wait', 'thread_list', 'thread_search', 'environment_links', 'environment_read'].map((tool) => `mcp__t3-code__t3_${tool}`),
    'mcp__t3-code__pull_request_read',
    'mcp__t3-code__ci_logs',
    'mcp__argent',
  ]);
});

test('TOML editing is line based, keeps the file\'s CRLF line endings, and preserves local tables', (t) => {
  const directory = temporaryDirectory(t);
  const target = path.join(directory, 'config.toml');
  const backupDirectory = path.join(directory, 'backup');
  const original = '  approval_policy = "old"\r\n# keep\r\n[projects.x]\r\ntrust_level = "trusted"\r\n';
  writeFileSync(target, original);

  const [changed, tables] = applyToml(
    path.join(REPO, 'codex/policy.toml'),
    target,
    backupDirectory,
  );

  assert.deepEqual(changed, ['approval_policy', 'sandbox_mode']);
  assert.equal(tables, 1);
  assert.equal(
    readFileSync(target, 'utf8'),
    'approval_policy = "on-request"\r\n# keep\r\nsandbox_mode = "workspace-write"\r\n\r\n[projects.x]\r\ntrust_level = "trusted"\r\n',
  );
  assert.equal(readFileSync(path.join(backupDirectory, path.basename(target)), 'utf8'), original);
});

test('TOML current policy does not create a backup', (t) => {
  const directory = temporaryDirectory(t);
  const target = path.join(directory, 'config.toml');
  const backupDirectory = path.join(directory, 'backup');
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(
    target,
    'approval_policy = "on-request"\nsandbox_mode = "workspace-write"\n[plugins.example]\nenabled = true\n',
  );

  assert.deepEqual(
    applyToml(path.join(REPO, 'codex/policy.toml'), target, backupDirectory),
    [[], 1],
  );
  assert.equal(existsSync(backupDirectory), false);
});

test('TOML preserves large local integers and inserts compact arrays with distinct numeric types', (t) => {
  const directory = temporaryDirectory(t);
  const policy = path.join(directory, 'policy.toml');
  const target = path.join(directory, 'config.toml');
  writeFileSync(policy, 'items = [1, 2.0, "é"]\n');
  writeFileSync(target, 'local = 9007199254740993\n');
  assert.deepEqual(applyToml(policy, target, path.join(directory, 'backup')), [['items'], 0]);
  assert.equal(readFileSync(target, 'utf8'), 'local = 9007199254740993\nitems = [1, 2.0, "é"]\n');
});

test('policy rejects invalid UTF-8 in policy or live files without changing or backing up targets', (t) => {
  const directory = temporaryDirectory(t);
  for (const extension of ['json', 'toml']) {
    for (const invalidFile of ['policy', 'live']) {
      const policy = path.join(directory, `policy.${extension}`);
      const target = path.join(directory, `live.${extension}`);
      const backupDirectory = path.join(directory, 'backup');
      const valid = extension === 'json' ? '{"key":"value"}\n' : 'key = "value"\n';
      const invalid = Buffer.concat([Buffer.from(extension === 'json' ? '{"key":"' : 'key = "'), Buffer.from([0xff]), Buffer.from(extension === 'json' ? '"}\n' : '"\n')]);
      writeFileSync(policy, invalidFile === 'policy' ? invalid : valid);
      writeFileSync(target, invalidFile === 'live' ? invalid : '{}\n');
      const before = readFileSync(target);
      const apply = extension === 'json' ? applyJson : applyToml;
      assert.throws(() => apply(policy, target, backupDirectory), /encoded data was not valid/);
      assert.deepEqual(readFileSync(target), before);
      assert.equal(existsSync(backupDirectory), false);
    }
  }
});

test('invalid TOML refuses both a real apply and dry run without mutations', (t) => {
  const directory = temporaryDirectory(t);
  const target = path.join(directory, 'config.toml');
  const backupDirectory = path.join(directory, 'backup');
  const original = '[broken\n';
  writeFileSync(target, original);
  for (const dry of [false, true]) {
    assert.throws(() => applyToml(path.join(REPO, 'codex/policy.toml'), target, backupDirectory, dry));
    assert.equal(readFileSync(target, 'utf8'), original);
    assert.equal(existsSync(backupDirectory), false);
  }
});

test('applyToml writes string, integer and array values from a custom policy', (t) => {
  const directory = temporaryDirectory(t);
  const policy = path.join(directory, 'policy.toml');
  const target = path.join(directory, 'config.toml');
  writeFileSync(policy, "name = 'example'\ncount = 42\nitems = [1,2]\n");
  writeFileSync(target, '');
  assert.deepEqual(applyToml(policy, target, path.join(directory, 'backup')), [['name', 'count', 'items'], 0]);
  assert.equal(readFileSync(target, 'utf8'), 'name = "example"\ncount = 42\nitems = [1, 2]\n');
});

test('applyToml adds a key after a last line that has no final newline', (t) => {
  const directory = temporaryDirectory(t);
  const policy = path.join(directory, 'policy.toml');
  const target = path.join(directory, 'config.toml');
  writeFileSync(policy, "name = 'example'\n");
  writeFileSync(target, 'model = "x"');
  assert.deepEqual(applyToml(policy, target, path.join(directory, 'backup')), [['name'], 0]);
  assert.equal(readFileSync(target, 'utf8'), 'model = "x"\nname = "example"\n');
});

test('applyToml keeps the CRLF line endings of a config it changes, and a second run changes nothing', (t) => {
  const directory = temporaryDirectory(t);
  const policy = path.join(directory, 'policy.toml');
  const target = path.join(directory, 'config.toml');
  writeFileSync(policy, "name = 'example'\ncount = 42\n");
  writeFileSync(target, 'name = "old"\r\nmodel = "x"\r\n[t]\r\nkey = 1\r\n');
  assert.deepEqual(applyToml(policy, target, path.join(directory, 'backup')), [['name', 'count'], 1]);
  const written = readFileSync(target, 'utf8');
  assert.equal(written, 'name = "example"\r\nmodel = "x"\r\ncount = 42\r\n\r\n[t]\r\nkey = 1\r\n');
  assert.deepEqual(applyToml(policy, target, path.join(directory, 'backup')), [[], 1]);
  assert.equal(readFileSync(target, 'utf8'), written);
});

test('applyToml adds a key before an indented table header, not inside the table, and a second run changes nothing', (t) => {
  const directory = temporaryDirectory(t);
  const policy = path.join(directory, 'policy.toml');
  const target = path.join(directory, 'config.toml');
  writeFileSync(policy, "name = 'example'\n");
  // An indented array element before the first table is not a header.
  writeFileSync(target, 'grid = [\n  [1, 2],\n  ["a"]\n]\n  [t]\n  key = 1\n');
  assert.deepEqual(applyToml(policy, target, path.join(directory, 'backup')), [['name'], 1]);
  const written = readFileSync(target, 'utf8');
  assert.equal(written, 'grid = [\n  [1, 2],\n  ["a"]\n]\nname = "example"\n\n  [t]\n  key = 1\n');
  assert.deepEqual(applyToml(policy, target, path.join(directory, 'backup')), [[], 1]);
  assert.equal(readFileSync(target, 'utf8'), written);
});

test('applyToml finds a table after a multi-line string that ends in extra quotes', (t) => {
  const directory = temporaryDirectory(t);
  const policy = path.join(directory, 'policy.toml');
  const target = path.join(directory, 'config.toml');
  writeFileSync(policy, "name = 'example'\n");
  // TOML lets a multi-line string end with up to two quotes of its own: '''a'''' is the string a'.
  writeFileSync(target, "s = ['''a'''', 'b']\n[t]\nk = 1\n");
  assert.deepEqual(applyToml(policy, target, path.join(directory, 'backup')), [['name'], 1]);
  const written = readFileSync(target, 'utf8');
  assert.equal(written, "s = ['''a'''', 'b']\nname = \"example\"\n\n[t]\nk = 1\n");
  assert.deepEqual(applyToml(policy, target, path.join(directory, 'backup')), [[], 1]);
  assert.equal(readFileSync(target, 'utf8'), written);
});

test('the policy turns the v1 plugins off and sets no permission mode', () => {
  const policy = readSettings(POLICY);
  assert.deepEqual(policy.enabledPlugins, { 'ledger@ledger': false, 'ledger-t3@ledger': false });
  assert.equal(Object.hasOwn(policy, 'skipDangerousModePermissionPrompt'), false);
  assert.equal(Object.hasOwn(policy.permissions as object, 'defaultMode'), false);
});

test('no allow rule is both shipped and retired', () => {
  const shipped = [...policyAllow(), ...((readSettings(AGENT_POLICY).permissions as { allow?: unknown[] } | undefined)?.allow ?? [])];
  assert.deepEqual(shipped.filter((rule) => RETIRED_ALLOW_RULES.has(rule as string)), []);
});

test('a retired allow rule leaves your allow rules, and your other rules and permissions stay', (t) => {
  const directory = temporaryDirectory(t);
  const target = path.join(directory, 'settings.json');
  writeFileSync(target, JSON.stringify({ permissions: { allow: ['Bash(git status)', 'Bash(ledger old:*)'], deny: ['Bash(rm:*)'] } }));
  const [changed] = applyJson(POLICY, target, path.join(directory, 'backup'), false, { retiredAllowRules: new Set(['Bash(ledger old:*)']) });
  assert.ok(changed.includes('permissions.allow'));
  assert.deepEqual(readSettings(target).permissions, { allow: ['Bash(git status)', ...policyAllow()], deny: ['Bash(rm:*)'] });
});

const GATE_ENTRY = { matcher: 'Bash', hooks: [commandHook('"$HOME"/.claude/hooks/chrfalch-gate.sh')] };

/** Settings as an agent Mac holds them before this policy: the gate the setup script added, first, then the ledger's. */
function agentMacSettings(): Record<string, unknown> {
  const policy = readSettings(POLICY);
  return {
    hooks: { ...(policy.hooks as object), PreToolUse: [GATE_ENTRY, ...hookEntries(policy, 'PreToolUse')] },
    enabledPlugins: { 'mac-use@mac-use-skills': true, 'ledger@ledger': true, 'ledger-t3@ledger': true },
    extraKnownMarketplaces: { 'mac-use-skills': { source: { source: 'directory', path: '/Users/agent/work/expo/mac-use' } } },
  };
}

function applyWithKind(t: TestContext, live: Record<string, unknown>, ...kind: string[]) {
  const home = freshHome(t);
  const target = path.join(home, '.claude/settings.json');
  writeFileSync(target, JSON.stringify(live, null, 2));
  const apply = () => {
    const result = run(home, APPLY_POLICY, '--backup-dir', path.join(home, 'backup'), '--no-codex', ...kind);
    assert.equal(result.status, 0, result.stderr);
    return policyReport(result.stdout);
  };
  return { target, apply };
}

test('the agent overlay holds the gate entry as agent Macs have it, the mac-use mod and its marketplace', () => {
  const overlay = readSettings(AGENT_POLICY);
  assert.deepEqual(overlay, {
    hooks: { PreToolUse: [GATE_ENTRY] },
    enabledPlugins: { 'mac-use@mac-use-skills': true },
    extraKnownMarketplaces: { 'mac-use-skills': { source: { source: 'github', repo: 'expo/mac-use' } } },
  });
  assert.ok(statSync(path.join(REPO, 'hooks/agent/chrfalch-gate.sh')).mode & 0o111, 'the gate is not executable');
});

test('--kind agent merges the overlay after the base policy, keeps the gate once, and a second run changes nothing', (t) => {
  const { target, apply } = applyWithKind(t, agentMacSettings(), '--kind', 'agent');
  apply();
  const out = readSettings(target);
  const policy = readSettings(POLICY);
  assert.deepEqual(hookEntries(out, 'PreToolUse'), [...hookEntries(policy, 'PreToolUse'), GATE_ENTRY]);
  assert.deepEqual(out.enabledPlugins, { 'mac-use@mac-use-skills': true, 'ledger@ledger': false, 'ledger-t3@ledger': false });
  assert.deepEqual(out.extraKnownMarketplaces, readSettings(AGENT_POLICY).extraKnownMarketplaces);
  const before = readFileSync(target, 'utf8');
  assert.deepEqual(apply().changed, []);
  assert.equal(readFileSync(target, 'utf8'), before);
});

test('--kind agent on settings without the overlay adds the gate, the mod and the marketplace', (t) => {
  const { target, apply } = applyWithKind(t, { model: 'sonnet' }, '--kind', 'agent');
  assert.ok(apply().changed.includes('enabledPlugins'));
  const out = readSettings(target);
  assert.deepEqual(hookEntries(out, 'PreToolUse').at(-1), GATE_ENTRY);
  assert.deepEqual(out.enabledPlugins, { 'ledger@ledger': false, 'ledger-t3@ledger': false, 'mac-use@mac-use-skills': true });
});

test('--kind human: the gate hook leaves the live hooks, your own hooks beside it stay, and the overlay is not merged', (t) => {
  const live = agentMacSettings();
  const mine = commandHook('echo mine');
  (live.hooks as Record<string, unknown[]>).PreToolUse.push({ matcher: 'Bash', hooks: [GATE_ENTRY.hooks[0], mine] });
  delete live.enabledPlugins;
  delete live.extraKnownMarketplaces;
  const { target, apply } = applyWithKind(t, live, '--kind', 'human');
  apply();
  const out = readSettings(target);
  assert.deepEqual(hookEntries(out, 'PreToolUse'), [{ matcher: 'Bash', hooks: [mine] }, ...hookEntries(readSettings(POLICY), 'PreToolUse')]);
  assert.deepEqual(out.enabledPlugins, { 'ledger@ledger': false, 'ledger-t3@ledger': false });
  assert.equal(Object.hasOwn(out, 'extraKnownMarketplaces'), false);
});

test('--kind human removes the gate hook from every event, also one the policy does not hold', (t) => {
  const mine = commandHook('echo mine');
  const live = { hooks: { PostToolUse: [GATE_ENTRY, { matcher: 'Edit', hooks: [GATE_ENTRY.hooks[0], mine] }], Stop: [GATE_ENTRY] } };
  const { target, apply } = applyWithKind(t, live, '--kind', 'human');
  const { changed } = apply();
  const hooks = readSettings(target).hooks as Record<string, unknown>;
  assert.deepEqual(hooks.PostToolUse, [{ matcher: 'Edit', hooks: [mine] }]);
  assert.equal(Object.hasOwn(hooks, 'Stop'), false);
  assert.ok(changed.includes('hooks.PostToolUse') && changed.includes('hooks.Stop'), changed.join(', '));
});

test('with no kind the gate hook stays where it is and the overlay is not merged', (t) => {
  const live = agentMacSettings();
  (live.hooks as Record<string, unknown[]>).PostToolUse = [GATE_ENTRY];
  delete live.enabledPlugins;
  delete live.extraKnownMarketplaces;
  const { target, apply } = applyWithKind(t, live);
  apply();
  const out = readSettings(target);
  assert.deepEqual(hookEntries(out, 'PreToolUse'), hookEntries(live, 'PreToolUse'));
  assert.deepEqual(hookEntries(out, 'PostToolUse'), [GATE_ENTRY]);
  assert.deepEqual(out.enabledPlugins, { 'ledger@ledger': false, 'ledger-t3@ledger': false });
  assert.equal(Object.hasOwn(out, 'extraKnownMarketplaces'), false);
});

test('apply-policy refuses a kind other than agent or human and writes nothing', (t) => {
  const home = freshHome(t);
  const target = path.join(home, '.claude/settings.json');
  const before = readFileSync(target, 'utf8');
  const result = run(home, APPLY_POLICY, '--backup-dir', path.join(home, 'backup'), '--no-codex', '--kind', 'robot');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /--kind/);
  assert.equal(readFileSync(target, 'utf8'), before);
});

// Read as text, as ledger-t3's instructions import types from 'claude-code', which this repo's typecheck cannot resolve.
test("the policy allows each ledger command the parent run's instructions tell the agent to run", () => {
  const source = readFileSync(path.join(REPO, 'mods/ledger-t3/hooks/instructions.ts'), 'utf8');
  const start = source.indexOf('const parentRunInstructions = ');
  assert.ok(start >= 0, 'instructions.ts has no parentRunInstructions');
  const text = source.slice(start, source.indexOf('\n/**', start)).replaceAll('${parent}', 'epic');
  const commands = [...text.matchAll(/\\`(ledger [^`\\]+)\\`/g)].map(([, command]) => command);
  assert.ok(commands.length >= 2, `found only ${commands.length} ledger commands`);
  const prefixes = policyAllow().flatMap((rule) => /^Bash\((.+):\*\)$/.exec(String(rule))?.[1] ?? []);
  for (const command of commands) assert.ok(prefixes.some((prefix) => command.startsWith(`${prefix} `)), `no allow rule for ${command}`);
});
