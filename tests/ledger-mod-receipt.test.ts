import assert from 'node:assert/strict';
import { test } from 'node:test';

import { MAILBOX_ID as MOD_MAILBOX_ID, mailboxReceipt } from '../mods/ledger/hooks/ledger.js';
import { withoutT3Note } from '../mods/ledger-t3/hooks/t3-note.js';
import { MAILBOX_ID } from '../tools/ledger/mailbox.js';

// Lives here, not in the mods' tests: `claude plugin test` lets a mod import its own files only.

const NOTE = "[T3 Code: this message came through T3 Code's tools, not from the user typing in this chat.]";

{
  const mod = 'ledger-t3';
  test(`${mod}: one T3 note line and the blank line after it are removed`, () => {
    assert.equal(withoutT3Note(`${NOTE}\n\nhello\n#mailbox:send-1`), 'hello\n#mailbox:send-1');
    assert.equal(withoutT3Note(`${NOTE}\r\n\r\nhello`), 'hello');
  });

  test(`${mod}: a second T3 note line stays`, () => {
    assert.equal(withoutT3Note(`${NOTE}\n\n${NOTE}\n\nhello`), `${NOTE}\n\nhello`);
  });

  test(`${mod}: text with no T3 note is unchanged`, () => {
    for (const text of ['hello', '', 'go kid #start:S-1', '[T3 Code: no blank line after]\nhello', '[Other: note]\n\nhello']) {
      assert.equal(withoutT3Note(text), text);
    }
  });

  test(`${mod}: a T3 note that is not at the start is unchanged`, () => {
    for (const text of [`hello\n${NOTE}\n\nbye`, ` ${NOTE}\n\nhello`, `\n${NOTE}\n\nhello`]) {
      assert.equal(withoutT3Note(text), text);
    }
  });
}

test("the receipt takes a mailbox id as the store's mailbox does", () => {
  assert.equal(MOD_MAILBOX_ID, MAILBOX_ID);
});

test('the receipt reads the #mailbox: id of the last line only', () => {
  assert.equal(mailboxReceipt('hello\n#mailbox:send-1a2b'), 'send-1a2b');
  assert.equal(mailboxReceipt('#mailbox:send-1'), 'send-1');
  assert.equal(mailboxReceipt('hello\r\n#mailbox:send-1'), 'send-1');
  assert.equal(mailboxReceipt('hello\n#mailbox:send-1\n'), 'send-1');
  assert.equal(mailboxReceipt('#mailbox:send-1\nhello'), undefined);
  assert.equal(mailboxReceipt('hello\n#mailbox:send-1\n\nmore'), undefined);
  assert.equal(mailboxReceipt('hello #mailbox:send-1'), undefined);
  assert.equal(mailboxReceipt('hello'), undefined);
});

test('the receipt reads no id that could not name a mailbox record', () => {
  for (const id of ['', '.hidden', '-option', 'a/b', '../up', 'two words', 'a\\b']) {
    assert.equal(mailboxReceipt(`hello\n#mailbox:${id}`), undefined, id);
  }
});
