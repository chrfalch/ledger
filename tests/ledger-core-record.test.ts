import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { addChild, addDecision, markRetired, putChildReport, setStatus, unpark } from '../tools/ledger/edit.js';
import { parseLedger, planProgress, plainLine, type Ledger } from '../tools/ledger/format.js';
import { parseRecord, readRecordJson, renderRecord, validateRecord, type TaskRecord } from '../tools/ledger/record.js';
import { REPO } from './helpers.js';
import { ledgerText } from './ledger-core-fixtures.js';

const FIXTURES = path.join(REPO, 'tests/fixtures');
const TEMPLATE = readFileSync(path.join(REPO, 'ledger.template.md'), 'utf8');
const fixture = (name: string): string => readFileSync(path.join(FIXTURES, 'ledgers', name), 'utf8');

/** Every .md under tests/fixtures that is a ledger, by its path relative to tests/fixtures. */
const ledgerFixtures = (): [string, string][] =>
  readdirSync(FIXTURES, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.md'))
    .map((file): [string, string] => [file, readFileSync(path.join(FIXTURES, file), 'utf8')])
    .filter(([, text]) => /^# Task ledger/m.test(text));

const inputs = (): [string, string][] => [['ledger.template.md', TEMPLATE], ...ledgerFixtures()];

/** The lines of ledger.template.md that hold a placeholder, and its preamble: the only text the converter may drop. */
const TEMPLATE_ONLY = new Set(
  TEMPLATE.split('\n')
    .filter((line) => line.includes('<') || line.startsWith('Read this first') || line.startsWith('Facts, not narrative'))
    .map((line) => line.trim()),
);

/** A line as the no-text-loss check compares it: runs of whitespace as one space, none next to a table bar or a comma. */
const normalised = (line: string): string => line.replace(/\s+/g, ' ').replace(/ ?([|,]) ?/g, '$1').trim();

const droppable = (line: string): boolean => line.trim() === '' || TEMPLATE_ONLY.has(line.trim());

/** `## Plan (approved …)` is the section Plan. */
const sectionName = (heading: string): string => heading.replace(/ \(.*\)$/, '');

/** The lines of `text`, heading included, by the name of the section they are under; '' for the lines above the first heading. */
function sectionsOf(text: string): { name: string; lines: string[] }[] {
  const ledger = parseLedger(text);
  const plain = ledger.lines.map(plainLine);
  const top = { name: '', lines: plain.slice(0, ledger.sections[0]?.start ?? plain.length) };
  return [top, ...ledger.sections.map(({ heading, start, end }) => ({ name: sectionName(heading), lines: plain.slice(start, end) }))];
}

/**
 * The lines of `markdown` that the rendered record does not hold in their section, or holds out of their order there.
 * The rendered section and its copies among the notes count as one run of lines, in document order; lines above the
 * first heading may land in ## Notes. The title, headings, and Location bullets, which render in a fixed order, only need
 * to be there.
 */
function lostOrMoved(markdown: string): string[] {
  const rendered = sectionsOf(renderRecord(parseRecord(markdown)));
  const runs = new Map<string, string[]>();
  const runOf = (name: string): string[] => {
    const targets = name === '' ? ['', 'Notes'] : [name];
    if (!runs.has(name)) runs.set(name, rendered.filter((section) => targets.includes(section.name)).flatMap(({ lines }) => lines.map(normalised)));
    return runs.get(name) ?? [];
  };
  const next = new Map<string, number>();
  const problems: string[] = [];
  for (const { name, lines } of sectionsOf(markdown)) {
    const run = runOf(name);
    for (const line of lines.filter((each) => !droppable(each))) {
      const wanted = normalised(line);
      const ordered = name !== 'Location' && !/^#{1,2} /.test(line);
      const at = run.indexOf(wanted, ordered ? (next.get(name) ?? 0) : 0);
      if (at === -1) problems.push(`${name || 'top'}: ${line}`);
      else if (ordered) next.set(name, at + 1);
    }
  }
  return problems;
}

/** What the plugin reads from a ledger, without line numbers, which a rendering moves. */
function readByPlugin(text: string) {
  const ledger: Ledger = parseLedger(text);
  const { parent, ...location } = ledger.location;
  const withoutLine = <T extends { line: number }>({ line: _line, ...rest }: T) => rest;
  return {
    slug: ledger.slug,
    location: { ...location, ...(parent === undefined ? {} : { parent: withoutLine(parent) }) },
    children: ledger.children.map(withoutLine),
    goal: ledger.goal,
    next: ledger.next,
    report: ledger.report,
    plan: planProgress(ledger),
  };
}

for (const [name, markdown] of inputs()) {
  test(`record of ${name}: it is valid, and rendering then parsing gives the same record`, () => {
    const record = parseRecord(markdown);
    assert.deepEqual(validateRecord(JSON.parse(JSON.stringify(record))), record);
    assert.deepEqual(parseRecord(renderRecord(record)), record);
  });

  test(`record of ${name}: every line but the template's placeholders is in the rendered Markdown, in its section and in order`, () => {
    assert.deepEqual(lostOrMoved(markdown), []);
  });

  test(`record of ${name}: the plugin reads the rendered Markdown as it reads the original`, () => {
    assert.deepEqual(readByPlugin(renderRecord(parseRecord(markdown))), readByPlugin(markdown));
  });
}

test('the fixtures hold the fully filled ledger, the one with literal lines and the one with stray lines', () => {
  assert.deepEqual(
    ledgerFixtures()
      .map(([name]) => name)
      .sort(),
    ['ledgers/full.md', 'ledgers/literal.md', 'ledgers/stray.md'],
  );
});

test('a line that only looks like a placeholder is kept: an HTML comment, an autolink, a <draft> decision', () => {
  const record = parseRecord(fixture('literal.md'));
  assert.equal(record.goal, '<!-- keep this note -->\nKeep every line that only looks like a placeholder.');
  assert.equal(record.pr, '<https://github.com/org/repo/pull/12>');
  assert.deepEqual(record.report, ['<https://github.com/org/repo/pull/12>', 'Merged.']);
  assert.deepEqual(record.decisions[1], { text: '<draft> stays as written', reason: 'only template strings are placeholders' });
  assert.equal(record.worktree, undefined);
  assert.equal(record.designRefs, undefined);
  assert.equal(record.plan.approved, undefined);
});

test('a wrapped line and a nested bullet stay with the item above them, and render back in place', () => {
  const markdown = fixture('literal.md');
  const record = parseRecord(markdown);
  assert.equal(record.plan.steps[0].note, 'first line of the note\n  a wrapped second line of the note');
  assert.deepEqual(record.decisions[0], { text: 'Keep literal lines', reason: 'they are content [observed]\n  wrapped onto a second line\n  - a sub point under it' });
  assert.deepEqual(record.constraints, [{ text: 'Autolinks look like placeholders', source: 'review\n  - and HTML comments do too' }]);
  assert.deepEqual(record.stepReports, [{ step: '1', text: 'parsed\n  details on a second line' }]);
  assert.deepEqual(record.questions, [{ id: 1, text: 'Is a wrapped question kept?\n  It is, as one question.', blocks: 2 }]);
  assert.deepEqual(record.notes, []);
  for (const block of ['| 1 | parse | done | opus-implementer | first line of the note |\n  a wrapped second line of the note\n| 2 |', '\n  wrapped onto a second line\n  - a sub point under it\n- <draft>']) {
    assert.ok(renderRecord(record).includes(block), block);
  }
});

const FULL: TaskRecord = {
  version: 1,
  slug: 'wf-task-records',
  title: 'Task records',
  kind: 'feature',
  state: 'active',
  stage: 'implement',
  parent: { slug: 'wf-records', main: '/repos/ledger' },
  order: 2,
  dependencies: [{ slug: 'wf-command-groups' }, { slug: 'wf-repo-identity', repo: '/repos/ledger' }],
  claim: { session: '42', since: '2026-11-20T10:00:00Z', active: '2026-11-20T11:30:00Z' },
  pr: 'https://github.com/chrfalch/ledger/pull/109',
  repo: 'github.com/chrfalch/ledger',
  worktree: '/repos/ledger/.claude/worktrees/wf-task-records',
  branch: 'wf-task-records',
  base: { ref: 'origin/main', commit: '5c5a860' },
  main: '/repos/ledger',
  designRefs: ['0', '1'],
  status: { value: 'parked', date: '2026-11-21', detail: 'waiting for review' },
  goal: 'Backlog and archived ledgers become structured task records in every store.\n\nThe store keeps its string API as an adapter.',
  plan: {
    approved: '2026-11-20',
    steps: [
      { n: '1', step: 'write the failing tests', status: 'done', owner: 'opus-implementer', note: 'red run saved' },
      { n: '2', step: 'implement the record type', status: 'green', owner: 'opus-implementer', note: '' },
      { n: '1-10', step: 'rounds of review', status: 'todo', owner: 'reviewer', note: 'ranges stay as written' },
    ],
  },
  decisions: [
    { text: 'Keep the string API', reason: 'callers stay unchanged', tag: 'inferred' },
    { date: '2026-11-20', text: 'Store one JSON file per task', reason: 'git diffs stay small', tag: 'observed' },
    { text: 'Render placeholders for empty sections' },
    { text: 'Tags stay apart', tag: 'confirmed' },
  ],
  constraints: [
    { text: 'node:sqlite cuts TEXT at a NUL byte', source: 'sqlite-store.ts:11', tag: 'observed' },
    { text: 'No any in TypeScript', tag: 'observed' },
  ],
  questions: [
    { id: 1, text: 'Should records keep the date?', blocks: 2 },
    { id: 2, text: 'Is SQLite JSON1 always there?' },
    { id: 3, text: 'Does the git store need a new allowlist?', blocks: 3, resolved: true },
  ],
  stepReports: [{ step: '1', text: 'red run saved to .claude/evidence/red-records.txt' }, { text: 'reviewer approved round 2 [confirmed]' }],
  report: ['Records land in all three stores.', '  PR https://github.com/chrfalch/ledger/pull/109'],
  children: [
    { slug: 'records-file', main: '/repos/ledger', suffix: '(retired 2026-11-20)', mark: { kind: 'retired', date: '2026-11-20' } },
    { slug: 'records-sqlite', suffix: '(started 2026-11-21; by hand)', mark: { kind: 'started', date: '2026-11-21' } },
    { slug: 'records-git', suffix: '' },
  ],
  notes: ['The operator prefers small PRs.'],
  next: 'Run the reviewer at medium effort.',
};

test('a fully filled ledger maps each section and Location bullet to its field', () => {
  assert.deepEqual(parseRecord(fixture('full.md')), FULL);
});

test('a ledger already in the template layout renders back byte for byte: a filled one and a task fixture', () => {
  for (const markdown of [fixture('full.md'), ledgerText({ slug: 'fix-login', main: '/repos/app' })]) {
    assert.equal(renderRecord(parseRecord(markdown)), markdown);
  }
});

test('the template renders back without its design refs placeholder: unset design refs is no line, as in a repo without llp/', () => {
  assert.equal(renderRecord(parseRecord(TEMPLATE)), TEMPLATE.replace(/^- design refs: .*\n/m, ''));
});

const withSummary = (markdown: string, line: string): string => markdown.replace(/^(## Plan \(approved .*\))\n/m, `$1\n${line}\n\n`);

test('a plan summary is the line under the plan heading, and renders back byte for byte', () => {
  const markdown = withSummary(ledgerText({ slug: 'fix-login', main: '/repos/app' }), 'Summary: Edit gates.ts and notes.ts. Then test.');
  const record = parseRecord(markdown);
  assert.equal(record.plan.summary, 'Edit gates.ts and notes.ts. Then test.');
  assert.equal(record.plan.steps.length, 2);
  assert.deepEqual(record.notes, []);
  assert.equal(renderRecord(record), markdown);
  assert.deepEqual(planProgress(parseLedger(markdown)), planProgress(parseLedger(ledgerText({ slug: 'fix-login', main: '/repos/app' }))));
});

test('a plan without a summary line reads back with no summary', () => {
  assert.equal(Object.hasOwn(parseRecord(ledgerText({ slug: 'fix-login', main: '/repos/app' })).plan, 'summary'), false);
});

test('the summary placeholder reads as no summary', () => {
  const record = parseRecord(withSummary(ledgerText({ slug: 'fix-login', main: '/repos/app' }), 'Summary: <at most two sentences>'));
  assert.equal(Object.hasOwn(record.plan, 'summary'), false);
  assert.deepEqual(record.notes, []);
});

test('a record with a plan summary passes the shape check, and one whose summary is no string fails it', () => {
  const record = parseRecord(withSummary(ledgerText({ slug: 'fix-login', main: '/repos/app' }), 'Summary: Ship it.'));
  validateRecord(record);
  assert.throws(() => validateRecord({ ...record, plan: { ...record.plan, summary: 3 } }), /plan\.summary/);
});

test('the template parses to an empty record: placeholders, example rows and the preamble are dropped', () => {
  assert.deepEqual(parseRecord(TEMPLATE), {
    version: 1,
    slug: '',
    goal: '',
    plan: { steps: [] },
    decisions: [],
    constraints: [],
    questions: [],
    stepReports: [],
    report: [],
    children: [],
    notes: [],
    next: '',
  });
});

test('lines that fit no item go to the notes, each group after its section heading, general notes first', () => {
  const record = parseRecord(fixture('stray.md'));
  assert.deepEqual(record.notes, [
    'Front matter that sits above the title.',
    'A general note.',
    '',
    'Another one, after a blank line.',
    '## Location',
    '- owner: someone',
    'just a sentence in Location',
    '## Plan (draft)',
    '## Subagent reports',
    '### Step 1',
    'Status: green',
    '',
    'Tests: 12 pass.',
    '## Child reports',
    '### part-one',
    'Part one is done.',
    '## Risks',
    '- The parser may drop a line.',
    '## Decisions',
    '- A second Decisions section is not the first.',
  ]);
  assert.equal(record.worktree, '/a/second/worktree');
  assert.deepEqual(record.plan.steps, [{ n: '1', step: 'only step', status: 'todo', owner: 'me', note: '\n| 2 | too | many | cells | here | extra |\nA line under the table.' }]);
  assert.deepEqual(record.decisions, [{ text: 'Use records', reason: 'they are typed [observed]\n  a continuation line of that decision' }]);
  assert.equal(record.status, undefined);
  assert.equal(record.next, 'Parked: 2026-11-21 — a later marker is a note');
});

test('general notes render under ## Notes, after ## Next step', () => {
  const rendered = renderRecord({ ...parseRecord(TEMPLATE), slug: 'x', notes: ['one', '## Risks', 'two'] });
  assert.match(rendered, /## Next step\n<exactly one action, with the agent and effort to use>\n\n## Notes\none\n\n## Risks\ntwo\n$/);
});

test('a record round-trips through Markdown: every field set, and a record with no optional field', () => {
  assert.deepEqual(parseRecord(renderRecord(FULL)), FULL);
  const bare = parseRecord(TEMPLATE);
  assert.deepEqual(parseRecord(renderRecord(bare)), bare);
  const none: TaskRecord = { ...bare, slug: 'no-llp', designRefs: 'none' };
  assert.deepEqual(parseRecord(renderRecord(none)), none);
});

test('an autonomy bullet reads as the autonomy field, renders after the labels, and round-trips; none is no line', () => {
  const markdown = ledgerText({ slug: 'fix-login', main: '/repos/app' }).replace('- design refs: none\n', '- design refs: none\n- labels: sdk-59\n- autonomy: push\n');
  const record = parseRecord(markdown);
  assert.equal(record.autonomy, 'push');
  assert.equal(renderRecord(record), markdown);
  assert.deepEqual(parseRecord(renderRecord(record)), record);
  assert.deepEqual(validateRecord(JSON.parse(JSON.stringify(record))), record);
  assert.equal(parseRecord(TEMPLATE).autonomy, undefined);
  assert.doesNotMatch(renderRecord({ ...record, autonomy: undefined }), /autonomy/);
  assert.equal(parseRecord(markdown.replace('- autonomy: push', '- autonomy: yolo')).autonomy, 'yolo');
  assert.throws(() => validateRecord({ ...JSON.parse(JSON.stringify(FULL)), autonomy: 3 }), /autonomy/);
});

test('a thread bullet reads as the thread field and round-trips; none is no line', () => {
  const markdown = ledgerText({ slug: 'fix-login', main: '/repos/app' }).replace('- design refs: none\n', '- design refs: none\n- thread: T-1\n');
  const record = parseRecord(markdown);
  assert.equal(record.thread, 'T-1');
  assert.equal(renderRecord(record), markdown);
  assert.deepEqual(validateRecord(JSON.parse(JSON.stringify(record))), record);
  assert.equal(parseRecord(TEMPLATE).thread, undefined);
  assert.doesNotMatch(renderRecord({ ...record, thread: undefined }), /thread/);
  assert.throws(() => validateRecord({ ...JSON.parse(JSON.stringify(FULL)), thread: 3 }), /thread/);
});

test('an environment bullet reads as the environment field and round-trips; none is no line', () => {
  const markdown = ledgerText({ slug: 'fix-login', main: '/repos/app' }).replace('- design refs: none\n', '- design refs: none\n- thread: T-1\n- environment: E-1\n');
  const record = parseRecord(markdown);
  assert.equal(record.environment, 'E-1');
  assert.equal(renderRecord(record), markdown);
  assert.deepEqual(validateRecord(JSON.parse(JSON.stringify(record))), record);
  assert.equal(parseRecord(TEMPLATE).environment, undefined);
  assert.doesNotMatch(renderRecord({ ...record, environment: undefined }), /environment/);
  assert.throws(() => validateRecord({ ...JSON.parse(JSON.stringify(FULL)), environment: 3 }), /environment/);
});

test('a question bullet reads as the questionOpen field and round-trips; none is no line, and one that is no open mark is a note', () => {
  const markdown = ledgerText({ slug: 'fix-login', main: '/repos/app' }).replace('- design refs: none\n', '- design refs: none\n- question: open since 2026-11-20T10:00:00.000Z\n');
  const record = parseRecord(markdown);
  assert.equal(record.questionOpen, '2026-11-20T10:00:00.000Z');
  assert.equal(renderRecord(record), markdown);
  assert.deepEqual(parseRecord(renderRecord(record)), record);
  assert.deepEqual(validateRecord(JSON.parse(JSON.stringify(record))), record);
  assert.equal(parseRecord(TEMPLATE).questionOpen, undefined);
  assert.doesNotMatch(renderRecord({ ...record, questionOpen: undefined }), /question:/);
  assert.equal(parseRecord(markdown.replace('open since 2026-11-20T10:00:00.000Z', 'open since 2026-11-20T10:00:00Z')).questionOpen, undefined);
  assert.throws(() => validateRecord({ ...JSON.parse(JSON.stringify(FULL)), questionOpen: 'yesterday' }), /questionOpen/);
});

const REVIEWS_LINE = '- reviews: 2026-12-01T09:00:00.000Z changes-required, 3 runs, split; 2026-12-02T09:30:00.250Z changes-required, 1 run; 2026-12-03T10:00:00.000Z approve, 1 run, split';
const withReviews = (value: string): string => ledgerText({ slug: 'fix-login', main: '/repos/app' }).replace('- design refs: none\n', `- design refs: none\n- reviews: ${value}\n`);

test('a reviews bullet reads as the review events and renders back byte for byte; none is no line', () => {
  const markdown = withReviews(REVIEWS_LINE.slice('- reviews: '.length));
  const record = parseRecord(markdown);
  assert.deepEqual(record.reviews, [
    { at: '2026-12-01T09:00:00.000Z', verdict: 'changes-required', runs: 3, split: true },
    { at: '2026-12-02T09:30:00.250Z', verdict: 'changes-required', runs: 1, split: false },
    { at: '2026-12-03T10:00:00.000Z', verdict: 'approve', runs: 1, split: true },
  ]);
  assert.equal(renderRecord(record), markdown);
  assert.deepEqual(validateRecord(JSON.parse(JSON.stringify(record))), record);
  assert.equal(parseRecord(TEMPLATE).reviews, undefined);
  assert.doesNotMatch(renderRecord({ ...record, reviews: undefined }), /reviews/);
});

test('validateRecord rejects a review event with a time without milliseconds, an unknown verdict, no runs or a split that is no boolean', () => {
  const valid = JSON.parse(JSON.stringify(FULL)) as Record<string, unknown>;
  const event = { at: '2026-12-01T09:00:00.000Z', verdict: 'approve', runs: 1, split: false };
  const rejects = (change: object, where: RegExp): void => assert.throws(() => validateRecord({ ...valid, reviews: [{ ...event, ...change }] }), where);
  rejects({ at: '2026-12-01T09:00:00Z' }, /reviews\[0\]\.at is not a time/);
  rejects({ verdict: 'reject' }, /reviews\[0\]\.verdict/);
  rejects({ runs: 0 }, /reviews\[0\]\.runs/);
  rejects({ split: 'yes' }, /reviews\[0\]\.split/);
});

test('a reviews bullet with any event that does not read stays unread, in the notes, under ## Location', () => {
  for (const value of [
    '2026-12-01T09:00:00Z approve, 1 run',
    'yesterday approve, 1 run',
    '2026-12-01T09:00:00.000Z maybe, 1 run',
    '2026-12-01T09:00:00.000Z approve, 0 runs',
    '2026-12-01T09:00:00.000Z approve',
    '2026-12-01T09:00:00.000Z approve, 1 run; later',
    '2026-12-01T09:00:00.000Z approve, 1 run, split, twice',
  ]) {
    const record = parseRecord(withReviews(value));
    assert.equal(record.reviews, undefined, value);
    assert.deepEqual(record.notes.slice(-2), ['## Location', `- reviews: ${value}`], value);
  }
});

test('a reviews bullet reads 1 run and n runs only, so an event renders back as it was written', () => {
  for (const value of ['2026-12-01T09:00:00.000Z approve, 1 runs', '2026-12-01T09:00:00.000Z approve, 3 run, split']) {
    const record = parseRecord(withReviews(value));
    assert.equal(record.reviews, undefined, value);
    assert.deepEqual(record.notes.slice(-2), ['## Location', `- reviews: ${value}`], value);
  }
});

test('validateRecord rejects a wrong shape and names where', () => {
  const valid = JSON.parse(JSON.stringify(FULL)) as Record<string, unknown>;
  const rejects = (value: unknown, where: RegExp): void => assert.throws(() => validateRecord(value), where);
  rejects('text', /not an object/);
  rejects({ ...valid, version: 2 }, /version/);
  rejects({ ...valid, goal: undefined }, /goal/);
  rejects({ ...valid, plan: { steps: [{ ...FULL.plan.steps[0], status: 3 }] } }, /plan\.steps\[0\]\.status/);
  rejects({ ...valid, decisions: [{ reason: 'no text' }] }, /decisions\[0\]\.text/);
  rejects({ ...valid, colour: 'red' }, /colour/);
  rejects({ ...valid, designRefs: 'all' }, /designRefs/);
  rejects({ ...valid, questions: [{ id: '1', text: 'q' }] }, /questions\[0\]\.id/);
  rejects({ ...valid, claim: 'session 42' }, /claim is not an object/);
  rejects({ ...valid, claim: { session: '42', since: '2026-11-20T10:00:00.000Z', active: '2026-11-20T11:30:00Z' } }, /claim\.since is not a time such as 2026-11-20T10:00:00Z/);
  rejects({ ...valid, claim: { session: '42', since: '2026-11-20T10:00:00Z', active: '2026-13-20T11:30:00Z' } }, /claim\.active/);
  rejects({ ...valid, claim: { session: '42', since: '2026-11-20T10:00:00Z' } }, /claim\.active is missing/);
  rejects({ ...valid, claim: { session: 'two words', since: '2026-11-20T10:00:00Z', active: '2026-11-20T11:30:00Z' } }, /claim/);
});

test('a claim bullet in any other form than session <id> since <time>, active <time> is no claim: it stays in the notes, under ## Location', () => {
  for (const value of ['session 42', 'session 42 since 2026-11-20T10:00:00Z', 'session 42 since 2026-11-20T10:00:00.000Z, active 2026-11-20T11:30:00Z', 'session 42 since yesterday, active today']) {
    const record = parseRecord(fixture('full.md').replace(/^- claim: .*$/m, `- claim: ${value}`));
    assert.equal(record.claim, undefined, value);
    assert.deepEqual(record.notes.slice(1), ['## Location', `- claim: ${value}`], value);
  }
});

test('validateRecord rejects a record its Markdown cannot carry, so every valid record round-trips', () => {
  const valid = JSON.parse(JSON.stringify(FULL)) as TaskRecord;
  assert.throws(() => validateRecord({ ...valid, decisions: [{ text: 'a — because b' }] }), /decisions/);
  assert.throws(() => validateRecord({ ...valid, goal: 'one\n## Heading' }), /goal/);
  assert.throws(() => validateRecord({ ...valid, questions: [{ id: 7, text: 'q' }] }), /questions/);
  assert.throws(() => validateRecord({ ...valid, children: [{ slug: 'a', suffix: '', mark: { kind: 'retired', date: '2026-01-01' } }] }), /children/);
});

test('ledger editors applied to rendered Markdown change only their field of the record', () => {
  const record = parseRecord(fixture('full.md'));
  const markdown = renderRecord(record);
  const after = (edited: string): TaskRecord => parseRecord(edited);

  const onHold = { value: 'parked', date: '2026-11-22', detail: 'on hold' } as const;
  assert.deepEqual(after(setStatus(markdown, onHold) ?? assert.fail('no ## Location')), { ...record, status: onHold });
  assert.deepEqual(after(unpark(markdown)), (({ status: _status, ...rest }) => rest)(record));
  assert.deepEqual(after(addChild(markdown, '- records-docs')), { ...record, children: [...record.children, { slug: 'records-docs', suffix: '' }] });
  const sqliteChild = parseLedger(markdown).children[1];
  assert.deepEqual(after(markRetired(markdown, sqliteChild, '2026-11-22')).children[1], {
    slug: 'records-sqlite',
    suffix: '(retired 2026-11-22; by hand)',
    mark: { kind: 'retired', date: '2026-11-22' },
  });
  assert.deepEqual(after(putChildReport(markdown, 'records-file', ['Done.'])), { ...record, notes: [...record.notes, '## Child reports', '### records-file', 'Done.'] });
  assert.deepEqual(after(addDecision(markdown, '- Ship it — because it is green [confirmed]')), {
    ...record,
    decisions: [...record.decisions, { text: 'Ship it', reason: 'it is green', tag: 'confirmed' }],
  });
});

test('a second child report replaces the first in the notes, as it replaces it in Markdown', () => {
  const once = putChildReport(renderRecord(parseRecord(fixture('full.md'))), 'records-file', ['First.']);
  const twice = putChildReport(renderRecord(parseRecord(once)), 'records-file', ['Second.']);
  assert.deepEqual(parseRecord(twice).notes.slice(-3), ['## Child reports', '### records-file', 'Second.']);
});

test('a report keeps one blank line between its paragraphs, as the goal and the next step do', () => {
  const markdown = TEMPLATE.replace(/^## Report\n.*$/m, '## Report\n\nMerged in #109.\n\n\nThe parent must know:\nthe store API is unchanged.\n');
  const record = parseRecord(markdown);
  assert.deepEqual(record.report, ['Merged in #109.', '', 'The parent must know:', 'the store API is unchanged.']);
  assert.match(renderRecord(record), /\n## Report\nMerged in #109\.\n\nThe parent must know:\nthe store API is unchanged\.\n\n## Next step\n/);
  assert.deepEqual(validateRecord(JSON.parse(JSON.stringify(record))), record);
});

test('a next step that reads like a parked marker stays the next step, and is not read as parked', () => {
  const record: TaskRecord = { ...parseRecord(TEMPLATE), slug: 'x', next: 'Parked: 2026-01-01 — in the text' };
  const rendered = renderRecord(record);
  assert.equal(parseLedger(rendered).location.status, undefined);
  assert.deepEqual(parseRecord(rendered), record);
});

const STATUSES: [TaskRecord['status'] & object, string][] = [
  [{ value: 'parked', date: '2026-11-23', detail: 'waiting on design' }, '- status: parked 2026-11-23 — waiting on design'],
  [{ value: 'blocked', detail: 'the API team owes an answer' }, '- status: blocked — the API team owes an answer'],
  [{ value: 'waiting', date: '2026-11-20' }, '- status: waiting 2026-11-20'],
  [{ value: 'done' }, '- status: done'],
];

for (const [status, line] of STATUSES) {
  test(`status ${line.slice('- status: '.length)} renders as one Location line and reads back as the same record`, () => {
    const record: TaskRecord = { ...parseRecord(TEMPLATE), slug: 'x', status };
    const rendered = renderRecord(record);
    assert.equal(rendered.split('\n').filter((each) => each.startsWith('- status:')).join('\n'), line);
    assert.doesNotMatch(rendered, /^Parked:|^- state:/m);
    assert.deepEqual(parseRecord(rendered), record);
    assert.deepEqual(validateRecord(JSON.parse(JSON.stringify(record))), record);
  });
}

test('a legacy Parked: marker reads as status parked, and the record renders it as the status line, without the marker', () => {
  const record = parseRecord(ledgerText({ slug: 'x', next: 'Parked: 2026-11-10 — waiting for review\nRun the tests.' }));
  assert.deepEqual(record.status, { value: 'parked', date: '2026-11-10', detail: 'waiting for review' });
  assert.equal(record.next, 'Run the tests.');
  const rendered = renderRecord(record);
  assert.match(rendered, /^- status: parked 2026-11-10 — waiting for review$/m);
  assert.doesNotMatch(rendered, /Parked:/);
  assert.deepEqual(parseRecord(ledgerText({ slug: 'x', next: 'Parked: 2026-11-10 —\nRun the tests.' })).status, { value: 'parked', date: '2026-11-10' });
});

test('a legacy - state: bullet with a status value reads as that status and renders as the status line; another state value stays as it is', () => {
  const withState = (value: string): string => ledgerText({ slug: 'x' }).replace('- design refs: none', `- design refs: none\n- state: ${value}`);
  const done = parseRecord(withState('done'));
  assert.deepEqual(done.status, { value: 'done' });
  assert.equal(done.state, undefined);
  assert.match(renderRecord(done), /^- status: done$/m);
  assert.doesNotMatch(renderRecord(done), /- state:/);
  const active = parseRecord(withState('active'));
  assert.equal(active.status, undefined);
  assert.equal(active.state, 'active');
  assert.equal(renderRecord(active), withState('active'));
});

test('the status line wins over a legacy - state: bullet, which stays as a note, and over a Parked: marker, which stays the next step', () => {
  const markdown = ledgerText({ slug: 'x', next: 'Parked: 2026-11-10 — old\nRun the tests.' }).replace('- design refs: none', '- design refs: none\n- state: done\n- status: blocked 2026-11-22 — the API');
  const record = parseRecord(markdown);
  assert.deepEqual(record.status, { value: 'blocked', date: '2026-11-22', detail: 'the API' });
  assert.equal(record.state, undefined);
  assert.deepEqual(record.notes, ['## Location', '- state: done']);
  assert.equal(record.next, 'Parked: 2026-11-10 — old\nRun the tests.');
  assert.deepEqual(parseRecord(renderRecord(record)), record);
});

test('a stored record with the legacy parked or state field reads as status; the status field wins over both', () => {
  const { status: _status, state: _state, ...bare } = JSON.parse(JSON.stringify(FULL)) as TaskRecord;
  const read = (fields: object): TaskRecord => readRecordJson(JSON.stringify({ ...bare, ...fields }), 'old.json');
  assert.deepEqual(read({ parked: { date: '2026-11-21', reason: 'waiting for review' } }).status, { value: 'parked', date: '2026-11-21', detail: 'waiting for review' });
  assert.deepEqual(read({ parked: { date: '2026-11-21', reason: '' } }).status, { value: 'parked', date: '2026-11-21' });
  assert.equal('parked' in read({ parked: { date: '2026-11-21', reason: 'r' } }), false);
  const done = read({ state: 'done' });
  assert.deepEqual([done.status, done.state], [{ value: 'done' }, undefined]);
  const active = read({ state: 'active' });
  assert.deepEqual([active.status, active.state], [undefined, 'active']);
  assert.deepEqual(read({ state: 'done', parked: { date: '2026-11-21', reason: 'r' }, status: { value: 'waiting' } }).status, { value: 'waiting' });
});

test('validateRecord rejects a status the line cannot carry: an unknown value, a date in another form, a field it has not', () => {
  const valid = JSON.parse(JSON.stringify(FULL)) as Record<string, unknown>;
  const rejects = (status: unknown): void => assert.throws(() => validateRecord({ ...valid, status }), /status/);
  rejects({ value: 'active' });
  rejects({ value: 'parked', date: '23.11.2026' });
  rejects({ value: 'parked', reason: 'old name' });
  rejects({ value: 'done', detail: 'two\nlines' });
});

test('a status detail is one line of text without spaces at either end: validateRecord says so for any other, and such a line is a note', () => {
  const valid = JSON.parse(JSON.stringify(FULL)) as Record<string, unknown>;
  for (const detail of ['', ' ', ' padded', 'padded ', '\tpadded'])
    assert.throws(() => validateRecord({ ...valid, status: { value: 'blocked', detail } }), /status\.detail is not one line of text without spaces at either end/, JSON.stringify(detail));
  const markdown = ledgerText({ slug: 'x' }).replace('- design refs: none', '- design refs: none\n- status: blocked —  padded');
  const record = parseRecord(markdown);
  assert.equal(record.status, undefined);
  assert.deepEqual(record.notes, ['## Location', '- status: blocked —  padded']);
  assert.deepEqual(validateRecord(JSON.parse(JSON.stringify(record))), record);
});

test('a Windows line ending reads as the same record', () => {
  const markdown = fixture('full.md');
  assert.deepEqual(parseRecord(markdown.replace(/\n/g, '\r\n')), parseRecord(markdown));
});

const REPEATED_SECTIONS: [string, string, string[]][] = [
  ['an empty ## Children, then one with a child line', '# Task ledger — dup\n\n## Children\n\n## Children\n- deploy\n', ['## Children', '- deploy']],
  ['an empty ## Notes, then one with a line', '# Task ledger — dup\n\n## Notes\n\n## Notes\nlater\n', ['## Notes', 'later']],
  ['an empty ## Notes, an unknown section, then ## Notes again', '# Task ledger — dup\n\n## Notes\n\n## Foo\nx\n\n## Notes\ny\n', ['## Foo', 'x', '## Notes', 'y']],
];

for (const [what, markdown, notes] of REPEATED_SECTIONS) {
  test(`a repeated section, ${what}: the first is the section, the repeat a note under its heading, and the record round-trips`, () => {
    const record = parseRecord(markdown);
    assert.deepEqual([record.children, record.notes], [[], notes]);
    assert.deepEqual(parseRecord(renderRecord(record)), record);
    assert.deepEqual(validateRecord(JSON.parse(JSON.stringify(record))), record);
    assert.deepEqual(readByPlugin(renderRecord(record)), readByPlugin(markdown));
    assert.deepEqual(lostOrMoved(markdown), []);
  });
}

const WITHOUT_PLAN_ROWS: [string, string][] = [
  ['no ## Plan section', '# Task ledger — bare\n\n## Goal\nShip it.\n\n## Next step\nStart.\n'],
  ['a plan table without rows', '# Task ledger — bare\n\n## Plan (approved 2026-11-20)\n| # | step | status | owner | note |\n|---|------|--------|-------|------|\n\n## Next step\nStart.\n'],
  ['a plan of prose only', '# Task ledger — bare\n\n## Plan\nNo plan yet.\n'],
];

for (const [what, markdown] of WITHOUT_PLAN_ROWS) {
  test(`a ledger with ${what} gains no plan step from the round trip, so the plugin reads the same progress`, () => {
    const rendered = renderRecord(parseRecord(markdown));
    assert.equal(planProgress(parseLedger(rendered)).current, null);
    assert.deepEqual(readByPlugin(rendered), readByPlugin(markdown));
    assert.deepEqual(parseRecord(rendered), parseRecord(markdown));
  });
}

const EXAMPLE_ROW = '| 1 | <step> | todo / red / green / reviewed / done | <agent> | <one line> |';

test('a plan row of other than five cells is no step: it stays as written in the note of the step above it', () => {
  const markdown = TEMPLATE.replace(EXAMPLE_ROW, '| 1 | write tests | done | me | red run |\n| 2 | review |');
  const record = parseRecord(markdown);
  assert.deepEqual(record.plan.steps, [{ n: '1', step: 'write tests', status: 'done', owner: 'me', note: 'red run\n| 2 | review |' }]);
  assert.match(renderRecord(record), /^\| 2 \| review \|$/m);
  assert.deepEqual(readByPlugin(renderRecord(record)), readByPlugin(markdown));
  assert.deepEqual(lostOrMoved(markdown), []);
});

test('a plan table of fewer columns keeps every line as written, its separator too', () => {
  const markdown = '# Task ledger — short\n\n## Plan\n| # | step |\n|---|---|\n| 1 | write tests |\n';
  assert.deepEqual(lostOrMoved(markdown), []);
  assert.deepEqual(parseRecord(renderRecord(parseRecord(markdown))), parseRecord(markdown));
});

test('a plan row whose cells hold an escaped bar is a step of five cells, and a bar after an escaped backslash still ends a cell', () => {
  const rows = ['| 1 | keep a \\| in a cell | done | me | and \\| here |', '| 2 | end on a backslash \\\\| todo | me | n |'];
  const markdown = TEMPLATE.replace(EXAMPLE_ROW, rows.join('\n'));
  const record = parseRecord(markdown);
  assert.deepEqual(record.plan.steps, [
    { n: '1', step: 'keep a \\| in a cell', status: 'done', owner: 'me', note: 'and \\| here' },
    { n: '2', step: 'end on a backslash \\\\', status: 'todo', owner: 'me', note: 'n' },
  ]);
  assert.deepEqual(record.notes, []);
  assert.ok(renderRecord(record).includes(`${rows[0]}\n`));
  assert.deepEqual(parseRecord(renderRecord(record)), record);
  assert.deepEqual(validateRecord(JSON.parse(JSON.stringify(record))), record);
  assert.deepEqual(readByPlugin(renderRecord(record)), readByPlugin(markdown));
  assert.deepEqual(lostOrMoved(markdown), []);
});

test("a dependency names its repo by key, an address or a path, and is left out for the task's own repo; it round-trips", () => {
  const markdown = ledgerText({ slug: 'b', main: '/repos/app' }).replace('- design refs: none\n', '- design refs: none\n- order: 3\n- depends on: a, api @ github.com/acme/api, lib-x @ /repos/lib\n');
  const record = parseRecord(markdown);
  assert.equal(record.order, 3);
  assert.deepEqual(record.dependencies, [{ slug: 'a' }, { slug: 'api', repo: 'github.com/acme/api' }, { slug: 'lib-x', repo: '/repos/lib' }]);
  assert.equal(renderRecord(record), markdown);
  assert.deepEqual(validateRecord(JSON.parse(JSON.stringify(record))), record);
});

test('validateRecord takes a dependency as a slug and a repo key only, and only one its Markdown can carry', () => {
  const valid = JSON.parse(JSON.stringify(FULL)) as TaskRecord;
  assert.throws(() => validateRecord({ ...valid, dependencies: [{ slug: 'a', main: '/repos/app' }] }), /dependencies\[0\]\.main/);
  assert.throws(() => validateRecord({ ...valid, dependencies: [{ slug: 'a', repo: 7 }] }), /dependencies\[0\]\.repo/);
  assert.throws(() => validateRecord({ ...valid, dependencies: [{ slug: 'a', repo: '/repos/my app' }] }), /dependencies/);
});

test('validateRecord refuses a dependency whose slug is no slug or whose repo is no repo key, and the Markdown does not read one', () => {
  const valid = JSON.parse(JSON.stringify(FULL)) as TaskRecord;
  assert.throws(() => validateRecord({ ...valid, dependencies: [{ slug: '.', repo: 'github.com/o/r' }] }), /dependencies\[0\]\.slug is not a slug/);
  for (const repo of ['../bad', './x/y', 'github.com//r', 'github.com/o/r/', 'github.com/../r', 'host', '', '/']) {
    assert.throws(() => validateRecord({ ...valid, dependencies: [{ slug: 'a', repo }] }), /dependencies\[0\]\.repo is not a repo key/, repo);
  }
  for (const repo of ['github.com/acme/api', 'host.example:8443/o/r', '/repos/lib', '/lib']) {
    assert.deepEqual(validateRecord({ ...valid, dependencies: [{ slug: 'a', repo }] }).dependencies, [{ slug: 'a', repo }], repo);
  }
});

const BAD_HOSTS = ['host:banana/o/r', 'host:/o/r', 'host:22x/o/r', 'git@host:o/r.git', 'git@host/o/r', 'https://host/o/r', 'ssh:/host/o/r'];

test('validateRecord refuses a repo key whose host is no hostname with an optional numeric port', () => {
  const valid = JSON.parse(JSON.stringify(FULL)) as TaskRecord;
  for (const repo of BAD_HOSTS) {
    assert.throws(() => validateRecord({ ...valid, dependencies: [{ slug: 'a', repo }] }), /dependencies\[0\]\.repo is not a repo key/, repo);
  }
  for (const repo of ['localhost:2222/o/r', 'git.example.com/team/sub/app', 'host_1/r']) {
    assert.deepEqual(validateRecord({ ...valid, dependencies: [{ slug: 'a', repo }] }).dependencies, [{ slug: 'a', repo }], repo);
  }
});

for (const [problem, value] of [
  ['a slug that is no slug', '. @ github.com/o/r'],
  ['a repo that is no repo key', 'a @ ../bad'],
  ...BAD_HOSTS.map((repo) => [`the repo ${repo}`, `a @ ${repo}`]),
]) {
  test(`a depends on line with ${problem} reads as no dependency, and the line is kept as text`, () => {
    const markdown = ledgerText({ slug: 'b', main: '/repos/app' }).replace('- design refs: none\n', `- design refs: none\n- depends on: ${value}\n`);
    assert.equal(parseLedger(markdown).location.dependencies, undefined);
    const record = parseRecord(markdown);
    assert.equal(record.dependencies, undefined);
    assert.ok(renderRecord(record).split('\n').includes(`- depends on: ${value}`), value);
  });
}

test('a bullet under ## Children that reads as a sentence is prose to the record and to the ledger parser alike', () => {
  const markdown = ledgerText({ slug: 'epic', main: '/repos/app', children: ['First paragraph.', '- a', '- Keep this note.', '- b (started 2026-10-20; PR #31 is open)', `- c @ /repos/lib`] });
  assert.deepEqual(parseLedger(markdown).children.map(({ slug }) => slug), ['a', 'b', 'c']);
  const record = parseRecord(markdown);
  assert.deepEqual(record.children.map(({ slug }) => slug), ['a', 'b', 'c']);
  assert.deepEqual(record.childNotes, ['First paragraph.', '- Keep this note.']);
  assert.deepEqual(parseRecord(renderRecord(record)), record);
});

test('prose between the lines under ## Children stays in that one section, after the child lines, and round-trips', () => {
  const markdown = ledgerText({ slug: 'epic', main: '/repos/app', children: ['- a', '', 'Ship a before b.', '- b'] });
  const record = parseRecord(markdown);
  const rendered = renderRecord(record);
  assert.equal(rendered.match(/^## Children$/gm)?.length, 1, rendered);
  assert.equal(rendered.match(/Ship a before b\./g)?.length, 1, rendered);
  assert.match(rendered, /\n## Children\n- a\n- b\n\nShip a before b\.\n\n## Plan/);
  assert.deepEqual(parseRecord(rendered), record);
  assert.deepEqual(validateRecord(JSON.parse(JSON.stringify(record))), record);
  assert.deepEqual(readByPlugin(rendered).children, readByPlugin(markdown).children);
});

test('every valid record round-trips whole: the time a task was created is kept by the store beside the record, not in it', () => {
  const stored = { ...(JSON.parse(JSON.stringify(FULL)) as Record<string, unknown>), created: '2026-11-01T12:00:00.000Z' };
  assert.throws(() => validateRecord(stored), /created/);
  assert.deepEqual(readRecordJson(JSON.stringify(stored), 'fix.json'), FULL);
  assert.throws(
    () => readRecordJson(JSON.stringify({ ...stored, created: 'yesterday' }), 'fix.json'),
    (error: Error) => error.message.startsWith('fix.json: ') && /created/.test(error.message),
  );
});

test('the review rounds read from and render as a "- review rounds: <n>" bullet under ## Location, and round-trip', () => {
  const counted: TaskRecord = { ...parseRecord(TEMPLATE), slug: 'x', reviewRounds: 2 };
  const rendered = renderRecord(counted);
  const location = parseLedger(rendered).sections.find(({ heading }) => heading === 'Location');
  assert.ok(location, rendered);
  assert.ok(rendered.split('\n').slice(location.start, location.end).includes('- review rounds: 2'), rendered);
  assert.deepEqual(parseRecord(rendered), counted);
  assert.equal(parseRecord(fixture('full.md').replace(/^- stage: .*$/m, '$&\n- review rounds: 3')).reviewRounds, 3);
  assert.equal(parseRecord(TEMPLATE).reviewRounds, undefined);
  assert.doesNotMatch(renderRecord(parseRecord(TEMPLATE)), /review rounds/);
});

test('validateRecord takes the review rounds only as a whole number from 1', () => {
  const valid = JSON.parse(JSON.stringify(FULL)) as Record<string, unknown>;
  assert.equal(validateRecord({ ...valid, reviewRounds: 2 }).reviewRounds, 2);
  for (const rounds of ['2', -1, 1.5, Number('9007199254740993')]) assert.throws(() => validateRecord({ ...valid, reviewRounds: rounds }), /reviewRounds/, String(rounds));
});
