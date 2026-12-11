import assert from 'node:assert/strict';
import { lstatSync, mkdirSync, readFileSync, readlinkSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import { deployHere } from './deploy-here.js';
import { freshHome, REPO } from './helpers.js';
import { markdownNames, rulesIn, agentsIn, ruleHashes, rulesAndNotesIn, driftLines } from './deploy-shared.js';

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
  deployHere(kept, '--no-argent');
  assert.deepEqual(geminiProse(kept), { neonRow: true, delegateTask: true });

  const dropped = withT3();
  const result = deployHere(dropped, '--no-antigravity');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /rules    generated with their notes, not linked/);
  assert.deepEqual(geminiProse(dropped), { neonRow: false, delegateTask: false });

  const withoutT3 = freshHome(t);
  deployHere(withoutT3, '--no-argent');
  assert.deepEqual(geminiProse(withoutT3), { neonRow: false, delegateTask: false });
});

test('--no-codex omits Codex agents and prose', (t) => {
  const home = freshHome(t);

  deployHere(home, '--no-codex');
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

  const result = deployHere(home);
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

  const result = deployHere(home, '--models', 'opus-5.5');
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
  deployHere(
    home,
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
  const result = deployHere(home, '--no-codex', '--no-githooks');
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
  const result = deployHere(home, '--no-codex', '--no-githooks');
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

  const result = deployHere(home, '--no-codex', '--no-githooks');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(lstatSync(retired, { throwIfNoEntry: false }), undefined);
  assert.equal(readFileSync(ownFile, 'utf8'), '#!/bin/bash\n');
  assert.equal(readlinkSync(ownLink), ownTarget);
  assert.ok(!readFileSync(path.join(home, '.claude/.ledger-manifest'), 'utf8').includes(retired));
});

test('--dry-run names a manifest hook link whose hook is gone, and removes nothing', (t) => {
  const home = freshHome(t);
  const { retired } = staleHooks(home);

  const dry = deployHere(home, '--dry-run', '--no-codex', '--no-githooks');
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

  const dry = deployHere(home, '--dry-run', '--no-codex', '--no-githooks');
  assert.equal(dry.status, 0, dry.stderr);
  assert.deepEqual(dry.stdout.split('\n').filter((line) => line.startsWith('remove ')), ['remove   ~/.claude/notes/retired-reference.md   (no longer in the repo)']);
  assert.ok(lstatSync(retired).isSymbolicLink());

  const result = deployHere(home, '--no-codex', '--no-githooks');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(lstatSync(retired, { throwIfNoEntry: false }), undefined);
  assert.equal(readFileSync(ownFile, 'utf8'), '# Mine\n');
  assert.equal(readlinkSync(ownLink), ownTarget);
  assert.ok(!readFileSync(path.join(home, '.claude/.ledger-manifest'), 'utf8').includes(retired));
});

test('the drift hook reports a deployed hook link whose hook left the repo', (t) => {
  const home = freshHome(t);
  const deployed = deployHere(home, '--no-githooks', '--kind', 'human');
  assert.equal(deployed.status, 0, deployed.stderr);
  assert.deepEqual(driftLines(home), [], 'a fresh deploy has no drift');

  symlinkSync(path.join(REPO, 'hooks/retired-gate.sh'), path.join(home, '.claude/hooks/retired-gate.sh'));
  assert.deepEqual(driftLines(home), ['  stale link: .claude/hooks/retired-gate.sh']);
});

test('the drift hook adds what ledger drift prints, and skips it without the ledger command', (t) => {
  const home = freshHome(t);
  const deployed = deployHere(home, '--no-githooks');
  assert.equal(deployed.status, 0, deployed.stderr);
  assert.deepEqual(driftLines(home), ['  machine kind not set: run bin/deploy --kind agent or --kind human']);
  unlinkSync(path.join(home, '.claude/bin/ledger'));
  assert.deepEqual(driftLines(home), []);
});
