import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import { buildRules } from '../tools/build-rules.js';
import { ALL_AGENTS, CODEX_AGENTS, MODELS } from '../tools/deploy.js';
import { REPO } from './helpers.js';

const LIST_GATED_RULES = ['40-model-routing.md', '60-subagent-mechanics.md'];
const GATED_RULES = ['10-operating-model.md', '20-writing.md', ...LIST_GATED_RULES];

// Mirrors the feature list deploy() passes to buildRules; t3 stands for T3 Code found or --t3.
function deployFeatures({ agents, noCodex = false, t3 = true }: { agents?: string[]; noCodex?: boolean; t3?: boolean }): string[] {
  const deployed = agents ?? ALL_AGENTS.filter((agent) => !(noCodex && CODEX_AGENTS.includes(agent)));
  return [...deployed, MODELS, ...(noCodex ? [] : ['codex']), 'argent', 'gh-stack', 'antigravity', ...(t3 ? ['t3'] : [])];
}

const SELECTIONS: [string, string[]][] = [
  ['features codex,codex-runner,gpt-6.2-sol', ['codex', 'codex-runner', 'gpt-6.2-sol']],
  ['--no-codex', deployFeatures({ noCodex: true })],
  ...ALL_AGENTS.map((agent): [string, string[]] => [`--agents ${agent}`, deployFeatures({ agents: [agent] })]),
];

function render(t: TestContext, features: string[]): Map<string, string> {
  const out = mkdtempSync(path.join(tmpdir(), 'ledger-rules-gates-'));
  t.after(() => rmSync(out, { recursive: true, force: true }));
  t.mock.method(console, 'log', () => {});
  assert.equal(buildRules({ src: path.join(REPO, 'rules'), out, features: features.join(',') }), 0);
  return new Map(GATED_RULES.map((name) => [name, readFileSync(path.join(out, name), 'utf8')]));
}

function namedAgents(text: string): string[] {
  return ALL_AGENTS.filter((agent) => new RegExp(`(?<![\\w-])${agent}(?![\\w-])`, 'i').test(text));
}

function listHeadersWithoutItems(text: string): string[] {
  const lines = text.split('\n').filter((line) => line.trim());
  return lines.filter((line, index) => line.trimEnd().endsWith(':') && !/^\s*([-*|]|\d+\.)\s/.test(lines[index + 1] ?? ''));
}

test('a full render names every agent, so the gate checks below can see them', (t) => {
  const rendered = [...renderRulesAndNotes(t, deployFeatures({})).values()].join('\n');
  assert.deepEqual(namedAgents(rendered), ALL_AGENTS);
});

for (const [label, features] of SELECTIONS) {
  test(`rules rendered for ${label} name only deployed agents`, (t) => {
    for (const [name, text] of render(t, features)) {
      const undeployed = namedAgents(text).filter((agent) => !features.includes(agent));
      assert.deepEqual(undeployed, [], `rules/${name} names undeployed agents`);
      if (LIST_GATED_RULES.includes(name)) {
        assert.deepEqual(listHeadersWithoutItems(text), [], `rules/${name} has a list header with no list under it`);
      }
      if (!features.includes('astra-implementer') && !features.includes('astra-reviewer')) {
        assert.doesNotMatch(text, /astra-impl/, `rules/${name} shows an Astra label example without an Astra agent`);
      }
    }
  });
}

const WRAPPER_RULE = /Every Codex run goes through a wrapper/;

for (const agent of ['researcher', 'sol-implementer']) {
  test(`rules rendered for --agents ${agent} omit the wrapper-only Codex rule without codex-runner`, (t) => {
    assert.doesNotMatch(render(t, deployFeatures({ agents: [agent] })).get('60-subagent-mechanics.md') ?? '', WRAPPER_RULE);
  });
}

test('rules rendered for --agents codex-runner keep the wrapper-only Codex rule', (t) => {
  assert.match(render(t, deployFeatures({ agents: ['codex-runner'] })).get('60-subagent-mechanics.md') ?? '', WRAPPER_RULE);
});

const RULES = path.join(REPO, 'rules');

function ruleSources(): Map<string, string> {
  const names = readdirSync(RULES).filter((name) => name.endsWith('.md')).sort();
  return new Map(names.map((name) => [name, readFileSync(path.join(RULES, name), 'utf8')]));
}

function ruleSource(name: string): string {
  return readFileSync(path.join(RULES, name), 'utf8');
}

const NOTES = path.join(REPO, 'notes');

function noteSources(): Map<string, string> {
  const names = readdirSync(NOTES).filter((name) => name.endsWith('.md')).sort();
  return new Map(names.map((name) => [name, readFileSync(path.join(NOTES, name), 'utf8')]));
}

/** Every note rendered for `features`, by file name, as deploy writes them to ~/.claude/notes/. */
function renderNotes(features: string[]): Map<string, string> {
  const out = mkdtempSync(path.join(tmpdir(), 'ledger-notes-gates-'));
  const log = console.log;
  console.log = () => {};
  try {
    assert.equal(buildRules({ src: NOTES, out, features: features.join(',') }), 0);
    return new Map(readdirSync(out).map((name) => [name, readFileSync(path.join(out, name), 'utf8')]));
  } finally {
    console.log = log;
    rmSync(out, { recursive: true, force: true });
  }
}

/** A note as deploy writes it, by default for a full deploy; a rule points to it for the text the rule no longer holds. */
function noteSource(name: string, features = deployFeatures({})): string {
  assert.ok(existsSync(path.join(NOTES, name)), `notes/${name} is missing`);
  const note = renderNotes(features).get(name);
  assert.ok(note !== undefined, `deploy does not write notes/${name}`);
  return note;
}

const flatNote = (name: string): string => noteSource(name).replace(/\s+/g, ' ');

/** The text from the first `marker` to the end. */
function from(text: string, marker: string): string {
  const start = text.indexOf(marker);
  assert.notEqual(start, -1, `no "${marker}"`);
  return text.slice(start);
}

/** The section that starts at `heading` and ends before the next heading of the same or a higher level. */
function section(text: string, heading: string): string {
  const lines = text.split('\n');
  const start = lines.indexOf(heading);
  assert.notEqual(start, -1, `no "${heading}" heading`);
  const level = heading.indexOf(' ');
  const end = lines.findIndex((line, index) => index > start && /^#+ /.test(line) && line.indexOf(' ') <= level);
  return lines.slice(start, end === -1 ? undefined : end).join('\n');
}

function tableHeaderCells(line: string): string {
  return line.split('|').map((cell) => cell.replace(/`/g, '').trim().toLowerCase()).filter(Boolean).join('|');
}

/** Rule 10 with each run of whitespace collapsed to one space, so a check can span wrapped lines. */
function flatRule10(): string {
  return ruleSource('10-operating-model.md').replace(/\s+/g, ' ');
}

const OLD_CLEAR_POINT = 'Clear point. Ledger updated.';

/**
 * The ledger policy in full: the notes that hold the former Checkpoint gate and Archiving sections of rule 10, and its
 * Compact Instructions. The short Checkpoint gate rule 10 keeps points to these notes, so it is not counted twice.
 */
function ledgerPolicy(): string {
  return [
    section(noteSource('ledger-checkpoint.md'), '### Checkpoint gate'),
    from(noteSource('parent-tasks.md'), '- **Hard rule:**'),
    from(noteSource('resume.md'), '- **Resume.**'),
    from(noteSource('end-of-task.md'), '- **Merge.**'),
    section(ruleSource('10-operating-model.md'), '## Compact Instructions'),
  ].join('\n');
}

test('the ledger notes and the Compact Instructions of rule 10 state policy in 300 to 750 words and point to ledger --help', () => {
  const sections = ledgerPolicy().replace(/^<!--.*-->$/gm, '');
  const words = sections.split(/\s+/).filter(Boolean).length;
  assert.ok(words >= 300 && words <= 750, `the ledger sections hold ${words} words`);
  assert.match(sections, /`ledger --help`/);
});

test('neither the ledger-checkpoint note nor rule 10 types the clear point as a sentence or requires the clear-point question', () => {
  for (const text of [flatNote('ledger-checkpoint.md'), flatRule10()]) {
    assert.ok(!text.includes(OLD_CLEAR_POINT));
    assert.doesNotMatch(text, /Ask it after each review verdict|Then ask:/);
  }
});

test('the ledger-checkpoint note continues after each review verdict with work left, rejected ones included', () => {
  const checkpoint = flatNote('ledger-checkpoint.md');
  assert.match(checkpoint, /after each review verdict with work left, a rejected verdict too[^.]*continue/i);
});

test('rule 10 answers a size reminder with one closing line that suggests /ledger:next', () => {
  assert.match(flatRule10(), /size reminder[^.]*one line[^.]*`\/ledger:next`/i);
});

test('rule 10 names the three clear-point options in order', () => {
  const rule = flatRule10();
  const labels = ['"Save, clear and continue (Recommended)"', '"Not now"', '"Close"'];
  const positions = labels.map((label) => rule.indexOf(label));
  assert.ok(positions.every((position) => position >= 0), `missing a label: ${positions}`);
  assert.deepEqual([...positions].sort((a, b) => a - b), positions);
});

test('the ledger-checkpoint note names the three clear-point options in order', () => {
  const note = flatNote('ledger-checkpoint.md');
  const labels = ['"Save, clear and continue (Recommended)"', '"Not now"', '"Close"'];
  const positions = labels.map((label) => note.indexOf(label));
  assert.ok(positions.every((position) => position >= 0), `missing a label: ${positions}`);
  assert.deepEqual([...positions].sort((a, b) => a - b), positions);
});

test('the ledger-checkpoint note has the agent run /ledger:next on "Save, clear and continue"', () => {
  assert.match(flatNote('ledger-checkpoint.md'), /"Save, clear and continue \(Recommended\)"[^.]*runs `\/ledger:next` with the Skill tool/);
});

test('rule 10 has the operator type /ledger:close on "Close"', () => {
  assert.match(flatRule10(), /"Close"[^.]*tell the operator to type `\/ledger:close`/);
});

/** The sentences of the ledger policy and of the Checkpoint gate rule 10 keeps, without headings and list markers. */
function ledgerSentences(): string[] {
  const prose = [section(ruleSource('10-operating-model.md'), '### Checkpoint gate'), ledgerPolicy()]
    .join('\n')
    .split('\n')
    .filter((line) => !line.startsWith('#'))
    .map((line) => line.replace(/^\s*(-|\d+\.)\s+/, '').replace(/\*\*/g, ''))
    .join(' ');
  return prose.split(/(?<=[.!?]"?)\s+/).map((sentence) => sentence.trim()).filter(Boolean);
}

test('each sentence of the Checkpoint gate of rule 10 and of the ledger notes is under 20 words', () => {
  const long = ledgerSentences().filter((sentence) => sentence.split(/\s+/).length >= 20);
  assert.deepEqual(long, []);
});

test('the ledger-checkpoint note accepts and finishes after the last review verdict, with no clear point', () => {
  assert.match(flatNote('ledger-checkpoint.md'), /After the last review verdict, accept; no clear point\./);
});

test('/ledger:update asks no clear-point question, writes one line saying the ledger is updated, and leaves the last line for the size advice', () => {
  const update = readFileSync(path.join(REPO, 'mods/ledger/commands/update.md'), 'utf8').replace(/\s+/g, ' ');
  assert.ok(!update.includes(OLD_CLEAR_POINT));
  assert.doesNotMatch(update, /AskUserQuestion|clear-point question/);
  assert.match(update, /Write one line saying the ledger is updated\. Then, .* continue with the next step\./);
  assert.match(update, /Leave the last line of your reply for the size advice, if any\./);
  assert.doesNotMatch(update, /end your reply with one line saying the ledger is updated/i);
});

test('the ledger-checkpoint note tells the operator how to clear when /ledger:next cannot', () => {
  assert.match(flatNote('ledger-checkpoint.md'), /If `\/ledger:next` or `\/ledger:close` fails to clear, tell the operator to type `\/clear`, then `go`\./);
});

test('the ledger-checkpoint and end-of-task notes state each ledger rule in exact words', () => {
  for (const [note, sentences] of [
    ['ledger-checkpoint.md', [
      'The ledger lives in the ledger store.',
      'Write it with `ledger notes batch`, one per update.',
      '`stage` and `label` still run as separate commands.',
      "Keep cited files small, in the worktree's `.claude/evidence/`, never in the session scratchpad.",
      'Keep the ledger under ~4k tokens.',
      'Past that, first move long reports, logs and lists to `.claude/evidence/` and cite them.',
      'Split into child tasks only when the work itself splits.',
    ]],
    ['end-of-task.md', [
      'Never pass `--force`.',
      'Never remove or delete a worktree whose ledger is unarchived.',
      "Each chosen option is the operator's approval to run it; Keep retires nothing.",
    ]],
  ] as const) {
    const text = flatNote(note);
    for (const sentence of sentences) assert.ok(text.includes(sentence), `notes/${note} lacks: ${sentence}`);
  }
  assert.ok(ruleSource('10-operating-model.md').split('\n').includes('## Compact Instructions'));
});

test('rule 70 batches the items of one ledger update and keeps stage and label separate', () => {
  const rule = ruleSource('70-context.md').replace(/\s+/g, ' ');
  for (const sentence of ['Put all the items of one update in one `ledger notes batch`.', '`stage` and `label` still run as separate commands.']) {
    assert.ok(rule.includes(sentence), `rule 70 lacks: ${sentence}`);
  }
});

test('rule 70 leaves whole-file reads and editing scripts to judgment, and reads one ledger section with --section', () => {
  const rule = ruleSource('70-context.md').replace(/\s+/g, ' ');
  for (const sentence of [
    'Read the whole file when you need most of it, else a range.',
    'Default to `Edit`; a short script fits where it replaces many edits.',
    'Run `ledger show --section <name>` only for a part you need, or when a `/ledger:` command says to.',
  ]) {
    assert.ok(rule.includes(sentence), `rule 70 lacks: ${sentence}`);
  }
});

test('rule 10 and the operating-model note leave in-thread work to judgment, with no line count', () => {
  assert.ok(flatRule10().includes('**Delegate over do.** Implement yourself only what costs less than briefing it.'), flatRule10());
  const note = flatNote('operating-model.md');
  for (const sentence of [
    'Implement yourself only when writing the brief would cost more than the change.',
    'Delegation is cost isolation, not capacity; 1M context is not a licence to work in-thread.',
  ]) {
    assert.ok(note.includes(sentence), `notes/operating-model.md lacks: ${sentence}`);
  }
});

test('no rule or note sets a fixed line limit for reading, editing or working in-thread', () => {
  const texts = [...[...ruleSources()].map(([name, text]) => [`rules/${name}`, text] as const), ...[...noteSources()].map(([name, text]) => [`notes/${name}`, text] as const)];
  const found = texts.flatMap(([name, text]) =>
    ['~50 lines', '~200 lines', 'only a mechanical change'].filter((phrase) => text.replace(/\s+/g, ' ').includes(phrase)).map((phrase) => `${name}: ${phrase}`),
  );
  assert.deepEqual(found, []);
});

test('the Plan gate of rule 10 records the autonomy level the approval picks, which the operating-model note states in full', () => {
  const plan = section(ruleSource('10-operating-model.md'), '### Plan gate').replace(/\s+/g, ' ');
  assert.ok(plan.includes('record the autonomy level it picks with `ledger notes autonomy <level>`; change it only when the operator asks.'), plan);
  assert.ok(flatNote('operating-model.md').includes(
    'For a task with no autonomy level and a PR stage, the answer picks the level; record it with `ledger notes autonomy <level>`.',
  ));
});

test('plan approval triggers at more than three files or a design choice in rule 10, the operating-model note and LLP 0001 step 3 and D3', () => {
  const llp = readFileSync(path.join(REPO, 'llp/0001-ledger-workflow.plan.md'), 'utf8').replace(/\s+/g, ' ');
  const texts: [string, string][] = [
    ['rule 10', section(ruleSource('10-operating-model.md'), '### Plan gate').replace(/\s+/g, ' ')],
    ['operating-model note', flatNote('operating-model.md')],
    ['LLP 0001 step 3', llp.slice(llp.indexOf('3. **Plan.**'), llp.indexOf('4. **Red, build'))],
    ['LLP 0001 D3', llp.slice(llp.indexOf('- **D3**'), llp.indexOf('- **D4**'))],
  ];
  for (const [name, text] of texts) {
    assert.ok(text.includes('more than three files or a design choice'), `${name} does not state the threshold`);
    assert.ok(!/more than one file|several files/.test(text), `${name} keeps the old threshold`);
  }
});

test('the Plan gate of rule 10 points to the llp note, which reads the design refs and puts lasting decisions in an LLP the reviewer checks (D47)', () => {
  const rule = ruleSource('10-operating-model.md');
  assert.ok(section(rule, '### Plan gate').includes('`~/.claude/notes/llp.md`'), 'the Plan gate does not point to the LLP note');
  const llp = flatNote('llp.md');
  for (const sentence of [
    "Before you write the plan, read the LLPs in the ledger's design refs.",
    'With `llp/` in the repo, a lasting design decision goes in an LLP document in the same PR.',
    'Review checks that the LLP records it.',
  ]) {
    assert.ok(llp.includes(sentence), `notes/llp.md lacks: ${sentence}`);
  }
  assert.doesNotMatch(section(rule, '### Checkpoint gate'), /LLP/);
  assert.doesNotMatch(section(noteSource('ledger-checkpoint.md'), '### Checkpoint gate'), /LLP/);
});

test('rule 10 and the ledger notes write every /ledger:go, /ledger:parent, /ledger:task and /ledger:retire with its argument', () => {
  const texts = [ruleSource('10-operating-model.md'), ...['ledger-checkpoint.md', 'parent-tasks.md', 'resume.md', 'end-of-task.md'].map((note) => noteSource(note))];
  for (const text of texts) {
    assert.doesNotMatch(text, /`\/ledger:(go|parent|task|retire)`/);
    assert.doesNotMatch(text, /"go <slug>"/);
  }
  assert.match(flatNote('ledger-checkpoint.md'), /`\/ledger:task <what the task is>`/);
});

test('the model-routing note keeps the rows of deployed agents whose lines HEAD did not gate on a model', (t) => {
  const features = [...ALL_AGENTS, 'opus-5.5', 'gpt-6.2-sol', 'haiku-5.5', 'codex', 'argent', 'gh-stack'];
  const routing = render(t, features).get('40-model-routing.md') ?? '';
  const table = noteSource('model-routing.md', features);
  for (const agent of ['researcher', 'runner', 'ui-runner', 'opus-implementer', 'sol-implementer', 'reviewer', 'codex-runner']) {
    assert.match(table, new RegExp(`^\\| ${agent} `, 'm'), `no ${agent} row`);
  }
  for (const agent of ['fable-implementer', 'astra-implementer', 'astra-reviewer']) {
    for (const text of [routing, table]) assert.doesNotMatch(text, new RegExp(`^\\| ${agent} `, 'm'), `${agent} row without its model`);
  }
});

/** Every rule file rendered for `features`, by file name. */
function renderAll(t: TestContext, features: string[]): Map<string, string> {
  const out = mkdtempSync(path.join(tmpdir(), 'ledger-rules-all-'));
  t.after(() => rmSync(out, { recursive: true, force: true }));
  t.mock.method(console, 'log', () => {});
  assert.equal(buildRules({ src: RULES, out, features: features.join(',') }), 0);
  return new Map(readdirSync(out).map((name) => [name, readFileSync(path.join(out, name), 'utf8')]));
}

/** Every rule and note rendered for `features`, by repository path such as `notes/gemini.md`. */
function renderRulesAndNotes(t: TestContext, features: string[]): Map<string, string> {
  return new Map([
    ...[...renderAll(t, features)].map(([name, text]): [string, string] => [`rules/${name}`, text]),
    ...[...renderNotes(features)].map(([name, text]): [string, string] => [`notes/${name}`, text]),
  ]);
}

for (const models of [['opus-5.5', 'sonnet-5.5'], ['opus-5.5', 'gpt-6.2-sol', 'haiku-5.5']]) {
  test(`with all agents and models ${models.join(',')}, no rule names an agent that rule 40 has no row for`, (t) => {
    const rendered = renderRulesAndNotes(t, [...ALL_AGENTS, ...models, 'codex', 'argent', 'gh-stack']);
    const routing = `${rendered.get('rules/40-model-routing.md') ?? ''}\n${rendered.get('notes/model-routing.md') ?? ''}`;
    const rowless = ALL_AGENTS.filter((agent) => !new RegExp(`^\\| ${agent} `, 'm').test(routing));
    assert.ok(rowless.includes('astra-reviewer'));
    // A dated reference record: its history names agents whatever is deployed.
    rendered.delete('notes/model-routing-rationale.md');
    for (const [name, text] of rendered) {
      assert.deepEqual(namedAgents(text).filter((agent) => rowless.includes(agent)), [], name);
    }
  });
}

test('rule 10 and the operating-model note start reviewer and astra-reviewer together, only where both are deployed', (t) => {
  const reviews = 'Reviews go to `reviewer`.';
  const together = 'On critical work, start `reviewer` and `astra-reviewer` at the same time. Neither sees the other\'s verdict.';
  const flat = (text: string) => text.replace(/\s+/g, ' ');
  const full = render(t, deployFeatures({})).get('10-operating-model.md') ?? '';
  assert.ok(full.includes(reviews) && flat(full).includes(together));
  assert.ok(flatNote('operating-model.md').includes(together));
  const astraOnlyFeatures = deployFeatures({ agents: ['astra-reviewer'] });
  const astraOnly = [render(t, astraOnlyFeatures).get('10-operating-model.md') ?? '', renderNotes(astraOnlyFeatures).get('operating-model.md') ?? ''];
  for (const text of astraOnly) assert.ok(!text.includes(reviews) && !flat(text).includes(together));
});

test('rule 10 runs independent work in parallel by default and says when to work in order', () => {
  const parallel = ruleSource('10-operating-model.md').match(/### Parallel work.*?(?=###)/s)?.[0] ?? '';
  assert.match(parallel, /in parallel by default/);
  assert.match(parallel, /in\s+order only when/);
});

test('the astra-reviewer agent does not wait for the first reviewer', () => {
  assert.doesNotMatch(readFileSync('agents/astra-reviewer.md', 'utf8'), /runs first|after `reviewer` passes|and the Claude reviewer's verdict/);
});

test('the stacked-prs note points to ledger tree --help for making a parent task', () => {
  const stacks = noteSource('stacked-prs.md');
  assert.doesNotMatch(ruleSource('30-stacked-prs.md'), /Checkpoint gate says how/);
  assert.doesNotMatch(stacks, /Checkpoint gate says how/);
  assert.match(stacks, /`ledger tree --help`/);
});

test('the ui-runner row of the model-routing note needs argent', (t) => {
  const features = deployFeatures({}).filter((feature) => feature !== 'argent');
  const withoutArgent = [render(t, features).get('40-model-routing.md') ?? '', renderNotes(features).get('model-routing.md') ?? ''];
  assert.match(noteSource('model-routing.md'), /^\| ui-runner /m);
  for (const text of withoutArgent) assert.doesNotMatch(text, /^\| ui-runner /m);
});

test('ui-runner starts the Argent server itself, and the UI rule says other chats do not have it', () => {
  const frontmatter = /^---\n([\s\S]*?)\n---\n/.exec(readFileSync('agents/ui-runner.md', 'utf8'))?.[1] ?? '';
  assert.match(frontmatter, /^mcpServers:\n  - argent:\n      command: argent\n      args: \[mcp\]$/m);
  assert.match(frontmatter, /^tools: mcp__argent__\*/m);
  assert.match(ruleSource('80-ui-automation.md').replace(/\s+/g, ' '), /Only `ui-runner` loads the Argent tools, so their absence here is expected\./);
});

test('the ledger-checkpoint note says what a pipeline boundary is where it asks for a ledger update', () => {
  assert.match(flatNote('ledger-checkpoint.md'), /Update the ledger with `\/ledger:update` at every pipeline boundary\. The boundaries are after plan approval, after red tests, after each implementer report and after each review verdict\./);
});

test('the ledger-checkpoint note keeps durable facts out of the ledger', () => {
  assert.match(flatNote('ledger-checkpoint.md'), /A fact still true next week goes in a rule file or auto memory, not the ledger\./);
});

test('the parent-tasks note sends one subagent per child task in another repo', () => {
  const parents = flatNote('parent-tasks.md');
  assert.match(parents, /Send a child task in another repo to its own subagent, with that worktree's absolute path\./);
  assert.match(parents, /`EnterWorktree` cannot enter another repo\./);
});

test('the end-of-task note says retire updates the parent ledger, so the child report is written first', () => {
  assert.match(flatNote('end-of-task.md'), /Retiring a child updates the parent ledger\. Write its `## Report` first\./);
});

test('no rule names the retired ledger scripts or the dashboard', () => {
  for (const [name, text] of ruleSources()) {
    const hits = text.split('\n').filter((line) => /\b(cc-task-new|cc-worktree-retire|cc-ledger-parent|cc-ledgers|cc-ledger-dashboard)\b|bin\/lib\b|dashboard/i.test(line));
    assert.deepEqual(hits, [], `rules/${name}`);
  }
});

test('no rule maps a gate to its agent with "That context is"', () => {
  for (const [name, text] of ruleSources()) assert.doesNotMatch(text, /That context is/, `rules/${name}`);
});

test('the model-routing and gemini notes rank gemini-4-neon and offers the Opus → Neon switch only with antigravity', (t) => {
  const neonRow = /^\| gemini-4-neon +\| 5 +\| 8 +\| 8 +\| T3 Antigravity provider, operator's subscription; opt-in per task \|$/m;
  const switchHeading = /^### Opus → Neon switch$/m;
  assert.match(noteSource('model-routing.md'), neonRow);
  assert.match(noteSource('gemini.md'), switchHeading);
  const features = deployFeatures({}).filter((feature) => feature !== 'antigravity');
  const notes = renderNotes(features);
  const withoutAntigravity = [render(t, features).get('40-model-routing.md') ?? '', ...['model-routing.md', 'usage-pace.md', 'gemini.md'].map((note) => notes.get(note) ?? '')];
  for (const text of withoutAntigravity) assert.doesNotMatch(text, /gemini|Neon/i);
});

test('the Opus → Neon switch keeps untrusted input, review and the orchestrator on Opus, and is never a retry', () => {
  const neon = section(noteSource('gemini.md'), '### Opus → Neon switch').replace(/\s+/g, ' ');
  for (const phrase of [
    '`ledger notes decide "Route opus-implementer work to gemini-4-neon" --because "operator asked" --tag observed`',
    'until the operator says otherwise',
    '`delegate_task`',
    'untrusted or externally-sourced input',
    '`reviewer`',
    '`researcher`',
    '`ui-runner`',
    '`astra-reviewer`',
    'Review stays mandatory.',
    'Never switch on your own judgement, and never as a retry.',
  ]) assert.ok(neon.includes(phrase), `the switch lacks: ${phrase}\n${neon}`);
});

test('the gemini note gives the Antigravity delegation only with antigravity', (t) => {
  const gemini = noteSource('gemini.md');
  for (const phrase of ['`delegate_task`', 'providerInstanceId: "antigravity"', '`thought_level`', 'runtimeMode: "auto"']) {
    assert.ok(gemini.includes(phrase), `notes/gemini.md lacks: ${phrase}`);
  }
  const features = deployFeatures({}).filter((feature) => feature !== 'antigravity');
  const notes = renderNotes(features);
  const withoutAntigravity = [render(t, features).get('60-subagent-mechanics.md') ?? '', ...['subagent-mechanics.md', 'gemini.md'].map((note) => notes.get(note) ?? '')];
  for (const text of withoutAntigravity) assert.doesNotMatch(text, /antigravity|delegate_task|Gemini/i);
});

const T3_TEXT = ['delegate_task', 'T3', 'gemini-4-neon', 'Antigravity'];

/** Every rule file deploy would write for these features, joined, with each run of whitespace as one space. */
function renderedBlob(t: TestContext, features: string[]): string {
  const out = mkdtempSync(path.join(tmpdir(), 'ledger-rules-gates-'));
  t.after(() => rmSync(out, { recursive: true, force: true }));
  t.mock.method(console, 'log', () => {});
  assert.equal(buildRules({ src: RULES, out, features: features.join(',') }), 0);
  return readdirSync(out).sort().map((name) => readFileSync(path.join(out, name), 'utf8')).join('\n').replace(/\s+/g, ' ');
}

/** renderedBlob with every note deploy would write for these features. */
function renderedBlobWithNotes(t: TestContext, features: string[]): string {
  const notes = [...renderNotes(features)].sort(([a], [b]) => a.localeCompare(b)).map(([, text]) => text);
  return [renderedBlob(t, features), ...notes].join('\n').replace(/\s+/g, ' ');
}

test('the rules deploy renders without t3 hold no T3 Code text, and hold all of it with t3', (t) => {
  const withoutT3 = renderedBlobWithNotes(t, deployFeatures({ t3: false }));
  assert.deepEqual(T3_TEXT.filter((phrase) => withoutT3.includes(phrase)), []);
  const withT3 = renderedBlobWithNotes(t, deployFeatures({}));
  assert.deepEqual(T3_TEXT.filter((phrase) => !withT3.includes(phrase)), []);
});

test('rule 10 reads the same with and without t3, it and its notes name no T3 tool, and the operating-model and end-of-task notes keep the plan gate paragraph and the end-of-task steps whole', (t) => {
  const without = render(t, deployFeatures({ t3: false })).get('10-operating-model.md') ?? '';
  const withT3 = render(t, deployFeatures({})).get('10-operating-model.md') ?? '';
  assert.equal(withT3, without);
  const operatingModel = noteSource('operating-model.md');
  const endOfTask = noteSource('end-of-task.md');
  for (const text of [without, operatingModel, endOfTask]) assert.doesNotMatch(text, /send_to_user|fleet wake/);
  assert.ok(operatingModel.includes([
    'the text above it, so show the full plan before the widget.',
    'If the host has a tool that shows a message in full, you can send the plan with it instead.',
    'Then ask with `ledger task gate plan`',
  ].join('\n')));
  assert.ok(endOfTask.includes([
    '  3. Retire each ticked task, this task first.',
    '     Send any printed wake line.',
    '  4. Start the next task, if ticked.',
  ].join('\n')));
  const steps = endOfTask.match(/^ {2}\d+\. /gm)?.map((step) => step.trim());
  assert.deepEqual(steps, ['1.', '2.', '3.', '4.']);
});

const PIPELINE = 'Pipeline: investigate → resolve ambiguity → plan → ledger → red tests → implement (effort stated) → verify (runner) → review (reviewer) → next step if more remains → you accept.';

test('the model-routing note holds exactly one pipeline line, with its stages and agents in order', () => {
  const sources = [...[...ruleSources()].map(([name, text]) => [`rules/${name}`, text]), ...[...noteSources()].map(([name, text]) => [`notes/${name}`, text])];
  const pipelines = sources.flatMap(([name, text]) => text.split('\n').filter((line) => line.startsWith('Pipeline:')).map((line) => `${name}: ${line}`));
  assert.equal(pipelines.length, 1, pipelines.join('\n'));
  const lines = noteSource('model-routing.md').split('\n');
  const start = lines.findIndex((line) => line.startsWith('Pipeline:'));
  const end = lines.findIndex((line, index) => index > start && (!line.trim() || line.startsWith('<!--')));
  assert.equal(lines.slice(start, end).join(' ').replace(/\s+/g, ' '), PIPELINE);
});

test('the full model-routing note render holds every agent row of the former fleet reference rule', () => {
  assert.equal(existsSync(path.join(RULES, '50-fleet-reference.md')), false);
  assert.ok(!GATED_RULES.includes('50-fleet-reference.md'));
  const table = noteSource('model-routing.md').split('\n');
  const rows = readFileSync(path.join(REPO, 'tests/fixtures/fleet-reference-rows.md'), 'utf8').trim().split('\n');
  assert.equal(rows.length, ALL_AGENTS.length);
  for (const row of rows) assert.ok(table.includes(row), `notes/model-routing.md lacks the row: ${row}`);
});

test('the Fable bullet of the model-routing note forbids untrusted input and security- or biology-adjacent work', () => {
  const lines = noteSource('model-routing.md').split('\n');
  const arrow = lines.findIndex((line) => line.includes('→ `fable-implementer`'));
  assert.notEqual(arrow, -1, 'no Fable bullet');
  let start = arrow;
  while (start > 0 && !lines[start].startsWith('  - ')) start--;
  const end = lines.findIndex((line, index) => index > start && (line.startsWith('  - ') || line.startsWith('- ') || line.startsWith('<!--')));
  const bullet = lines.slice(start, end).join(' ').replace(/\s+/g, ' ');
  assert.ok(bullet.includes('Never untrusted input, never security- or biology-adjacent work.'), bullet);
});

/** The line after the Codex wrapper rule when it continues the rule, or why the rule is missing. */
function wrapperRuleContinuation(text: string): string | undefined {
  const lines = text.split('\n');
  const index = lines.findIndex((line) => WRAPPER_RULE.test(line));
  if (index === -1) return 'no Codex wrapper rule';
  const next = lines[index + 1] ?? '';
  return next.trim() === '' || /^<!--\s*\/needs\s*-->\s*$/.test(next) || next.startsWith('- ') ? undefined : next;
}

test('the wrapper-rule check rejects a rule that continues on an indented line', () => {
  const probe = '<!-- needs: codex -->\n- Every Codex run goes through a wrapper agent.\n  The orchestrator never runs it.\n<!-- /needs -->\n';
  assert.equal(wrapperRuleContinuation(probe), '  The orchestrator never runs it.');
  assert.equal(wrapperRuleContinuation(probe.replace('\n  The orchestrator never runs it.', '')), undefined);
});

test('the Codex wrapper rule in the rule 60 source is one line of short sentences', () => {
  const text = ruleSource('60-subagent-mechanics.md');
  assert.equal(wrapperRuleContinuation(text), undefined);
  const line = text.split('\n').find((candidate) => WRAPPER_RULE.test(candidate)) ?? '';
  for (const sentence of line.replace(/^- /, '').split(/(?<=\.)\s+/)) {
    assert.ok(sentence.split(/\s+/).length < 20, `sentence of 20 words or more: ${sentence}`);
  }
});

test('docs/fleet.md links to rules 10 and 40 instead of copying the agent table', () => {
  const fleet = readFileSync(path.join(REPO, 'docs/fleet.md'), 'utf8');
  assert.match(fleet, /\]\(\.\.\/rules\/40-model-routing\.md\)/);
  assert.match(fleet, /\]\(\.\.\/rules\/10-operating-model\.md\)/);
  assert.doesNotMatch(fleet, /every task passes/i);
  const agentHeader = noteSource('model-routing.md').split('\n').find((line) => /^\|\s*agent\s*\|/i.test(line));
  assert.ok(agentHeader, 'notes/model-routing.md has no agent table');
  const fleetLines = fleet.split('\n');
  assert.ok(!fleetLines.includes(agentHeader), 'docs/fleet.md holds the agent-table header of rule 40');
  assert.ok(!fleetLines.filter((line) => line.startsWith('|')).map(tableHeaderCells).includes(tableHeaderCells(agentHeader)), 'docs/fleet.md copies the agent table of rule 40');
});

test('the end-of-task note ends a task with the questions ledger task gate finalize prints, and a child never finalizes its parent', () => {
  const endOfTask = flatNote('end-of-task.md');
  assert.match(endOfTask, /End of task\.[^]*ask the questions `ledger task gate finalize` prints/);
  assert.match(endOfTask, /`\/ledger:retire <slug> --dry-run` for each ticked retire/);
  assert.match(endOfTask, /A child retires, sends any printed wake line and stops; it starts no sibling and finalizes no parent\./);
  assert.match(endOfTask, /No parent and no child left: say the tree is done\./);
  for (const text of [flatRule10(), endOfTask]) {
    assert.doesNotMatch(text, /Finalize <parent>/);
    assert.doesNotMatch(text, /Without a parent, say the tree is done/);
    assert.doesNotMatch(text, /one option per other finished task/);
  }
});

test('the asking-the-operator note names every gate ledger task gate knows', () => {
  assert.match(flatNote('asking-the-operator.md'), /\(`plan`, `pr`, `merge`, `goal`, `abandon`, `retro` and `finalize` today\)/);
});

test('the resume and end-of-task notes merge a PR only on "Merge now", and end a task with no PR only on "Goal met" (D4, D15)', () => {
  const resume = flatNote('resume.md');
  assert.ok(resume.includes('When every plan step is done, run `ledger task gate pr` and its `autonomy.run`, before any question. A task with no PR asks `ledger task gate goal` instead.'), resume);
  const endOfTask = flatNote('end-of-task.md');
  assert.match(endOfTask, /- \*\*Merge\.\*\* When the PR check says a task's checks and review passed, ask the question `ledger task gate merge` prints\. Merge only on "Merge now": merge the PR, run `ledger task done <slug>`, then follow End of task\./);
  assert.ok(
    endOfTask.includes(
      '- **Goal met.** A task with no PR is done only when the operator answers "Goal met". When its last stage passes, or the operator calls it finished, ask the question `ledger task gate goal` prints. On "Goal met", run `ledger task done`, then follow End of task.',
    ),
  );
  const [merge, goal, end] = ['- **Merge.**', '- **Goal met.**', '- **End of task.**'].map((bullet) => endOfTask.indexOf(bullet));
  assert.ok(merge < goal && goal < end, 'the Merge and Goal met bullets come right before End of task');
  assert.match(endOfTask, /- \*\*End of task\.\*\* When a task becomes done, [^*]*ask the questions `ledger task gate finalize` prints, in one widget\. Each chosen option is the operator's approval to run it; Keep retires nothing\./);
});

test('the resume note runs the autonomy actions of the pr gate before any question, as a full grant prints none (D59)', () => {
  const resume = from(flatNote('resume.md'), '- **Resume.**');
  assert.ok(resume.includes('run `ledger task gate pr` and its `autonomy.run`, before any question. A task with no PR asks'), resume);
  assert.doesNotMatch(resume, /ask with `ledger task gate pr`/);
});

test('the asking-the-operator note says the autonomy setting can replace the approval question, runs autonomy.run first, records the PR it opens, and changes only when the operator asks (D59)', () => {
  const asking = flatNote('asking-the-operator.md');
  for (const sentence of [
    "A task's autonomy setting can replace this question for the commit, push and PR.",
    '`ledger task gate pr` says which of them run without asking.',
    "A task's autonomy setting applies only once verify and review have passed.",
    'A task of kind `docs` needs only a passed review.',
    'When the JSON of `ledger task gate pr` has `autonomy.run`, run those actions first, in order.',
    'Then, whenever the JSON has a question, ask it.',
    'Action `pr` means: open the pull request, then record it with `ledger task pr <url>`.',
    'The operator picks the level at plan approval.',
    'Run `ledger notes autonomy <level>` for the picked option.',
    'Otherwise, set the autonomy only when the operator asks.',
  ]) {
    assert.ok(asking.includes(sentence), sentence);
  }
  for (const text of [asking, section(ruleSource('20-writing.md'), '### Asking the operator')]) {
    assert.doesNotMatch(text, /prints no question/, 'a task the autonomy does not apply to still gets a question at level pr');
  }
});

test('the README and the usage guide say that autonomy pr opens the PR and records it with ledger task pr (D59)', () => {
  for (const file of ['README-v1.md', 'docs/usage.md']) {
    const text = readFileSync(path.join(REPO, file), 'utf8').replace(/\s+/g, ' ');
    assert.match(text, /`pr`[^.|]* opens the PR[^.|]* records it with `ledger task pr <url>`/, file);
  }
});

test('the README and the usage guide say a task of kind docs needs only a passed review, and the README says pr may print no question (D59)', () => {
  for (const file of ['README-v1.md', 'docs/usage.md']) {
    const text = readFileSync(path.join(REPO, file), 'utf8').replace(/\s+/g, ' ');
    assert.ok(text.includes('A task of kind `docs` needs only a passed review.'), file);
  }
  const gateRow = readFileSync(path.join(REPO, 'README-v1.md'), 'utf8').split('\n').find((line) => line.startsWith('| `ledger task gate <'));
  assert.match(gateRow ?? '', /When it runs all three, `pr` prints no question\./);
});

test('the end-of-task note asks the retro question before the finalize question, and saves lessons outside the ledger (D56)', () => {
  const end = from(flatNote('end-of-task.md'), '- **End of task.**');
  const [retro, finalize] = ['`ledger task gate retro', '`ledger task gate finalize`'].map((command) => end.indexOf(command));
  assert.ok(retro >= 0 && retro < finalize, 'the retro question comes before the finalize question');
  const step = end.slice(0, finalize);
  assert.match(step, /--lesson "<label> — <description>"/);
  assert.match(step, /at most three/);
  assert.match(step, /Saving nothing is a normal result/);
  assert.match(step, /auto memory, or to a rule file/);
  assert.match(step, /never [^.]*ledger/i);
  assert.match(end, /Then always ask the questions `ledger task gate finalize` prints, in one widget\./);
});

/** The Failure gate in full, from the note rule 10 points to, with each run of whitespace collapsed to one space. */
const failureGate = (): string => section(noteSource('review-verdicts.md'), '### Failure gate').replace(/\s+/g, ' ');
const failureGateSentence = (pattern: RegExp): string | undefined => failureGate().split(/(?<=\.)\s+/).find((sentence) => pattern.test(sentence));

test('the Failure gate of the review-verdicts note sends a rejected review back with ledger notes stage, which counts the rounds (D22)', () => {
  const sentence = failureGateSentence(/`ledger notes stage review fail --back build`/);
  assert.ok(sentence, 'no sentence names `ledger notes stage review fail --back build`');
  assert.match(sentence, /counts?\b[^]*\brounds?\b/i);
  assert.ok(sentence.includes('`--back investigate`'), sentence);
  assert.match(sentence, /investigation task/, sentence);
});

test('the Failure gate of the review-verdicts note tells the operator what failed in a subagent and asks what to do in the widget, with no retry (D23)', () => {
  const sentence = failureGateSentence(/empty report/);
  assert.ok(sentence, 'no sentence names an empty report');
  for (const words of ['tell the operator what failed', 'ask what to do', 'question widget', 'do not retry']) assert.ok(sentence.includes(words), `"${sentence}" lacks "${words}"`);
});

test('the Failure gate of the review-verdicts note sends a merge conflict back to build, then runs verify and review again (D24)', () => {
  const sentence = failureGateSentence(/merge conflict/i);
  assert.ok(sentence, 'no sentence names a merge conflict');
  assert.ok(sentence.includes('--back build'), sentence);
  assert.match(failureGate(), /merge conflict[^]*\bverify\b[^]*\breview\b/i);
});

test('the Failure gate of the review-verdicts note names ledger task gate abandon, then ledger task abandon (D25)', () => {
  const gate = failureGate();
  const [question, abandon] = [gate.indexOf('`ledger task gate abandon'), gate.indexOf('`ledger task abandon')];
  assert.ok(question !== -1, gate);
  assert.ok(abandon !== -1, gate);
  assert.ok(question < abandon, `the gate's question must come before the abandon: ${gate}`);
});

test('rule 80 sends argent work to ui-runner and has it briefed as steps with expected results', () => {
  const rule = ruleSource('80-ui-automation.md');
  assert.match(rule, /All `mcp__argent__\*` work goes to `ui-runner`, never in-thread/);
  assert.match(rule, /30–55k tokens/);
  assert.match(rule, /steps\s+with\s+expected\s+results/i);
});

const PLANNING_POINTER = /planning question[^\n]*`~\/\.claude\/notes\/gemini\.md`/;

test('rule 40 sends low-level planning questions to the gemini note, whose Planning analyst runs blind beside researcher and never on untrusted input', (t) => {
  assert.match(render(t, deployFeatures({})).get('40-model-routing.md') ?? '', PLANNING_POINTER);
  const analyst = section(noteSource('gemini.md'), '### Planning analyst').replace(/\s+/g, ' ');
  for (const phrase of ['`researcher`', 'blind', 'untrusted input']) {
    assert.ok(analyst.includes(phrase), `the Planning analyst lacks: ${phrase}\n${analyst}`);
  }
});

test('the low-level planning pointer and Planning analyst need researcher, not opus-implementer', (t) => {
  const withoutResearcher = deployFeatures({}).filter((feature) => feature !== 'researcher');
  assert.doesNotMatch(render(t, withoutResearcher).get('40-model-routing.md') ?? '', /planning question/i);
  assert.doesNotMatch(noteSource('gemini.md', withoutResearcher), /Planning analyst|low-level|planning question/i);
  const withoutOpus = deployFeatures({}).filter((feature) => feature !== 'opus-implementer');
  assert.match(render(t, withoutOpus).get('40-model-routing.md') ?? '', PLANNING_POINTER);
});

test('the gemini note lets the orchestrator only propose the switch, never for risky code, and logs every Neon run', () => {
  const gemini = noteSource('gemini.md').replace(/\s+/g, ' ');
  for (const phrase of [
    'Propose only; the operator switches.',
    'deletes files, builds sandboxes, handles auth or parses untrusted input',
    '`ledger notes note "neon: <role> <outcome>"`',
  ]) assert.ok(gemini.includes(phrase), `notes/gemini.md lacks: ${phrase}`);
});

const RULES_WORD_BUDGET = 1500;

test(`the rules rendered with every feature hold at most ${RULES_WORD_BUDGET} words, counted as wc -w counts`, (t) => {
  const counts = [...renderAll(t, deployFeatures({}))].map(([name, text]) => [name, text.split(/\s+/).filter(Boolean).length] as const);
  const total = counts.reduce((sum, [, words]) => sum + words, 0);
  assert.ok(total <= RULES_WORD_BUDGET, `${total} words: ${counts.map(([name, words]) => `${name} ${words}`).join(', ')}`);
});

test('every ~/.claude/notes/ path a rule names is a note in notes/', () => {
  const pointers = [...ruleSources()].flatMap(([name, text]) => [...text.matchAll(/~\/\.claude\/notes\/([\w.-]+\.md)/g)].map((match) => [name, match[1]] as const));
  assert.ok(pointers.length > 0, 'no rule points to a note');
  const missing = pointers.filter(([, note]) => !existsSync(path.join(NOTES, note))).map(([name, note]) => `rules/${name} → notes/${note}`);
  assert.deepEqual(missing, []);
});
