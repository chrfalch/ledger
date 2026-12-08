import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { initialPanelSize, isCompact, openedSize, sheetSizeAfter, type Layout, type PanelSize } from './layout.tsx';
import { parseAddress } from './urlstate.ts';

const LAYOUTS: readonly Layout[] = ['wide', 'split', 'sheet', 'side'];

describe('isCompact', () => {
  test('only the wide layout has room for every control in a row', () => {
    assert.deepEqual(LAYOUTS.filter(isCompact), ['split', 'sheet', 'side']);
  });
});

describe('initialPanelSize', () => {
  const reloaded = (search: string) => initialPanelSize(parseAddress(search, [{ name: 'repo', tabs: ['board'], tasks: [{ slug: 'work', status: 'active', updated: '2026-12-01' }] }]).address);

  test('a task link opens the panel on the task', () => assert.equal(reloaded('?task=work'), 'half'));
  test('a task link whose panel was hidden opens with it hidden', () => assert.equal(reloaded('?task=work&panel=closed'), 'closed'));
  test('a link with no task opens with the panel hidden', () => assert.equal(reloaded(''), 'closed'));
  test('a link with no task whose panel was shown opens with it shown', () => assert.equal(reloaded('?panel=open'), 'half'));
});

describe('openedSize', () => {
  test('a selection opens a hidden panel', () => assert.equal(openedSize('closed'), 'half'));

  test('a selection keeps the size of a panel already shown', () => {
    for (const size of ['half', 'full'] as const) assert.equal(openedSize(size), size);
  });
});

describe('sheetSizeAfter', () => {
  const after = (size: PanelSize, ...gestures: Parameters<typeof sheetSizeAfter>[1][]) => gestures.reduce(sheetSizeAfter, size);

  test('a tap on the handle swaps half and full size', () => {
    assert.equal(after('half', 'tap'), 'full');
    assert.equal(after('full', 'tap'), 'half');
  });

  test('a swipe up grows the sheet to full size and no further', () => {
    assert.equal(after('half', 'up'), 'full');
    assert.equal(after('half', 'up', 'up'), 'full');
  });

  test('a swipe down shrinks the sheet a step, and from half size hides it fully', () => {
    assert.equal(after('full', 'down'), 'half');
    assert.equal(after('full', 'down', 'down'), 'closed');
    assert.equal(after('half', 'down', 'down'), 'closed');
  });
});
