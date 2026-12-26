import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { git } from './ledger-core-fixtures.js';
import { APP, ledgerOkHere, plainClone, pushFrom, remoteHead, runHere, type Machine } from './ledger-git-fixtures.js';
import { assertAborted, assertKeepDeletion, assertSyncedWithoutKid, backlogKid, cascadeAndSyncOnA, parentAndChild, stubGit } from './ledger-git-sync-rebase-shared.js';

/** More than one read of movedOnRemote takes, so the last copies are in a second one. */
const COPIES = 520;

/** Text whose length in bytes differs from its length in characters, and which holds what ends a header of git cat-file --batch. */
const GOAL = 'Café 日本 \u{1F680} on two\\nlines.';

type Copies = { broken?: boolean; moved?: string };

/**
 * Another machine removes kid from the backlog on the remote, which holds COPIES archive copies of other tasks; with
 * `broken`, one of them is no UTF-8; with `moved`, one, the oldest, is kid's own under that name.
 */
function kidLeavesTheBacklog(a: Machine, { broken = false, moved }: Copies): void {
  const other = plainClone(a);
  const archive = path.join(other, `archive/${APP}`);
  mkdirSync(archive, { recursive: true });
  const kid = readFileSync(path.join(other, backlogKid), 'utf8');
  for (let index = 0; index < COPIES; index++) {
    const slug = `other-${index}`;
    const text = kid.replace('"slug": "kid"', `"slug": "${slug}"`).replace('Child.', GOAL);
    assert.ok(text.includes(slug) && text.includes(GOAL), 'the copy is not of another task');
    const [before, after] = text.split('日本');
    const bytes = broken && index === 7 ? Buffer.concat([Buffer.from(before), Buffer.from([0xff, 0xfe, 0x80]), Buffer.from(after)]) : text;
    writeFileSync(path.join(archive, `2026-10-${String(1 + (index % 28)).padStart(2, '0')}-${slug}.json`), bytes);
  }
  if (moved !== undefined) writeFileSync(path.join(archive, moved), kid);
  rmSync(path.join(other, backlogKid));
  pushFrom(a, other, 'Take kid out of the backlog');
}

for (const broken of [false, true]) {
  const among = `among ${COPIES} archive copies${broken ? ', one of them no UTF-8' : ''}`;

  test(`a sync stops for a backlog ledger another machine discarded, ${among}`, async (t) => {
    const { a, bare } = await parentAndChild(t);
    kidLeavesTheBacklog(a, { broken });
    const pushed = remoteHead(bare);
    await ledgerOkHere(a, 'notes', 'note', 'Worth keeping.', '--task', 'kid');
    const head = git(a.h, a.clone, 'rev-parse', 'HEAD');
    const reads = path.join(a.h, 'reads');
    stubGit(a, [' show ', ' cat-file '], `echo x >> '${reads}'`);

    const output = assertAborted(a, await runHere(a, ['store', 'sync']), pushed, head, backlogKid);

    assertKeepDeletion(output, /Worth keeping\./);
    // One call a copy only when the text of a batch cannot be split by its sizes.
    const calls = readFileSync(reads, 'utf8').trim().split('\n').length;
    assert.ok(broken ? calls > 500 : calls < 10, `${calls} git calls read the copies`);
  });

  test(`a sync drops an edit to a backlog ledger whose task another machine retired, in the last copy read, ${among}`, async (t) => {
    const { a } = await parentAndChild(t);
    kidLeavesTheBacklog(a, { broken, moved: '2026-09-01-feature-kid.json' });

    assertSyncedWithoutKid(a, await cascadeAndSyncOnA(a));
  });
}

test('a sync whose git fails to read the archive copies settles nothing: the pull is undone and the next one tries again', async (t) => {
  const { a, bare } = await parentAndChild(t);
  kidLeavesTheBacklog(a, { moved: '2026-09-01-feature-kid.json' });
  const pushed = remoteHead(bare);
  await ledgerOkHere(a, 'notes', 'note', 'Worth keeping.', '--task', 'kid');
  const head = git(a.h, a.clone, 'rev-parse', 'HEAD');

  for (const [what, instead] of [
    ['fails', 'echo "injected failure" >&2; exit 128'],
    ['says a copy is missing', 'read -r object; echo "$object missing"; cat > /dev/null; exit 0'],
    ['ends early', 'cat > /dev/null; exit 0'],
  ]) {
    stubGit(a, [' cat-file --batch'], instead);
    const ran = await runHere(a, ['store', 'sync']);
    assert.equal(ran.status, 1, `${what}: ${ran.stderr}`);
    assert.match(ran.stderr, /undone.*the next sync pulls again/, what);
    assert.equal(git(a.h, a.clone, 'rev-parse', 'HEAD'), head, what);
    assert.equal(remoteHead(bare), pushed, what);
  }
  rmSync(path.join(a.h, 'stub-bin/git'));

  await ledgerOkHere(a, 'store', 'sync');

  assert.equal(existsSync(path.join(a.clone, backlogKid)), false);
});
