import assert from 'node:assert/strict';
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { Failure } from '../tools/ledger/failure.js';
import { parseLedger } from '../tools/ledger/format.js';
import { parseRecord, renderRecord, validateRecord, type TaskRecord } from '../tools/ledger/record.js';
import { compareVersions, hostFit, parseRequirement } from '../tools/ledger/requires.js';
import { REPO } from './helpers.js';
import { home, ledgerText, ok, readLedgerFile, repoFixtures, runInProcess, storeFolder, writeLedgerFile, type Ran } from './ledger-core-fixtures.js';

// --- The requirement model ---

test('a requirement is xcode, >= or =, and a dotted version', () => {
  assert.deepEqual(parseRequirement('xcode>=27.3'), { name: 'xcode', op: '>=', version: '27.3' });
  assert.deepEqual(parseRequirement('xcode=27.3.1'), { name: 'xcode', op: '=', version: '27.3.1' });
  assert.deepEqual(parseRequirement('xcode>=27'), { name: 'xcode', op: '>=', version: '27' });
});

test('a requirement of another shape is refused with a message that shows the shape', () => {
  for (const bad of ['', 'xcode', 'xcode>27.3', 'xcode<=27.3', 'xcode>=', 'xcode>=27.', 'xcode>=.3', 'xcode>=27.a', 'xcode >= 27.3', 'xcode>=27.3,xcode=27.3.1']) {
    assert.throws(() => parseRequirement(bad), (error) => error instanceof Failure && /xcode>=27\.3/.test(error.message), JSON.stringify(bad));
  }
});

test('a requirement that names anything but xcode is refused, and the message says only xcode can be named', () => {
  for (const bad of ['swift>=6.1', 'Xcode>=27.3', 'node=22']) {
    assert.throws(() => parseRequirement(bad), (error) => error instanceof Failure && /only xcode/.test(error.message) && error.message.includes(bad), bad);
  }
});

test('versions compare part by part as numbers, a missing part as 0', () => {
  assert.equal(compareVersions('27.3', '27.3.0'), 0);
  assert.ok(compareVersions('27.2.0', '27.3') < 0);
  assert.ok(compareVersions('27.3', '27.2.0') > 0);
  assert.ok(compareVersions('27.3.1', '27.3') > 0);
  assert.ok(compareVersions('27.10', '27.9') > 0);
  assert.equal(compareVersions('27', '27.0.0'), 0);
});

test('a host meets requirements when an installed Xcode meets each; it is unknown with no Xcode list at all', () => {
  assert.deepEqual(hostFit(['xcode>=27.3'], ['27.2.0']), { status: 'unmet', reason: 'needs xcode>=27.3, has 27.2.0' });
  assert.deepEqual(hostFit(['xcode>=27.3'], ['26.4', '27.2']), { status: 'unmet', reason: 'needs xcode>=27.3, has 26.4, 27.2' });
  assert.deepEqual(hostFit(['xcode>=27.3'], []), { status: 'unmet', reason: 'needs xcode>=27.3, has none' });
  assert.deepEqual(hostFit(['xcode>=27.3'], ['27.3.0']), { status: 'met' });
  assert.deepEqual(hostFit(['xcode>=27.3'], ['27.2', '27.4']), { status: 'met' });
  assert.deepEqual(hostFit(['xcode=27.3'], ['27.3.0']), { status: 'met' });
  assert.deepEqual(hostFit(['xcode=27.3'], ['27.3.1']), { status: 'unmet', reason: 'needs xcode=27.3, has 27.3.1' });
  assert.deepEqual(hostFit(['xcode>=27.0', 'xcode=27.3.1'], ['27.2']), { status: 'unmet', reason: 'needs xcode=27.3.1, has 27.2' });
  assert.deepEqual(hostFit(['xcode>=27.3'], undefined), { status: 'unknown', reason: 'xcode unknown' });
  assert.deepEqual(hostFit([], undefined), { status: 'met' });
  assert.deepEqual(hostFit([], []), { status: 'met' });
});

// --- The - requires: bullet ---

const withRequires = (value: string): string => ledgerText({ slug: 'needs-xcode', main: '/repos/app' }).replace('- worktree: <path>', `- worktree: <path>\n- requires: ${value}`);

test('a - requires: bullet reads into the record and the ledger, and renders back as written', () => {
  const markdown = withRequires('xcode>=27.3, xcode=27.3.1');
  const record = parseRecord(markdown);
  assert.deepEqual(record.requires, ['xcode>=27.3', 'xcode=27.3.1']);
  assert.ok(!record.notes.some((line) => line.includes('requires')), JSON.stringify(record.notes));
  assert.match(renderRecord(record), /^- requires: xcode>=27\.3, xcode=27\.3\.1$/m);
  assert.deepEqual(parseRecord(renderRecord(record)), record);
  assert.deepEqual(parseLedger(markdown).location.requires, ['xcode>=27.3', 'xcode=27.3.1']);
});

test('a - requires: bullet with a placeholder is no field, and its line stays in the notes', () => {
  const markdown = withRequires('<xcode>=27.3>');
  const record = parseRecord(markdown);
  assert.equal(record.requires, undefined);
  assert.equal(record.badRequires, undefined);
  assert.ok(record.notes.includes('- requires: <xcode>=27.3>'));
  assert.deepEqual([parseLedger(markdown).location.requires, parseLedger(markdown).location.badRequires], [undefined, undefined]);
});

test('a - requires: bullet that does not read is kept as written, so that the task fails closed, and renders back the same', () => {
  for (const value of ['xcode >= 27.3', 'Xcode>=27.3', 'xcode>=27.3,', 'swift>=6', 'xcode>=27.3, swift>=6']) {
    const markdown = withRequires(value);
    const record = parseRecord(markdown);
    assert.deepEqual([record.requires, record.badRequires], [undefined, value], value);
    assert.ok(!record.notes.some((line) => line.includes('requires')), value);
    assert.ok(renderRecord(record).split('\n').includes(`- requires: ${value}`), value);
    assert.deepEqual(parseRecord(renderRecord(record)), record, value);
    const { location } = parseLedger(renderRecord(record));
    assert.deepEqual([location.requires, location.badRequires], [undefined, value], value);
  }
});

test('a task record keeps a - requires: line that does not read only as such a line', () => {
  const record: TaskRecord = { ...parseRecord(ledgerText({ slug: 'needs-xcode', main: '/repos/app' })), badRequires: 'xcode >= 27.3' };
  assert.equal(validateRecord(record).badRequires, 'xcode >= 27.3');
  for (const badRequires of ['xcode>=27.3', '', '<placeholder>', 'two\nlines', 27]) {
    assert.throws(() => validateRecord({ ...record, badRequires }), Failure, JSON.stringify(badRequires));
  }
});

/** `markdown` with each of `values` as a `- requires:` line, in order. */
const withRequiresLines = (values: string[]): string =>
  ledgerText({ slug: 'needs-xcode', main: '/repos/app' }).replace('- worktree: <path>', ['- worktree: <path>', ...values.map((value) => `- requires: ${value}`)].join('\n'));

test('a - requires: line that only starts like a placeholder, or a second - requires: line, fails closed, in the ledger, the record and its Markdown', () => {
  const cases: [string[], { requires?: string[]; badRequires?: string }][] = [
    [['<oops'], { badRequires: '<oops' }],
    [['xcode>=27.3', 'xcode>=27.4'], { requires: ['xcode>=27.3'], badRequires: 'xcode>=27.4' }],
    [['xcode>=27.3', 'xcode >= 27.4'], { requires: ['xcode>=27.3'], badRequires: 'xcode >= 27.4' }],
    [['xcode>=27.3', '<oops'], { requires: ['xcode>=27.3'], badRequires: '<oops' }],
    [['xcode >= 27.3', 'xcode>=27.4'], { badRequires: 'xcode >= 27.3' }],
    [['<xcode>=27.3>', 'xcode>=27.4'], { requires: ['xcode>=27.4'] }],
    [['', 'xcode>=27.4'], { requires: ['xcode>=27.4'] }],
    [[''], {}],
  ];
  for (const [values, expected] of cases) {
    const markdown = withRequiresLines(values);
    const pick = ({ requires, badRequires }: { requires?: string[]; badRequires?: string }) => ({ ...(requires === undefined ? {} : { requires }), ...(badRequires === undefined ? {} : { badRequires }) });
    assert.deepEqual(pick(parseLedger(markdown).location), expected, `ledger of ${JSON.stringify(values)}`);
    const record = parseRecord(markdown);
    assert.deepEqual(pick(record), expected, `record of ${JSON.stringify(values)}`);
    assert.deepEqual(parseRecord(renderRecord(record)), record, `round trip of ${JSON.stringify(values)}`);
    assert.deepEqual(pick(parseLedger(renderRecord(record)).location), expected, `rendered ledger of ${JSON.stringify(values)}`);
  }
});

test('a task record with requires holds a list of one or more requirements', () => {
  const record: TaskRecord = { ...parseRecord(ledgerText({ slug: 'needs-xcode', main: '/repos/app' })), requires: ['xcode>=27.3'] };
  assert.deepEqual(validateRecord(record).requires, ['xcode>=27.3']);
  for (const requires of [[], ['swift>=6'], 'xcode>=27.3', [27]]) {
    assert.throws(() => validateRecord({ ...record, requires }), Failure, JSON.stringify(requires));
  }
});

// --- The commands ---

function setup(t: TestContext) {
  const h = home(t);
  copyFileSync(path.join(REPO, 'ledger.template.md'), path.join(h, '.claude/ledger.template.md'));
  const app = repoFixtures(t, h).addRepo(path.join(h, 'repos/app'));
  return { h, app };
}

const backlogFile = (h: string, main: string, slug: string): string => path.join(storeFolder(h, 'ledger-backlog', main), `${slug}.json`);

function refused(ran: Ran, pattern: RegExp): void {
  assert.notEqual(ran.status, 0, 'the command should fail');
  assert.match(ran.stderr, pattern);
}

/** The row of `slug` that ledger list --json gives. */
async function listedRow(h: string, app: string, slug: string): Promise<Record<string, unknown>> {
  const { tasks } = JSON.parse(ok(await runInProcess(h, app, 'list', '--json'))) as { tasks: Record<string, unknown>[] };
  return tasks.find((task) => task.slug === slug) ?? assert.fail(`ledger list --json has no ${slug}`);
}

test('ledger task new --requires writes each requirement on the - requires: line, and list --json gives them', async (t) => {
  const { h, app } = setup(t);
  ok(await runInProcess(h, app, 'task', 'new', 'needs-xcode', '--requires', 'xcode>=27.3', '--requires', 'xcode=27.3.1'));
  assert.match(readLedgerFile(backlogFile(h, app, 'needs-xcode')), /^- requires: xcode>=27\.3, xcode=27\.3\.1$/m);
  assert.deepEqual((await listedRow(h, app, 'needs-xcode')).requires, ['xcode>=27.3', 'xcode=27.3.1']);
});

test('a task with no requirements has no - requires: line and no requires in its JSON', async (t) => {
  const { h, app } = setup(t);
  ok(await runInProcess(h, app, 'task', 'new', 'plain'));
  assert.doesNotMatch(readLedgerFile(backlogFile(h, app, 'plain')), /requires/);
  assert.equal('requires' in (await listedRow(h, app, 'plain')), false);
});

test('ledger task new refuses a requirement that does not read, and writes no ledger', async (t) => {
  const { h, app } = setup(t);
  refused(await runInProcess(h, app, 'task', 'new', 'needs-swift', '--requires', 'swift>=6'), /only xcode/);
  refused(await runInProcess(h, app, 'task', 'new', 'needs-swift', '--requires', 'xcode>27'), /xcode>=27\.3/);
  assert.equal(existsSync(backlogFile(h, app, 'needs-swift')), false);
});

test('ledger task requires sets the requirements of a task, and clears them when none is given', async (t) => {
  const { h, app } = setup(t);
  ok(await runInProcess(h, app, 'task', 'new', 'needs-xcode', '--requires', 'xcode>=27.0'));
  const file = backlogFile(h, app, 'needs-xcode');

  assert.equal(ok(await runInProcess(h, app, 'task', 'requires', 'needs-xcode', 'xcode>=27.3', 'xcode=27.3.1')), 'needs-xcode requires xcode>=27.3, xcode=27.3.1.\n');
  assert.match(readLedgerFile(file), /^- requires: xcode>=27\.3, xcode=27\.3\.1$/m);
  assert.deepEqual(JSON.parse(ok(await runInProcess(h, app, 'task', 'requires', 'needs-xcode', 'xcode>=27.4', '--json'))), { ok: true, slug: 'needs-xcode', requires: ['xcode>=27.4'] });

  assert.equal(ok(await runInProcess(h, app, 'task', 'requires', 'needs-xcode')), 'needs-xcode requires nothing.\n');
  assert.doesNotMatch(readLedgerFile(file), /requires/);
});

test('ledger task requires refuses a requirement that does not read, and changes nothing', async (t) => {
  const { h, app } = setup(t);
  ok(await runInProcess(h, app, 'task', 'new', 'needs-xcode', '--requires', 'xcode>=27.3'));
  const file = backlogFile(h, app, 'needs-xcode');
  const before = readFileSync(file, 'utf8');
  refused(await runInProcess(h, app, 'task', 'requires', 'needs-xcode', 'xcode>=27.4', 'swift>=6'), /only xcode/);
  assert.equal(readFileSync(file, 'utf8'), before);
});

test('ledger task requires replaces a - requires: line that does not read', async (t) => {
  const { h, app } = setup(t);
  ok(await runInProcess(h, app, 'task', 'new', 'needs-xcode'));
  const file = backlogFile(h, app, 'needs-xcode');
  writeLedgerFile(file, readLedgerFile(file).replace('- kind: code', '- kind: code\n- requires: xcode >= 27.3'));
  assert.equal(parseLedger(readLedgerFile(file)).location.badRequires, 'xcode >= 27.3');
  ok(await runInProcess(h, app, 'task', 'requires', 'needs-xcode', 'xcode>=27.3'));
  const { location } = parseLedger(readLedgerFile(file));
  assert.deepEqual([location.requires, location.badRequires], [['xcode>=27.3'], undefined]);
});

test('ledger task requires replaces every - requires: line, a second one too', async (t) => {
  const { h, app } = setup(t);
  ok(await runInProcess(h, app, 'task', 'new', 'needs-xcode'));
  const file = backlogFile(h, app, 'needs-xcode');
  writeLedgerFile(file, readLedgerFile(file).replace('- kind: code', '- kind: code\n- requires: xcode>=27.3\n- requires: xcode>=27.4'));
  assert.equal(parseLedger(readLedgerFile(file)).location.badRequires, 'xcode>=27.4');
  ok(await runInProcess(h, app, 'task', 'requires', 'needs-xcode', 'xcode>=27.5'));
  assert.deepEqual(readLedgerFile(file).split('\n').filter((line) => line.startsWith('- requires:')), ['- requires: xcode>=27.5']);
  ok(await runInProcess(h, app, 'task', 'requires', 'needs-xcode'));
  assert.doesNotMatch(readLedgerFile(file), /requires/);
});

test('ledger task requires replaces or clears every - requires: line, three of them too', async (t) => {
  for (const given of [['xcode>=27.6'], []]) {
    const { h, app } = setup(t);
    ok(await runInProcess(h, app, 'task', 'new', 'needs-xcode'));
    const file = backlogFile(h, app, 'needs-xcode');
    writeLedgerFile(file, readLedgerFile(file).replace('- kind: code', '- kind: code\n- requires: xcode>=27.3\n- requires: xcode>=27.4\n- requires: xcode>=27.5'));

    assert.deepEqual(JSON.parse(ok(await runInProcess(h, app, 'task', 'requires', 'needs-xcode', ...given, '--json'))).requires, given);

    const lines = readLedgerFile(file).split('\n').filter((line) => line.includes('requires'));
    assert.deepEqual(lines, given.map((requirement) => `- requires: ${requirement}`), JSON.stringify(given));
  }
});

test('ledger task new refuses a requirement that does not read before it creates a SQLite store', async (t) => {
  const { h, app } = setup(t);
  writeFileSync(path.join(h, '.claude/ledger-settings.json'), JSON.stringify({ storage: 'sqlite' }));
  refused(await runInProcess(h, app, 'task', 'new', 'needs-swift', '--requires', 'swift=6'), /only xcode/);
  assert.equal(existsSync(path.join(h, '.claude/ledgers.db')), false, 'ledgers.db was created');
});

test('ledger task requires --help says ledger go checks the Xcode versions this machine has now, not its host record', async (t) => {
  const { h, app } = setup(t);
  const help = (await runInProcess(h, app, 'task', 'requires', '--help')).stdout.replace(/\s+/g, ' ');
  assert.match(help, /Xcode versions this machine has now/);
  assert.doesNotMatch(help, /ledger go refuses with exit 6 on a machine whose host record/);
  assert.match(help, /ranks this machine last/);
  assert.doesNotMatch(help, /leaves out a machine whose host record fails it/);
});

test('ledger go --help says the Xcode versions this machine has now decide, not its stored host record', async (t) => {
  const { h, app } = setup(t);
  const help = (await runInProcess(h, app, 'go', '--help')).stdout.replace(/\s+/g, ' ');
  assert.match(help, /Xcode versions this machine has now/);
  assert.doesNotMatch(help, /host record of this machine fails/);
});
