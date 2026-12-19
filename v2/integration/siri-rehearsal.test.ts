import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PlanningStore } from '../core/planning.js';
import { rehearseSiri } from './siri-rehearsal.js';

test('repeat a four-PR stack rehearsal without writing to the source or releasing docs', t => {
  const dir = mkdtempSync(join(tmpdir(), 'test-siri-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'input.sqlite');
  const store = PlanningStore.create(file);
  const spaceId = 'siri-ai';
  try {
    store.apply({ action: 'create-space', operation: 'space', spaceId, title: 'Siri' });
    store.createAndPlace({ action: 'create', kind: 'task', id: 'parent', title: 'Support', operation: 'root' },
      spaceId, 'place-root');
    const report = { spaceId, revision: 0, note: 'Fixture', agent: 'Test' };
    store.report({ ...report, itemId: 'parent', stage: 'Working' });
    const ids = ['research', 'spike-a', 'spike-b', 'pr1', 'pr2', 'pr3', 'pr4', 'docs'];
    for (const [i, id] of ids.entries()) {
      const row = { rowId: 'row-' + id, parentId: 'parent' };
      store.apply({ action: 'create-row', operation: row.rowId, revision: 0, title: id, ...row });
      store.promoteAndPlace({ action: 'promote-row', operation: id, childId: id,
        revision: 1, ...row }, spaceId, 'place-' + id);
      if (i) store.apply({ action: 'add-dependency', operation: 'dep-' + id, revision: 0,
        taskId: id, dependsOn: ids[i - 1] });
      if (i < 7) store.report({ ...report, itemId: id, stage: i < 3 ? 'Verified' : 'Waiting' });
      if (i >= 3 && i < 7) store.apply({ action: 'set-description', operation: 'info-' + id, revision: 1,
        id, description: { context: '', goal: '', acceptanceCriteria: '', links: [], repository: 'org/repo',
          branch: id, pullRequest: 'https://github.com/org/repo/pull/' + (i - 2) } });
    }
  } finally { store.close(); }
  const before = readFileSync(file);
  const result = rehearseSiri(file);
  assert.equal(result.docsWaitingForVerificationOf, 'pr4');
  assert.equal(result.verifiedAfterMerge, 3);
  assert.deepEqual(rehearseSiri(file), result);
  assert.deepEqual(readFileSync(file), before);
  assert.deepEqual(readdirSync(dir), ['input.sqlite']);
});
