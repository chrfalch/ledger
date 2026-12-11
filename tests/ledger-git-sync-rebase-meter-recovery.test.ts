import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readlinkSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { meterLogEvents } from '../tools/ledger/meter-log.js';
import { git } from './ledger-core-fixtures.js';
import { APP, ledgerOkHere, remoteHead, remoteText, runHere, type Machine } from './ledger-git-fixtures.js';
import { parentAndChild, archivedKid, assertAborted, meterKid, ASKED, syncedMeter, stubGit } from './ledger-git-sync-rebase-shared.js';

for (const [what, unpushed] of [
  ['with nothing else to push, so the pull is a fast-forward', false],
  ['beside a commit not pushed yet, so the pull rebases it', true],
] as const) {
  test(`ledger store pull keeps a question added here and not committed yet, still uncommitted, when the other machine appended to its meter log, ${what}`, async (t) => {
    const { a, b, bare } = await parentAndChild(t);
    await ledgerOkHere(b, 'task', 'meter', 'question', '--task', 'kid', '--asked', '2030-06-15T11:00:00Z');
    await ledgerOkHere(b, 'store', 'sync');
    if (unpushed) await ledgerOkHere(a, 'notes', 'note', 'From A.', '--task', 'par');
    const head = git(a.h, a.clone, 'rev-parse', 'HEAD');
    await ledgerOkHere(a, 'task', 'meter', 'question', '--task', 'kid', '--asked', '2030-06-15T10:00:00Z');
    assert.equal(git(a.h, a.clone, 'rev-parse', 'HEAD'), head, 'the question made a commit of its own');

    const ran = await runHere(a, ['store', 'pull']);

    assert.equal(ran.status, 0, `the pull failed; stdout:\n${ran.stdout}\nstderr:\n${ran.stderr}`);
    assert.equal(git(a.h, a.clone, 'merge-base', '--is-ancestor', remoteHead(bare), 'HEAD'), '', 'A did not pull');
    assert.equal(git(a.h, a.clone, 'status', '--porcelain', '--', 'meter'), `M ${meterKid}`, 'the pull committed the question, or dropped it');
    assert.deepEqual(meterLogEvents(readFileSync(path.join(a.clone, meterKid), 'utf8').split('\n')), ASKED);
    assert.deepEqual(await syncedMeter({ a, bare }), ASKED);
  });
}

test('ledger store pull that fails leaves a question added here and not committed yet as it was', async (t) => {
  const { a, b } = await parentAndChild(t);
  await ledgerOkHere(b, 'task', 'meter', 'question', '--task', 'kid', '--asked', '2030-06-15T11:00:00Z');
  await ledgerOkHere(b, 'store', 'sync');
  await ledgerOkHere(a, 'notes', 'note', 'From A.', '--task', 'par');
  const head = git(a.h, a.clone, 'rev-parse', 'HEAD');
  await ledgerOkHere(a, 'task', 'meter', 'question', '--task', 'kid', '--asked', '2030-06-15T10:00:00Z');
  const pending = readFileSync(path.join(a.clone, meterKid), 'utf8');
  // A ledger left uncommitted beside the question makes git refuse the rebase.
  appendFileSync(path.join(a.clone, `backlog/${APP}/par.json`), '\n');

  const ran = await runHere(a, ['store', 'pull']);

  assert.notEqual(ran.status, 0, `the pull did not fail; stdout:\n${ran.stdout}`);
  assert.equal(git(a.h, a.clone, 'rev-parse', 'HEAD'), head);
  assert.equal(readFileSync(path.join(a.clone, meterKid), 'utf8'), pending);
});

/** Where a pull sets aside the uncommitted lines of a meter log, so that a pull killed midway loses none. */
const setAsideFolder = (m: Machine): string => path.join(m.clone, '.git', 'ledger-meter-pending');

const questionLine = (at: string): string => `${JSON.stringify({ kind: 'question', at })}\n`;

test('ledger store pull keeps the set-aside lines of a pull that was killed, after the lines it pulls and without the ones it holds, uncommitted, and removes them', async (t) => {
  const { a, b, bare } = await parentAndChild(t);
  await ledgerOkHere(b, 'task', 'meter', 'question', '--task', 'kid', '--asked', '2030-06-15T11:00:00Z');
  await ledgerOkHere(b, 'store', 'sync');
  const pushed = `${remoteText(bare, meterKid)}\n`;
  const setAside = path.join(setAsideFolder(a), meterKid);
  mkdirSync(path.dirname(setAside), { recursive: true });
  writeFileSync(setAside, questionLine('2030-06-15T10:00:00.000Z') + pushed);

  const ran = await runHere(a, ['store', 'pull']);

  assert.equal(ran.status, 0, `the pull failed; stdout:\n${ran.stdout}\nstderr:\n${ran.stderr}`);
  assert.equal(readFileSync(path.join(a.clone, meterKid), 'utf8'), pushed + questionLine('2030-06-15T10:00:00.000Z'));
  assert.equal(git(a.h, a.clone, 'status', '--porcelain', '--', 'meter'), `M ${meterKid}`, 'the pull committed the set-aside lines');
  assert.equal(existsSync(setAsideFolder(a)), false, 'the set-aside lines are still there');
});

test('ledger store pull holds the uncommitted lines of a meter log in a file of the git folder while it pulls, and removes it after', async (t) => {
  const { a, b } = await parentAndChild(t);
  await ledgerOkHere(b, 'task', 'meter', 'question', '--task', 'kid', '--asked', '2030-06-15T11:00:00Z');
  await ledgerOkHere(b, 'store', 'sync');
  await ledgerOkHere(a, 'task', 'meter', 'question', '--task', 'kid', '--asked', '2030-06-15T10:00:00Z');
  const pending = readFileSync(path.join(a.clone, meterKid), 'utf8');
  const seen = path.join(a.h, 'seen-while-pulling');
  stubGit(a, ['--ff-only'], `cp -R ${JSON.stringify(setAsideFolder(a))} ${JSON.stringify(seen)}`);

  const ran = await runHere(a, ['store', 'pull']);

  assert.equal(ran.status, 0, `the pull failed; stdout:\n${ran.stdout}\nstderr:\n${ran.stderr}`);
  assert.equal(readFileSync(path.join(seen, meterKid), 'utf8'), pending);
  assert.equal(existsSync(setAsideFolder(a)), false, 'the set-aside lines are still there');
});

test('ledger store pull neither reads nor follows a set-aside file that is a symbolic link, and removes the link', async (t) => {
  const { a, b, bare } = await parentAndChild(t);
  await ledgerOkHere(b, 'task', 'meter', 'question', '--task', 'kid', '--asked', '2030-06-15T11:00:00Z');
  await ledgerOkHere(b, 'store', 'sync');
  const outside = path.join(a.h, 'outside.jsonl');
  writeFileSync(outside, questionLine('2030-06-15T09:00:00.000Z'));
  const setAside = path.join(setAsideFolder(a), meterKid);
  mkdirSync(path.dirname(setAside), { recursive: true });
  symlinkSync(outside, setAside);

  const ran = await runHere(a, ['store', 'pull']);

  assert.equal(ran.status, 0, `the pull failed; stdout:\n${ran.stdout}\nstderr:\n${ran.stderr}`);
  assert.equal(readFileSync(path.join(a.clone, meterKid), 'utf8'), `${remoteText(bare, meterKid)}\n`);
  assert.equal(readFileSync(outside, 'utf8'), questionLine('2030-06-15T09:00:00.000Z'));
  assert.equal(existsSync(setAsideFolder(a)), false, 'the link is still there');
});

test('ledger store pull leaves a meter log that is a symbolic link, and the file it leads to, as they were, beside a question it sets aside', async (t) => {
  const { a, b } = await parentAndChild(t);
  await ledgerOkHere(b, 'task', 'meter', 'question', '--task', 'par', '--asked', '2030-06-15T11:00:00Z');
  await ledgerOkHere(b, 'store', 'sync');
  await ledgerOkHere(a, 'task', 'meter', 'question', '--task', 'par', '--asked', '2030-06-15T10:00:00Z');
  const outside = path.join(a.h, 'outside.jsonl');
  writeFileSync(outside, questionLine('2030-06-15T09:00:00.000Z'));
  symlinkSync(outside, path.join(a.clone, meterKid));

  const ran = await runHere(a, ['store', 'pull']);

  assert.equal(ran.status, 0, `the pull failed; stdout:\n${ran.stdout}\nstderr:\n${ran.stderr}`);
  assert.equal(readlinkSync(path.join(a.clone, meterKid)), outside);
  assert.equal(readFileSync(outside, 'utf8'), questionLine('2030-06-15T09:00:00.000Z'));
  assert.deepEqual(meterLogEvents(readFileSync(path.join(a.clone, `meter/${APP}/par.jsonl`), 'utf8').split('\n')), ASKED);
});

test('ledger store sync stops when both machines archived a different copy under one archive name', async (t) => {
  const { a, b, bare } = await parentAndChild(t);
  await ledgerOkHere(b, 'task', 'retire', 'kid');
  await ledgerOkHere(b, 'store', 'sync');
  const pushed = remoteHead(bare);
  await ledgerOkHere(a, 'notes', 'note', 'Retired on A.', '--task', 'kid');
  await ledgerOkHere(a, 'task', 'retire', 'kid');
  const head = git(a.h, a.clone, 'rev-parse', 'HEAD');

  assertAborted(a, await runHere(a, ['store', 'sync']), pushed, head, archivedKid());
});
