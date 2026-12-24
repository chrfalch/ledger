import assert from 'node:assert/strict';
import test from 'node:test';
import type { FeedEvent } from '../server/activity.js';
import { dayLabel, groupActivity } from './activityGroups.js';

const now = +new Date(2026, 11, 24, 9, 30);
let key = 0;
const event = (at: Date | number, task: string, text: string, fold?: string, space = 'garden'): FeedEvent =>
  ({ key: 'e' + ++key, at: +at, space, task, title: 'Task ' + task, text, mark: 'plain', ...(fold && { fold }) });
const shape = (events: FeedEvent[]) => groupActivity(events, now).map(day => [day.label, ...day.groups.map(group =>
  [group.space + '/' + group.task, ...group.entries.map(entry => entry.text + (entry.earlier.length ? ' +' + entry.earlier.length : ''))])]);

test('a day ends at local midnight', () => {
  assert.equal(dayLabel(+new Date(2026, 11, 24, 0, 0), now), 'Today');
  assert.equal(dayLabel(+new Date(2026, 11, 23, 23, 59, 59, 999), now), 'Yesterday');
  assert.equal(dayLabel(+new Date(2026, 11, 23), now), 'Yesterday');
  assert.match(dayLabel(+new Date(2026, 11, 22, 23, 59), now), /22/);
  // A clock that is a little behind never makes a new day.
  assert.equal(dayLabel(now + 60_000, now), 'Today');
  assert.equal(dayLabel(+new Date(2026, 11, 25, 1), now), 'Today');
});

test('older days have a date, with the year only when it differs', () => {
  assert.doesNotMatch(dayLabel(+new Date(2026, 10, 2), now), /2026/);
  assert.match(dayLabel(+new Date(2025, 11, 24), now), /2025/);
  const newYear = +new Date(2027, 0, 1, 8);
  assert.equal(dayLabel(+new Date(2026, 11, 31, 23), newYear), 'Yesterday');
});

test('a day with a clock change is still one day', () => {
  const zone = process.env.TZ;
  process.env.TZ = 'Europe/Oslo';
  try {
    // 25 October 2026 has 25 hours there and 29 March has 23.
    assert.equal(dayLabel(+new Date(2026, 9, 25, 0, 30), +new Date(2026, 9, 26, 0, 10)), 'Yesterday');
    assert.match(dayLabel(+new Date(2026, 9, 24, 23, 50), +new Date(2026, 9, 26, 0, 10)), /24/);
    assert.equal(dayLabel(+new Date(2026, 2, 29, 0, 30), +new Date(2026, 2, 30, 0, 10)), 'Yesterday');
    assert.match(dayLabel(+new Date(2026, 2, 28, 23, 50), +new Date(2026, 2, 30, 0, 10)), /28/);
  } finally {
    if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone;
  }
});

test('events are grouped by day, space and task, with the newest first', () => {
  const at = (hour: number, day = 24) => new Date(2026, 11, day, hour);
  assert.deepEqual(shape([
    event(at(9), 'beds', 'third'), event(at(8), 'pond', 'only'), event(at(7), 'beds', 'second'),
    event(at(7), 'beds', 'elsewhere', undefined, 'shed'), event(at(22, 23), 'beds', 'first'),
  ]), [
    ['Today', ['garden/beds', 'third', 'second'], ['garden/pond', 'only'], ['shed/beds', 'elsewhere']],
    ['Yesterday', ['garden/beds', 'first']],
  ]);
  assert.deepEqual(groupActivity([], now), []);
});

test('repeated noise is one entry with a count, within one task and one day', () => {
  const at = (hour: number, day = 24) => new Date(2026, 11, day, hour);
  const events = [
    event(at(9), 'beds', 'Comments changed', 'comments'), event(at(8), 'beds', 'Checks failed'), event(at(7), 'beds', 'Comments changed', 'comments'),
    event(at(6), 'pond', 'Comments changed', 'comments'), event(at(5), 'beds', 'Checks failed'), event(at(4), 'beds', 'Comments changed', 'comments'),
    event(at(20, 23), 'beds', 'Comments changed', 'comments'),
  ];
  assert.deepEqual(shape(events), [
    ['Today', ['garden/beds', 'Comments changed +2', 'Checks failed', 'Checks failed'], ['garden/pond', 'Comments changed']],
    ['Yesterday', ['garden/beds', 'Comments changed']],
  ]);
  // Every event is still there, also when they came in two pages.
  const count = groupActivity(events, now).flatMap(d => d.groups).flatMap(g => g.entries).reduce((n, e) => n + 1 + e.earlier.length, 0);
  assert.equal(count, events.length);
});
