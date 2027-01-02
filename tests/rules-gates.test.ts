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
 * How work is saved, split, resumed and ended, in full: the notes behind the Checkpoint gate of rule 10, and its
 * Compact Instructions. The short Checkpoint gate rule 10 keeps points to these notes, so it is not counted twice.
 */
function ledgerPolicy(): string {
  return [
    section(noteSource('ledger-checkpoint.md'), '### Checkpoint gate'),
    from(noteSource('parent-tasks.md'), '**Split work'),
    from(noteSource('resume.md'), '- Continue'),
    from(noteSource('end-of-task.md'), '- **Merge.**'),
    section(ruleSource('10-operating-model.md'), '## Compact Instructions'),
  ].join('\n');
}

test('the checkpoint, parent, resume and end-of-task notes and the Compact Instructions of rule 10 hold at most 750 words', () => {
  const words = ledgerPolicy().replace(/^<!--.*-->$/gm, '').split(/\s+/).filter(Boolean).length;
  assert.ok(words >= 300 && words <= 750, `they hold ${words} words`);
});

test('neither the ledger-checkpoint note nor rule 10 types the clear point as a sentence or requires the clear-point question', () => {
  for (const text of [flatNote('ledger-checkpoint.md'), flatRule10()]) {
    assert.ok(!text.includes(OLD_CLEAR_POINT));
    assert.doesNotMatch(text, /Ask it after each review verdict|Then ask:/);
  }
});

test('the ledger-checkpoint note says what a pipeline boundary is where it asks to save', () => {
  assert.match(flatNote('ledger-checkpoint.md'), /Save at every pipeline boundary\. The boundaries are after plan approval, after red tests, after each implementer report and after each review verdict\./);
});

test('the ledger-checkpoint note saves and continues after each review verdict with work left, rejected ones included', () => {
  assert.match(flatNote('ledger-checkpoint.md'), /After each review verdict with work left, a rejected verdict too, save and continue\./);
});

test('rule 10 saves the state of the work at each boundary and before the context clears, and its note says what and where', () => {
  const rule = flatRule10();
  assert.match(rule, /Save after plan approval, failing tests, each implementer report and each review verdict, and before the context clears\. Nothing warns you before compaction\./);
  assert.match(rule, /Save decisions, reports, worktree, branch and next step\./);
  assert.match(rule, /After a compaction, or in a very large session, save and end with one line that suggests a clear\./);
  const note = flatNote('ledger-checkpoint.md');
  for (const sentence of [
    'Save the goal, the status of each plan step, reports, open questions, worktree, branch and next step. Save each decision with its reason as you make it.',
    'Work with a Ledger task: report the progress on the task, and keep decisions and context in its description.',
    "Work without one: write it to one file in the worktree's `.claude/evidence/` and name that file in your reply. Never commit it.",
    'When the operator asks to stop or clear, save first. Then tell them to type `/clear`, and after it `go` with the task link or the file.',
  ]) assert.ok(note.includes(sentence), `notes/ledger-checkpoint.md lacks: ${sentence}`);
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

test('/ledger:update asks no clear-point question, writes one line saying the ledger is updated, and leaves the last line for the size advice', () => {
  const update = readFileSync(path.join(REPO, 'mods/ledger/commands/update.md'), 'utf8').replace(/\s+/g, ' ');
  assert.ok(!update.includes(OLD_CLEAR_POINT));
  assert.doesNotMatch(update, /AskUserQuestion|clear-point question/);
  assert.match(update, /Write one line saying the ledger is updated\. Then, .* continue with the next step\./);
  assert.match(update, /Leave the last line of your reply for the size advice, if any\./);
  assert.doesNotMatch(update, /end your reply with one line saying the ledger is updated/i);
});

test('rule 70 leaves whole-file reads and editing scripts to judgment', () => {
  const rule = ruleSource('70-context.md').replace(/\s+/g, ' ');
  for (const sentence of [
    'Read the whole file when you need most of it, else a range.',
    'Default to `Edit`; a short script fits where it replaces many edits.',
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

test('the Plan gate of rule 10 asks for approval with the widget, and the operating-model note lets the answer say how far to go', () => {
  const plan = section(ruleSource('10-operating-model.md'), '### Plan gate').replace(/\s+/g, ' ');
  assert.ok(plan.includes('needs approval: show it in full, then ask with the question widget: "Approve", or "Approve, and open the PR".'), plan);
  assert.ok(flatNote('operating-model.md').includes(
    'Its options are "Approve", "Approve, and open the PR", "Not yet" and "Close". The second lets you commit, push and open the PR without asking again, once review has passed.',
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
    'Before you write the plan, read the LLPs the Ledger task links.',
    'With `llp/` in the repo, a lasting design decision goes in an LLP document in the same PR.',
    'Review checks that the LLP records it.',
  ]) {
    assert.ok(llp.includes(sentence), `notes/llp.md lacks: ${sentence}`);
  }
  assert.doesNotMatch(section(rule, '### Checkpoint gate'), /LLP/);
  assert.doesNotMatch(section(noteSource('ledger-checkpoint.md'), '### Checkpoint gate'), /LLP/);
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

test('the stacked-prs note makes one parent task per stack, with one worktree per PR', () => {
  const stacks = flatNote('stacked-prs.md');
  assert.match(stacks, /One worktree per stack entry\./);
  assert.match(stacks, /One parent Ledger task per stack\. Each stacked PR is a child task of it/);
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

test('the ledger-checkpoint note puts durable facts in a rule file or auto memory', () => {
  assert.match(flatNote('ledger-checkpoint.md'), /A fact still true next week goes in a rule file or auto memory\./);
});

test('the parent-tasks note sends one subagent per child task in another repo', () => {
  const parents = flatNote('parent-tasks.md');
  assert.match(parents, /Send a child task in another repo to its own subagent, with that worktree's absolute path\./);
  assert.match(parents, /`EnterWorktree` cannot enter another repo\./);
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
    '"Route opus-implementer work to gemini-4-neon (operator asked)"',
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
    'Then ask with the question widget;',
  ].join('\n')));
  const steps = endOfTask.match(/^ {2}\d+\. /gm)?.map((step) => step.trim());
  assert.deepEqual(steps, ['1.', '2.', '3.']);
});

test('rule 60 says which T3 child work reports back by itself, and how a launched thread is made to', (t) => {
  const rule = (render(t, deployFeatures({})).get('60-subagent-mechanics.md') ?? '').replace(/\s+/g, ' ');
  assert.match(rule, /A delegated T3 task wakes you with its report\. A thread you launch does not, so launch it with `notifyOnCompletion`, and put your thread ID in its brief for reports and questions\./);
  assert.doesNotMatch(rule, /their reports wake you/);
  assert.match(flatNote('end-of-task.md'), /A child sends its report to the thread ID in its brief\./);
});

test('the parent-task and stacked-PR notes ask once whether untracked work goes on the board', () => {
  for (const note of ['parent-tasks.md', 'stacked-prs.md']) assert.match(flatNote(note), /Work not on the board: ask once whether it should be\. On no, the plan holds the split\./, note);
});

test('the notes name what frees build folders, for a removed worktree and for low disk', () => {
  assert.match(flatNote('end-of-task.md'), /Last, run `ledger worktrees prune-orphans` in the repo, for the build folder\./);
  const builds = flatNote('ios-builds.md');
  for (const command of ['ledger worktrees prune-orphans', 'ledger worktrees prune <name>', 'ledger worktrees shed <name>', 'ledger worktrees prune --all']) assert.ok(builds.includes(`\`${command}\``), command);
});

const PIPELINE = 'Pipeline: investigate → resolve ambiguity → plan → red tests → implement (effort stated) → verify (runner) → review (reviewer) → next step if more remains → you accept.';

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

test('a PR opens only with permission, merges only on "Merge now", and work with no PR ends only on "Goal met" (D4, D15)', () => {
  assert.match(flatRule10(), /Every plan step done and review passed: ask before you commit, push and open the PR\. Skip only the question, when the operator already allowed it\./);
  const endOfTask = flatNote('end-of-task.md');
  assert.ok(endOfTask.includes('- **Merge.** When a PR\'s checks and review passed, ask whether to merge it. Merge only on "Merge now", and only where you may merge.'), endOfTask);
  assert.ok(endOfTask.includes('- **Goal met.** Work with no PR is done only when the operator answers "Goal met". When its last step passes, or the operator calls it finished, ask.'), endOfTask);
  const [merge, goal, end] = ['- **Merge.**', '- **Goal met.**', '- **End of task.**'].map((bullet) => endOfTask.indexOf(bullet));
  assert.ok(merge < goal && goal < end, 'the Merge and Goal met bullets come right before End of task');
});

test('the asking-the-operator note lets an earlier permission replace the approval question, once verify and review have passed (D59)', () => {
  const asking = flatNote('asking-the-operator.md');
  for (const sentence of [
    'Do not ask for what the operator already allowed, such as in the plan approval or a rule.',
    'That permission counts only once verify and review have passed; work that changes only docs needs only a passed review.',
  ]) assert.ok(asking.includes(sentence), sentence);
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

test('the end-of-task note asks which lessons to save before the question on the worktree, and saves them outside the task (D56)', () => {
  const end = from(flatNote('end-of-task.md'), '- **End of task.**');
  const [lessons, worktree] = ['ask which lessons to save, at most three', 'ask whether to remove the worktree'].map((question) => end.indexOf(question));
  assert.ok(lessons >= 0 && lessons < worktree, end);
  assert.match(end, /Saving nothing is a normal result\. Save each ticked lesson to auto memory, or to a rule file; never to the Ledger task\./);
});

/** The Failure gate in full, from the note rule 10 points to, with each run of whitespace collapsed to one space. */
const failureGate = (): string => section(noteSource('review-verdicts.md'), '### Failure gate').replace(/\s+/g, ' ');
const failureGateSentence = (pattern: RegExp): string | undefined => failureGate().split(/(?<=\.)\s+/).find((sentence) => pattern.test(sentence));

test('the Failure gate of the review-verdicts note sends a rejected review back, counts the rounds, and stops after the third (D22)', () => {
  const gate = failureGate();
  assert.match(gate, /A rejected review sends the work back to build, or back to the investigation when there is nothing to build\. Count the rounds\./);
  assert.match(gate, /After the second, run the next round at higher effort and tell the operator\. After the third, stop and ask the operator\./);
});

test('the Failure gate of the review-verdicts note tells the operator what failed in a subagent and asks what to do in the widget, with no retry (D23)', () => {
  const sentence = failureGateSentence(/empty report/);
  assert.ok(sentence, 'no sentence names an empty report');
  for (const words of ['tell the operator what failed', 'ask what to do', 'question widget', 'do not retry']) assert.ok(sentence.includes(words), `"${sentence}" lacks "${words}"`);
});

test('the Failure gate of the review-verdicts note sends a merge conflict back to build, then runs verify and review again (D24)', () => {
  const sentence = failureGateSentence(/merge conflict/i);
  assert.ok(sentence, 'no sentence names a merge conflict');
  assert.ok(sentence.includes('back to build'), sentence);
  assert.match(failureGate(), /merge conflict[^]*\bverify\b[^]*\breview\b/i);
});

test('the Failure gate of the review-verdicts note asks the operator before work is dropped (D25)', () => {
  assert.match(failureGate(), /To drop work, ask the operator first\. Then mark its Ledger task, if it has one, as Abandoned and say why\./);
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
    'Name every Neon run in your report to the operator: `neon: <role> <outcome>`.',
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
