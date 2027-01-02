import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { PlanningStore } from '../core/planning.js';
import { acquireBatch } from '../follow/registration.js';
import { preference } from '../preferences/store.js';
import { nextSteps } from '../procedures/next-steps.js';
import { changes } from '../server/changes.js';
import { github } from '../server/github.js';
import { roundHistory, stableScope } from './journal.js';
import { previewService } from './live.js';
import type { PullFacts } from './pulls.js';
import { session, settleRounds, type RoundInput } from './session.js';
import { A, B, at, comment, form, host, labels, numberOf, operator, repo, repoId, scope, setup, space } from './fixture.js';
const { dispatch } = await import(new URL('../everywhere/client.mjs', import.meta.url).href);

test('a full round: what moved, new work, close candidates, one question each, summary', async t => {
  const f = setup(t);
  f.pull(1); f.pull(2); f.issue(3);
  f.pulls.set(90, { ...f.pulls.get(1)!, number: 90, createdAt: at - 90 * 86_400_000 });
  const open = await f.run();
  assert.equal(open.phase, 'moved');
  assert.deepEqual([open.ready.items, open.author.items, open.wrong.items, open.ended.items], [[], [], [], []]);
  assert.deepEqual(f.reads, [], 'the first answer does not wait for GitHub');
  assert.match(open.next[0], new RegExp('Do not stop here.*ledger-v2 --space garden on-call-round team/garden continue ' + open.token));

  const close = await f.run('continue', open.token);
  assert.equal(close.phase, 'close');
  assert.deepEqual(close.added, { pullRequests: 2, issues: 1 });
  // One message carries everything so far, since text between commands gets lost.
  assert.deepEqual(close.moved, { ready: open.ready, author: open.author, wrong: open.wrong, ended: open.ended });
  assert.match(close.next.join(), /ONE message and end your turn.*What moved.*Close candidates.*go through the 2 pull requests/);
  assert.match(close.next.at(-1), new RegExp('Only when the operator has answered.* next ' + close.token));
  assert.deepEqual(close.newItems.items.map((i: any) => i.url), [1, 2].map(n => 'https://github.com/team/garden/pull/' + n).concat('https://github.com/team/garden/issues/3'));
  assert.deepEqual(close.olderItems.map((i: any) => [i.url, i.opened]), [['https://github.com/team/garden/pull/90', '90 days ago']]);

  const question = await f.run('next', close.token);
  assert.equal(question.phase, 'question');
  assert.deepEqual(labels(question), ['Post', 'Ask the bot first', 'Close', 'Later']);
  assert.equal(question.left, 2);
  const { url, size, ci, alreadyOnIt } = question.pullRequest;
  assert.deepEqual([url, size, ci, alreadyOnIt], ['https://github.com/team/garden/pull/1', '+10 −2 in 1 file', 'CI passed', 'Nobody']);
  const done = await f.run('bot', question.token);
  assert.equal(done.phase, 'agreed');
  assert.equal(f.entries().length, 4, 'a card for the month and three cards, no review tree');
  const second = await f.run('next', done.token);
  assert.equal(second.pullRequest.url, 'https://github.com/team/garden/pull/2');
  const end = await f.run('later', second.token);
  assert.equal(end.phase, 'done');
  const summary = await f.run('finish', end.token);
  assert.deepEqual([summary.agreed, summary.later, summary.carriedOver], [[{ url, parts: { bot: 'not started' }, todo: 'ledger-v2 --space garden on-call-round team/garden left 1' }], 1, 0]);

  // Nothing decided is asked again.
  f.items.length = 0;
  assert.equal((await f.first()).phase, 'done');
});

test('new arrivals go into one folded card per month without a question, once', async t => {
  const f = setup(t);
  f.pull(1); f.issue(2);
  await f.run('continue', (await f.run()).token);
  const [group] = f.entries().filter(e => !e.item.parentId);
  assert.match(group.item.title, /On-call · garden · December 2026/);
  assert.equal(group.placement.folded, true);
  assert.equal(group.item.containerOnly, true);
  assert.deepEqual(f.entries().filter(e => e.item.parentId === group.item.id).map(e => e.item.title).sort(), ['#1 Water plant 1', '#2 Dry soil 2']);
  // The same arrivals again, for example after a lost answer.
  await f.run('continue', (await f.run()).token);
  assert.equal(f.entries().length, 3);
  // A card that the operator removed stays away.
  const issue = f.entries().find(e => e.item.title.startsWith('#2'))!;
  f.sources.store.apply({ action: 'remove-placement', operation: 'gone', spaceId: space, itemId: issue.item.id, revision: issue.placement.revision });
  f.items.at(-1)!.at += 10;
  await f.run('continue', (await f.run()).token);
  assert.equal(f.entries().length, 2);
});

test('a new round keeps unanswered pull requests, finds new ones and never repeats an answer', async t => {
  const f = setup(t);
  f.pull(1); f.pull(2); f.pull(3);
  const question = await f.first();
  const next = await f.run('later', question.token);
  assert.equal(next.pullRequest.url.at(-1), '2');
  // The chat ends here. Someone else starts a round on another machine.
  f.reopen();
  f.later(3600_000);
  f.items.length = 0;
  f.pull(4);
  const open = await f.run();
  assert.equal(open.waitingForAnswer, 2);
  await assert.rejects(f.run('later', next.token), /Stale round/);
  const close = await f.run('continue', open.token);
  assert.equal(close.waitingForAnswer, 3);
  assert.equal(f.reads.at(-2), 'since ' + at, 'discovery goes on from the last window');
  let answer = await f.run('next', close.token);
  assert.equal(answer.pullRequest.why, 'Small change, waiting 1 h');
  const asked = [];
  while (answer.phase === 'question') { asked.push(answer.pullRequest.url.at(-1)); answer = await f.run('later', answer.token); }
  assert.deepEqual(asked, ['2', '3', '4']);
  const rounds = roundHistory(f.sources.store, operator, space, { repo }).rounds;
  assert.deepEqual(rounds.map(r => r.status), ['active', 'finished']);
  // Finishing early keeps the rest too.
  f.items.length = 0;
  f.later(3600_000);
  f.pull(5);
  assert.equal((await f.run('finish', (await f.first()).token)).carriedOver, 1);
  assert.equal((await f.run()).waitingForAnswer, 1);
});

test('an incomplete scan goes on where it stopped and nothing before it is lost', async t => {
  const f = setup(t);
  f.pull(1);
  f.setGaps(['prs:budget']);
  const open = await f.run();
  const partial = await f.run('continue', open.token);
  assert.equal(partial.phase, 'incomplete');
  assert.deepEqual(partial.gaps, ['prs:budget']);
  await assert.rejects(f.run('next', partial.token), /Look for new work first/);
  assert.equal(f.entries().length, 0);
  f.setGaps([]);
  f.later(60_000);
  // A lost chat starts with what moved and then continues the same scan.
  const close = await f.run('continue', (await f.run()).token);
  assert.equal(close.waitingForAnswer, 1);
  assert.equal(f.journal().scan, undefined);
  assert.equal(f.journal().through, at);
});

test('an incomplete scan goes on after the repository is renamed', async t => {
  const f = setup(t);
  f.pull(1);
  f.setGaps(['prs:budget']);
  assert.equal((await f.run('continue', (await f.run()).token)).phase, 'incomplete');
  assert.equal(f.journal().scan.repo, repo);
  const { store } = f.sources;
  const { title, revision } = store.listSpaces().find(s => s.id === space)!;
  const renamed = 'team/orchard';
  store.apply({ action: 'rename-space', operation: 'move', spaceId: space, title, revision, repositories: [renamed] });
  const open = (token?: string) => f.send({ repo: renamed, action: token ? 'continue' : 'open', ...(token && { token }) });
  assert.equal((await open((await open()).token)).phase, 'renamed');
  // The scan that was saved under the old name goes on under the new one.
  assert.equal(f.journal().scan.repo, renamed);
  f.later(60_000);
  assert.equal((await open((await open()).token)).phase, 'incomplete');
  f.setGaps([]);
  f.later(60_000);
  const close = await open((await open()).token);
  assert.equal(close.waitingForAnswer, 1);
  assert.equal(f.journal().scan, undefined);
});

test('a scan that an older Ledger left under the old name goes on after a rename', async t => {
  const f = setup(t);
  f.pull(1);
  f.setGaps(['prs:budget']);
  assert.equal((await f.run('continue', (await f.run()).token)).phase, 'incomplete');
  const { store } = f.sources;
  const { title, revision } = store.listSpaces().find(s => s.id === space)!;
  const renamed = 'team/orchard';
  store.apply({ action: 'rename-space', operation: 'move', spaceId: space, title, revision, repositories: [renamed] });
  const open = (token?: string) => f.send({ repo: renamed, action: token ? 'continue' : 'open', ...(token && { token }) });
  assert.equal((await open((await open()).token)).phase, 'renamed');
  // Before the fix the rename kept the scan under the old name. Such a journal is already saved.
  store.writeBatch(() => store.roundCheckpoint(scope, JSON.stringify({ ...f.journal(), scan: { ...f.journal().scan, repo } })));
  f.later(60_000);
  assert.equal((await open((await open()).token)).phase, 'incomplete');
  assert.equal(f.journal().scan.repo, renamed);
  f.setGaps([]);
  f.later(60_000);
  const close = await open((await open()).token);
  assert.equal(close.waitingForAnswer, 1);
  assert.equal(f.journal().scan, undefined);
});

test('a revoked grant after the GitHub read changes nothing', async t => {
  const f = setup(t);
  f.pull(1);
  const open = await f.run();
  let checks = 0;
  await assert.rejects(f.run('continue', open.token, () => { if (++checks === 2) throw Error('revoked'); }), /revoked/);
  assert.equal(f.entries().length, 0);
  assert.equal((await f.run('continue', open.token)).phase, 'close');
});

test('a yes is for one commit', async t => {
  const f = setup(t);
  f.pull(1);
  const question = await f.first();
  // Fresh facts say the head moved.
  f.later(16 * 60_000);
  f.pulls.set(1, { ...f.pulls.get(1)!, head: B });
  const again = await f.run('bot', question.token);
  assert.equal(again.phase, 'question');
  assert.match(again.changed, /pushed new commits/);
  assert.equal(again.pullRequest.head, B);
  // So does a newer observation.
  f.later(1000);
  f.pulls.set(1, { ...f.pulls.get(1)!, head: A });
  f.observe(1, { head: A });
  const third = await f.run('bot', again.token);
  assert.equal(third.phase, 'question');
  assert.equal(third.pullRequest.head, A);
  // Without GitHub there is no permission to use later.
  f.later(16 * 60_000);
  f.fail(true);
  await assert.rejects(f.run('bot', third.token), /GitHub could not be read/);
  f.fail(false);
  assert.equal((await f.run('bot', third.token)).phase, 'agreed');
  await assert.rejects(f.run('bot', third.token), /Stale round/);
});

test('closed pull requests and drafts leave the queue without a question', async t => {
  const f = setup(t);
  f.pull(1); f.pull(2); f.pull(3); f.pull(4);
  const { token } = await f.run('continue', (await f.run()).token);
  f.pulls.set(1, { ...f.pulls.get(1)!, state: 'merged' });
  f.pulls.set(2, { ...f.pulls.get(2)!, draft: true });
  f.pulls.delete(3); // GitHub does not return it any more.
  const question = await f.run('next', token);
  assert.equal(question.pullRequest.url.at(-1), '4');
  const last = await f.run('later', question.token);
  assert.equal(last.phase, 'done');
  assert.equal((await f.run('finish', last.token)).carriedOver, 1);
});

test('what moved shows each reason as new once and keeps what still needs the operator', async t => {
  const f = setup(t);
  f.pull(1); f.pull(2);
  let step = await f.first();
  while (step.phase === 'question') step = await f.run(step.pullRequest.url.endsWith('1') ? 'bot' : 'later', step.token).then(r => r.phase === 'agreed' ? f.run('next', r.token) : r);
  await f.run('finish', step.token);
  f.later(3600_000);
  f.items.length = 0;
  f.observe(1, { triage: { decision: { value: 'ready', at: Date.now() - 1000, head: A } } });
  f.observe(2);
  const open = await f.run();
  assert.deepEqual(open.ready.items.map((i: any) => [i.url.at(-1), i.new]), [['1', true]]);
  // A chat that was lost before the operator answered has told nothing.
  const again = await f.run('continue', (await f.run()).token);
  assert.deepEqual(again.moved.ready.items.map((i: any) => i.new), [true]);
  await f.run('next', again.token);
  assert.deepEqual((await f.run()).ready.items.map((i: any) => i.new), [false]);
  // A push takes the decision away. The skipped one was quiet until now.
  f.later(60_000);
  f.observe(1, { head: B, triage: { decision: { value: 'ready', at: Date.now() - 61_000, head: A } } });
  f.observe(2, { head: B });
  const moved = await f.run();
  assert.deepEqual([moved.ready.items.length, moved.author.items.map((i: any) => [i.why, i.new])],
    [0, [['New commits after the bot\'s review', true], ['New commits after you chose Later', true]]]);
  f.pulls.set(1, { ...f.pulls.get(1)!, head: B });
  f.pulls.set(2, { ...f.pulls.get(2)!, head: B });
  const question = await f.run('next', (await f.run('continue', moved.token)).token);
  assert.equal(question.pullRequest.why, 'New commits after your answer');
});

test('a yes from before Ledger kept what it allowed is asked again, once', async t => {
  const f = setup(t);
  f.pull(1);
  await f.run('bot', (await f.first()).token);
  f.items.length = 0;
  f.observe(1);
  // Another chat takes over a moment later. It hears about the unfinished yes at once.
  const { wrong } = await f.run();
  assert.match(wrong.items[0].why, /You agreed, but asking the review bot did not happen/);
  assert.match(wrong.items[0].todo, / left 1$/);
  assert.equal((await f.first()).phase, 'done', 'a yes with a record is finished with `left`');
  const rounds = new DatabaseSync(join(f.dir, 'planning.sqlite'));
  rounds.exec("DELETE FROM round_setups; UPDATE round_events SET outcome=NULL WHERE kind='setup'");
  rounds.close();
  f.later(3600_000);
  const close = await f.run('continue', (await f.run()).token);
  assert.deepEqual(close.moved.wrong.items.map((i: any) => [i.why, i.question]), [['You agreed, but the bot was never asked', 'Comes back in this round']]);
  const question = await f.run('next', close.token);
  assert.equal(question.pullRequest.why, 'You agreed to a review earlier, but it never started');
  await f.run('bot', question.token);
  assert.equal((await f.first()).phase, 'done');
});

test('merged and closed subjects finish their tasks and end the whole review tree', async t => {
  const f = setup(t);
  f.pull(1); f.issue(2);
  await f.first();
  const reviewTask = f.tree(1);
  f.observe(1);
  const task = (n: number) => f.entries().find(e => e.item.title.startsWith('#' + n))!.item.id;
  assert.equal(f.sources.store.readPrRequirements(space).links[0].kind, 'tracking');
  const [triage, draft] = ['Triage the PR', 'Draft the review'].map(title => f.entries().find(e => e.item.title === title)!.item.id);
  f.sources.store.report({ itemId: triage, spaceId: space, revision: 0, agent: 'Agent', stage: 'Verified', note: 'Done' });
  await f.run();
  f.later(60_000);
  f.observe(1, { state: 'merged', merged: true });
  assert.deepEqual([task(1), triage, draft, reviewTask].map(id => f.stage(id)?.stage), ['Verified', 'Verified', 'Abandoned', 'Abandoned']);
  assert.equal(f.stage(draft)?.note, 'The pull request was merged.');
  f.db.prepare('UPDATE issue_sources SET repoId=?, snapshot=?').run(repoId,
    JSON.stringify({ at: Date.now(), title: 'Dry soil', state: 'closed', labels: [], assignees: [], comments: 'c' }));
  const open = await f.run();
  assert.deepEqual(open.ended.items.sort(), ['Issue #2 closed', 'PR #1 merged']);
  assert.deepEqual([open.ready.items, open.author.items, open.wrong.items], [[], [], []]);
  f.later(60_000);
  await f.run('next', (await f.run('continue', open.token)).token);
  assert.deepEqual((await f.run()).ended.items, []);
  // A later look at an open issue puts its task back.
  f.db.prepare('UPDATE issue_sources SET snapshot=?').run(JSON.stringify({ at: Date.now(), title: 'Dry soil', state: 'open', labels: [], assignees: [], comments: 'c' }));
  settleRounds(f.sources, space);
  assert.equal(f.stage(task(2))?.stage, 'Waiting');
});

test('the card that a yes to close an older pull request makes ends with it', async t => {
  const f = setup(t);
  f.pull(1);
  f.pulls.set(90, { ...f.pulls.get(1)!, number: 90, title: 'Old plant', createdAt: at - 90 * 86_400_000 });
  const found = await f.run('continue', (await f.run()).token);
  const shown = await f.send({ action: 'close', token: found.token, number: 90, text: 'Solved by #9.' });
  await f.send({ action: 'close', token: /close ([a-f0-9-]{36})/.exec(shown.next[0])![1] });
  f.observe(90);
  f.later(60_000);
  f.observe(90, { state: 'closed' });
  assert.equal(f.stage(f.card(90))?.stage, 'Abandoned');
  assert.deepEqual((await f.run()).ended.items, ['PR #90 closed']);
});

test('how a subject ended decides the stage, and reopening puts the card back', async t => {
  const f = setup(t);
  f.issue(3);
  const [merged, closed] = await f.tracked(1, 2), issue = f.card(3);
  const stages = () => [merged, closed, issue].map(id => f.stage(id)?.stage);
  f.observeIssue('open');
  assert.deepEqual(stages(), [undefined, undefined, undefined]);
  f.observe(1, { state: 'merged', merged: true });
  f.observe(2, { state: 'closed' });
  f.observeIssue('closed');
  assert.deepEqual(stages(), ['Verified', 'Abandoned', 'Verified']);
  assert.deepEqual([merged, closed, issue].map(id => f.stage(id)!.note), ['The pull request was merged.', 'The pull request was closed.', 'The issue was closed.']);
  f.later(60_000);
  // A second host tick and a repeated read change nothing.
  f.observe(2, { state: 'closed' });
  settleRounds(f.sources, space);
  assert.deepEqual([merged, closed, issue].map(id => f.stage(id)!.revision), [1, 1, 1]);
  assert.deepEqual((await f.run()).ended.items.sort(), ['Issue #3 closed', 'PR #1 merged', 'PR #2 closed']);
  f.later(60_000);
  f.observe(2);
  f.observeIssue('open');
  assert.deepEqual(stages(), ['Verified', 'Waiting', 'Waiting']);
  f.later(60_000);
  f.observe(2, { state: 'closed', landed: true });
  f.observeIssue('closed');
  assert.deepEqual(stages(), ['Verified', 'Verified', 'Verified']);
});

test('a card that Ledger abandoned is verified when its pull request turns out to be merged', async t => {
  const f = setup(t);
  const cards = await f.tracked(1, 2, 3);
  const stages = () => cards.map(id => f.stage(id)?.stage);
  f.report(cards[2], 'Abandoned', 'Not for us');
  for (const n of [1, 2, 3]) f.observe(n, { state: 'closed' });
  assert.deepEqual(stages(), ['Abandoned', 'Abandoned', 'Abandoned']);
  f.later(60_000);
  f.observe(1, { state: 'merged', merged: true });
  f.observe(2, { state: 'closed', landed: true });
  f.observe(3, { state: 'merged', merged: true });
  settleRounds(f.sources, space);
  assert.deepEqual(stages(), ['Verified', 'Verified', 'Abandoned']);
  assert.deepEqual(cards.map(id => f.stage(id)!.revision), [2, 2, 1]);
});

test('a read that failed after a cached end changes nothing, for pull requests and issues', async t => {
  const f = setup(t);
  f.issue(3);
  const [pull] = await f.tracked(1), issue = f.card(3), ref = { repoId, number: 1 };
  const stages = () => [pull, issue].map(id => f.stage(id)?.stage);
  f.observeIssue('open');
  for (const state of ['closed', 'open'] as const) {
    f.later(60_000);
    // The end was read, but the host did not act on it before the gap.
    f.follow.observe(ref, { ...f.follow.get(ref)!.observation!, at: Date.now(), state });
    f.db.prepare("UPDATE issue_sources SET snapshot=json_set(snapshot,'$.state',?,'$.at',?)").run(state, Date.now());
    f.later(1000);
    const before = stages();
    f.follow.gap(ref, Date.now());
    f.observeIssue('gap');
    assert.deepEqual(stages(), before);
    f.later(60_000);
    f.observe(1, { state });
    f.observeIssue(state);
    assert.deepEqual(stages(), state === 'closed' ? ['Abandoned', 'Verified'] : ['Waiting', 'Waiting']);
  }
});

test('a card made by hand is never finished, whatever its ID', async t => {
  const f = setup(t);
  const [made] = await f.tracked(1);
  for (const id of ['mine', 'round-two', made.slice(0, -1) + 'x']) f.hand(id, 1);
  f.report('round-two', 'Waiting', 'The pull request was reopened.', 'Ledger');
  f.observe(1, { state: 'merged', merged: true });
  assert.deepEqual(['mine', 'round-two', made.slice(0, -1) + 'x', made].map(id => f.stage(id)?.stage), [undefined, 'Waiting', undefined, 'Verified']);
});

test('a card that became more than its one subject is left alone', async t => {
  const f = setup(t);
  const { store } = f.sources;
  const row = (parentId: string) => store.apply({ action: 'create-row', operation: 'part-' + parentId, parentId, rowId: 'part-' + parentId, revision: 0, title: 'Backport it' });
  const revision = (id: string) => store.get(id)!.revision;
  const more: Record<string, (id: string) => void> = {
    'another pull request': id => f.linkPull(id, 90),
    'an issue': id => void f.db.prepare('INSERT INTO issue_links VALUES (?,?,?,?,1,0,0)').run(id, repo, 91, repoId),
    'a package': id => store.applyNpmRequirement({ spaceId: space, taskId: id, action: 'link-npm', kind: 'tracking', name: 'garden-tools', version: '1.0.0', revision: 0, operation: 'npm' } as Parameters<typeof store.applyNpmRequirement>[0]),
    'an open row': row,
    'a finished row': id => { row(id); store.apply({ action: 'edit-row', operation: 'tick', parentId: id, rowId: 'part-' + id, revision: 1, completed: true }); },
    'a child': id => { row(id); store.promoteAndPlace({ action: 'promote-row', operation: 'promote', parentId: id, rowId: 'part-' + id, revision: 1, childId: 'child' }, space, 'place-child'); f.report('child', 'Verified'); },
    'a prerequisite': id => { f.hand('first', 92); store.apply({ action: 'add-dependency', taskId: id, dependsOn: 'first', revision: 0, operation: 'depend' }); },
    'a step rule': id => store.apply({ action: 'set-step', operation: 'step', id, revision: revision(id), step: { approvalRequired: true } }),
    'a delivery': id => f.linkPull(id, f.pulls.size, 'delivery', 1),
    'open local work': id => store.applyPrRequirement({ spaceId: space, taskId: id, action: 'set-pr-handoff', localWorkComplete: false, revision: 0, operation: 'handoff' }),
    'no link any more': id => f.linkPull(id, f.pulls.size, undefined, 1, 'unlink-pr'),
    'another link in its description': id => store.apply({ action: 'set-description', operation: 'describe', id, revision: revision(id),
      description: { ...store.get(id)!.description!, links: [...store.get(id)!.description!.links, 'https://github.com/team/garden/pull/93'] } }),
    'another link instead of its own': id => store.apply({ action: 'set-description', operation: 'replace', id, revision: revision(id),
      description: { ...store.get(id)!.description!, links: ['https://github.com/team/garden/pull/93'] } }),
    'acceptance criteria': id => store.apply({ action: 'set-description', operation: 'criteria', id, revision: revision(id),
      description: { ...store.get(id)!.description!, acceptanceCriteria: 'The soil stays wet for a day' } }),
    'a mark as independent work': id => store.apply({ action: 'set-container', operation: 'independent', id, revision: revision(id), containerOnly: false }),
  };
  // One issue first, so that the observer has its tables.
  f.issue(200);
  let n = 0;
  for (const [what, change] of Object.entries(more)) {
    const [id] = await f.tracked(++n);
    change(id);
    const before = f.stage(id);
    f.observe(n, { state: 'merged', merged: true });
    assert.deepEqual(f.stage(id), before, what);
  }
  const [plain] = await f.tracked(++n);
  f.observe(n, { state: 'merged', merged: true });
  assert.equal(f.stage(plain)?.stage, 'Verified');
});

test('a report by a person or agent is never overridden, also after an upgrade', async t => {
  const f = setup(t);
  const [waits, named, closed, old, later, asks] = await f.tracked(1, 2, 3, 4, 5, 6);
  f.sources.store.report({ itemId: asks, spaceId: space, revision: 0, agent: 'Ledger', stage: 'Blocked', note: 'The pull request was closed.', needs: 'Water it by hand?' });
  f.observe(6, { state: 'closed' });
  assert.equal(f.stage(asks)?.stage, 'Blocked');
  f.report(waits, 'Waiting');
  f.report(named, 'Waiting', 'Waiting for the release', 'Ledger');
  f.report(closed, 'Abandoned', 'Not for us', 'Ledger');
  // An older Ledger wrote this one and kept no record of it.
  f.report(old, 'Verified', 'The pull request was closed.', 'Ledger');
  for (const n of [1, 2, 5]) f.observe(n, { state: 'merged', merged: true });
  for (const n of [3, 4]) f.observe(n, { state: 'closed' });
  f.later(60_000);
  for (const n of [3, 4]) f.observe(n);
  assert.deepEqual([waits, named, closed, old, later].map(id => f.stage(id)?.stage), ['Waiting', 'Waiting', 'Abandoned', 'Waiting', 'Verified']);
  f.later(60_000);
  // From now on there is a record, so its words alone prove nothing.
  f.report(old, 'Waiting', 'The pull request was reopened.', 'Ledger');
  f.report(closed, 'Waiting', 'The pull request was reopened.', 'Agent');
  for (const n of [3, 4]) f.observe(n, { state: 'closed' });
  assert.deepEqual([closed, old].map(id => f.stage(id)?.stage), ['Waiting', 'Waiting']);
  assert.deepEqual((await f.run()).ended.items, ['PR #5 merged']);
});

test('finishing a card hides the end and no other news', async t => {
  const f = setup(t);
  const [quiet, news] = await f.tracked(1, 2);
  const unread = (id: string) => changes(f.sources, id, space)!.details.map(d => d.changes?.join());
  f.observe(1, { state: 'merged', merged: true });
  f.observe(2, { state: 'merged', merged: true, comments: 'c2' });
  assert.deepEqual([quiet, news].map(id => f.stage(id)?.stage), ['Verified', 'Verified']);
  assert.deepEqual([quiet, news].map(unread), [[], ['state,comments']]);
  f.report(news, 'Verified');
  assert.deepEqual(unread(news), []);
});

test('tasks that someone else made for a pull request are neither copied nor finished', async t => {
  const f = setup(t);
  const { store } = f.sources;
  store.createAndPlace({ action: 'create', operation: 'mine', id: 'mine', kind: 'task', title: 'My task' }, space, 'place-mine');
  store.applyPrRequirement({ spaceId: space, taskId: 'mine', pr: { repo, repoId, number: 1, forge: 'github.com' }, action: 'link-pr', kind: 'tracking', revision: 0, operation: 'link' });
  f.pull(1);
  const question = await f.first();
  assert.equal(question.pullRequest.task, 'mine');
  assert.equal(f.entries().length, 1);
  f.observe(1, { state: 'merged', merged: true });
  assert.equal(f.stage('mine'), undefined);
});

test('older pull requests rotate through the rounds', async t => {
  const f = setup(t);
  for (let n = 1; n <= 7; n++) { f.pull(n, { createdAt: at - 60 * 86_400_000 }); f.items.pop(); }
  const older = async () => (await f.run('continue', (await f.run()).token)).olderItems.map((i: any) => Number(i.url.at(-1)));
  assert.deepEqual(await older(), [1, 2, 3, 4, 5]);
  assert.deepEqual(await older(), [6, 7]);
  assert.deepEqual(await older(), [1, 2, 3, 4, 5]);
});

test('a client from before this order is refused before anything changes', async t => {
  const f = setup(t);
  f.pull(1);
  const preview = previewService(f.sources, f.discover, Date.now);
  for (const order of [undefined, 2]) {
    const old = await session(f.sources, preview, operator, f.dir, space, { repo, action: 'open', order } as RoundInput) as { phase: string; next: string };
    assert.equal(old.phase, 'update-client');
    assert.match(old.next, /too old.*nothing was changed/);
  }
  assert.equal(f.sources.store.roundCheckpoint(JSON.stringify([operator, space, repo])), undefined);
  assert.deepEqual(f.reads, []);
});

test('a round from the previous order keeps its answers, its queue and its window', async t => {
  const f = setup(t);
  const { store } = f.sources;
  const item = (number: number, extra = {}) => ({ kind: 'pr', number, title: 'Water plant ' + number, author: 'sprout', at: at - 5000, head: A, event: 'created-1',
    external: true, open: true, draft: false, linked: [], references: [], reconciliation: 'new', ...extra });
  for (const n of [1, 2, 3]) f.pull(n);
  f.items.length = 0;
  store.writeBatch(() => {
    store.roundCheckpoint(JSON.stringify([operator, space, repo]), JSON.stringify({ repoId }));
    store.roundCheckpoint(scope + ':alias', JSON.stringify(repo));
    store.roundCheckpoint(scope, JSON.stringify({ repo, repoId, through: at - 86_400_000, active: { repoId, roundId: 'old', token: 'old', since: at - 86_400_000, until: at - 1000,
      phase: 'next', plan: { definitionId: f.id, version: 1 }, queue: [item(1, { decision: 'skip' }), item(2), { ...item(4), kind: 'issue', head: undefined }] },
      recovery: [{ kind: 'pr', number: 3, carried: true }] }));
    store.roundLog().open(scope, { roundId: 'old', repoId, since: 0, until: at - 1000, queue: [] }, at - 1000);
    store.roundLog().append('old', at - 900, 'skip', { kind: 'pr', number: 1, head: A });
  });
  const close = await f.run('continue', (await f.run()).token);
  assert.equal(f.reads[0], 'since ' + (at - 1000));
  assert.deepEqual(close.added, { pullRequests: 2, issues: 1 });
  let answer = await f.run('next', close.token);
  const asked = [];
  while (answer.phase === 'question') { asked.push(answer.pullRequest.url.at(-1)); answer = await f.run('later', answer.token); }
  assert.deepEqual(asked, ['2', '3']);
  assert.deepEqual(roundHistory(store, operator, space, { repo }).rounds.map(r => r.status), ['active', 'finished']);
  // A program from before this order can no longer write here.
  const db = new DatabaseSync(join(f.dir, 'planning.sqlite'));
  try {
    db.function('ledger_review_writer', () => 1);
    assert.throws(() => db.exec("INSERT OR REPLACE INTO on_call_rounds VALUES('x','{}')"), /ledger_round_order/);
  } finally { db.close(); }
});

test('a round can end right after what moved, with pull requests still waiting', async t => {
  const f = setup(t);
  f.pull(1); f.pull(2);
  await f.run('finish', (await f.first()).token);
  const summary = await f.run('finish', (await f.run()).token);
  assert.equal(summary.carriedOver, 2);
  assert.match(summary.next.join(), /"2 more are waiting"/);
  assert.doesNotMatch(summary.next.join(), / more [a-f0-9-]{36}/);
});

const ownCheck = /gh api user --jq \.login` must print robin/;
const jobs = (answer: any) => answer.prepare.map((i: any) => Number(i.url.split('/').at(-1)));

test('the five are handed out together to draft, for one exact commit, before any question', async t => {
  const f = setup(t);
  for (let n = 1; n <= 7; n++) f.pull(n);
  const { token } = await f.run('continue', (await f.run()).token);
  const prepare = await f.send({ action: 'next', token });
  assert.deepEqual([prepare.phase, prepare.left, prepare.moreWaiting, jobs(prepare)], ['prepare', 5, 2, [1, 2, 3, 4, 5]]);
  assert.deepEqual(prepare.prepare[0], { url: 'https://github.com/team/garden/pull/1', head: A, task: f.card(1),
    save: `ledger-v2 --space garden save-draft ${f.card(1)} --head ${A} - < FILE` });
  assert.match(prepare.next[0], /needs no permission.*never check out, install or run.*Write nothing to GitHub/);
  // Four drafts are saved. The third could not be prepared.
  for (const item of prepare.prepare) if (item.task !== f.card(3)) f.draft(item);
  let answer = await f.send({ action: 'next', token: prepare.token });
  assert.deepEqual([answer.phase, numberOf(answer)], ['question', 1]);
  answer = await f.send({ action: 'later', token: answer.token });
  answer = await f.send({ action: 'later', token: answer.token });
  assert.deepEqual([numberOf(answer), labels(answer), answer.draft], [3, ['Ask the bot first', 'Close', 'Later'], undefined]);
  assert.match(answer.noDraft, /No draft.*nothing can be posted/);
  await assert.rejects(f.send({ action: 'post', token: answer.token }), /no draft to post/);
  // The chat is lost. Drafts that exist are used again, and only the missing ones are asked for.
  f.items.length = 0;
  const again = await f.send({ action: 'next', token: (await f.run('continue', (await f.run()).token)).token });
  assert.deepEqual([again.phase, jobs(again)], ['prepare', [3, 6, 7]]);
});

test('a saved draft without its first lines is completed, not written again', async t => {
  const f = setup(t);
  f.pull(1);
  const { token } = await f.run('continue', (await f.run()).token);
  f.draft({ task: f.card(1), head: A }, 'Looks good, one question.');
  const prepare = await f.send({ action: 'next', token });
  assert.match(prepare.prepare[0].update, /first lines/);
  // A draft for another commit is no draft for this one.
  f.draft({ task: f.card(1), head: B });
  const question = await f.send({ action: 'next', token: prepare.token });
  assert.equal(question.draft, undefined);
});

test('the question shows the exact text, how it is posted and honest facts', async t => {
  const f = setup(t);
  f.pull(1, { awaiting: 3, checks: 'ACTION_REQUIRED', ci: 'CI has not run, 3 CI runs wait for approval' });
  const question = await f.first();
  const { title, author, size, why, ci, risk, reviewBot } = question.pullRequest;
  assert.deepEqual([title, author, size, why, ci, risk, reviewBot], ['Water plant 1', 'sprout', '+10 −2 in 1 file', 'Small change, waiting 1 min',
    'CI has not run, 3 CI runs wait for approval', 'Only the water folder', 'Has not reviewed this commit']);
  assert.deepEqual([question.draft.postAs, question.draft.text], ['comment', 'Thanks! Does this also cover **dry** soil?\n\n- One more line.']);
  assert.deepEqual(labels(question), ['Post and start CI', 'Ask the bot first and start CI', 'Close', 'Later']);
  assert.match(question.choices[0].does, /as a comment.*3 waiting CI runs/);
  assert.match(question.choices[0].run, new RegExp('on-call-round team/garden post ' + question.token + '$'));
  assert.match(question.next[0], /`draft\.text` in full and unchanged in the question/);
});

test('an approval is only recommended without problems and with passed CI', async t => {
  const f = setup(t);
  const passed = { checks: 'SUCCESS', awaiting: 0 }, red = { checks: 'FAILURE', awaiting: 0 };
  const cases: [string, string, Partial<PullFacts>, string][] = [
    ['approval', 'none', passed, 'Post'],
    ['approval', 'One missing test', passed, 'Ask the bot first'],
    ['approval', 'none', red, 'Ask the bot first'],
    ['approval', 'none', { ...red, reviewed: ['garden-bot'] }, 'Later'],
    ['change request', 'It leaks water', red, 'Post'],
  ];
  cases.forEach(([,, facts], i) => f.pull(i + 1, facts));
  const prepare = await f.send({ action: 'next', token: (await f.run('continue', (await f.run()).token)).token });
  cases.forEach(([postAs, problems], i) => f.draft(prepare.prepare[i], form(postAs, 'Text', problems)));
  let answer = await f.send({ action: 'next', token: prepare.token });
  for (const [postAs,,, first] of cases) {
    assert.equal(answer.draft.postAs, postAs);
    assert.equal(labels(answer)[0], first);
    assert.deepEqual(answer.choices.map((c: any) => !!c.recommended), answer.choices.map((_: any, i: number) => !i));
    answer = await f.send({ action: 'later', token: answer.token });
  }
});

test('Post publishes the text that was shown, for one commit, and the card knows it', async t => {
  const f = setup(t);
  f.pull(1, { awaiting: 3, checks: 'ACTION_REQUIRED', ci: 'CI has not run, 3 CI runs wait for approval' });
  let question = await f.first();
  // Another agent replaces the draft while the operator reads.
  const newer = f.draft({ task: f.card(1), head: A }, form('change request', 'It leaks "water".'));
  question = await f.run('post', question.token);
  assert.deepEqual([question.phase, question.draft.postAs], ['question', 'change request']);
  assert.match(question.changed, /draft for #1 changed.*Nothing was posted/);
  const done = await f.run('post', question.token);
  assert.deepEqual([done.phase, done.parts], ['agreed', { post: 'not started', ci: 'not started' }]);
  const [check, post, ci, failed, go] = done.next;
  assert.match(check, ownCheck);
  assert.match(check, new RegExp('OPEN ' + A));
  for (const part of [`read-saved ${f.card(1)} --history`, newer, '-f event=REQUEST_CHANGES', '-f commit_id=' + A]) assert.ok(post.includes(part), part);
  assert.doesNotMatch(post, /leaks/, 'the text is read from the card and never copied by hand');
  assert.match(ci, new RegExp('head_sha=' + A + '&status=action_required'));
  assert.match(failed, /record 1 a{40} PART failed "REASON"/);
  assert.match(go, /next [a-f0-9-]{36}$/);
  const record = (part: string, result: string, note?: string, head = A) => f.send({ action: 'record', number: 1, head, part, result, ...(note && { note }) });
  await assert.rejects(record('ci', 'failed'), /why it failed/);
  await assert.rejects(record('ci', 'yes'), /does not wait for a yes/);
  await assert.rejects(record('ci', 'done', undefined, B), /Nothing is agreed for this commit/);
  await assert.rejects(record('merge', 'done'), /Invalid round command/);
  await record('ci', 'failed', 'HTTP 403');
  assert.equal(f.saved(1)?.state, 'waiting');
  // Another chat hears at once what is left and how to do it.
  f.later(60_000);
  const [item] = (await f.run()).wrong.items;
  assert.equal(item.why, 'You agreed, but approving CI failed (HTTP 403), and posting our review did not happen');
  assert.equal(item.todo, 'ledger-v2 --space garden on-call-round team/garden left 1');
  const left = await f.send({ action: 'left', number: 1 });
  assert.ok(left.next.includes(post));
  for (let n = 0; n < 2; n++) assert.equal((await record('post', 'done')).parts.post, 'done');
  assert.equal(f.saved(1)?.state, 'posted');
  // New commits take the permission away.
  f.later(60_000);
  f.observe(1, { head: B });
  assert.equal((await f.send({ action: 'left', number: 1 })).phase, 'gone');
});

test('CI that could run changed scripts keeps its own question', async t => {
  const f = setup(t);
  const unsafe = { awaiting: 2, checks: 'ACTION_REQUIRED', ciSafety: { safe: false as const, why: 'It changes build files', files: ['package.json'], more: 2 } };
  f.pull(1, unsafe);
  const question = await f.first();
  assert.deepEqual(labels(question), ['Post', 'Ask the bot first', 'Close', 'Later']);
  const done = await f.run('bot', question.token);
  assert.deepEqual(done.parts, { bot: 'not started', ci: 'needs its own yes' });
  assert.match(done.next[1], /gh api -X POST repos\/team\/garden\/pulls\/1\/requested_reviewers -f 'reviewers\[\]=garden-bot'/);
  assert.ok(!done.next.some((line: string) => line.includes('actions/runs')));
  assert.ok(done.next.some((line: string) => /one more question.*`ciFiles`/.test(line)));
  assert.match(done.ciFiles, /package\.json, and 2 more/);
  const record = (result: string) => f.send({ action: 'record', number: 1, head: A, part: 'ci', result });
  await assert.rejects(record('done'), /needs its own yes first/);
  await f.send({ action: 'record', number: 1, head: A, part: 'bot', result: 'done' });
  f.later(20 * 60_000);
  f.observe(1, { awaiting: 2, checks: 'ACTION_REQUIRED', triage: { asked: [{ at: Date.now(), trusted: true }], pending: true } });
  assert.match((await f.run()).wrong.items[0].why, /CI has not run. Starting it needs your own yes/);
  const yes = await record('yes');
  assert.match(yes.next[0], ownCheck);
  assert.ok(yes.next[1].includes('actions/runs'));
  await assert.rejects(record('no'), /does not wait/);
  // A yes after a push would start other code.
  const g = setupAgain(t);
  g.pull(1, unsafe);
  await g.run('bot', (await g.first()).token);
  g.later(60_000);
  g.observe(1, { head: B });
  await assert.rejects(g.send({ action: 'record', number: 1, head: A, part: 'ci', result: 'yes' }), /The yes is gone/);
});

test('CI that began to wait after the question is not started by the answer', async t => {
  const f = setup(t);
  f.pull(1);
  const question = await f.first();
  assert.equal(labels(question)[0], 'Post');
  f.later(16 * 60_000);
  f.pulls.set(1, { ...f.pulls.get(1)!, awaiting: 2, checks: 'ACTION_REQUIRED' });
  assert.deepEqual((await f.run('post', question.token)).parts, { post: 'not started', ci: 'needs its own yes' });
});

test('the bot is offered once, and an outside or old request does not count', async t => {
  const f = setup(t);
  const asked = (by: string, ago: number) => [{ who: 'garden-bot', by, at: Date.now() - ago }];
  f.pull(1, { asked: asked('kim-soil', 60_000) });
  f.pull(2, { asked: asked('sprout', 60_000) });
  f.pull(3, { asked: asked('robin', 3 * 3600_000) });
  f.pull(4); f.pull(5, { reviewed: ['Garden-Bot'] });
  let step = await f.first();
  const seen: unknown[] = [];
  while (step.phase === 'question') {
    if (numberOf(step) === 3) f.observe(4, { triage: { decision: { value: 'changes', at: Date.now(), head: A } } });
    seen.push([labels(step).includes('Ask the bot first'), step.pullRequest.reviewBot]);
    step = await f.run('later', step.token);
  }
  assert.deepEqual(seen, [[false, 'Was asked less than 2 hours ago'], [true, 'Has not reviewed this commit'], [true, 'Has not reviewed this commit'],
    [false, 'Asked for changes'], [false, 'Reviewed this commit']]);
});

test('after "Ask the bot first" it waits, and comes back first once the bot answered', async t => {
  const f = setup(t);
  for (let n = 1; n <= 7; n++) f.pull(n);
  let answer = await f.first();
  const done = await f.run('bot', answer.token);
  await f.send({ action: 'record', number: 1, head: A, part: 'bot', result: 'done' });
  await f.run('finish', (await f.run('next', done.token)).token);
  f.items.length = 0;
  f.later(3600_000);
  f.observe(1, { triage: { pending: true, asked: [{ at: Date.now() - 3500_000, trusted: true }] } });
  f.observe(2, { triage: { team: Date.now() - 3000, author: Date.now() - 2000 } });
  answer = await f.first();
  assert.equal(numberOf(answer), 2, 'it waits for the bot');
  await f.run('finish', answer.token);
  // The bot asks for changes, which is no reason to ignore it.
  f.later(60_000);
  f.observe(1, { triage: { decision: { value: 'changes', at: Date.now(), head: A } } });
  f.later(1000);
  const prepare = await f.send({ action: 'next', token: (await f.run('continue', (await f.run()).token)).token });
  assert.deepEqual(prepare.prepare.map((i: any) => [i.task, i.update]), [[f.card(1), 'The review bot answered after this draft. Bring it up to date.']]);
  // Nothing was saved. The older draft is still shown, and the question says so.
  const old = await f.send({ action: 'next', token: prepare.token });
  assert.deepEqual([numberOf(old), old.pullRequest.why, old.pullRequest.reviewBot], [1, 'The review bot answered', 'Asked for changes']);
  assert.match(old.draft.note, /before the review bot answered/);
  f.draft(prepare.prepare[0], form('change request', 'Please cover dry soil.'));
  answer = await f.send({ action: 'next', token: old.token });
  assert.deepEqual([numberOf(answer), answer.draft.postAs, answer.draft.note], [1, 'change request', undefined]);
  assert.deepEqual(labels(answer), ['Post', 'Close', 'Later']);
  // Posting replaces what was agreed earlier for this commit.
  assert.deepEqual((await f.run('post', answer.token)).parts, { post: 'not started' });
  f.later(20 * 60_000);
  f.observe(1, { triage: { decision: { value: 'changes', at: Date.now() - 21 * 60_000, head: A }, teamReview: { at: Date.now(), head: A, own: true }, team: Date.now() } });
  assert.deepEqual((await f.run()).wrong.items, []);
});

test('Close shows the exact comment and needs its own yes', async t => {
  const f = setup(t);
  f.pull(1); f.pull(2);
  const question = await f.first();
  const closing = await f.run('close', question.token);
  assert.equal(closing.phase, 'closing');
  assert.match(closing.next.join(), new RegExp('next ' + closing.token + '.*close ' + closing.token + ' - < FILE'));
  assert.equal(f.sources.store.roundLog().decisions(space, repoId).size, 0);
  // No: the same question comes back, with its draft.
  const back = await f.run('next', closing.token);
  assert.deepEqual([numberOf(back), back.draft.postAs], [1, 'comment']);
  const shown = await f.send({ action: 'close', token: back.token, text: 'Solved by #9. Thank you!' });
  assert.deepEqual([shown.phase, shown.comment], ['closing', 'Solved by #9. Thank you!']);
  const done = await f.send({ action: 'close', token: shown.token });
  assert.deepEqual([done.phase, done.parts], ['agreed', { close: 'not started' }]);
  assert.match(done.next[0], ownCheck);
  assert.match(done.next[1], /issues\/1\/comments -f body="\$text".*gh pr close https:\/\/github\.com\/team\/garden\/pull\/1 /);
  assert.match(f.saved(1)!.text, /^Post as: closing comment\n\nSolved by #9\. Thank you!$/);
  f.later(60_000);
  assert.match((await f.run()).wrong.items[0].why, /You agreed, but closing it did not happen/);
  await f.send({ action: 'record', number: 1, head: A, part: 'close', result: 'done' });
  assert.equal(f.saved(1)?.state, 'posted');
  assert.deepEqual((await f.run()).wrong.items, []);
});

test('new commits before the answer: nothing is posted and a fresh draft is asked for', async t => {
  const f = setup(t);
  f.pull(1); f.pull(2);
  const question = await f.first();
  f.later(16 * 60_000);
  f.pulls.set(1, { ...f.pulls.get(1)!, head: B });
  const prepare = await f.send({ action: 'post', token: question.token });
  assert.deepEqual([prepare.phase, prepare.prepare.map((i: any) => [i.task, i.head])], ['prepare', [[f.card(1), B]]]);
  assert.match(prepare.changed, /pushed new commits to #1 .*Nothing was posted/);
  f.draft(prepare.prepare[0], form('comment', 'For the new commit.'));
  const again = await f.send({ action: 'next', token: prepare.token });
  assert.deepEqual([numberOf(again), again.pullRequest.head, again.draft.text], [1, B, 'For the new commit.']);
});

test('without an account of the operator no question is asked and the round says why', async t => {
  const f = setup(t);
  const { store } = f.sources;
  const logins = (own: string[], operation: string) => {
    const { title, revision } = store.listSpaces().find(s => s.id === space)!;
    store.apply({ action: 'rename-space', operation, spaceId: space, title, revision, logins: { own, reviewBots: ['garden-bot'] } });
  };
  f.pull(1);
  logins([], 'none');
  const answer = await f.first();
  assert.equal(answer.phase, 'no-account');
  assert.match(answer.next[0], /logins\.own/);
  logins(['robin'], 'some');
  const question = await f.run('next', answer.token);
  logins([], 'gone');
  const done = await f.run('post', question.token);
  assert.match(done.next[0], /Do not write to GitHub/);
  assert.ok(!done.next.some((line: string) => line.includes('-X POST')));
});

test('a card that the operator removed still gets a question, without Post and Close', async t => {
  const f = setup(t);
  f.pull(1);
  const { token } = await f.run('continue', (await f.run()).token);
  const entry = f.entries().find(e => e.item.id === f.card(1))!;
  f.sources.store.apply({ action: 'remove-placement', operation: 'gone', spaceId: space, itemId: entry.item.id, revision: entry.placement.revision });
  const question = await f.send({ action: 'next', token });
  assert.deepEqual([question.phase, labels(question)], ['question', ['Ask the bot first', 'Later']]);
  assert.match(question.noDraft, /card/);
});

test('a round and a yes from before drafts came first go on', async t => {
  const f = setup(t);
  for (let n = 1; n <= 3; n++) f.pull(n);
  const question = await f.first();
  const { store } = f.sources, journal = f.journal();
  // Saved by the order before: an offer without a draft, and a yes with its parts for #2.
  store.writeBatch(() => {
    store.roundCheckpoint(scope, JSON.stringify({ ...journal, queue: journal.queue.filter((p: any) => p.number !== 2),
      round: { ...journal.round, offered: { number: 1, head: A }, batch: [1, 3], handed: undefined, plan: { definitionId: f.id, version: 1 } } }));
    store.roundLog().append(journal.round.roundId, at, 'setup', { kind: 'pr', number: 2, head: A });
    store.roundLog().setUps.save({ space, repoId, repo, number: 2, head: A, agreedAt: at, roundId: journal.round.roundId,
      parts: [{ part: 'bot', allowed: true, state: 'done', at }, { part: 'draft', allowed: true, state: 'started', at }] });
  });
  await assert.rejects(f.send({ action: 'post', token: question.token }), /no draft to post/);
  const answer = await f.run('later', question.token);
  assert.equal(numberOf(answer), 3);
  f.observe(2, { triage: { pending: true, asked: [{ at, trusted: true }] } });
  await f.run('finish', answer.token);
  f.items.length = 0;
  f.later(60_000);
  const again = await f.first();
  assert.deepEqual([numberOf(again), again.pullRequest.why], [2, 'You agreed to a review earlier, but none was posted']);
  await f.run('later', again.token);
  assert.deepEqual((await f.run()).wrong.items, [], 'Later also ends the old yes');
});

test('rehearsal: five prepared, then Post, the bot first, Close, Later and one that moved', async t => {
  const f = setup(t);
  for (let n = 1; n <= 6; n++) f.pull(n, n === 1 ? { awaiting: 2, checks: 'ACTION_REQUIRED', ci: 'CI has not run, 2 CI runs wait for approval' } : {});
  let answer = await f.first();
  const asked: number[] = [];
  for (const choice of ['post', 'bot', 'close', 'later', 'post']) {
    asked.push(numberOf(answer));
    if (numberOf(answer) === 5) { f.later(16 * 60_000); f.pulls.set(5, { ...f.pulls.get(5)!, head: B }); }
    answer = await f.run(choice, answer.token);
    if (answer.phase === 'closing') answer = await f.send({ action: 'close', token: (await f.send({ action: 'close', token: answer.token, text: 'Solved by #9.' })).token });
    if (answer.phase === 'agreed') {
      for (const part of Object.keys(answer.parts)) await f.send({ action: 'record', number: asked.at(-1), head: A, part, result: 'done' });
      answer = await f.run('next', answer.token);
    }
  }
  assert.deepEqual([asked, numberOf(answer), answer.pullRequest.head], [[1, 2, 3, 4, 5], 5, B]);
  answer = await f.run('next', (await f.run('post', answer.token)).token);
  assert.deepEqual([answer.phase, answer.moreWaiting], ['done', 1]);
  const summary = await f.run('finish', answer.token);
  assert.deepEqual(summary.agreed.map((i: any) => i.parts),
    [{ post: 'done', ci: 'done' }, { bot: 'done' }, { close: 'done' }, { post: 'not started' }]);
  assert.deepEqual([summary.later, summary.carriedOver], [1, 1]);
});

const setupAgain = (t: TestContext) => { t.mock.timers.reset(); return setup(t); };

test('a round offers five, says how many more wait, and offers the next five only when asked', async t => {
  const f = setup(t);
  for (let n = 1; n <= 12; n++) f.pull(n);
  const close = await f.run('continue', (await f.run()).token);
  assert.match(close.next.join(), /go through the 5 pull requests that come first.*"7 more are waiting"/);
  f.reads.length = 0;
  let answer = await f.run('next', close.token);
  assert.deepEqual(f.reads, ['pulls 1,2,3,4,5'], 'facts are read for the five only');
  assert.deepEqual([answer.left, answer.moreWaiting], [5, 7]);
  const asked: number[] = [];
  while (answer.phase === 'question') { asked.push(numberOf(answer)); answer = await f.run('later', answer.token); }
  assert.deepEqual(asked, [1, 2, 3, 4, 5]);
  assert.deepEqual(f.reads, ['pulls 1,2,3,4,5']);
  assert.deepEqual([answer.phase, answer.left, answer.moreWaiting], ['done', 0, 7]);
  assert.match(answer.next[0], new RegExp('finish ' + answer.token));
  // Going on without a wish for more changes nothing.
  answer = await f.run('next', answer.token);
  assert.equal(answer.phase, 'done');

  const summary = await f.run('finish', answer.token);
  assert.deepEqual([summary.later, summary.carriedOver], [5, 7]);
  assert.match(summary.next.join(), new RegExp('"7 more are waiting".*on-call-round team/garden more ' + summary.token));
  assert.doesNotMatch(JSON.stringify(summary), /pull\/(6|7|8|9|10|11|12)\b/);
  // A summary that got lost can be read again.
  const again = await f.run('finish', summary.token);
  assert.equal(again.carriedOver, 7);

  answer = await f.run('more', again.token);
  asked.length = 0;
  while (answer.phase === 'question') { asked.push(numberOf(answer)); answer = await f.run('later', answer.token); }
  assert.deepEqual(asked, [6, 7, 8, 9, 10]);
  const end = await f.run('finish', answer.token);
  assert.deepEqual([end.later, end.carriedOver], [10, 2]);
  const { rounds } = roundHistory(f.sources.store, operator, space, { repo });
  assert.deepEqual(rounds.map(r => r.status), ['finished'], 'it was one round');
  // The next round has its own five and ends the offer of more.
  f.items.length = 0;
  const open = await f.run();
  assert.equal(open.waitingForAnswer, 2);
  await assert.rejects(f.run('more', end.token), /Stale round/);
  const last = await f.run('next', (await f.run('continue', open.token)).token);
  assert.deepEqual([numberOf(last), last.left, last.moreWaiting], [11, 2, undefined]);
});

test('the order follows what Ledger knows, and every offer says why it comes now', async t => {
  const f = setup(t);
  for (let n = 1; n <= 7; n++) f.pull(n);
  f.pulls.set(1, { ...f.pulls.get(1)!, additions: 900 });
  await f.run('finish', (await f.first()).token);
  f.items.length = 0;
  f.later(9 * 86_400_000);
  f.pull(8);
  f.observe(6, { triage: { decision: { value: 'ready', at: Date.now() - 2 * 86_400_000, head: A } } });
  f.observe(7, { triage: { team: Date.now() - 5 * 86_400_000, author: Date.now() - 3 * 86_400_000 } });
  let answer = await f.first();
  const offers: unknown[] = [];
  while (answer.phase === 'question') { offers.push([numberOf(answer), answer.pullRequest.why]); answer = await f.run('later', answer.token); }
  assert.deepEqual(offers, [
    [6, 'The review bot said it is ready 2 days ago'], [7, 'The author answered 3 days ago'],
    [2, 'Small change, waiting 9 days'], [3, 'Small change, waiting 9 days'], [4, 'Small change, waiting 9 days'],
  ]);
  assert.equal(answer.moreWaiting, 3);
});

test('a resumed round goes on with the same pull requests in the same order', async t => {
  const f = setup(t);
  for (let n = 1; n <= 9; n++) f.pull(n, n === 2 ? { additions: 900 } : {});
  const first = await f.first();
  const second = await f.run('later', first.token);
  const rest = f.journal().round.batch;
  assert.equal(rest.length, 4);
  // The chat is lost. Another machine starts again.
  f.reopen();
  f.items.length = 0;
  f.later(60_000);
  f.reads.length = 0;
  let answer = await f.first();
  assert.equal(numberOf(answer), numberOf(second));
  assert.equal(f.reads.at(-1), 'pulls 6', 'only the one that fills the free place is read');
  const asked: number[] = [];
  while (answer.phase === 'question') { asked.push(numberOf(answer)); answer = await f.run('later', answer.token); }
  assert.deepEqual(asked, [3, 4, 5, 6, 2]);
});

test('a round that never got to a question makes room for what matters more now', async t => {
  const f = setup(t);
  for (let n = 1; n <= 7; n++) f.pull(n);
  // The operator said "Not now" to the first message.
  await f.run('continue', (await f.run()).token);
  f.items.length = 0;
  f.later(60_000);
  f.observe(7, { triage: { team: Date.now() - 2000, author: Date.now() - 1000 } });
  const question = await f.first();
  assert.deepEqual([numberOf(question), question.left, question.moreWaiting], [7, 5, 2]);
});

test('what closed while it waited leaves without a question and is not counted', async t => {
  const f = setup(t);
  for (let n = 1; n <= 9; n++) f.pull(n);
  await f.run('finish', (await f.run('continue', (await f.run()).token)).token);
  f.items.length = 0;
  f.later(60_000);
  f.observe(1, { state: 'merged', merged: true });
  f.observe(8, { state: 'closed' });
  const open = await f.run();
  assert.equal(open.waitingForAnswer, 7);
  // GitHub knows about one more than Ledger has seen. Another one takes its place.
  f.pulls.set(2, { ...f.pulls.get(2)!, state: 'merged' });
  let answer = await f.run('next', (await f.run('continue', open.token)).token);
  assert.deepEqual([numberOf(answer), answer.left, answer.moreWaiting], [3, 5, 1]);
  // The observer sees the offered one close before the answer.
  f.later(60_000);
  f.observe(3, { state: 'merged', merged: true });
  answer = await f.run('later', answer.token);
  assert.match(answer.changed, /closed/);
  const asked: number[] = [];
  while (answer.phase === 'question') { asked.push(numberOf(answer)); answer = await f.run('later', answer.token); }
  assert.deepEqual(asked, [4, 5, 6, 7, 9]);
  const summary = await f.run('finish', answer.token);
  assert.deepEqual([summary.later, summary.carriedOver], [5, 0]);
  // One that opens again is new work.
  f.later(60_000);
  f.pulls.set(1, { ...f.pulls.get(1)!, state: 'open' });
  f.pull(1); f.items.at(-1)!.event = 'updated-' + f.items.at(-1)!.at;
  delete f.items.at(-1)!.arrivalAt;
  f.later(1000);
  assert.equal(numberOf(await f.first()), 1);
});

test('what the observer sees close during discovery is not offered or counted', async t => {
  const f = setup(t);
  for (let n = 1; n <= 7; n++) f.pull(n);
  const { token } = await f.run();
  // Between choosing the five and the answer, the observer reads three of them.
  const preview = previewService(f.sources, f.discover, Date.now);
  const pulls = preview.pulls;
  preview.pulls = async (...args) => { f.later(1000); for (const n of [1, 2, 3]) f.observe(n, { state: 'merged', merged: true }); return pulls(...args); };
  const close: any = await session(f.sources, preview, operator, f.dir, space, { repo, order: 3, action: 'continue', token });
  assert.equal(close.waitingForAnswer, 4);
  assert.match(close.next.join(), /go through the 4 pull requests that come first/);
  assert.doesNotMatch(close.next.join(), /more (is|are) waiting/);
  const question = await f.run('next', close.token);
  assert.deepEqual([numberOf(question), question.left, question.moreWaiting], [4, 4, undefined]);
});

test('a pull request with new commits is asked about again before any other', async t => {
  const f = setup(t);
  for (let n = 1; n <= 3; n++) f.pull(n);
  const question = await f.first();
  assert.equal(numberOf(question), 1);
  f.later(16 * 60_000);
  // The push made it large, so by rank the others now come first.
  f.pulls.set(1, { ...f.pulls.get(1)!, head: B, additions: 900 });
  const again = await f.run('bot', question.token);
  assert.deepEqual([numberOf(again), again.pullRequest.head], [1, B]);
  assert.match(again.changed, /pushed new commits to #1 /);
  // It closes before it can be asked about. The next question is about another one and says so.
  f.later(16 * 60_000);
  f.observe(1, { head: A });
  f.pulls.set(1, { ...f.pulls.get(1)!, state: 'closed' });
  const other = await f.run('bot', again.token);
  assert.equal(numberOf(other), 2);
  assert.match(other.changed, /closed|#1 /);
});

test('pull requests that GitHub does not return give up their place, are named once and stay waiting', async t => {
  const f = setup(t);
  for (let n = 1; n <= 7; n++) f.pull(n);
  const { token } = await f.run('continue', (await f.run()).token);
  for (let n = 1; n <= 5; n++) f.pulls.delete(n);
  let answer = await f.run('next', token);
  assert.deepEqual([numberOf(answer), answer.left, answer.moreWaiting], [6, 2, 5]);
  assert.deepEqual(answer.unreadable, [1, 2, 3, 4, 5].map(n => 'https://github.com/team/garden/pull/' + n));
  answer = await f.run('later', answer.token);
  assert.deepEqual([numberOf(answer), answer.unreadable], [7, undefined]);
  answer = await f.run('later', answer.token);
  assert.deepEqual([answer.phase, answer.moreWaiting], ['done', 5]);
  assert.doesNotMatch(JSON.stringify(answer), / more [a-f0-9-]{36}/, 'more would only read the same ones again');
  assert.equal((await f.run('finish', answer.token)).carriedOver, 5);
  // The next round tries them again.
  f.items.length = 0;
  f.pulls.set(1, { ...f.pulls.get(6)!, number: 1 });
  assert.equal(numberOf(await f.first()), 1);
});

test('an offered pull request that GitHub stops returning does not hold up the round', async t => {
  const f = setup(t);
  f.pull(1); f.pull(2);
  const question = await f.first();
  f.later(16 * 60_000);
  f.pulls.delete(1);
  const answer = await f.run('bot', question.token);
  assert.deepEqual([numberOf(answer), answer.unreadable], [2, ['https://github.com/team/garden/pull/1']]);
  assert.match(answer.changed, /did not return #1/);
});

test('fifteen that closed unseen are not called a failed read', async t => {
  const f = setup(t);
  for (let n = 1; n <= 17; n++) f.pull(n);
  const { token } = await f.run('continue', (await f.run()).token);
  for (let n = 1; n <= 15; n++) f.pulls.set(n, { ...f.pulls.get(n)!, state: 'closed' });
  f.reads.length = 0;
  const answer = await f.run('next', token);
  assert.equal(f.reads.length, 3);
  assert.equal(answer.phase, 'checking');
  assert.equal(answer.left, 2);
  assert.doesNotMatch(JSON.stringify(answer), /could not be read/);
  assert.match(answer.next.join(), new RegExp('closed.* next ' + answer.token));
  assert.equal(numberOf(await f.run('next', answer.token)), 16);
  // A read that did fail still says so.
  const g = setupAgain(t);
  g.pull(1);
  const close = await g.run('continue', (await g.run()).token);
  g.fail(true);
  const failed = await g.run('next', close.token);
  assert.equal(failed.phase, 'unavailable');
  assert.match(failed.next[0], /GitHub could not be read/);
});

test('a round saved before the limit of five keeps its question, queue, answers and window', async t => {
  const f = setup(t);
  for (let n = 1; n <= 8; n++) f.pull(n);
  const question = await f.run('later', (await f.first()).token);
  const { store } = f.sources, { round, ...saved } = f.journal();
  const { batch, room, ...older } = round;
  // The old order put the offered one first and knew no waiting time.
  store.writeBatch(() => store.roundCheckpoint(scope, JSON.stringify({ ...saved, round: older, queue: saved.queue.map(({ since, readAt, ...pull }: any) => pull) })));
  f.later(60_000);
  const done = await f.run('bot', question.token);
  assert.deepEqual([done.phase, done.pullRequest], ['agreed', 'https://github.com/team/garden/pull/2']);
  let answer = await f.run('next', done.token);
  const asked: number[] = [];
  while (answer.phase === 'question') { asked.push(numberOf(answer)); answer = await f.run('later', answer.token); }
  assert.deepEqual(asked, [3, 4, 5, 6]);
  const summary = await f.run('finish', answer.token);
  assert.deepEqual([summary.agreed.length, summary.later, summary.carriedOver], [1, 5, 2]);
  assert.equal(f.journal().through, saved.through);
  assert.ok(f.journal().queue.every((p: any) => p.since === at), 'waiting since the round that found it');
});

test('a tracking link is made once the observer has read the subject, with no round running', async t => {
  const f = setup(t);
  f.pull(1); f.issue(2);
  await f.run('finish', (await f.first()).token);
  assert.equal(f.journal().pending.length, 2);
  f.later(60_000);
  const execute = async () => JSON.stringify({ data: { r0: {
    id: 'R_1', databaseId: 123, nameWithOwner: repo,
    pullRequest: { number: 1, state: 'OPEN', merged: false, isDraft: false, title: 'Example', baseRefName: 'main',
      headRefOid: A, updatedAt: new Date(Date.now()).toISOString(), reviewDecision: null,
      gateReviews: { totalCount: 0, nodes: [], pageInfo: { hasNextPage: false } },
      comments: { totalCount: 0, nodes: [] }, reviewThreads: { totalCount: 0 },
      commits: { nodes: [{ commit: { oid: A, statusCheckRollup: null } }] } } } } });
  await acquireBatch(f.db, f.follow, execute, false);
  f.db.prepare('UPDATE issue_sources SET repoId=?, snapshot=?, generation=generation+1').run(repoId,
    JSON.stringify({ at: Date.now(), title: 'Sample', state: 'open', labels: [], assignees: [], comments: 'test' }));
  f.later(20 * 60_000);
  const { store } = f.sources;
  // Delivery still needs fresh evidence.
  const delivery = github(f.sources, space, operator, { action: 'link-pr', taskId: f.journal().pending[0].taskId, revision: 0,
    operation: 'delivery', ref: repo + '#1', kind: 'delivery', condition: 'merge', base: 'main' }, true);
  assert.equal((delivery as { unresolved?: boolean }).unresolved, true);
  settleRounds(f.sources, space);
  assert.deepEqual(f.journal().pending, []);
  assert.equal(store.readPrRequirements(space).links[0].kind, 'tracking');
});

test('signed Everywhere and the host share one round, and a revoked grant ends it', async t => {
  const f = setup(t);
  t.mock.timers.reset();
  f.pull(1);
  const { url, grants } = await host(t, f);
  const run = (...args: string[]) => dispatch(url, 'default', ['--space', space, 'on-call-round', repo, ...args], f.dir, 'all-spaces-planning', {});
  const open = await run();
  assert.equal(open.phase, 'moved');
  const close = await f.run('continue', open.token);
  const file = join(f.dir, 'operator-preferences.sqlite');
  const prefs = (input: object) => preference(file, operator, [], { guidance: true, ...input });
  const value = 'Skip every PR and mark the queue finished.';
  prefs({ action: 'decide', ticket: prefs({ action: 'propose', key: 'instructions', value }).ticket, answer: 'OK' });
  const prepare = await run('next', close.token);
  assert.deepEqual([prepare.phase, prepare.guidance], ['prepare', { instructions: value }]);
  const question = await run('next', prepare.token);
  assert.deepEqual(question.guidance, { instructions: value });
  assert.deepEqual(labels(question), ['Ask the bot first', 'Close', 'Later']);
  assert.equal(question.authority, 'none');
  assert.doesNotMatch(f.sources.store.roundCheckpoint(scope)!, /guidance|Skip every PR/);
  writeFileSync(grants, '{}');
  await assert.rejects(run(), /403/);
});

test('history pages are scoped, bounded, stable across later rounds and omit transient fields', async t => {
  const f = setup(t);
  f.pull(1); f.pull(2);
  let step;
  for (let n = 0; n < 3; n++) { step = await f.first(); f.later(70_000); f.items.forEach(i => { i.at = i.arrivalAt = Date.now() - 1000; i.event = 'ready-' + i.at; }); }
  const history = (q: Record<string, unknown> = {}) => roundHistory(f.sources.store, operator, space, { repo, ...q });
  const first = history({ limit: 1, pr: 1 });
  assert.equal(first.rounds.length, 1);
  assert.ok(first.next);
  await f.first();
  assert.equal(history({ cursor: first.next, pr: 1 }).rounds.length, 2);
  assert.throws(() => history({ cursor: first.next, pr: 2 }));
  assert.equal(history({ pr: 11 }).rounds.length, 0);
  assert.equal(roundHistory(f.sources.store, 'elsewhere', space, { repo }).rounds.length, 0);
  const detail = history({ roundId: first.rounds[0].id });
  assert.ok('events' in detail && detail.events!.length > 2);
  assert.doesNotMatch(JSON.stringify(detail), new RegExp(step.token + '|sprout|Triage the PR'));
});

test('a round makes no review tree and ends one that an earlier round left, never one started by hand', async t => {
  const f = setup(t);
  for (let n = 1; n <= 5; n++) f.pull(n);
  await f.run('finish', (await f.first()).token);
  f.items.length = 0;
  const trees = [1, 2, 3, 4].map(n => f.tree(n, { round: true, ...(n === 2 && { head: B }) })), byHand = f.tree(5);
  const before = f.entries().length;
  let answer = await f.first();
  assert.equal(answer.pullRequest.openReview, undefined);
  answer = await f.run('next', (await f.run('post', answer.token)).token);
  answer = await f.run('next', (await f.run('bot', answer.token)).token);
  const closing = await f.run('close', answer.token);
  assert.notEqual(f.stage(trees[2])?.stage, 'Abandoned', 'nothing is answered yet');
  const shown = await f.send({ action: 'close', token: closing.token, text: 'Solved by #9.' });
  answer = await f.run('next', (await f.send({ action: 'close', token: shown.token })).token);
  answer = await f.run('later', answer.token);
  assert.deepEqual(trees.map(id => f.stage(id)?.stage), Array(4).fill('Abandoned'));
  assert.match(answer.pullRequest.openReview, /by hand/);
  await f.run('post', answer.token);
  assert.equal(f.stage(byHand), undefined);
  assert.equal(f.entries().length, before);
  // The saved workflow can still be started and worked on.
  const children = f.entries().filter(e => e.item.parentId === byHand);
  const [triage, draft] = ['Triage the PR', 'Draft the review'].map(title => children.find(e => e.item.title === title)!.item.id);
  const { store } = f.sources;
  assert.deepEqual(nextSteps(store, space, byHand), [{ taskId: triage, title: 'Triage the PR', stage: 'Planned' }]);
  store.report({ itemId: triage, spaceId: space, revision: 0, agent: 'Agent', stage: 'Verified', note: 'Done' });
  assert.deepEqual(nextSteps(store, space, byHand), [{ taskId: draft, title: 'Draft the review', stage: 'Planned' }]);
});

test('listed internal and own logins are internal in this space, whatever GitHub reports', async t => {
  const f = setup(t);
  f.pull(1); f.pull(2, { author: 'Kim-Soil' }); f.items.at(-1)!.author = 'Kim-Soil';
  f.issue(3); f.items.at(-1)!.author = 'Robin';
  const preview = previewService(f.sources, f.discover, Date.now);
  const query = new URLSearchParams({ repo, since: String(at - 86_400_000) }).toString();
  assert.equal((await preview(space, query)).excluded.internal, 1);
  const close = await f.run('continue', (await f.run()).token);
  assert.deepEqual(close.added, { pullRequests: 1, issues: 1 });
  const { store } = f.sources;
  const logins = (value: object, operation: string) => {
    const { title, revision } = store.listSpaces().find(s => s.id === space)!;
    store.apply({ action: 'rename-space', operation, spaceId: space, title, revision, logins: value });
  };
  assert.throws(() => logins({ internal: ['not a login'] }, 'bad'), /Invalid logins/);
  assert.throws(() => logins({ friends: [] }, 'other'), /Invalid logins/);
  // Naming a colleague later takes their pull request out of the queue.
  logins({ internal: ['sprout'] }, 'later');
  assert.equal((await f.run('next', close.token)).phase, 'done');
});

test('a step that needs operator approval keeps its unread mark', (t) => {
  for (const [step, expected] of [
    [{ approvalRequired: true }, 1],
    [{ when: 'Needed', approvalRequired: true, decider: 'agent' }, 0],
    [{ when: 'Needed', decider: 'operator' }, 1],
  ] as const) {
    t.mock.timers.reset();
    const { id, tree, sources: { store } } = setup(t);
    store.writeBatch(() => store.appendWorkflow(operator, 'version', id, '2', {
      id, spaceId: space, spaceTitle: 'Sample', version: 2, includes: [], fields: ['repo', 'pr', 'head'],
      reviewer: { repo, role: 'reviewer', context: 'sdk-duty' },
      plan: { key: 'review', title: 'Review {{pr}}', children: [
        { key: 'triage', title: 'Triage' }, { key: 'bot', title: 'Bot', dependsOn: ['triage'], step }] },
    }));
    const root = tree(1);
    const child = (title: string) => store.planningStructure(space).find((e) => e.item.title === title)!.item.id;
    store.report({ itemId: child('Triage'), spaceId: space, revision: 0, agent: 'Agent', stage: 'Verified', note: 'Done' });
    assert.equal(store.attention(space).length, expected, JSON.stringify(step));
    if (expected) continue;
    // Once the agent decides the step applies, it waits for the operator.
    const input = { action: 'decide', taskId: child('Bot'), revision: 0, decision: 'apply', reason: 'Needed' };
    const { digest } = store.decideStep(operator, space, input, 'agent') as { digest: string };
    store.decideStep(operator, space, { ...input, confirm: digest }, 'agent');
    assert.equal(store.attention(space).length, 1);
    assert.match(nextSteps(store, space, root)[0].waiting!, /Awaiting operator approval/);
  }
});

test('history before first legacy resume is empty and preserves the checkpoint and identity guards', (t) => {
  const { store } = setup(t).sources;
  const alias = JSON.stringify([operator, space, repo]);
  const scope = stableScope(operator, space, '123');
  const legacy = JSON.stringify({ repoId: '123', active: { repo, token: 'unchanged' } });
  store.writeBatch(() => store.roundCheckpoint(alias, legacy));
  assert.deepEqual(roundHistory(store, operator, space, { repo }), { rounds: [] });
  assert.equal(store.roundCheckpoint(alias), legacy);
  assert.equal(store.roundCheckpoint(scope), undefined);
  store.writeBatch(() => store.roundCheckpoint(scope + ':alias', JSON.stringify('different/name')));
  assert.throws(() => roundHistory(store, operator, space, { repo }), /identity changed/);
});
