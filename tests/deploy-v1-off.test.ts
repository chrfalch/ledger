// The v1 task list is off: a deploy over settings that have it on turns it off, and one over settings that have it off
// does not bring it back. See DECISIONS.md, 2027-01-02.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { readModsLines } from '../tools/deploy-mods-lines.js';
import { deployHere, deployHereWithoutClaude } from './deploy-here.js';
import { driftLines } from './deploy-shared.js';
import { claudeCalls, claudeLists, claudeState, failClaude, freshHome, REPO, snapshot } from './helpers.js';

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
  assert.deepEqual(claudeCalls(home), [LIST_PLUGINS]);
  assert.deepEqual(snapshot(home), before);
});

test('deploy uninstalls ledger-t3 before the ledger plugin it needs', (t) => {
  const home = freshHome(t);
  claudeLists(home, { plugins: V1_INSTALLED });
  deployed(home);
  assert.deepEqual(claudeCalls(home), [LIST_PLUGINS, uninstall('ledger-t3@ledger'), uninstall('ledger@ledger')]);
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
