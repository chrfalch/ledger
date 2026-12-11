import assert from 'node:assert/strict';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { git } from './ledger-core-fixtures.js';
import { ledgerOkHere, plainClone, pushFrom, remoteFiles, remoteHead, remoteLedger, runHere, type Machine } from './ledger-git-fixtures.js';
import { parentAndChild, backlogKid, assertAborted, backlogMarkdown, backlogRecord, asMarkdown, handMergeSteps, followHandMerge } from './ledger-git-sync-rebase-shared.js';

/** B retired kid and discarded kid2, which A kept as Markdown and edited through a label on par; A's sync stopped. Gives its output. */
async function twoStaleRecords(t: TestContext): Promise<{ a: Machine; bare: string; output: string }> {
  const { a, b, bare } = await parentAndChild(t);
  await ledgerOkHere(a, 'task', 'new', 'kid2', '--goal', 'Second child.');
  await ledgerOkHere(a, 'tree', 'add', 'par', 'kid2');
  await ledgerOkHere(a, 'store', 'sync');
  await asMarkdown(a, b, 'kid', 'kid2');
  await ledgerOkHere(b, 'task', 'retire', 'kid');
  await ledgerOkHere(b, 'task', 'discard', 'kid2');
  await ledgerOkHere(b, 'store', 'sync');
  const pushed = remoteHead(bare);
  await ledgerOkHere(a, 'notes', 'label', 'add', 'extra', '--task', 'par');
  const head = git(a.h, a.clone, 'rev-parse', 'HEAD');
  const output = assertAborted(a, await runHere(a, ['store', 'sync']), pushed, head, backlogKid);
  for (const file of [backlogKid, backlogRecord('kid2')]) assert.ok(output.includes(`git rm ${file}`), `the message does not say to keep the deletion of ${file}:\n${output}`);
  return { a, bare, output };
}

test('ledger store sync names each backlog ledger a write here turned from Markdown into a record that another machine deleted, and its steps, followed with a sync between any two, push neither', async (t) => {
  const { a, bare, output } = await twoStaleRecords(t);
  assert.doesNotMatch(handMergeSteps(output), /rebase --continue/, 'the steps are those of a rebase that stopped, which this one does not');

  await followHandMerge(a, output, { dropped: [backlogKid, backlogRecord('kid2')] });

  for (const file of [backlogMarkdown('kid'), backlogMarkdown('kid2')]) assert.ok(!remoteFiles(bare).includes(file), `${file} is on the remote again`);
  assert.match(remoteLedger(bare, backlogRecord('par')), /^- labels: .*\bextra\b/m, "A's label on par was lost");
});

test('ledger store sync gives steps that keep a record a write here made of Markdown that another machine deleted, and, followed with a sync between any two, push only that record', async (t) => {
  const { a, bare, output } = await twoStaleRecords(t);

  await followHandMerge(a, output, { dropped: [backlogKid] });

  assert.match(remoteLedger(bare, backlogRecord('kid2')), /^- labels: .*\bextra\b/m, 'the record of kid2 kept here was not pushed');
});

// git rebase skips a commit made here whose change the remote made already, though a commit before it brings the file back.
test('ledger store sync never pushes a record a write here made of Markdown, when the remote made the same record and deleted it in a commit of its own, and the steps are followed with a sync between any two', async (t) => {
  const { a, b, bare } = await parentAndChild(t);
  await asMarkdown(a, b, 'kid');
  await ledgerOkHere(a, 'notes', 'label', 'add', 'extra', '--task', 'par');
  const other = plainClone(a, 'same-record');
  rmSync(path.join(other, backlogMarkdown('kid')));
  writeFileSync(path.join(other, backlogKid), readFileSync(path.join(a.clone, backlogKid)));
  pushFrom(a, other, 'Turn kid into the record A made of it');
  rmSync(path.join(other, backlogKid));
  pushFrom(a, other, 'Delete the record of kid');
  const pushed = remoteHead(bare);
  const head = git(a.h, a.clone, 'rev-parse', 'HEAD');
  const output = assertAborted(a, await runHere(a, ['store', 'sync']), pushed, head, backlogKid);

  await followHandMerge(a, output, { dropped: [backlogKid] });

  assert.match(remoteLedger(bare, backlogRecord('par')), /^- labels: .*\bextra\b/m, "A's label on par was lost");
});
