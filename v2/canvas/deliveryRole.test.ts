import assert from 'node:assert/strict';
import test from 'node:test';
import { deliveryRole, type ExternalNode } from './flowContent.js';
import { sourceExamples } from './graphExamples.js';

test('a merge badge only suppresses wording for the satisfied owner and condition', () => {
  const owner = structuredClone(sourceExamples.fix.cards[0].entry);
  const pr: ExternalNode = { repo: 'example/app', repoId: '1', number: 42, state: 'merged', fresh: true,
    links: [{ taskId: owner.item.id, condition: 'merge' }] };
  const gate = { repo: pr.repo, number: pr.number, condition: 'merge', outcome: 'satisfied', reason: 'Merged' } as const;
  owner.delivery = { localWorkComplete: true, requirements: [gate] };
  assert.deepEqual(deliveryRole(pr, owner), { label: 'Requires merge', satisfied: true });
  for (const change of [{ outcome: 'blocked' }, { condition: 'review' }, { repo: 'other/app' }, { number: 43 }] as const) {
    owner.delivery.requirements = [{ ...gate, ...change }];
    assert.equal(deliveryRole(pr, owner)?.satisfied, false);
  }
  assert.equal(deliveryRole(pr, undefined), undefined);
});

test('publication hides the requirement but never hides a tracking label or regression', () => {
  const owner = sourceExamples.fix.cards[0].entry;
  const npm: ExternalNode = { npm: { name: 'pkg', version: '1.2.3', status: 'published', checkedAt: 100 },
    links: [{ taskId: owner.item.id, condition: 'publication' }] };
  assert.deepEqual(deliveryRole(npm, owner), { label: 'Requires publication', satisfied: true });
  npm.links[0].condition = null;
  assert.deepEqual(deliveryRole(npm, owner), { label: 'Tracking only', satisfied: false });
  npm.links[0].condition = 'publication';
  npm.npm.status = 'withdrawn';
  assert.equal(deliveryRole(npm, owner)?.satisfied, false);
});
