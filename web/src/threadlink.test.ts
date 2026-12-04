import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { threadUrl } from './threadlink.ts';

describe('threadUrl', () => {
  test('links the thread in its environment, colons kept', () => {
    assert.equal(
      threadUrl({ thread: 'mcp:launch:f6209ac1', environment: '3ce66933-58cb-4505-bff1-9df5f224d908' }),
      't3-thread://v2/3ce66933-58cb-4505-bff1-9df5f224d908/mcp:launch:f6209ac1',
    );
  });

  test('escapes what would break the path', () => {
    assert.equal(threadUrl({ thread: 'a/b c?d#e', environment: 'env/1' }), 't3-thread://v2/env%2F1/a%2Fb%20c%3Fd%23e');
  });

  test('is null when either id is missing', () => {
    assert.equal(threadUrl({ thread: 'mcp:launch:f6209ac1' }), null);
    assert.equal(threadUrl({ environment: '3ce66933' }), null);
    assert.equal(threadUrl({ thread: '', environment: '3ce66933' }), null);
    assert.equal(threadUrl({}), null);
  });
});
