import assert from 'node:assert/strict';
import { test } from 'node:test';

import { isRepoKeyShape as modIsRepoKeyShape, mailboxReceipt, MOVE_ID as MOD_MOVE_ID, READABLE_SLUG as MOD_READABLE_SLUG, SEND_ID as MOD_SEND_ID } from '../mods/ledger/hooks/ledger.js';
import { withoutT3Note as ledgerWithoutT3Note } from '../mods/ledger/hooks/t3-note.js';
import { withoutT3Note as ledgerT3WithoutT3Note } from '../mods/ledger-t3/hooks/t3-note.js';
import { isRepoKeyShape, READABLE_SLUG } from '../tools/ledger/format.js';
import { MOVE_ID, SEND_ID } from '../tools/ledger/mailbox.js';

// Lives here, not in the mods' tests: `claude plugin test` lets a mod import its own files only.

const NOTE = "[T3 Code: this message came through T3 Code's tools, not from the user typing in this chat.]";

for (const [mod, withoutT3Note] of [
  ['ledger-t3', ledgerT3WithoutT3Note],
  ['ledger', ledgerWithoutT3Note],
] as const) {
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

const ID = 'send-0123456789abcdef0123';

test('the receipt takes a send id as the store\'s mailbox makes it', () => {
  assert.equal(MOD_SEND_ID, SEND_ID);
});

test('the prompt hook takes a move id as the store\'s mailbox makes it', () => {
  assert.equal(MOD_MOVE_ID, MOVE_ID);
});

test('the prompt hook reads the slug and repo key of a move line with the grammar of the store', () => {
  assert.equal(MOD_READABLE_SLUG.source, READABLE_SLUG.source);
  assert.equal(MOD_READABLE_SLUG.flags, READABLE_SLUG.flags);
  const keys = ['github.com/me/repo', 'host:8080/a/b', '[::1]:22/me/repo', '/Users/me/repo', '.', './repo', '../repo', '~/repo', 'repo', 'github.com', 'github.com//repo', 'github.com/./repo', 'a\\b/c', '/', 'http://x/y', 'git@github.com:me/repo'];
  for (const key of keys) assert.equal(modIsRepoKeyShape(key), isRepoKeyShape(key), key);
});

test('the receipt reads the #mailbox: id of the last line only', () => {
  assert.equal(mailboxReceipt(`hello\n#mailbox:${ID}`), ID);
  assert.equal(mailboxReceipt(`#mailbox:${ID}`), ID);
  assert.equal(mailboxReceipt(`hello\r\n#mailbox:${ID}`), ID);
  assert.equal(mailboxReceipt(`hello\n#mailbox:${ID}\n`), ID);
  assert.equal(mailboxReceipt(`#mailbox:${ID}\nhello`), undefined);
  assert.equal(mailboxReceipt(`hello\n#mailbox:${ID}\n\nmore`), undefined);
  assert.equal(mailboxReceipt(`hello #mailbox:${ID}`), undefined);
  assert.equal(mailboxReceipt('hello'), undefined);
});

test('the receipt reads no id that a send never has, so a typed line cannot spoil a later delivery', () => {
  for (const id of ['', '.hidden', '-option', 'a/b', '../up', 'two words', 'a\\b', 'example', 'send-1', 'R-1', `${ID}0`, ID.slice(0, -1), ID.toUpperCase()]) {
    assert.equal(mailboxReceipt(`hello\n#mailbox:${id}`), undefined, id);
  }
});
