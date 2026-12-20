import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { PrLink } from '../core/pr-requirements.js';
import type { Followed, Observation } from './store.js';
import { quietDelivery } from './quiet.js';

const pr = { forge: 'github.com', repoId: '123', repo: 'example/app', number: 42 } as const;
const link: PrLink = { taskId: 'build', revision: 1, pr, kind: 'delivery', condition: 'merge',
  removed: false, afterCursor: 8, base: 'main' };
const merged: Observation = { at: 100, head: 'a'.repeat(40), base: 'main', draft: false,
  state: 'merged', merged: true, checks: 'unknown', reviews: '1', comments: '1' };
const open: Observation = { ...merged, state: 'open', merged: false };
function event(fields: Partial<Followed> = {}) {
  const record: Followed = { ...pr, standalone: false, tasks: [], active: true,
    observation: merged, gapAt: null, changes: ['state'], ...fields };
  return { cursor: 9, kind: 'observe', task: 'build', body: JSON.stringify(record) };
}

test('a pure expected merge is quiet only on its own task after registration', () => {
  const row = event({ repo: 'renamed/app' });
  assert.equal(quietDelivery(row, [link]), true);
  assert.equal(quietDelivery({ ...row, task: 'other' }, [link]), false);
  assert.equal(quietDelivery({ ...row, cursor: 8 }, [link]), false);
  assert.equal(quietDelivery(row, []), false);
  const variants: Partial<PrLink>[] = [
    { kind: 'tracking', condition: null }, { removed: true }, { base: 'release' },
    { condition: 'approval' }, { pr: { ...pr, repoId: 'other' } }, { pr: { ...pr, number: 43 } },
  ];
  for (const variant of variants) assert.equal(quietDelivery(row, [{ ...link, ...variant }]), false);
});

test('mixed changes, incomplete evidence, closures and gaps stay visible', () => {
  for (const kind of ['issue', 'gap', 'reconnect']) {
    assert.equal(quietDelivery({ ...event(), kind }, [link]), false);
  }
  for (const field of ['head', 'comments', 'base', 'reviews', 'checks']) {
    assert.equal(quietDelivery(event({ changes: ['state', field] }), [link]), false);
  }
  for (const fields of [{ changes: undefined }, { gapAt: 100 }, { active: false },
    { observation: null }, { reopened: true }]) {
    assert.equal(quietDelivery(event(fields), [link]), false);
  }
  for (const observation of [open, { ...open, state: 'closed' as const },
    { ...merged, merged: undefined }, { ...merged, draft: true }, { ...merged, head: 'short' }]) {
    assert.equal(quietDelivery(event({ observation }), [link]), false);
  }
});

test('a checks transition needs both a successful rollup and matching required evidence', () => {
  const gate: PrLink = { ...link, condition: 'checks' };
  const checksEvidence = { ...pr, head: open.head, at: open.at, base: 'main', required: ['passed' as const] };
  const pass = { ...open, checks: 'SUCCESS', checksEvidence };
  const quiet = (observation: Observation) => quietDelivery(event({ observation, changes: ['checks'] }), [gate]);
  assert.equal(quiet(pass), true);
  assert.equal(quiet({ ...pass, checks: 'FAILURE' }), false);
  assert.equal(quiet({ ...pass, checksEvidence: undefined }), false);
  assert.equal(quiet({ ...pass, checksEvidence: { ...checksEvidence, at: 50 } }), false);
  assert.equal(quiet({ ...pass, checksEvidence: { ...checksEvidence, required: ['failed'] } }), false);
});

test('only unambiguous approvals can quiet review or approval gates', () => {
  const observation: Observation = { ...open, reviewEvidence: { head: open.head, base: 'main',
    decision: 'APPROVED', submittedAt: 90, approvedAt: 90 } };
  const row = event({ observation, changes: ['reviews'], changedReviews: ['APPROVED'] });
  for (const condition of ['review', 'approval'] as const) {
    const gate = { ...link, condition, baseline: 80 };
    assert.equal(quietDelivery(row, [gate]), true);
    for (const state of ['COMMENTED', 'CHANGES_REQUESTED', 'DISMISSED'] as const) {
      assert.equal(quietDelivery(event({ observation, changes: ['reviews'],
        changedReviews: ['APPROVED', state] }), [gate]), false);
    }
    assert.equal(quietDelivery(event({ observation, changes: ['reviews'] }), [gate]), false);
  }
  assert.equal(quietDelivery(row, [{ ...link, condition: 'review', baseline: 90 }]), false);
});
