import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { formatWait, type Wait } from '../../tools/ledger/waiting.ts';
import { waitChip, waitText } from './waitchip.ts';

const part: Wait = { thread: 'f7040ce6', task: 'part', reason: 'step 2: implement the parser' };
const side: Wait = { thread: '0123abcd', task: 'side', reason: 'asking a question' };

describe('waitChip', () => {
  test('a parent that waits on nothing has no chip', () => {
    assert.equal(waitChip([]), null);
  });

  test('one wait reads as Ledger writes it, in the chip and its tooltip', () => {
    assert.deepEqual(waitChip([part]), { text: '⏳ waiting for f7040ce6/part doing step 2: implement the parser', more: 0, title: '⏳ waiting for f7040ce6/part doing step 2: implement the parser' });
  });

  test('several waits show the first and count the rest, and the tooltip lists each on its own line', () => {
    assert.deepEqual(waitChip([part, side]), {
      text: '⏳ waiting for f7040ce6/part doing step 2: implement the parser',
      more: 1,
      title: '⏳ waiting for f7040ce6/part doing step 2: implement the parser\n⏳ waiting for 0123abcd/side doing asking a question',
    });
  });

  test("the page's text is the CLI's formatWait, which it cannot import as that reads the file system", () => {
    for (const wait of [part, side]) assert.equal(waitText(wait), formatWait(wait));
  });
});
