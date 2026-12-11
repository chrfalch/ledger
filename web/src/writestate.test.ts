import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { pendingKey, sectionView, settledKeys, waitAfter, type Pending, type WriteState } from './writestate.ts';

type Task = { slug: string; status: string };
type Section = 'waits' | 'children';

const shows = (task: Task, expected: string) => task.status === expected;
const tasks: Task[] = [
  { slug: 'a', status: 'parked' },
  { slug: 'b', status: 'active' },
];

const pendingOf = (...writes: Pending<Section, string>[]) => new Map(writes.map((p) => [pendingKey(p.slug, p.section), p]));
const failure = { outcome: 'refused' as const, status: 422, error: 'No.' };

describe('settledKeys', () => {
  test('the writes the board shows end their wait; one it does not show, or whose task is not on the board, waits on', () => {
    const pending = pendingOf(
      { slug: 'a', section: 'waits', expected: 'parked' },
      { slug: 'b', section: 'waits', expected: 'parked' },
      { slug: 'gone', section: 'waits', expected: 'parked' },
    );
    assert.deepEqual(settledKeys(pending, tasks, shows), [pendingKey('a', 'waits')]);
  });
});

describe('sectionView', () => {
  const view = (state: WriteState<Section, string>, slug: string | undefined = 'b', section: Section = 'waits') => sectionView(state, tasks, shows, slug, section);

  test('nothing to show and nothing held with no write', () => {
    assert.deepEqual(view({ pending: new Map() }), { held: false, status: undefined });
  });

  test('a running write holds every section of every task, and shows as running only in its own section of its task', () => {
    const running = { slug: 'b', section: 'waits' as const };
    assert.deepEqual(view({ running, pending: new Map() }), { held: true, status: 'running' });
    assert.deepEqual(view({ running, pending: new Map() }, 'b', 'children'), { held: true, status: undefined });
    assert.deepEqual(view({ running, pending: new Map() }, 'a'), { held: true, status: undefined });
  });

  test('a write the board does not show yet holds its section of its task, and shows as pending', () => {
    const pending = pendingOf({ slug: 'b', section: 'waits', expected: 'parked' });
    assert.deepEqual(view({ pending }), { held: true, status: 'pending' });
    assert.deepEqual(view({ pending }, 'b', 'children'), { held: false, status: undefined });
    assert.deepEqual(view({ pending }, 'a'), { held: false, status: undefined });
  });

  test('a write the board shows holds nothing', () => {
    assert.deepEqual(view({ pending: pendingOf({ slug: 'b', section: 'waits', expected: 'active' }) }), { held: false, status: undefined });
  });

  test('a notice shows in its own section only, and gives way to a write running or pending there', () => {
    const notice = { section: 'waits' as const, failure };
    assert.deepEqual(view({ pending: new Map(), notice }), { held: false, status: notice });
    assert.deepEqual(view({ pending: new Map(), notice }, 'b', 'children'), { held: false, status: undefined });
    assert.deepEqual(view({ pending: pendingOf({ slug: 'b', section: 'waits', expected: 'parked' }), notice }).status, 'pending');
    assert.deepEqual(view({ running: { slug: 'b', section: 'waits' }, pending: new Map(), notice }).status, 'running');
  });

  test('a failure that changed something holds its section until the board shows the change, and shows its error meanwhile', () => {
    const pending = pendingOf({ slug: 'b', section: 'waits', expected: 'parked', failed: true });
    const notice = { section: 'waits' as const, failure };
    assert.deepEqual(view({ pending, notice }), { held: true, status: notice });
    assert.deepEqual(view({ pending }), { held: true, status: 'pending' }, 'a dismissed error leaves the wait');
    assert.deepEqual(view({ pending: pendingOf({ slug: 'b', section: 'waits', expected: 'active', failed: true }), notice }), { held: false, status: notice });
  });

  test('no task shown: held only by a running write', () => {
    const none = (state: WriteState<Section, string>) => sectionView(state, tasks, shows, undefined, 'waits');
    assert.deepEqual(none({ pending: pendingOf({ slug: 'b', section: 'waits', expected: 'parked' }) }), { held: false, status: undefined });
    assert.deepEqual(none({ running: { slug: 'b', section: 'waits' }, pending: new Map() }), { held: true, status: undefined });
  });
});

describe('waitAfter', () => {
  test('a write that went through waits for what it expects', () => {
    assert.deepEqual(waitAfter({ outcome: 'ok', data: {} }, 'parked'), { expected: 'parked' });
  });

  test('a failure waits for nothing, unless it changed something, which it then waits for as failed', () => {
    assert.equal(waitAfter(failure, 'parked'), undefined);
    assert.deepEqual(waitAfter({ ...failure, changed: 'active' }, 'parked'), { expected: 'active', failed: true });
  });
});
