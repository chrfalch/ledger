import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { prTag } from './prtag.ts';

const pr = (number: number, state: string | null, repo: string | null = null) => ({ number, state, url: `https://github.com/${repo ?? 'owner/repo'}/pull/${number}`, repo });

describe('prTag', () => {
  test('names the PR and its state, toned by the state', () => {
    assert.deepEqual(prTag(pr(11, 'MERGED')), { text: 'PR #11 · merged', tone: 'good' });
    assert.deepEqual(prTag(pr(12, 'OPEN')), { text: 'PR #12 · ready for review', tone: 'info' });
    assert.deepEqual(prTag(pr(13, 'DRAFT')), { text: 'PR #13 · draft', tone: 'neutral' });
    assert.deepEqual(prTag(pr(14, 'CLOSED')), { text: 'PR #14 · closed', tone: 'muted' });
  });

  test('an open PR of a task in the In review column reads "in review"', () => {
    assert.deepEqual(prTag(pr(12, 'OPEN'), 'review'), { text: 'PR #12 · in review', tone: 'info' });
    assert.deepEqual(prTag(pr(12, 'OPEN'), 'ready'), { text: 'PR #12 · ready for review', tone: 'info' });
    assert.deepEqual(prTag(pr(11, 'MERGED'), 'review'), { text: 'PR #11 · merged', tone: 'good' });
  });

  test('an open PR of a task in the Done column reads "open", as the task waits for no review', () => {
    assert.deepEqual(prTag(pr(12, 'OPEN'), 'retired'), { text: 'PR #12 · open', tone: 'info' });
  });

  test('a PR whose state is not known shows only its number', () => {
    assert.deepEqual(prTag(pr(15, null)), { text: 'PR #15', tone: 'neutral' });
  });

  test('a PR of another repo names that repo', () => {
    assert.deepEqual(prTag(pr(187, 'MERGED', 'chrfalch/ledger')), { text: 'PR chrfalch/ledger#187 · merged', tone: 'good' });
    assert.deepEqual(prTag(pr(188, null, 'chrfalch/ledger')), { text: 'PR chrfalch/ledger#188', tone: 'neutral' });
  });
});
