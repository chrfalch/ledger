import assert from 'node:assert/strict';
import test from 'node:test';
import type { ClaimClock } from '../tools/ledger/claims.js';
import { parseLedger } from '../tools/ledger/format.js';
import { taskStatus, type Place, type Task } from '../tools/ledger/tasks.js';
import { formatWait, waitingOn, waitsFinder } from '../tools/ledger/waiting.js';

const REPO = 'me/app';
const MAIN = '/r/app';
const NOW = '2026-11-24T10:05:00Z';
const CLOCK: ClaimClock = { now: new Date(NOW), expiryMinutes: 60 };
const LIVE_CLAIM = '- claim: session s1 since 2026-11-24T10:00:00Z, active 2026-11-24T10:00:00Z';
const STALE_CLAIM = '- claim: session s1 since 2026-11-24T08:00:00Z, active 2026-11-24T08:00:00Z';
const PARENT_THREAD = ['- thread: mcp:aaaabbbb-1111-2222-3333-444455556666', '- environment: E1'];
const BY_PARENT = '- started by: mcp:aaaabbbb-1111-2222-3333-444455556666@E1';
const CHILD_THREAD = '- thread: mcp:f7040ce6-9d1e-4c4a-8a57-0c3b1e2f9a10';

type Spec = { location?: string[]; children?: string[]; plan?: string[]; next?: string };

function ledgerMd(slug: string, { location = [], children, plan, next = `Next step of ${slug}.` }: Spec = {}): string {
  return [
    `# Task ledger — ${slug}`,
    '',
    '## Goal',
    `Goal of ${slug}.`,
    '',
    '## Location',
    ...location,
    '',
    ...(plan === undefined ? [] : ['## Plan (approved 2026-11-01)', '| # | step | status | owner | note |', '|---|------|--------|-------|------|', ...plan, '']),
    ...(children === undefined ? [] : ['## Children', ...children, '']),
    '## Next step',
    next,
    '',
  ].join('\n');
}

function taskOf(slug: string, place: Place, spec: Spec): Task {
  const ledger = parseLedger(ledgerMd(slug, spec));
  return { slug, repo: REPO, repoKeys: [REPO], main: MAIN, file: `${place}/${REPO}/${slug}`, name: slug, place, status: taskStatus(place, ledger), ledger, mtimeMs: 0, birthtimeMs: 0 };
}

const parentOf = (children: string[], location = PARENT_THREAD): Task => taskOf('epic', 'backlog', { location: [`- main: ${MAIN}`, ...location], children: children.map((slug) => `- ${slug}`) });

/** An active child of epic, started by epic's thread, running in its own thread with a live claim; `location` adds bullets. */
const childOf = (slug: string, { location = [], ...spec }: Spec = {}, place: Place = 'active'): Task =>
  taskOf(slug, place, { ...spec, location: [`- main: ${MAIN}`, '- parent: epic', LIVE_CLAIM, CHILD_THREAD, BY_PARENT, ...location] });

const waitsOf = (children: Task[], parent = parentOf(children.map(({ slug }) => slug))) => waitingOn(parent, [parent, ...children], CLOCK);

test('a live child the parent thread started is a wait, by its own thread cut to 8 characters, and formatWait writes it', () => {
  const waits = waitsOf([childOf('part')]);
  assert.deepEqual(waits, [{ thread: 'f7040ce6', task: 'part', reason: 'Next step of part.' }]);
  assert.equal(formatWait(waits[0]), '⏳ waiting for f7040ce6/part doing Next step of part.');
});

test('a thread id with no mcp: prefix is cut to its first 8 characters', () => {
  const bare = taskOf('part', 'active', { location: [`- main: ${MAIN}`, '- parent: epic', LIVE_CLAIM, '- thread: 0123456789abcdef', BY_PARENT] });
  assert.equal(waitsOf([bare])[0]?.thread, '01234567');
});

test('an open question is the reason before a plan step, a next step and a stage', () => {
  const child = childOf('part', { location: ['- question: open since 2026-11-24T10:01:00.000Z', '- stage: build'], plan: ['| 1 | write the tests | in progress | opus | |'] });
  assert.equal(waitsOf([child])[0]?.reason, 'asking a question');
});

test('the plan step in progress is the reason before the next step and the stage', () => {
  const child = childOf('part', { location: ['- stage: build'], plan: ['| 1 | write the tests | done | opus | |', '| 2 | implement   the  parser | in progress | opus | |'] });
  assert.equal(waitsOf([child])[0]?.reason, 'step 2: implement the parser');
});

test('with every plan step finished the next step is the reason', () => {
  const child = childOf('part', { location: ['- stage: review'], plan: ['| 1 | write the tests | done | opus | |'] });
  assert.equal(waitsOf([child])[0]?.reason, 'Next step of part.');
});

test('with no plan step and no next step the stage is the reason, the first of its kind when none is written', () => {
  assert.equal(waitsOf([childOf('part', { location: ['- stage: verify'], next: '' })])[0]?.reason, 'verify');
  assert.equal(waitsOf([childOf('part', { next: '' })])[0]?.reason, 'plan');
});

test('the reason has its whitespace collapsed and is cut to 80 characters with an ellipsis', () => {
  const long = `Run   the full\tsuite ${'and more '.repeat(20)}`;
  const { reason } = waitsOf([childOf('part', { next: long })])[0] ?? assert.fail('no wait');
  assert.equal(reason.length, 80);
  assert.ok(reason.endsWith('…'), reason);
  assert.ok(reason.startsWith('Run the full suite and more'), reason);
  assert.equal(waitsOf([childOf('part', { next: 'Short  and\tsweet ' })])[0]?.reason, 'Short and sweet');
});

test('no wait for a child that is parked, done, waiting on its PR or blocked', () => {
  for (const status of ['parked 2026-11-24 — later', 'done 2026-11-24', 'waiting 2026-11-24 — PR #3', 'blocked 2026-11-24 — needs a key']) {
    assert.deepEqual(waitsOf([childOf('part', { location: [`- status: ${status}`] })]), [], status);
  }
});

test('no wait for a child in the backlog or retired', () => {
  assert.deepEqual(waitsOf([childOf('part', {}, 'backlog')]), []);
  assert.deepEqual(waitsOf([childOf('part', {}, 'archive')]), []);
});

test('no wait for a child whose claim is stale or released', () => {
  const stale = taskOf('part', 'active', { location: [`- main: ${MAIN}`, '- parent: epic', STALE_CLAIM, CHILD_THREAD, BY_PARENT] });
  assert.deepEqual(waitsOf([stale]), []);
  const released = taskOf('part', 'active', { location: [`- main: ${MAIN}`, '- parent: epic', CHILD_THREAD, BY_PARENT] });
  assert.deepEqual(waitsOf([released]), []);
});

test('no wait for a child another thread or environment started, or none recorded', () => {
  const by = (line: string | undefined): Task =>
    taskOf('part', 'active', { location: [`- main: ${MAIN}`, '- parent: epic', LIVE_CLAIM, CHILD_THREAD, ...(line === undefined ? [] : [line])] });
  assert.deepEqual(waitsOf([by('- started by: mcp:other-thread@E1')]), []);
  assert.deepEqual(waitsOf([by('- started by: mcp:aaaabbbb-1111-2222-3333-444455556666@E2')]), []);
  assert.deepEqual(waitsOf([by(undefined)]), []);
});

test('a child whose started by has the new form, naming the parent by repo key and slug, is a wait as the old form is', () => {
  const child = childOf('part', { location: [] });
  const newForm = taskOf('part', 'active', {
    location: [`- main: ${MAIN}`, '- parent: epic', LIVE_CLAIM, CHILD_THREAD, `- started by: ${REPO}/epic mcp:aaaabbbb-1111-2222-3333-444455556666@E1`],
  });
  assert.deepEqual(waitsOf([newForm]), waitsOf([child]));
  assert.equal(waitsOf([newForm]).length, 1);
});

test('a child whose ledger has no parent line is a wait when its started by of the old form names the parent thread', () => {
  const orphan = taskOf('part', 'active', { location: [`- main: ${MAIN}`, LIVE_CLAIM, CHILD_THREAD, BY_PARENT] });
  assert.deepEqual(waitsOf([orphan]).map(({ task }) => task), ['part']);
});

test('no wait for a child with no thread of its own yet', () => {
  const child = taskOf('part', 'active', { location: [`- main: ${MAIN}`, '- parent: epic', LIVE_CLAIM, BY_PARENT] });
  assert.deepEqual(waitsOf([child]), []);
});

test("no wait for a child that runs in the parent's own thread", () => {
  const child = taskOf('part', 'active', { location: [`- main: ${MAIN}`, '- parent: epic', LIVE_CLAIM, ...PARENT_THREAD, BY_PARENT] });
  assert.deepEqual(waitsOf([child]), []);
});

test('no wait for a task the parent does not list, nor for a parent with no thread', () => {
  const child = childOf('part');
  assert.deepEqual(waitsOf([child], parentOf([])), []);
  assert.deepEqual(waitsOf([child], parentOf(['part'], [])), []);
});

test('two live children are two waits, by child slug', () => {
  const waits = waitsOf([childOf('zeta'), childOf('alpha')], parentOf(['zeta', 'alpha']));
  assert.deepEqual(
    waits.map(formatWait),
    ['⏳ waiting for f7040ce6/alpha doing Next step of alpha.', '⏳ waiting for f7040ce6/zeta doing Next step of zeta.'],
  );
});

test('no wait for a retired copy of the parent, though its child still runs', () => {
  const archived = taskOf('epic', 'archive', { location: [`- main: ${MAIN}`, ...PARENT_THREAD], children: ['- part'] });
  assert.deepEqual(waitsOf([childOf('part')], archived), []);
});

test('waitsFinder finds for each parent what waitingOn does, the parent at the main of its repo included', () => {
  const parent = parentOf(['part', 'zeta']);
  const tasks = [parent, childOf('part'), childOf('zeta'), childOf('other')];
  assert.deepEqual(waitsFinder(tasks, CLOCK)(parent), waitingOn(parent, tasks, CLOCK));
  assert.equal(waitsFinder(tasks, CLOCK)(parent).length, 2);
});

// `ledger tree run` starts the leaves under a backlog child from the parent's thread (startable in write.ts), so a wait may
// be any task below the parent.

const SUB_THREAD = ['- thread: mcp:5ab5ab5a-1111-2222-3333-444455556666', '- environment: E1'];
const BY_SUB = '- started by: mcp:5ab5ab5a-1111-2222-3333-444455556666@E1';

/** A backlog task below epic that lists `children`, with `location` bullets of its own. */
const midOf = (slug: string, children: string[], location: string[] = []): Task =>
  taskOf(slug, 'backlog', { location: [`- main: ${MAIN}`, ...location], children: children.map((child) => `- ${child}`) });

test('a leaf below a backlog child that the parent thread started is a wait, named by the leaf', () => {
  const parent = parentOf(['sub']);
  const tasks = [parent, midOf('sub', ['mid']), midOf('mid', ['part']), childOf('part')];
  assert.deepEqual(waitingOn(parent, tasks, CLOCK), [{ thread: 'f7040ce6', task: 'part', reason: 'Next step of part.' }]);
});

test('waits at every depth are one list, by slug', () => {
  const parent = parentOf(['zeta', 'sub']);
  const waits = waitingOn(parent, [parent, childOf('zeta'), midOf('sub', ['alpha']), childOf('alpha')], CLOCK);
  assert.deepEqual(waits.map(({ task }) => task), ['alpha', 'zeta']);
});

test('a task below the parent that the thread of a task between them started waits for that thread, not the parent', () => {
  const parent = parentOf(['sub']);
  const sub = midOf('sub', ['part'], SUB_THREAD);
  const part = taskOf('part', 'active', { location: [`- main: ${MAIN}`, '- parent: sub', LIVE_CLAIM, CHILD_THREAD, BY_SUB] });
  const tasks = [parent, sub, part];
  assert.deepEqual(waitingOn(parent, tasks, CLOCK), []);
  assert.deepEqual(waitingOn(sub, tasks, CLOCK).map(({ task }) => task), ['part']);
});

test('a tree that names a task twice, or names a task above it again, gives each wait once', () => {
  const parent = parentOf(['a', 'b']);
  const tasks = [parent, midOf('a', ['part', 'epic']), midOf('b', ['part', 'a']), childOf('part')];
  assert.deepEqual(waitingOn(parent, tasks, CLOCK).map(({ task }) => task), ['part']);
});
