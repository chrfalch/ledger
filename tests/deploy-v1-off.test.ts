// The v1 task list is off: a deploy over settings that have it on turns it off, and one over settings that have it off
// does not bring it back. See DECISIONS.md, 2027-01-02.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { readModsLines } from '../tools/deploy-mods-lines.js';
import { deployHere, deployHereWith, deployHereWithoutClaude } from './deploy-here.js';
import { driftLines } from './deploy-shared.js';
import { claudeCalls, claudeLists, claudeState, failClaude, freshHome, REPO, runEnv, snapshot } from './helpers.js';

type Entry = { matcher?: string; hooks: { type: string; command: string }[] };
type Settings = { hooks: Record<string, Entry[]>; enabledPlugins: Record<string, boolean> };

const entry = (command: string, matcher?: string): Entry => ({ ...(matcher === undefined ? {} : { matcher }), hooks: [{ type: 'command', command }] });
const LEDGER = '"$HOME"/.claude/bin/ledger hook';
const LOGGED = '"$HOME"/.claude/hooks/logged.sh';
const GATE = '"$HOME"/.claude/hooks/chrfalch-gate.sh';
const V1_LIST_HOOKS = [`${LEDGER} session-start`, `${LEDGER} pre-compact`];

/** What the deploy of 2026-12-27 left in settings.json, with a hook of your own beside each event and a plugin of your own. */
const V1_ON: Settings = {
  hooks: {
    PreToolUse: [
      entry('echo my tool hook', 'Bash'),
      entry(`${LOGGED} derived-data-gate.sh`, 'Bash'),
      entry(`${LEDGER} pre-tool-use`, 'Write|Edit|MultiEdit|Bash'),
    ],
    PermissionDenied: [entry(`${LOGGED} denied-read-retry.sh`, 'Bash|Read|Grep|Glob|NotebookRead')],
    PreCompact: [entry('echo my compact hook'), entry(`${LEDGER} pre-compact`)],
    SessionStart: [
      entry(`${LOGGED} deploy-drift.sh`, 'startup|resume|clear|fork'),
      { hooks: [...entry(`${LEDGER} session-start`).hooks, ...entry('echo my start hook').hooks] },
    ],
    UserPromptSubmit: [entry(`${LEDGER} prompt-submit`), entry(`${LOGGED} usage-pace.sh`)],
  },
  enabledPlugins: { 'ledger@ledger': true, 'ledger-t3@ledger': true, 'mine@elsewhere': true },
};

const PLUGINS = [
  { id: 'ledger@ledger', scope: 'user' },
  { id: 'ledger-t3@ledger', scope: 'user' },
  { id: 'mine@elsewhere', scope: 'user' },
  { id: 'ledger@ledger', scope: 'project' },
];

const V1_INSTALLED = JSON.stringify(PLUGINS.slice(0, 2));
const LIST_PLUGINS = 'plugin list --json';
const LIST_MARKETPLACES = 'plugin marketplace list --json';
const marketplaceAt = (location: string): string => JSON.stringify([{ name: 'ledger', source: 'directory', path: location, installLocation: location }]);

/** What the policy of an agent Mac turns on besides. */
const AGENT_PLUGINS = (JSON.parse(readFileSync(path.join(REPO, 'settings.policy.agent.json'), 'utf8')) as Settings).enabledPlugins;

const SAFEGUARDS: [string, string][] = [
  ['PreToolUse', `${LOGGED} derived-data-gate.sh`],
  ['PreToolUse', `${LEDGER} pre-tool-use`],
  ['PermissionDenied', `${LOGGED} denied-read-retry.sh`],
  ['SessionStart', `${LOGGED} deploy-drift.sh`],
  ['SessionStart', `${LEDGER} safeguard-report`],
  ['UserPromptSubmit', `${LEDGER} prompt-submit`],
  ['UserPromptSubmit', `${LOGGED} usage-pace.sh`],
];

const settingsFile = (home: string): string => path.join(home, '.claude/settings.json');
const settingsOf = (home: string): Settings => JSON.parse(readFileSync(settingsFile(home), 'utf8')) as Settings;
const commandsOf = (settings: Settings, event: string): string[] => (settings.hooks[event] ?? []).flatMap(({ hooks }) => hooks.map(({ command }) => command));

function deployed(home: string, ...args: string[]) {
  const result = deployHere(home, '--no-githooks', ...args);
  assert.equal(result.status, 0, result.stderr);
  return result;
}

for (const [kind, mac] of [['agent', 'an agent Mac'], ['human', 'a human Mac']] as const) {
  test(`a deploy on ${mac} with v1 on ends with v1 off and the rest as it was`, (t) => {
    const home = freshHome(t);
    writeFileSync(settingsFile(home), JSON.stringify(V1_ON));
    claudeLists(home, { plugins: JSON.stringify(PLUGINS) });

    deployed(home, '--kind', kind);

    const settings = settingsOf(home);
    const wired = Object.keys(settings.hooks).flatMap((event) => commandsOf(settings, event));
    assert.deepEqual(wired.filter((command) => V1_LIST_HOOKS.includes(command)), []);
    assert.equal(settings.enabledPlugins['ledger@ledger'], false);
    assert.equal(settings.enabledPlugins['ledger-t3@ledger'], false);
    assert.deepEqual(claudeState(home).plugins, ['mine@elsewhere', 'ledger@ledger'], 'your own plugin and an install of a project stay');

    assert.equal(settings.enabledPlugins['mine@elsewhere'], true);
    for (const [event, command] of [['PreToolUse', 'echo my tool hook'], ['PreCompact', 'echo my compact hook'], ['SessionStart', 'echo my start hook']]) {
      assert.ok(commandsOf(settings, event).includes(command), `${event} lost ${command}`);
    }
    for (const [event, command] of SAFEGUARDS) {
      assert.deepEqual(commandsOf(settings, event).filter((wiredCommand) => wiredCommand === command), [command], `${event} ${command}`);
    }
    assert.equal(commandsOf(settings, 'PreToolUse').includes(GATE), kind === 'agent');
  });

  test(`a second deploy on ${mac} changes nothing, and the drift check finds nothing`, (t) => {
    const home = freshHome(t);
    writeFileSync(settingsFile(home), JSON.stringify(V1_ON));
    claudeLists(home, { plugins: JSON.stringify(PLUGINS) });
    deployed(home, '--kind', kind);
    assert.deepEqual(driftLines(home), []);
    const before = snapshot(home);
    const calls = claudeCalls(home).length;

    const second = deployed(home);

    assert.match(second.stdout, /^claude {3}policy keys applied: already current$/m);
    assert.deepEqual(snapshot(home), before);
    assert.deepEqual(claudeCalls(home).slice(calls), [LIST_PLUGINS]);
  });
}

test('a deploy on a Mac that never had v1 installs no plugin and adds no marketplace', (t) => {
  const home = freshHome(t);
  deployed(home);
  assert.deepEqual(claudeState(home), { marketplaces: [], plugins: [] });
  assert.equal(settingsOf(home).enabledPlugins['ledger@ledger'], false);
});

const uninstall = (id: string): string => `plugin uninstall ${id} --scope user --keep-data`;

test('--dry-run names the plugins it would uninstall and changes nothing', (t) => {
  const home = freshHome(t);
  claudeLists(home, { plugins: V1_INSTALLED });
  const before = snapshot(home);

  const result = deployed(home, '--dry-run');

  assert.match(result.stdout, /^mods {5}would uninstall ledger-t3@ledger .*\nmods {5}would uninstall ledger@ledger /m);
  assert.deepEqual(claudeCalls(home), [LIST_PLUGINS, LIST_MARKETPLACES]);
  assert.deepEqual(snapshot(home), before);
});

test('deploy uninstalls ledger-t3 before the ledger plugin it needs', (t) => {
  const home = freshHome(t);
  claudeLists(home, { plugins: V1_INSTALLED });
  deployed(home);
  assert.deepEqual(claudeCalls(home), [LIST_PLUGINS, LIST_MARKETPLACES, uninstall('ledger-t3@ledger'), uninstall('ledger@ledger')]);
});

test('deploy uninstalls the v1 plugins when the marketplace ledger is this repo', (t) => {
  const home = freshHome(t);
  claudeLists(home, { marketplaces: marketplaceAt(REPO), plugins: V1_INSTALLED });
  deployed(home);
  assert.deepEqual(claudeState(home).plugins, []);
});

test('a plugin from a marketplace of your own named ledger stays installed and turned on, and deploy names the fix', (t) => {
  const home = freshHome(t);
  writeFileSync(settingsFile(home), JSON.stringify(V1_ON));
  claudeLists(home, { marketplaces: marketplaceAt('/elsewhere/ledger'), plugins: V1_INSTALLED });

  const result = deployed(home, '--kind', 'agent');

  assert.deepEqual(claudeCalls(home), [LIST_PLUGINS, LIST_MARKETPLACES]);
  assert.deepEqual(settingsOf(home).enabledPlugins, { ...V1_ON.enabledPlugins, ...AGENT_PLUGINS });
  assert.ok(commandsOf(settingsOf(home), 'PreToolUse').includes(GATE));
  assert.deepEqual(commandsOf(settingsOf(home), 'SessionStart').filter((command) => V1_LIST_HOOKS.includes(command)), []);
  const [warning, ...others] = readModsLines(result.stdout).warnings;
  assert.match(warning, /^marketplace ledger points at \/elsewhere\/ledger, not this repo, so its plugins stay as they are; if they are the v1 task list: claude plugin marketplace remove ledger$/);
  assert.deepEqual(others, []);
});

test('a first --kind agent deploy killed between the uninstalls has the gate wired already, and a plain retry ends with v1 off', (t) => {
  const home = freshHome(t);
  writeFileSync(settingsFile(home), JSON.stringify(V1_ON));
  claudeLists(home, { plugins: V1_INSTALLED });
  const bin = path.join(home, 'killing-bin');
  mkdirSync(bin);
  const env = runEnv(home);
  const real = spawnSync('sh', ['-c', 'command -v claude'], { env, encoding: 'utf8' }).stdout.trim();
  writeFileSync(path.join(bin, 'claude'), `#!/bin/sh\ncase "$*" in "plugin uninstall ledger@ledger"*) kill -9 $PPID; exit 1 ;; esac\nexec "${real}" "$@"\n`, { mode: 0o755 });

  const killed = spawnSync(path.join(REPO, 'bin/deploy'), ['--no-githooks', '--kind', 'agent'], { env: { ...env, PATH: `${bin}:${env.PATH}` }, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' });

  assert.equal(killed.signal, 'SIGKILL', killed.stderr);
  assert.deepEqual(claudeState(home).plugins, ['ledger@ledger']);
  assert.ok(commandsOf(settingsOf(home), 'PreToolUse').includes(GATE), 'the gate is not wired after the kill');

  deployed(home);

  assert.deepEqual(claudeState(home).plugins, []);
  assert.ok(commandsOf(settingsOf(home), 'PreToolUse').includes(GATE), 'the gate is not wired after the retry');
  assert.deepEqual(settingsOf(home).enabledPlugins, { 'ledger@ledger': false, 'ledger-t3@ledger': false, 'mine@elsewhere': true, ...AGENT_PLUGINS });
  assert.deepEqual(driftLines(home), []);
});

test('the backup of a deploy that uninstalls v1 holds the settings from before it', (t) => {
  const home = freshHome(t);
  const before = JSON.stringify(V1_ON);
  writeFileSync(settingsFile(home), before);
  claudeLists(home, { plugins: V1_INSTALLED });
  deployed(home);
  const backups = path.join(home, '.claude/backups');
  assert.equal(readFileSync(path.join(backups, readdirSync(backups)[0], '.claude/settings.json'), 'utf8'), before);
});

test('turning a plugin off again after its uninstall replaces settings.json whole, and keeps it a symbolic link', (t) => {
  const home = freshHome(t);
  deployed(home);
  const target = path.join(home, 'settings.json');
  renameSync(settingsFile(home), target);
  symlinkSync(target, settingsFile(home));
  // The policy is applied already, so the uninstalls alone write. This uninstall leaves the settings as they are.
  const bin = path.join(home, 'bin-of-test');
  mkdirSync(bin);
  const lists = JSON.stringify([{ id: 'ledger@ledger', scope: 'user' }]);
  writeFileSync(path.join(bin, 'claude'), `#!/bin/sh\ncase "$*" in "plugin list"*) echo '${lists}' ;; *list*) echo '[]' ;; esac\n`, { mode: 0o755 });
  const compact = JSON.stringify(settingsOf(home));
  writeFileSync(target, compact);
  const oldFile = path.join(home, 'old-settings.json');
  linkSync(target, oldFile);

  const result = deployHereWith(home, { env: { PATH: `${bin}:${runEnv(home).PATH}` } }, '--no-githooks');

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /uninstalled ledger@ledger/);
  assert.equal(readFileSync(oldFile, 'utf8'), compact);
  assert.notEqual(readFileSync(target, 'utf8'), compact);
  assert.equal(settingsOf(home).enabledPlugins['ledger@ledger'], false);
  assert.ok(lstatSync(settingsFile(home)).isSymbolicLink());
});

test('a deploy that uninstalls v1 warns deploy --latest that open sessions keep it; one with nothing to uninstall does not', (t) => {
  const home = freshHome(t);
  claudeLists(home, { plugins: V1_INSTALLED });
  assert.deepEqual(readModsLines(deployed(home, '--dry-run').stdout).warnings, []);
  assert.deepEqual(readModsLines(deployed(home).stdout), {
    installed: [],
    reinstalled: [],
    warnings: ['Claude Code sessions that are open now keep the v1 task list until you restart them; /reload-plugins is not enough'],
  });
  assert.deepEqual(readModsLines(deployed(home).stdout).warnings, []);
});

test('--no-mods leaves the plugins installed and turned off', (t) => {
  const home = freshHome(t);
  claudeLists(home, { plugins: V1_INSTALLED });

  const result = deployed(home, '--no-mods');

  assert.match(result.stdout, /^mods {5}skipped \(--no-mods\)$/m);
  assert.deepEqual(claudeCalls(home), []);
  assert.equal(settingsOf(home).enabledPlugins['ledger@ledger'], false);
});

test('without claude on PATH deploy turns the plugins off in the settings, and deploy --latest warns', (t) => {
  const home = freshHome(t);
  const result = deployHereWithoutClaude(home, '--no-githooks');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readModsLines(result.stdout), { installed: [], reinstalled: [], warnings: ['skipped (no claude CLI on PATH)'] });
  assert.equal(settingsOf(home).enabledPlugins['ledger@ledger'], false);
});

/** Writes the file the claude CLI keeps its marketplaces in, with `ledger` at `location`. */
function savedMarketplace(home: string, location: string): void {
  const file = path.join(home, '.claude/plugins/known_marketplaces.json');
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ ledger: { source: { source: 'directory', path: location }, installLocation: location } }));
}

const withoutTheCli: [string, (home: string) => ReturnType<typeof deployHere>][] = [
  ['--no-mods', (home) => deployHere(home, '--no-githooks', '--no-mods')],
  ['a deploy without claude on PATH', (home) => deployHereWithoutClaude(home, '--no-githooks')],
];

for (const [what, deploy] of withoutTheCli) {
  test(`${what} leaves a plugin from a marketplace of your own named ledger turned on, and turns it off when the marketplace is this repo`, (t) => {
    for (const [location, on] of [['/elsewhere/ledger', true], [REPO, false]] as const) {
      const home = freshHome(t);
      writeFileSync(settingsFile(home), JSON.stringify(V1_ON));
      savedMarketplace(home, location);

      const result = deploy(home);

      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(claudeCalls(home), []);
      assert.equal(settingsOf(home).enabledPlugins['ledger@ledger'], on, location);
      assert.equal(result.stdout.includes('marketplace ledger points at /elsewhere/ledger, not this repo'), on, location);
    }
  });
}

const claudeFailures: [string, (home: string) => void, RegExp][] = [
  ['an uninstall that fails', (home) => failClaude(home, 'uninstall'), /claude plugin uninstall ledger-t3@ledger .*failed/],
  ['a plugin list that is not JSON', (home) => claudeLists(home, { plugins: 'Loading plugins...' }), /claude plugin list --json printed something that is not a JSON list/],
  ['a plugin list that is no list', (home) => claudeLists(home, { plugins: '{"error":"not signed in"}' }), /claude plugin list --json printed something that is not a JSON list/],
];

for (const [what, breakClaude, message] of claudeFailures) {
  test(`${what} fails deploy, after the settings have v1 off and the gates on`, (t) => {
    const home = freshHome(t);
    writeFileSync(settingsFile(home), JSON.stringify(V1_ON));
    claudeLists(home, { plugins: V1_INSTALLED });
    breakClaude(home);

    const result = deployHere(home, '--no-githooks', '--kind', 'agent');

    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, message);
    const settings = settingsOf(home);
    assert.equal(settings.enabledPlugins['ledger@ledger'], false);
    assert.ok(commandsOf(settings, 'PreToolUse').includes(GATE));
    assert.ok(!commandsOf(settings, 'SessionStart').includes(V1_LIST_HOOKS[0]));
  });
}

test('--revert runs no claude command and says the plugins do not come back', (t) => {
  const home = freshHome(t);
  deployed(home);
  const calls = claudeCalls(home).length;

  const result = deployHere(home, '--revert');

  assert.equal(result.status, 0, result.stderr);
  assert.equal(claudeCalls(home).length, calls);
  assert.match(result.stdout, /^mods {5}revert does not install the v1 plugins again/m);
});

test('the v1 plugins stay in the repo, so v1 can be turned on again', () => {
  const marketplace = JSON.parse(readFileSync(path.join(REPO, '.claude-plugin/marketplace.json'), 'utf8')) as { plugins: { name: string; source: string }[] };
  assert.deepEqual(marketplace.plugins.map(({ name, source }) => [name, source]), [['ledger', './mods/ledger'], ['ledger-t3', './mods/ledger-t3']]);
});

/** A command of v1's task list. `ledger deploy`, `ledger show`, `ledger root` and `ledger worktrees` are no part of the list and stay. */
const V1_COMMAND = /\/ledger(-t3)?:|\bledger (notes|task|go|tree|link|store|session|--help)\b|ledger --help/;

test('no rule, note, agent or Codex file sends an agent to a command of the v1 task list', () => {
  const files = ['rules', 'notes', 'agents', 'codex'].flatMap((folder) => readdirSync(path.join(REPO, folder)).map((name) => `${folder}/${name}`));
  assert.ok(files.length > 30, `only ${files.length} files read`);
  const hits = files.flatMap((file) =>
    readFileSync(path.join(REPO, file), 'utf8').split('\n').flatMap((line, index) => (V1_COMMAND.test(line) ? [`${file}:${index + 1}: ${line.trim()}`] : [])),
  );
  assert.deepEqual(hits, []);
});
