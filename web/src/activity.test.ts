import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { ActivityEntry } from '../../tools/ledger/activity-log.ts';
import type { BoardTask } from '../../tools/ledger/board.ts';
import {
  ACTIVITY_CAP,
  activityAfter,
  ActivityStore,
  atEnd,
  boardKeys,
  clampHeight,
  clockTime,
  CONSOLE_MIN_HEIGHT,
  consoleMaxHeight,
  entryLine,
  filteredOut,
  isActivityEntry,
  onBoard,
  readConsolePrefs,
  shownActivity,
  startsDay,
  unseenCount,
  type ViewFilters,
} from './activity.ts';

const at = (hours: number, minutes = 0, seconds = 0, day = 10) => new Date(2026, 11, day, hours, minutes, seconds).toISOString();

const entry = (overrides: Partial<ActivityEntry> = {}): ActivityEntry => ({
  v: 1,
  at: at(14, 3, 11),
  repo: 'github.com/acme/ledger',
  slug: 'activity-console',
  source: 'command',
  command: 'notes stage',
  exit: 0,
  result: 'ok',
  ...overrides,
});

describe('isActivityEntry', () => {
  test('takes a whole entry, with or without a host', () => {
    assert.equal(isActivityEntry(entry()), true);
    assert.equal(isActivityEntry(entry({ source: 'sync', host: 'studio' })), true);
  });

  test('turns away what is not an entry', () => {
    const { slug: _slug, ...noSlug } = entry();
    for (const value of [
      null,
      'entry',
      [],
      noSlug,
      { ...entry(), v: 2 },
      { ...entry(), source: 'push' },
      { ...entry(), exit: '0' },
      { ...entry(), at: 'yesterday' },
      { ...entry(), host: 7 },
      { ...entry(), slug: '' },
    ]) {
      assert.equal(isActivityEntry(value), false, JSON.stringify(value));
    }
  });
});

describe('activityAfter', () => {
  test('hello replaces the list, so a reconnect brings no duplicates', () => {
    const before = [entry({ slug: 'a' }), entry({ slug: 'b' })];
    const resent = [entry({ slug: 'a' }), entry({ slug: 'b' }), entry({ slug: 'c' })];
    assert.deepEqual(activityAfter(before, { type: 'hello', entries: resent }), resent);
  });

  test('a hello without activity, from an older server, empties the list', () => {
    assert.deepEqual(activityAfter([entry()], { type: 'hello', entries: undefined }), []);
    assert.deepEqual(activityAfter([entry()], { type: 'hello', entries: 'nope' }), []);
  });

  test('hello drops the malformed entries and keeps the rest in order', () => {
    const entries = [entry({ slug: 'a' }), { v: 1 }, entry({ slug: 'b' })];
    assert.deepEqual(
      activityAfter([], { type: 'hello', entries }).map((e) => e.slug),
      ['a', 'b'],
    );
  });

  test('an entry goes at the end', () => {
    const list = activityAfter([entry({ slug: 'a' })], { type: 'entry', entry: entry({ slug: 'b' }) });
    assert.deepEqual(
      list.map((e) => e.slug),
      ['a', 'b'],
    );
  });

  test('a malformed entry leaves the list as it was', () => {
    const list = [entry()];
    assert.equal(activityAfter(list, { type: 'entry', entry: { slug: 'x' } }), list);
  });

  test('keeps only the newest entries past the cap', () => {
    const full = Array.from({ length: ACTIVITY_CAP }, (_, i) => entry({ slug: `t${i}` }));
    const list = activityAfter(full, { type: 'entry', entry: entry({ slug: 'newest' }) });
    assert.equal(list.length, ACTIVITY_CAP);
    assert.equal(list[0].slug, 't1');
    assert.equal(list.at(-1)?.slug, 'newest');

    const helloed = activityAfter([], { type: 'hello', entries: [...full, entry({ slug: 'newest' })] });
    assert.equal(helloed.length, ACTIVITY_CAP);
    assert.equal(helloed.at(-1)?.slug, 'newest');
  });
});

describe('shownActivity', () => {
  const repo = 'github.com/acme/ledger';
  const entries = [
    entry({ slug: 'a' }),
    entry({ slug: 'b' }),
    entry({ slug: 'a', repo: 'github.com/acme/other' }),
    entry({ slug: 'a', source: 'sync' }),
  ];

  test('with the filter on, only the selected task of this repo', () => {
    const shown = shownActivity(entries, { repo, selected: 'a', onlySelected: true });
    assert.deepEqual(shown, [entries[0], entries[3]]);
  });

  test('with the filter off, every entry', () => {
    assert.equal(shownActivity(entries, { repo, selected: 'a', onlySelected: false }), entries);
  });

  test('with nothing selected, every entry, filter or not', () => {
    assert.equal(shownActivity(entries, { repo, selected: undefined, onlySelected: true }), entries);
  });
});

describe('entryLine', () => {
  const repo = 'github.com/acme/ledger';

  test('a command that worked', () => {
    assert.deepEqual(entryLine(entry(), repo), {
      time: '14:03:11',
      repo: undefined,
      slug: 'activity-console',
      action: 'notes stage',
      sync: false,
      failed: false,
      result: 'ok',
    });
  });

  test('names the repo only when it is not the one shown', () => {
    assert.equal(entryLine(entry({ repo: 'github.com/acme/other' }), repo).repo, 'github.com/acme/other');
  });

  test('a failed command carries its error', () => {
    const line = entryLine(entry({ exit: 2, result: 'No task named x' }), repo);
    assert.equal(line.failed, true);
    assert.equal(line.result, 'No task named x');
  });

  test('a sync names the machine it came from, when known', () => {
    assert.deepEqual(
      [entryLine(entry({ source: 'sync', host: 'studio' }), repo), entryLine(entry({ source: 'sync' }), repo)].map(({ sync, action }) => ({ sync, action })),
      [
        { sync: true, action: '⇣ sync from studio' },
        { sync: true, action: '⇣ sync' },
      ],
    );
  });
});

describe('clockTime', () => {
  test('pads the local time to HH:MM:SS', () => {
    assert.equal(clockTime(at(9, 5, 7)), '09:05:07');
    assert.equal(clockTime(at(23, 59, 59)), '23:59:59');
  });
});

describe('startsDay', () => {
  const now = new Date(2026, 11, 10, 18);

  test('the first entry starts a day unless it is from today', () => {
    assert.equal(startsDay(at(9), undefined, now), false);
    assert.equal(startsDay(at(9, 0, 0, 9), undefined, now), true);
  });

  test('a later entry starts a day when its day differs from the one before', () => {
    assert.equal(startsDay(at(9), at(8), now), false);
    assert.equal(startsDay(at(0, 0, 1), at(23, 59, 59, 9), now), true);
  });
});

describe('atEnd', () => {
  test('at or within a few pixels of the end', () => {
    assert.equal(atEnd({ scrollTop: 300, scrollHeight: 500, clientHeight: 200 }), true);
    assert.equal(atEnd({ scrollTop: 297, scrollHeight: 500, clientHeight: 200 }), true);
  });

  test('scrolled up to read', () => {
    assert.equal(atEnd({ scrollTop: 100, scrollHeight: 500, clientHeight: 200 }), false);
  });

  test('a list shorter than its box is at its end', () => {
    assert.equal(atEnd({ scrollTop: 0, scrollHeight: 120, clientHeight: 200 }), true);
  });
});

describe('unseenCount', () => {
  const entries = [entry({ at: at(10) }), entry({ at: at(11) }), entry({ at: at(12) })];

  test('counts the entries newer than the newest seen', () => {
    assert.equal(unseenCount(entries, at(10)), 2);
    assert.equal(unseenCount(entries, at(12)), 0);
  });

  test('with nothing seen yet, every entry is new', () => {
    assert.equal(unseenCount(entries, undefined), 3);
  });
});

describe('ActivityStore', () => {
  test('starts empty and keeps its snapshot until something changes', () => {
    const store = new ActivityStore();
    assert.deepEqual(store.entries(), []);
    assert.equal(store.entries(), store.entries());
  });

  test('tells each listener of a change, with the new list', () => {
    const store = new ActivityStore();
    let calls = 0;
    store.subscribe(() => calls++);
    store.receive({ type: 'hello', entries: [entry({ slug: 'a' })] });
    store.receive({ type: 'entry', entry: entry({ slug: 'b' }) });
    assert.equal(calls, 2);
    assert.deepEqual(
      store.entries().map((e) => e.slug),
      ['a', 'b'],
    );
  });

  test('a malformed entry tells nobody', () => {
    const store = new ActivityStore();
    let calls = 0;
    store.subscribe(() => calls++);
    store.receive({ type: 'entry', entry: { slug: 'x' } });
    assert.equal(calls, 0);
  });

  test('stops telling a listener once it unsubscribes', () => {
    const store = new ActivityStore();
    let calls = 0;
    const unsubscribe = store.subscribe(() => calls++);
    unsubscribe();
    store.receive({ type: 'entry', entry: entry() });
    assert.equal(calls, 0);
  });
});

describe('onBoard', () => {
  const keys = boardKeys({ 'github.com/acme/ledger': { tasks: [{ slug: 'a' }] } });

  test('the task is on its repo board', () => {
    assert.equal(onBoard(entry({ slug: 'a' }), keys), true);
  });

  test('a task no board holds, or of a repo not served', () => {
    assert.equal(onBoard(entry({ slug: 'gone' }), keys), false);
    assert.equal(onBoard(entry({ slug: 'a', repo: 'github.com/acme/other' }), keys), false);
  });

  test('a repo and slug that only run together are not mistaken for another task', () => {
    const tricky = boardKeys({ 'github.com/acme/led': { tasks: [{ slug: 'ger a' }] } });
    assert.equal(onBoard(entry({ slug: 'a' }), tricky), false);
  });
});

describe('filteredOut', () => {
  const card = (slug: string, overrides: Partial<BoardTask> = {}) =>
    ({ slug, status: 'active', column: 'active', updated: '2026-12-01', parent: null, children: [], dependsOn: [], pastLimit: false, labels: [], ...overrides }) as BoardTask;
  const tasks = [
    card('parent', { children: [{ slug: 'kid', status: 'active', repo: null }] }),
    card('kid', { parent: { slug: 'parent', elsewhere: false, repo: null }, labels: ['ui'] }),
    card('other', { status: 'parked', column: 'parked' }),
    card('old', { status: 'retired', column: 'retired', pastLimit: true }),
  ];
  const none: ViewFilters = { parent: undefined, status: new Set(), state: new Set(), labels: new Set() };

  test('nothing hides a task with no filter on, but the board leaves out the retired past its limit', () => {
    for (const view of ['board', 'graph', 'tree'] as const) assert.equal(filteredOut(tasks, 'kid', view, none), false, view);
    assert.equal(filteredOut(tasks, 'old', 'board', none), true);
    assert.equal(filteredOut(tasks, 'old', 'tree', none), false);
  });

  test('the column, state and label filters hide it on the board and graph', () => {
    assert.equal(filteredOut(tasks, 'other', 'graph', { ...none, status: new Set(['active']) }), true);
    assert.equal(filteredOut(tasks, 'other', 'board', { ...none, state: new Set(['working']) }), true);
    assert.equal(filteredOut(tasks, 'other', 'board', { ...none, labels: new Set(['ui']) }), true);
    assert.equal(filteredOut(tasks, 'kid', 'board', { ...none, labels: new Set(['ui']) }), false);
  });

  test('"Only <parent>" hides every other task on the board and graph', () => {
    assert.equal(filteredOut(tasks, 'other', 'graph', { ...none, parent: 'parent' }), true);
    assert.equal(filteredOut(tasks, 'kid', 'graph', { ...none, parent: 'parent' }), false);
  });

  test('the tree keeps a parent as context for a child that matches', () => {
    const labels = new Set(['ui']);
    assert.equal(filteredOut(tasks, 'parent', 'tree', { ...none, labels }), false);
    assert.equal(filteredOut(tasks, 'other', 'tree', { ...none, labels }), true);
  });
});

describe('readConsolePrefs', () => {
  test('closed at the default height when nothing is stored', () => {
    const prefs = readConsolePrefs(null);
    assert.equal(prefs.open, false);
    assert.ok(prefs.height >= CONSOLE_MIN_HEIGHT);
  });

  test('reads what was stored', () => {
    assert.deepEqual(readConsolePrefs(JSON.stringify({ open: true, height: 240 })), { open: true, height: 240 });
  });

  test('a broken or partial value falls back field by field', () => {
    const fallback = readConsolePrefs(null);
    assert.deepEqual(readConsolePrefs('{'), fallback);
    assert.deepEqual(readConsolePrefs('null'), fallback);
    assert.deepEqual(readConsolePrefs(JSON.stringify({ open: true, height: 'tall' })), { ...fallback, open: true });
    assert.deepEqual(readConsolePrefs(JSON.stringify({ open: 'yes', height: 300 })), { ...fallback, height: 300 });
  });
});

describe('consoleMaxHeight', () => {
  test('the whole console, bar included, leaves most of the view to the view', () => {
    assert.equal(consoleMaxHeight(600, 40), 380);
  });

  test('is never negative', () => {
    assert.equal(consoleMaxHeight(40, 40), 0);
  });
});

describe('clampHeight', () => {
  test('keeps a height that fits', () => {
    assert.equal(clampHeight(200, 600, 40), 200);
  });

  test('never under the minimum when it fits', () => {
    assert.equal(clampHeight(10, 600, 40), CONSOLE_MIN_HEIGHT);
  });

  test('the list and bar together stay within the cap', () => {
    assert.equal(clampHeight(2000, 600, 40) + 40, 420);
  });

  test('the minimum gives way in a view too short for it', () => {
    assert.equal(clampHeight(200, 140, 40), 58);
  });
});
