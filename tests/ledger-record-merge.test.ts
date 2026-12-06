import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { readRecordJson, validateRecord, type ChildLine, type ReviewEvent, type Step, type TaskRecord } from '../tools/ledger/record.js';
import { mergeCreated, mergeRecords } from '../tools/ledger/record-merge.js';

const record = (fields: Partial<TaskRecord> = {}): TaskRecord => ({
  version: 1,
  slug: 'par',
  goal: 'Goal.',
  plan: { steps: [] },
  decisions: [],
  constraints: [],
  questions: [],
  stepReports: [],
  report: [],
  children: [],
  notes: [],
  next: '',
  ...fields,
});

function merged(base: TaskRecord, remote: TaskRecord, local: TaskRecord): TaskRecord {
  const result = mergeRecords(base, remote, local);
  assert.ok(result.ok, `the merge found contradictions: ${result.ok ? '' : result.fields.join(', ')}`);
  return result.record;
}

function contradictions(base: TaskRecord, remote: TaskRecord, local: TaskRecord): string[] {
  const result = mergeRecords(base, remote, local);
  assert.ok(!result.ok, `the merge succeeded: ${JSON.stringify(result.ok && result.record)}`);
  return result.fields;
}

const started = (slug: string, date = '2026-12-01'): ChildLine => ({ slug, suffix: `(started ${date})`, mark: { kind: 'started', date } });
const retired = (slug: string, date = '2026-12-04'): ChildLine => ({ slug, suffix: `(retired ${date})`, mark: { kind: 'retired', date } });
const plain = (slug: string): ChildLine => ({ slug, suffix: '' });

test('mergeRecords takes the change of whichever side made one, a field added or removed included', () => {
  const base = record({ title: 'Old title', next: 'Next.' });
  const remote = record({ goal: 'Remote goal.', next: 'Next.' });
  const local = record({ title: 'Old title', next: 'Local next.', pr: 'https://github.com/o/r/pull/1' });

  assert.deepEqual(merged(base, remote, local), record({ goal: 'Remote goal.', next: 'Local next.', pr: 'https://github.com/o/r/pull/1' }));
});

test('mergeRecords takes a change both sides made alike', () => {
  const both = record({ goal: 'Same goal.', stage: 'build' });
  assert.deepEqual(merged(record(), both, both), both);
});

test('mergeRecords names each field changed on both sides with no rule', () => {
  const base = record({ stage: 'plan', status: { value: 'parked', detail: 'base' } });
  const remote = record({ goal: 'Remote goal.', stage: 'build', status: { value: 'parked', detail: 'remote' } });
  const local = record({ goal: 'Local goal.', stage: 'review', status: { value: 'parked', detail: 'local' } });

  assert.deepEqual(contradictions(base, remote, local), ['goal', 'stage', 'status']);
  assert.deepEqual(contradictions(record(), record({ claim: { session: 'r', since: '2026-12-01T10:00:00Z', active: '2026-12-01T10:00:00Z' } }), record({ claim: { session: 'l', since: '2026-12-01T10:00:00Z', active: '2026-12-01T10:00:00Z' } })), ['claim']);
});

test('mergeRecords keeps the child each side marked, in the remote order with the children added here after', () => {
  const base = record({ children: [started('one'), started('two'), plain('three')] });
  const remote = record({ children: [retired('one'), started('two'), plain('three'), plain('remote-kid')] });
  const local = record({ children: [started('one'), retired('two'), plain('local-kid'), plain('three')] });

  assert.deepEqual(merged(base, remote, local).children, [retired('one'), retired('two'), plain('three'), plain('remote-kid'), plain('local-kid')]);
});

test('mergeRecords keeps the child with the higher mark when both sides changed it: retired over started over none', () => {
  const base = record({ children: [plain('kid')] });
  assert.deepEqual(merged(base, record({ children: [started('kid')] }), record({ children: [retired('kid')] })).children, [retired('kid')]);
  assert.deepEqual(merged(base, record({ children: [retired('kid')] }), record({ children: [started('kid')] })).children, [retired('kid')]);
  assert.deepEqual(merged(record(), record({ children: [plain('kid')] }), record({ children: [started('kid')] })).children, [started('kid')]);
});

test('mergeRecords stops on a child both sides marked alike on different dates', () => {
  const base = record({ children: [started('kid')] });
  assert.deepEqual(contradictions(base, record({ children: [retired('kid', '2026-12-03')] }), record({ children: [retired('kid', '2026-12-04')] })), ['children[kid]']);
});

test('mergeRecords drops a child one side removed, unless the other side changed it', () => {
  const base = record({ children: [started('kid'), plain('other')] });
  assert.deepEqual(merged(base, record({ children: [plain('other')] }), record({ children: [started('kid'), started('other')] })).children, [started('other')]);
  assert.deepEqual(contradictions(base, record({ children: [plain('other')] }), record({ children: [retired('kid'), plain('other')] })), ['children[kid]']);
});

test('mergeRecords tells apart two children with one slug in different repos', () => {
  const elsewhere = (child: ChildLine): ChildLine => ({ ...child, main: '/work/other' });
  const base = record({ children: [plain('kid'), elsewhere(plain('kid'))] });
  const remote = record({ children: [retired('kid'), elsewhere(plain('kid'))] });
  const local = record({ children: [plain('kid'), elsewhere(started('kid'))] });
  assert.deepEqual(merged(base, remote, local).children, [retired('kid'), elsewhere(started('kid'))]);

  const both = record({ children: [started('kid'), elsewhere(started('kid'))] });
  assert.deepEqual(contradictions(both, record({ children: [started('kid'), elsewhere(retired('kid', '2026-12-03'))] }), record({ children: [started('kid'), elsewhere(retired('kid'))] })), ['children[kid@/work/other]']);
  assert.deepEqual(contradictions(both, record({ children: [retired('kid', '2026-12-03'), elsewhere(started('kid'))] }), record({ children: [retired('kid'), elsewhere(started('kid'))] })), ['children[kid]']);
});

test('mergeRecords stops on a list in which a side holds two entries with one key, and drops neither', () => {
  const base = record({ children: [plain('kid')] });
  assert.deepEqual(contradictions(base, record({ children: [started('kid'), plain('kid')] }), record({ children: [plain('kid'), plain('other')] })), ['children']);

  const questions = record({ questions: [{ id: 1, text: 'Which?' }] });
  assert.deepEqual(contradictions(questions, record({ questions: [{ id: 1, text: 'Which?' }, { id: 1, text: 'Again?' }] }), record({ questions: [{ id: 1, text: 'Which?', resolved: true }] })), ['questions']);

  const steps = record({ plan: { steps: [step('1')] } });
  assert.deepEqual(contradictions(steps, record({ plan: { steps: [step('1'), step('1', { step: 'Again.' })] } }), record({ plan: { steps: [step('1', { status: 'red' })] } })), ['plan.steps']);
});

const BASE_NOTES = ['2026-11-27: a note.', '## Child reports', '### old-kid', 'Old report.'];

test('mergeRecords appends the notes blocks added here after those of the remote, each block once', () => {
  const base = record({ notes: BASE_NOTES });
  const remote = record({ notes: [...BASE_NOTES, '', '### kid-a', 'Report A.', '', '### kid-b', 'Report B.'] });
  const local = record({ notes: [...BASE_NOTES, '', '### kid-b', 'Report B.'] });
  assert.deepEqual(merged(base, remote, local).notes, remote.notes);

  const other = record({ notes: [...BASE_NOTES, '', '### kid-c', 'Report C.', 'Second line.', ''] });
  assert.deepEqual(merged(base, remote, other).notes, [...remote.notes, '', '### kid-c', 'Report C.', 'Second line.']);
});

test('mergeRecords appends a plain note line added on each side, without a blank line between them', () => {
  const base = record({ notes: ['2026-11-27: base.'] });
  assert.deepEqual(merged(base, record({ notes: ['2026-11-27: base.', '2026-12-01: remote.'] }), record({ notes: ['2026-11-27: base.', '', '2026-12-02: local.'] })).notes, ['2026-11-27: base.', '2026-12-01: remote.', '2026-12-02: local.']);
});

test('mergeRecords stops when a side changed notes the two had in common', () => {
  const base = record({ notes: BASE_NOTES });
  const remote = record({ notes: [...BASE_NOTES, '', '### kid-a', 'Report A.'] });
  const local = record({ notes: ['2026-11-27: an edited note.', ...BASE_NOTES.slice(1), '', '### kid-b', 'Report B.'] });
  assert.deepEqual(contradictions(base, remote, local), ['notes']);
  assert.deepEqual(contradictions(base, record({ notes: ['2026-12-04: first.', ...BASE_NOTES.slice(1)] }), record({ notes: [...BASE_NOTES, 'Local.'] })), ['notes']);
});

test('mergeRecords appends the notes of a second commit replayed here after what the remote added around the first', () => {
  const base = record({ notes: ['L1.'] });
  assert.deepEqual(merged(base, record({ notes: ['R.', 'L1.'] }), record({ notes: ['L1.', 'L2.'] })).notes, ['R.', 'L1.', 'L2.']);

  const one = { text: 'One.' };
  const decisions = merged(record({ decisions: [one] }), record({ decisions: [{ text: 'R.' }, one] }), record({ decisions: [one, { text: 'Two.' }] })).decisions;
  assert.deepEqual(decisions, [{ text: 'R.' }, one, { text: 'Two.' }]);
});

test('mergeRecords stops on notes this side added amid the common ones, which appending would move under another heading', () => {
  const base = record({ notes: ['### A', 'a', '', '### Z', 'z'] });
  const remote = record({ notes: ['### A', 'a', '', '### Z', 'z', 'r'] });
  assert.deepEqual(contradictions(base, remote, record({ notes: ['### A', 'a', 'a2', '', '### Z', 'z'] })), ['notes']);
  assert.deepEqual(contradictions(record({ notes: ['B.'] }), record({ notes: ['B.', 'R.'] }), record({ notes: ['L.', 'B.'] })), ['notes']);
});

test('mergeRecords keeps the blank lines between plain lines appended here', () => {
  const base = record({ notes: ['B.'] });
  assert.deepEqual(merged(base, record({ notes: ['B.', 'R.'] }), record({ notes: ['B.', 'P.', '', 'Q.'] })).notes, ['B.', 'R.', 'P.', '', 'Q.']);
});

test('mergeRecords stops when both sides added the same heading with a different body', () => {
  const base = record({ notes: BASE_NOTES });
  const remote = record({ notes: [...BASE_NOTES, '', '### kid', 'Report from the remote.'] });
  const local = record({ notes: [...BASE_NOTES, '', '### kid', 'Report from here.'] });
  assert.deepEqual(contradictions(base, remote, local), ['notes']);
});

test('mergeRecords merges report and childNotes as it merges notes', () => {
  const base = record({ report: ['Done.'], childNotes: ['Note.'] });
  const remote = record({ report: ['Done.', 'Remote line.'], childNotes: ['Note.', 'Remote note.'] });
  const local = record({ report: ['Done.', 'Local line.'], childNotes: ['Note.', 'Local note.'] });
  const result = merged(base, remote, local);
  assert.deepEqual(result.report, ['Done.', 'Remote line.', 'Local line.']);
  assert.deepEqual(result.childNotes, ['Note.', 'Remote note.', 'Local note.']);
});

test('mergeRecords appends the decisions, constraints and step reports added here that the remote lacks', () => {
  const kept = { text: 'Kept.', reason: 'Because.', tag: 'observed' };
  const remoteOne = { text: 'Remote.' };
  const localOne = { text: 'Local.', tag: 'inferred' };
  const base = record({ decisions: [kept], constraints: [{ text: 'Base.' }], stepReports: [] });
  const remote = record({ decisions: [kept, remoteOne], constraints: [{ text: 'Base.' }, { text: 'Remote.' }], stepReports: [{ step: '1', text: 'r.txt' }] });
  const local = record({ decisions: [kept, remoteOne, localOne], constraints: [{ text: 'Base.' }, { text: 'Local.' }], stepReports: [{ step: '2', text: 'l.txt' }] });
  const result = merged(base, remote, local);
  assert.deepEqual(result.decisions, [kept, remoteOne, localOne]);
  assert.deepEqual(result.constraints, [{ text: 'Base.' }, { text: 'Remote.' }, { text: 'Local.' }]);
  assert.deepEqual(result.stepReports, [{ step: '1', text: 'r.txt' }, { step: '2', text: 'l.txt' }]);

  assert.deepEqual(contradictions(base, remote, record({ ...local, decisions: [localOne] })), ['decisions']);
});

test('mergeRecords resolves a question either side resolved, and stops on one both sides changed otherwise', () => {
  const base = record({ questions: [{ id: 1, text: 'Which?' }] });
  const resolvedRemotely = record({ questions: [{ id: 1, text: 'Which?', blocks: 2, resolved: true }] });
  const blockedHere = record({ questions: [{ id: 1, text: 'Which?', blocks: 2 }, { id: 2, text: 'New here?' }] });
  assert.deepEqual(merged(base, resolvedRemotely, blockedHere).questions, [{ id: 1, text: 'Which?', blocks: 2, resolved: true }, { id: 2, text: 'New here?' }]);

  assert.deepEqual(contradictions(base, record({ questions: [{ id: 1, text: 'Which one?' }] }), record({ questions: [{ id: 1, text: 'Which two?' }] })), ['questions[1]']);
});

test('mergeRecords can merge questions to numbers that are no longer their places, which validateRecord rejects', () => {
  const base = record({ questions: [{ id: 1, text: 'Which?' }, { id: 2, text: 'Why?' }] });
  const removedRemotely = record({ questions: [{ id: 1, text: 'Which?' }] });
  const addedHere = record({ questions: [...base.questions, { id: 3, text: 'When?' }] });

  const both = merged(base, removedRemotely, addedHere);

  assert.deepEqual(both.questions.map(({ id }) => id), [1, 3]);
  assert.throws(() => validateRecord(both), /questions does not read back the same/);
});

test('mergeRecords merges labels as sets, in the remote order with the labels added here after', () => {
  const base = record({ labels: ['a', 'b'] });
  assert.deepEqual(merged(base, record({ labels: ['c', 'b'] }), record({ labels: ['a', 'b', 'd'] })).labels, ['c', 'b', 'd']);
  assert.deepEqual(merged(record(), record({ labels: ['x'] }), record({ labels: ['y'] })).labels, ['x', 'y']);
});

test('mergeRecords stops when the merged labels would be none', () => {
  assert.deepEqual(contradictions(record({ labels: ['a', 'b'] }), record({ labels: ['b'] }), record({ labels: ['a'] })), ['labels']);
});

const step = (n: string, fields: Partial<Step> = {}): Step => ({ n, step: `Step ${n}.`, status: 'todo', owner: 'opus-implementer', note: '', ...fields });

test('mergeRecords moves a plan step to the furthest status either side gave it, and keeps each side change of its other fields', () => {
  const base = record({ plan: { steps: [step('1'), step('2')] } });
  const remote = record({ plan: { steps: [step('1', { status: 'red', owner: 'sol-implementer' }), step('2', { status: 'done' }), step('3')] } });
  const local = record({ plan: { steps: [step('1', { status: 'green', note: 'built' }), step('2', { status: 'reviewed' }), step('4')] } });
  assert.deepEqual(merged(base, remote, local).plan.steps, [step('1', { status: 'green', owner: 'sol-implementer', note: 'built' }), step('2', { status: 'done' }), step('3'), step('4')]);
});

test('mergeRecords stops on a plan step field both sides changed with no order between them', () => {
  const base = record({ plan: { steps: [step('1')] } });
  assert.deepEqual(contradictions(base, record({ plan: { steps: [step('1', { status: 'red' })] } }), record({ plan: { steps: [step('1', { status: 'stuck' })] } })), ['plan.steps[1].status']);
  assert.deepEqual(contradictions(base, record({ plan: { steps: [step('1', { note: 'remote' })] } }), record({ plan: { steps: [step('1', { note: 'local' })] } })), ['plan.steps[1].note']);
});

test('mergeRecords stops on a plan summary both sides changed', () => {
  const base = record({ plan: { summary: 'Base.', steps: [] } });
  assert.deepEqual(contradictions(base, record({ plan: { summary: 'Remote.', steps: [] } }), record({ plan: { summary: 'Local.', steps: [] } })), ['plan.summary']);
});

test('mergeRecords keeps the most review rounds either side counted', () => {
  assert.equal(merged(record({ reviewRounds: 1 }), record({ reviewRounds: 2 }), record({ reviewRounds: 3 })).reviewRounds, 3);
});

test('mergeRecords keeps the review events each side added, the remote ones first, from no events or some', () => {
  const review = (at: string, verdict: 'approve' | 'changes-required'): ReviewEvent => ({ at, verdict, runs: 1, split: false });
  const [first, remoteOne, localOne] = [
    review('2026-12-01T09:00:00.000Z', 'changes-required'),
    review('2026-12-02T09:00:00.000Z', 'approve'),
    review('2026-12-02T10:00:00.000Z', 'changes-required'),
  ];
  assert.deepEqual(merged(record(), record({ reviews: [remoteOne] }), record({ reviews: [localOne] })).reviews, [remoteOne, localOne]);
  const base = record({ reviews: [first] });
  assert.deepEqual(merged(base, record({ reviews: [first, remoteOne] }), record({ reviews: [first, localOne] })).reviews, [first, remoteOne, localOne]);
  assert.deepEqual(merged(base, record({ reviews: [first, remoteOne] }), record({ reviews: [first, remoteOne, localOne] })).reviews, [first, remoteOne, localOne]);
});

test('mergeCreated takes the created time one side changed, and the earlier when both changed it', () => {
  const [early, base, late] = ['2026-11-01T09:00:00.000Z', '2026-11-02T09:00:00.000Z', '2026-11-03T09:00:00.000Z'];
  assert.equal(mergeCreated(base, base, late), late);
  assert.equal(mergeCreated(base, early, base), early);
  assert.equal(mergeCreated(undefined, undefined, late), late);
  assert.equal(mergeCreated(base, late, early), early);
  assert.equal(mergeCreated(base, early, late), early);
  assert.equal(mergeCreated(undefined, late, early), early);
  assert.equal(mergeCreated(base, undefined, late), late);
});

const fixture = (side: string): TaskRecord => {
  const file = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/record-merge/expo-swiftpm-default', `${side}.json`);
  return readRecordJson(readFileSync(file, 'utf8'), file);
};

test('mergeRecords merges a parent whose two machines each retired children and copied their reports', () => {
  const [base, remote, local] = ['base', 'remote', 'local'].map(fixture);
  const result = merged(base, remote, local);
  const markOf = (slug: string): string | undefined => result.children.find((child) => child.slug === slug)?.suffix;

  assert.equal(markOf('spm-sqlite-source-package'), '(retired 2026-12-04)');
  assert.equal(markOf('spm-sqlite-config-header'), '(retired 2026-12-04)');
  assert.equal(markOf('spm-consumer-floor-direct-providers'), '(retired 2026-12-04)');
  assert.deepEqual(result.notes, remote.notes);
  assert.deepEqual(result, remote);
});
