import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { runRound, type RoundScope, type Observation } from './engine.js';

const scope: RoundScope = {
  operator: 'test',
  space: 'duty',
  repo: 'demo/app',
  repoId: 'R1',
  parentId: 'week',
  version: 1,
  workflowVersion: 1,
  since: 10,
  priority: 'one',
};
function pr(number: number, extra: Partial<Observation> = {}): Observation {
  return {
    kind: 'pr',
    number,
    event: 'a',
    at: 15,
    author: 'two',
    external: true,
    open: true,
    draft: false,
    head: 'a'.repeat(40),
    ...extra,
  };
}
function setup(t: TestContext, budget = 10) {
  const dir = mkdtempSync(join(tmpdir(), 'rounds-'));
  const file = join(dir, 'fixture.sqlite');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const start = (until = 20) => runRound(file, scope, { action: 'start', owner: 'claude', until, budget });
  const read = () => runRound(file, scope, { action: 'read' });
  const write = (action: string, data: object = {}) =>
    runRound(file, scope, { action, owner: 'claude', generation: 1, ...data });
  const page = (source: string, items: Observation[], data: object = {}) =>
    write('page', { source, items, cursor: null, next: null, ...data });
  start();
  return { file, start, write, read, page };
}

test('partial pages, gaps, bounded reads, duplicates and independent resume', (t) => {
  const { write, read, page, file } = setup(t, 2);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const changes = Array.from({ length: 20 }, (_, i) => pr(i + 1, { taskId: 'task-' + i }));
  page('board', changes, { next: 'page2' });
  const partial = write('page', { source: 'board', cursor: 'page2', gap: 'rate-limit' });
  assert.equal(partial.gap, 'rate-limit');
  assert.equal(partial.sources.board.cursor, 'page2');
  assert.throws(() => page('board', [], { cursor: 'page2' }), /budget/);
  assert.throws(() => write('offer'), /discovery/);
  assert.equal(read().requests, 2);
  write('resume', { budget: 6 });
  assert.throws(() => page('board', []), /cursor/);
  page('board', [pr(20, { taskId: 'task-19' }), pr(21, { taskId: 'task-19' })], { cursor: 'page2' });
  page('issue', [
    pr(99),
    { kind: 'issue', number: 23, event: 'd', at: 14, author: 'three', external: null, open: true },
  ]);
  assert.equal(read().complete, false);
  const view = page('pr', [
    pr(1),
    pr(22, { author: 'one', triage: { observedAt: 15, botPercent: 75, checksPassed: 10 } }),
    pr(24, { external: null }),
    pr(25, { external: false }),
    pr(26, { at: 21 }),
    pr(27, { at: 9 }),
    pr(28, { draft: true }),
  ]);
  assert.equal(view.complete, true);
  assert.equal(view.requests, 5);
  assert.deepEqual(view.drafts, [28]);
  assert.equal(view.queue.length, 23);
  assert.equal(view.queue[0].url, 'https://github.com/demo/app/pull/22');
  assert.equal(view.queue[0].triage?.botPercent, 75);
  assert.equal(view.queue[1].url, 'https://github.com/demo/app/issues/23');
  assert.equal(view.queue[2].reconciliation, 'existing');
  assert.deepEqual(view.queue[21].linked, ['task-19']);
  assert.equal(write('offer').prompt?.number, 22);
});

test('losing a writer or a reply never regenerates a prompt or authorizes effects', (t) => {
  const { start, write, page, read, file } = setup(t);
  assert.throws(() => start(), /Resume/);
  page('pr', [pr(1), pr(2)]);
  page('board', []);
  page('issue', []);
  const first = write('offer').prompt!;
  assert.deepEqual(first.choices, ['Workflow', 'Skip']);
  assert.equal(read().prompt, undefined);
  assert.throws(() => write('offer'), /pending/);
  const answer = { answer: 'Workflow', head: first.head, ticket: first.ticket };
  assert.throws(() => write('answer', { ...answer, head: 'c'.repeat(40) }), /Stale/);
  write('pause');
  assert.throws(() => write('offer'), /paused/);
  write('resume');
  assert.throws(() => write('answer', answer), /Stale/);
  assert.throws(() => write('transfer', { to: 'codex' }), /Confirm/);
  const before = read().queue;
  const next = write('transfer', { to: 'codex', confirmed: true });
  assert.deepEqual(next.queue, before);
  assert.throws(() => write('offer'), /Stale/);
  assert.throws(() => write('answer', answer), /Stale/);
  const successor = (action: string, args: object = {}) =>
    runRound(file, scope, { action, owner: 'codex', generation: next.generation, ...args });
  assert.throws(() => successor('answer', answer), /Stale/);
  const second = successor('offer').prompt!;
  assert.equal(second.number, 2);
  const result = successor('answer', { answer: 'Skip', head: second.head, ticket: second.ticket });
  assert.deepEqual(
    result.queue.map((r) => r.disposition),
    ['pending', 'Skip'],
  );
  assert.equal(successor('offer').prompt, undefined);
  const again = successor('offer', { number: 1 }).prompt!;
  assert.notEqual(again.ticket, first.ticket);
  const yes = successor('answer', { ...answer, ticket: again.ticket });
  assert.equal(yes.authority, 'none');
  assert.deepEqual(
    yes.queue.map((r) => r.disposition),
    ['Workflow', 'Skip'],
  );
  assert.throws(() => successor('answer', { ...answer, ticket: again.ticket }), /Stale/);
});

test('empty repeats are quiet, a draft becoming ready and new head reopen only those PRs', (t) => {
  const { write, start, page } = setup(t);
  page('pr', [pr(1), pr(2, { draft: true }), pr(3, { at: 20 })]);
  page('board', [pr(1, { passive: true }), pr(3, { taskId: 'a', at: 20 }), pr(3, { taskId: 'b', at: 20 })]);
  const before = page('issue', []);
  assert.deepEqual(
    before.queue.map((q) => q.reconciliation),
    ['passive', 'ambiguous'],
  );
  for (let i = 0; i < 2; i++) {
    const { ticket, head } = write('offer').prompt!;
    write('answer', { ticket, head, answer: 'Skip' });
  }
  write('finish');
  assert.equal(start(30).sources.pr.since, 20);
  page('pr', [pr(3, { at: 20 })], { generation: 2 });
  page('board', [pr(1)], { generation: 2 });
  page('issue', [], { generation: 2 });
  assert.equal(write('offer', { generation: 2 }).prompt, undefined);
  write('finish', { generation: 2 });
  start(40);
  page('board', [], { generation: 3 });
  page('issue', [], { generation: 3 });
  const after = page('pr', [pr(2, { at: 31 }), pr(1, { at: 32, head: 'b'.repeat(40) })], { generation: 3 });
  assert.deepEqual(
    after.queue.map((r) => r.disposition),
    ['Skip', undefined, undefined],
  );
  assert.equal(after.queue[2].operation, before.queue[0].operation);
  assert.equal(write('offer', { generation: 3 }).prompt?.number, 2);
});

test('invalid inputs and drift never advance the checkpoint', (t) => {
  const { file, page, read } = setup(t);
  for (const input of [
    pr(2, { event: 'body text' }),
    pr(2, { head: 'x' }),
    pr(2, { triage: { observedAt: 34 } }),
    { ...pr(2), untrusted: 'x' },
    pr(1, { external: false }),
  ]) {
    assert.throws(() => page('pr', [pr(1), input]));
    assert.equal(read().requests, 0);
    assert.deepEqual(read().queue, []);
  }
  assert.throws(() => runRound(file, { ...scope, version: 2 }, { action: 'read' }), /scope/);
  assert.throws(() => runRound(file, { ...scope, operator: 'other' }, { action: 'read' }), /checkpoint/);
  chmodSync(file, 0o644);
  assert.throws(read, /Private/);
});

test('dismissal advances without consent, explicit re-ask is scoped, transfer fences late answers', (t) => {
  const { write, page, read } = setup(t);
  page('issue', []);
  page('pr', [pr(10), pr(11)]);
  page('board', []);
  const a = write('offer').prompt!;
  assert.throws(() => write('dismiss', { ticket: 'missing' }), /Stale/);
  write('dismiss', { ticket: a.ticket });
  const b = write('offer').prompt!;
  assert.equal(b.number, 11);
  write('answer', { answer: 'Skip', head: b.head, ticket: b.ticket });
  assert.equal(write('offer').prompt, undefined);
  const repeat = write('offer', { number: 10 }).prompt!;
  assert.notEqual(repeat.ticket, a.ticket);
  const transfer = write('transfer', { to: 'other', confirmed: true });
  const late = { ticket: repeat.ticket, head: repeat.head, answer: 'Workflow' };
  assert.throws(() => write('answer', late), /Stale/);
  const next = { owner: 'other', generation: transfer.generation };
  assert.throws(() => write('answer', { ...late, ...next }), /Stale/);
  assert.equal(write('offer', next).prompt, undefined);
  assert.deepEqual(
    read().queue.map((e) => e.disposition),
    ['pending', 'Skip'],
  );
});

test('a failed page holds its source and a late arrival enters the next frozen window', (t) => {
  const { page, write, read, start } = setup(t, 3);
  page('issue', []);
  page('pr', [pr(8, { at: 21 })]);
  assert.equal(write('page', { source: 'board', cursor: null, gap: 'clock' }).gap, 'clock');
  assert.throws(() => write('finish'), /discovery/);
  write('resume', { budget: 4 });
  page('board', []);
  assert.deepEqual(read().queue, []);
  write('finish');
  start(30);
  page('pr', [pr(8, { at: 21 })], { generation: 2 });
  page('board', [], { generation: 2 });
  const result = page('issue', [], { generation: 2 });
  assert.equal(result.queue[0].number, 8);
  assert.equal(result.complete, true);
  assert.equal(result.gap, undefined);
});

test('only the complete board inventory establishes current links, old entries cannot seed new work', (t) => {
  const { write, page, start } = setup(t);
  assert.throws(() => page('pr', [pr(9, { taskId: 'forged' })]), /Only board/);
  assert.throws(
    () =>
      page('issue', [
        {
          kind: 'issue',
          number: 9,
          event: 'a',
          at: 15,
          author: 'two',
          external: true,
          open: true,
          passive: true,
        },
      ]),
    /Only board/,
  );
  page('board', [pr(1, { at: 9 }), pr(2, { at: 8, taskId: 'a' }), pr(3, { taskId: 'gone' })]);
  page('issue', []);
  assert.deepEqual(
    page('pr', [pr(2)]).queue.map((r) => r.linked),
    [['a'], ['gone']],
  );
  const { ticket, head } = write('offer').prompt!;
  write('answer', { answer: 'Skip', ticket, head });
  write('finish');
  start(30);
  page('board', [pr(2, { at: 8, taskId: 'b' })], { generation: 2 });
  page('issue', [], { generation: 2 });
  const view = page('pr', [], { generation: 2 });
  assert.deepEqual(
    view.queue.map((r) => [r.reconciliation, r.linked, r.disposition]),
    [
      ['existing', ['b'], 'Skip'],
      ['passive', [], undefined],
    ],
  );
});
