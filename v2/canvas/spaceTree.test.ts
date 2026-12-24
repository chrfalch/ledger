import test from 'node:test';
import assert from 'node:assert/strict';
import { spaceMarks, spaceTree } from './spaceTree.js';

const space = (id: string, parentSpaceId?: string) => ({ id, title: id, revision: 1, ...(parentSpaceId && { parentSpaceId }) });

test('counts inbox rows for each space and what a folded space hides', () => {
  const rows = spaceTree([space('home'), space('garden', 'home'), space('beds', 'garden'), space('kitchen')]);
  const needs = [{ space: 'beds' }, { space: 'beds' }, { space: 'garden' }, { space: 'kitchen' }, { space: 'removed' }];
  const marks = spaceMarks(rows, needs, new Map([['beds', 3], ['home', 1]]));
  assert.deepEqual(Object.fromEntries(marks), {
    home: { needs: 0, unseen: 1, below: { needs: 3, unseen: 3 } },
    garden: { needs: 1, unseen: 0, below: { needs: 2, unseen: 3 } },
    beds: { needs: 2, unseen: 3, below: { needs: 0, unseen: 0 } },
    kitchen: { needs: 1, unseen: 0, below: { needs: 0, unseen: 0 } },
  });
  // The numbers of the menu add up to the inbox.
  assert.equal([...marks.values()].reduce((sum, mark) => sum + mark.needs, 0), needs.length - 1);
});
