import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { ActivityEntry } from '../../tools/ledger/activity-log.ts';
import type { BoardTask, TaskBoard } from '../../tools/ledger/board.ts';
import {
  ACTIVITY_CAP,
  activityAfter,
  ActivityStore,
  atEnd,
  boardKeys,
  boardRepoOf,
  clampHeight,
  clockTime,
  CONSOLE_MIN_HEIGHT,
  consoleMaxHeight,
  entryLine,
  filteredOut,
  isActivityEntry,
  machineNames,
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

  test('a reconnect hello keeps the entries older than its oldest, so a long list keeps its history', () => {
    const second = (n: number) => new Date(2026, 11, 10, 8, 0, n).toISOString();
    const shown = Array.from({ length: 300 }, (_, i) => entry({ at: second(i), slug: `t${i}` }));
    const later = Array.from({ length: 20 }, (_, i) => entry({ at: second(300 + i), slug: `new${i}` }));
    const hello = [...shown.slice(120), ...later];
    assert.equal(hello.length, 200);
    assert.deepEqual(activityAfter(shown, { type: 'hello', entries: hello }), [...shown, ...later]);
  });

  test('a reconnect hello keeps an entry of the same time as its oldest that it cut off, and no entry twice', () => {
    const [a, b, c] = ['a', 'b', 'c'].map((slug) => entry({ slug }));
    const d = entry({ slug: 'd', at: at(15) });
    assert.deepEqual(activityAfter([a, b, c], { type: 'hello', entries: [b, c, d] }), [a, b, c, d]);
  });

  test('a reconnect hello keeps the cap', () => {
    const second = (n: number) => new Date(2026, 11, 10, 8, 0, n).toISOString();
    const shown = Array.from({ length: ACTIVITY_CAP }, (_, i) => entry({ at: second(i), slug: `t${i}` }));
    const list = activityAfter(shown, { type: 'hello', entries: [entry({ at: second(ACTIVITY_CAP), slug: 'newest' })] });
    assert.equal(list.length, ACTIVITY_CAP);
    assert.equal(list[0].slug, 't1');
    assert.equal(list.at(-1)?.slug, 'newest');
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

type Boards = Record<string, Pick<TaskBoard, 'aliases'> & { tasks: { slug: string }[] }>;

const OLD_KEY = 'github.com/acme/old-ledger';
const boards: Boards = { 'github.com/acme/ledger': { aliases: [OLD_KEY], tasks: [{ slug: 'a' }] }, 'github.com/acme/other': { tasks: [{ slug: 'b' }] } };
const repoOf = boardRepoOf(boards);

describe('boardRepoOf', () => {
  test('a board key is its own board', () => {
    assert.equal(repoOf('github.com/acme/ledger'), 'github.com/acme/ledger');
    assert.equal(repoOf('github.com/acme/other'), 'github.com/acme/other');
  });

  test('an old key of a board is that board', () => {
    assert.equal(repoOf(OLD_KEY), 'github.com/acme/ledger');
  });

  test('a key no board knows stays as it is', () => {
    assert.equal(repoOf('github.com/acme/gone'), 'github.com/acme/gone');
    assert.equal(repoOf('constructor'), 'constructor');
  });

  test('a board key is never taken for another board’s old key', () => {
    const named = boardRepoOf({ 'github.com/acme/new': { aliases: ['github.com/acme/ledger'] }, 'github.com/acme/ledger': {} });
    assert.equal(named('github.com/acme/ledger'), 'github.com/acme/ledger');
  });
});

describe('shownActivity', () => {
  const repo = 'github.com/acme/ledger';
  const entries = [
    entry({ slug: 'a' }),
    entry({ slug: 'b' }),
    entry({ slug: 'a', repo: 'github.com/acme/other' }),
    entry({ slug: 'a', source: 'sync' }),
    entry({ slug: 'a', repo: OLD_KEY }),
  ];

  test('with the filter on, only the selected task of this repo, under its old key too', () => {
    const shown = shownActivity(entries, { repo, selected: 'a', onlySelected: true, repoOf });
    assert.deepEqual(shown, [entries[0], entries[3], entries[4]]);
  });

  test('with the filter off, every entry', () => {
    assert.equal(shownActivity(entries, { repo, selected: 'a', onlySelected: false, repoOf }), entries);
  });

  test('with nothing selected, every entry, filter or not', () => {
    assert.equal(shownActivity(entries, { repo, selected: undefined, onlySelected: true, repoOf }), entries);
  });
});

describe('entryLine', () => {
  const repo = 'github.com/acme/ledger';

  test('a command that worked', () => {
    assert.deepEqual(entryLine(entry(), repo, repoOf), {
      time: '14:03:11',
      repo: undefined,
      slug: 'activity-console',
      action: 'notes stage',
      sync: false,
      failed: false,
      result: 'ok',
    });
  });

  test('names the repo only when it is not the one shown, by its board', () => {
    assert.equal(entryLine(entry({ repo: 'github.com/acme/other' }), repo, repoOf).repo, 'github.com/acme/other');
    assert.equal(entryLine(entry({ repo: OLD_KEY }), repo, repoOf).repo, undefined);
    assert.equal(entryLine(entry({ repo: OLD_KEY }), 'github.com/acme/other', repoOf).repo, 'github.com/acme/ledger');
  });

  test('a failed command carries its result', () => {
    const line = entryLine(entry({ exit: 2, result: 'not found or refused' }), repo, repoOf);
    assert.equal(line.failed, true);
    assert.equal(line.result, 'not found or refused');
  });

  test('a sync names the machine it came from, when known', () => {
    assert.deepEqual(
      [entryLine(entry({ source: 'sync', host: 'studio' }), repo, repoOf), entryLine(entry({ source: 'sync' }), repo, repoOf)].map(({ sync, action }) => ({ sync, action })),
      [
        { sync: true, action: '⇣ sync from studio' },
        { sync: true, action: '⇣ sync' },
      ],
    );
  });
});

describe('machineNames', () => {
  const machines = [{ host: 'chrfalch-mbp', shortName: 'MBPM4' }, { host: 'chrfalch-mini' }];

  test('a machine goes by its short name', () => {
    assert.equal(machineNames(machines)('chrfalch-mbp'), 'MBPM4');
  });

  test('a machine without a short name, or not listed, goes by its host label', () => {
    assert.equal(machineNames(machines)('chrfalch-mini'), 'chrfalch-mini');
    assert.equal(machineNames(machines)('studio'), 'studio');
    assert.equal(machineNames()('studio'), 'studio');
  });

  test('a changed list gives the names it holds now', () => {
    assert.equal(machineNames([{ host: 'chrfalch-mbp', shortName: 'Air' }])('chrfalch-mbp'), 'Air');
    assert.equal(machineNames([{ host: 'chrfalch-mbp' }])('chrfalch-mbp'), 'chrfalch-mbp');
  });
});

describe('entryLine names the machine', () => {
  const repo = 'github.com/acme/ledger';
  const named = machineNames([{ host: 'chrfalch-mbp', shortName: 'MBPM4' }, { host: 'chrfalch-mini', shortName: 'Mini' }]);

  test('of a command, by its short name, else its host label', () => {
    assert.equal(entryLine(entry({ host: 'chrfalch-mbp' }), repo, repoOf, named).machine, 'MBPM4');
    assert.equal(entryLine(entry({ host: 'studio' }), repo, repoOf, named).machine, 'studio');
  });

  test('of a sync, in its action alone', () => {
    const line = entryLine(entry({ source: 'sync', host: 'chrfalch-mini' }), repo, repoOf, named);
    assert.equal(line.action, '⇣ sync from Mini');
    assert.equal('machine' in line, false);
  });

  test('not at all when the entry names none', () => {
    assert.equal('machine' in entryLine(entry(), repo, repoOf, named), false);
    assert.equal(entryLine(entry({ source: 'sync' }), repo, repoOf, named).action, '⇣ sync');
  });

  test('by the names of the machines held now', () => {
    const renamed = machineNames([{ host: 'chrfalch-mbp', shortName: 'Air' }]);
    assert.equal(entryLine(entry({ host: 'chrfalch-mbp' }), repo, repoOf, renamed).machine, 'Air');
    assert.equal(entryLine(entry({ source: 'sync', host: 'chrfalch-mbp' }), repo, repoOf, renamed).action, '⇣ sync from Air');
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
  const keys = boardKeys(boards);

  test('the task is on its repo board', () => {
    assert.equal(onBoard(entry({ slug: 'a' }), keys, repoOf), true);
  });

  test('the task of an entry under an old key of its repo is on that repo’s board', () => {
    assert.equal(onBoard(entry({ slug: 'a', repo: OLD_KEY }), keys, repoOf), true);
  });

  test('a task no board holds, or of a repo not served', () => {
    assert.equal(onBoard(entry({ slug: 'gone' }), keys, repoOf), false);
    assert.equal(onBoard(entry({ slug: 'a', repo: 'github.com/acme/other' }), keys, repoOf), false);
    assert.equal(onBoard(entry({ slug: 'a', repo: 'github.com/acme/unknown' }), keys, repoOf), false);
  });

  test('a repo and slug that only run together are not mistaken for another task', () => {
    const tricky: Boards = { 'github.com/acme/led': { tasks: [{ slug: 'ger a' }] } };
    assert.equal(onBoard(entry({ slug: 'a' }), boardKeys(tricky), boardRepoOf(tricky)), false);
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
