import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { isCompact, openedSize, panelOpenIn, panelSizeIn, type Layout, type PanelSize } from './layout.tsx';
import type { TaskTab } from './urlstate.ts';

const LAYOUTS: readonly Layout[] = ['wide', 'split', 'sheet', 'side'];
const SIZES: readonly PanelSize[] = ['closed', 'peek', 'half', 'full'];
const VIEWS: readonly TaskTab[] = ['board', 'tree', 'graph'];

describe('isCompact', () => {
  test('only the wide layout has room for every control in a row', () => {
    assert.deepEqual(LAYOUTS.filter(isCompact), ['split', 'sheet', 'side']);
  });
});

describe('panelSizeIn', () => {
  test('the split view folds a panel nobody has opened to its bar under the graph', () => {
    assert.equal(panelSizeIn('split', 'peek', 'graph'), 'closed');
  });

  test('the split view keeps that panel open under the board and the tree', () => {
    assert.equal(panelSizeIn('split', 'peek', 'board'), 'peek');
    assert.equal(panelSizeIn('split', 'peek', 'tree'), 'peek');
  });

  test('a selection opens the panel under the graph too', () => {
    assert.equal(panelSizeIn('split', openedSize('peek'), 'graph'), 'half');
  });

  test('the split view shows a size the viewer chose as it is, in every view', () => {
    for (const view of VIEWS) for (const size of ['closed', 'half', 'full'] as const) assert.equal(panelSizeIn('split', size, view), size, `${size} in ${view}`);
  });

  test('the wide view shows every size as it is, in every view', () => {
    for (const view of VIEWS) for (const size of SIZES) assert.equal(panelSizeIn('wide', size, view), size, `${size} in ${view}`);
  });

  test('the sheet and the side drawer fold to their peek, never closed, in every view', () => {
    for (const layout of ['sheet', 'side'] as const)
      for (const view of VIEWS) {
        assert.equal(panelSizeIn(layout, 'closed', view), 'peek', `closed in ${layout}, ${view}`);
        for (const size of ['peek', 'half', 'full'] as const) assert.equal(panelSizeIn(layout, size, view), size, `${size} in ${layout}, ${view}`);
      }
  });
});

describe('panelOpenIn', () => {
  const open = (layout: Layout) => SIZES.filter((size) => panelOpenIn(layout, size));

  test('the wide and the split view shut the panel to a bar: every other size shows the details', () => {
    assert.deepEqual(open('wide'), ['peek', 'half', 'full']);
    assert.deepEqual(open('split'), ['peek', 'half', 'full']);
  });

  test('the sheet and the side drawer shut the panel to its peek', () => {
    assert.deepEqual(open('sheet'), ['half', 'full']);
    assert.deepEqual(open('side'), ['half', 'full']);
  });

  test('under the graph, every compact layout keeps a panel nobody has opened shut, and a selection opens it', () => {
    for (const layout of LAYOUTS.filter(isCompact)) {
      assert.equal(panelOpenIn(layout, panelSizeIn(layout, 'peek', 'graph')), false, layout);
      assert.equal(panelOpenIn(layout, panelSizeIn(layout, openedSize('peek'), 'graph')), true, layout);
    }
  });

  test('a panel the viewer shut is shut in every layout, under every view', () => {
    for (const layout of LAYOUTS) for (const view of VIEWS) assert.equal(panelOpenIn(layout, panelSizeIn(layout, 'closed', view)), false, `${layout}, ${view}`);
  });
});
