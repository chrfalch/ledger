import assert from 'node:assert/strict';
import test from 'node:test';
import { place, type Waiting } from './order.js';

const day = 86_400_000, now = Date.UTC(2026, 11, 20, 9);
const facts = (lines: number, safe = true) => ({ additions: lines, deletions: 0, ciSafety: safe ? { safe } : { safe, why: 'It changes build files', files: ['package.json'] } }) as Waiting['facts'];
const waiting = (days: number, extra: Partial<Waiting> = {}): Waiting => ({ author: 'sprout', since: now - days * day, ...extra });
const ready = { group: 'ready', why: '', key: 'pr:1:1:ready:1', at: now - 2 * day } as const;
const answered = { group: 'author', why: '', key: 'pr:1:1:reply:1', at: now - 3 * day } as const;
const at = (w: Waiting, reason?: Parameters<typeof place>[1]) => place(w, reason, 'fern', now).at;

test('ready or answered, then the first author, small, unknown, the rest', () => {
  const order = [at(waiting(1), ready), at(waiting(1, { author: 'Fern' })), at(waiting(1, { facts: facts(20) })), at(waiting(1)), at(waiting(1, { facts: facts(900) }))];
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
  assert.equal(new Set(order).size, 5);
  assert.equal(at(waiting(1), answered), order[0]);
  assert.equal(at(waiting(1, { again: 'New commits after you chose Later' })), order[0]);
  assert.ok(at(waiting(0, { again: 'The review bot answered', botAt: now }), { ...ready, group: 'wrong' }) < order[0]);
  // Few lines in a build file are not low risk.
  assert.equal(at(waiting(1, { facts: facts(20, false) })), order[4]);
  // What waits for the author is not ready.
  assert.equal(at(waiting(1, { again: 'The review bot decided after you chose Later' }), { ...ready, group: 'wrong' }), order[3]);
});

test('each step is worth one week, so everything gets its turn and the time of day changes nothing', () => {
  const large = waiting(29, { facts: facts(900) });
  assert.ok(at(large) < at(waiting(0), ready));
  assert.ok(at(waiting(27, { facts: facts(900) })) > at(waiting(0), ready));
  assert.equal(place(large, undefined, 'fern', now + 50 * day).at, at(large));
});

test('each place has one short reason', () => {
  const why = (w: Waiting, reason?: Parameters<typeof place>[1]) => place(w, reason, 'fern', now).why;
  assert.equal(why(waiting(9), ready), 'The review bot said it is ready 2 days ago');
  assert.equal(why(waiting(9), answered), 'The author answered 3 days ago');
  assert.equal(why(waiting(9), { ...answered, key: 'pr:1:1:pushed:1' }), 'The author pushed new commits 3 days ago');
  assert.equal(why(waiting(9, { again: 'New commits after you chose Later' }), answered), 'New commits after you chose Later');
  assert.equal(why(waiting(9, { author: 'Fern' })), 'From Fern, waiting 9 days');
  assert.equal(why(waiting(9, { facts: facts(20) })), 'Small change, waiting 9 days');
  assert.equal(why(waiting(9)), 'Waiting 9 days');
  assert.equal(why(waiting(0)), 'Just arrived');
  assert.equal(why(waiting(0, { facts: facts(20) })), 'Small change, just arrived');
});
