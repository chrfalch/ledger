import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DeliveryStep } from '../core/delivery-order.js';
import { PlanningStore, type SpaceView } from '../core/planning.js';
import type { Update } from '../core/progress.js';
import type { PrCondition } from '../core/pr-requirements.js';
import type { Followed, Observation } from '../follow/store.js';
import { stateLabel } from './delivery.js';
import { lead } from './leadText.js';
import { meaning } from './ruleText.js';

const minute = 60_000, hour = 60 * minute, at = Date.now();
const head = 'a'.repeat(40);

function garden() {
  const store = PlanningStore.memory();
  let count = 0;
  const op = () => 'op-' + ++count;
  const observed = new Map<number, Partial<Observation> & { gone?: boolean }>();
  store.apply({ action: 'create-space', operation: op(), spaceId: 's', title: 'Garden' });
  const task = (id: string, title = id, kind: 'task' | 'idea' = 'task') => { store.createAndPlace({ action: 'create', operation: op(), id, kind, title }, 's', op()); };
  const child = (parentId: string, id: string) => {
    store.apply({ action: 'create-row', operation: op(), parentId, rowId: id, revision: 0, title: id });
    store.promoteAndPlace({ action: 'promote-row', operation: op(), parentId, rowId: id, revision: 1, childId: id }, 's', op());
  };
  const after = (taskId: string, dependsOn: string) => store.apply({ action: 'add-dependency', operation: op(), taskId, dependsOn, revision: 0 });
  const revisions = new Map<string, number>();
  const report = (itemId: string, stage: Update['stage'], extra: Partial<Pick<Update, 'needs' | 'note' | 'agent'>> & { review?: { reviewer: 'operator' | 'independent' | 'orchestrator'; check: string; evidence: string } } = {}) => {
    store.report({ spaceId: 's', itemId, revision: revisions.get(itemId) ?? 0, agent: 'Claude', stage, note: 'The note', ...extra });
    revisions.set(itemId, (revisions.get(itemId) ?? 0) + 1);
  };
  const pull = (taskId: string, number: number, observation: Partial<Observation> | undefined, { condition = 'merge' as PrCondition, local = true } = {}) => {
    if (observation) observed.set(number, observation);
    store.applyPrRequirement({ action: 'link-pr', operation: op(), spaceId: 's', taskId, revision: 0, kind: 'delivery', base: 'main', condition,
      pr: { forge: 'github.com', repoId: 'R1', repo: 'team/garden', number } } as Parameters<typeof store.applyPrRequirement>[0]);
    if (local) store.applyPrRequirement({ action: 'set-pr-handoff', operation: op(), spaceId: 's', taskId, revision: store.readPrRequirements('s', taskId).handoffs[0]?.revision ?? 0, localWorkComplete: true });
  };
  const fold = (itemId: string) => store.apply({ action: 'update-placement', operation: op(), spaceId: 's', itemId, revision: store.getPlacement('s', itemId)!.revision, folded: true, bookmarked: false, position: null });
  const view = () => store.canvasSnapshot('s', links => links.map(({ pr }): Followed => {
    const own = observed.get(pr.number!);
    return { repo: 'team/garden', repoId: 'R1', number: pr.number!, active: true, tasks: [], standalone: true, gapAt: null, ...(own && { observation: { at: at - minute, state: 'open', draft: false, merged: false,
      head, base: 'main', checks: 'SUCCESS', reviews: 'x', comments: 'none', reviewStates: [], ...own } as Observation }) } as Followed;
  }))!;
  const say = (id: string, now = at, change?: (entry: SpaceView['entries'][number], view: SpaceView) => void) => {
    const now_ = view();
    const entry = now_.entries.find(other => other.item.id === id)!;
    change?.(entry, now_);
    const said = lead(now_, entry, Math.max(now, Date.now() + now - at));
    assert.ok(said.title && said.text, said.state);
    assert.doesNotMatch(said.title + said.text, /undefined|NaN|\.\.| {2}/);
    return { ...said, meaning: entry.item.kind === 'task' && !entry.foldedState ? meaning({ view: now_, entry, state: stateLabel }) : '' };
  };
  return { store, op, task, child, after, report, pull, fold, view, say };
}
const nothing = /Nothing for you to do/;

test('what only the operator can do comes before a block and before what is waited for', () => {
  const { task, child, report, pull, say } = garden();
  task('a');
  pull('a', 7, { state: 'closed' });
  assert.equal(say('a').state, 'blocked-pr');
  report('a', 'Blocked', { needs: 'Say if PR #7 can be dropped' });
  const asked = say('a');
  assert.deepEqual([asked.state, asked.tone, asked.title], ['needs', 'needs', 'Needs you']);
  assert.match(asked.text, /^Say if PR #7 can be dropped\. Claude asked just now\.$/);
  // The one PR that the request names. Opening it is all that the button does.
  assert.deepEqual(asked.action, { label: 'Open PR', url: 'https://github.com/team/garden/pull/7' });
  const answered = say('a', at, entry => { entry.updates![0].operatorDone = at; });
  assert.equal(answered.state, 'answered');
  assert.match(answered.text, /Claude has not reported since then/);

  // A finished task asks nothing, whatever its last report says. The inbox agrees.
  assert.equal(say('a', at, entry => { entry.completion!.stage = 'Skipped'; }).state, 'skipped');

  task('checked');
  report('checked', 'Review', { review: { reviewer: 'operator', check: 'Look at the colours', evidence: 'preview' } });
  assert.deepEqual([say('checked').state, say('checked').title], ['review-you', 'Waiting for your review']);

  // A subtask that needs the operator leads its parents too, and opens itself.
  task('root');
  child('root', 'middle');
  child('middle', 'leaf');
  child('root', 'stuck');
  report('stuck', 'Blocked');
  report('leaf', 'Working', { needs: 'Pick a name' });
  const parent = say('root');
  assert.equal(parent.state, 'subtask-needs');
  assert.match(parent.text, /^“leaf”: Pick a name\./);
  assert.deepEqual(parent.action, { label: 'Open subtask', task: 'leaf' });
});

test('approval and decision go to their own control, but only once earlier work is done', () => {
  const { task, after, say, report } = garden();
  task('step');
  task('first', 'First thing');
  after('step', 'first');
  const gate = (status: 'waiting' | 'pending', approval?: 'declined') => (entry: SpaceView['entries'][number]) => {
    entry.item.step = status === 'pending' ? { decider: 'operator', when: 'needed' } : { approvalRequired: true };
    entry.stepState = { status, reason: 'Awaiting', revision: 0, available: ['approve', 'decline', 'skip'], ...(approval && { approval }) };
    entry.completion = { ...entry.completion!, stage: 'Waiting', reasons: ['Awaiting'] };
  };
  const early = say('step', at, gate('waiting'));
  assert.equal(early.state, 'task');
  assert.match(early.text, /until “First thing” is done/);
  report('first', 'Verified');
  const approval = say('step', at, gate('waiting'));
  assert.deepEqual([approval.state, approval.action], ['approval', { label: 'Approve or decline', section: 'task-step' }]);
  assert.match(approval.meaning, /waits for your approval/);
  assert.equal(say('step', at, gate('pending')).state, 'decision');
  assert.equal(say('step', at, gate('waiting', 'declined')).state, 'declined');
  assert.equal(say('step', at, entry => { gate('pending')(entry); entry.item.step = { decider: 'agent', when: 'needed' }; }).state, 'agent-decides');
});

test('a block says why, in the words of the agent or from the evidence', () => {
  const { task, child, report, pull, say } = garden();
  task('a');
  report('a', 'Blocked', { note: 'The machine is down' });
  assert.match(say('a').text, /^The machine is down\. Claude reported it/);
  assert.match(say('a').meaning, /blocked/);
  task('b');
  pull('b', 7, { state: 'closed' });
  assert.deepEqual([say('b').title, say('b').text], ['Blocked by #7', '#7 was closed without being merged.']);
  task('c');
  pull('c', 8, { checks: 'FAILURE' });
  const required = say('c', at, entry => {
    entry.delivery!.requirements[0] = { ...entry.delivery!.requirements[0], outcome: 'blocked', reason: 'Required check failed or was cancelled' };
    entry.completion!.stage = 'Blocked';
  });
  assert.equal(required.text, 'A required check of #8 failed or was cancelled.');
  task('root');
  child('root', 'part');
  report('part', 'Blocked', { note: 'No key' });
  assert.equal(say('root').state, 'subtask-blocked');
  assert.match(say('root').text, /^“part”: No key\./);
});

test('a pull request says who acts next and what its merge does', () => {
  const { task, pull, say } = garden();
  const review = (decision: string, submittedAt: number | null) => ({ reviewEvidence: { head, base: 'main', decision, submittedAt, approvedAt: submittedAt } } as Partial<Observation>);
  const cases: [string, Partial<Observation>, RegExp, RegExp][] = [
    ['pr-draft', { draft: true }, /#\d+ is still a draft/, /marked ready for review first/],
    ['pr-review', {}, /^Waiting for a review on GitHub$/, /^Merging #\d+ finishes this task\.$/],
    ['pr-approval', review('REVIEW_REQUIRED', 5), /^Waiting for an approval on GitHub$/, /finishes this task/],
    ['pr-changes', { ...review('CHANGES_REQUESTED', 5), changesRequested: ['robin'] }, /^Changes are requested on #/, /^@robin asked for changes\./],
    ['pr-merge', review('APPROVED', 5), /^Waiting for #\d+ to be merged$/, /^Who does it is not decided\./],
    ['pr-merge', { ...review('APPROVED', 5), checks: 'FAILURE' }, /merged/, /A check failed\./],
  ];
  cases.forEach(([state, observation, title, text], i) => {
    task('t' + i);
    pull('t' + i, 20 + i, observation);
    const said = say('t' + i);
    assert.equal(said.state, state);
    assert.match(said.title, title);
    assert.match(said.text, text);
    // Who has to review or merge is not known, so no promise is made.
    assert.doesNotMatch(said.text, nothing);
    assert.deepEqual(said.action, { label: 'Open PR', url: 'https://github.com/team/garden/pull/' + (20 + i) });
  });
  task('open');
  pull('open', 40, {}, { local: false });
  assert.equal(say('open').state, 'unreported');
  const more = say('open', at, entry => { entry.completion!.stage = 'Waiting'; });
  assert.equal(more.text, 'The local work is not marked complete yet.');
});

test('rules on who merges are repeated as rules, never as permission', () => {
  const { task, pull, say, store } = garden();
  task('a');
  pull('a', 7, { reviewEvidence: { head, base: 'main', decision: 'APPROVED', submittedAt: 5, approvedAt: 5 } } as Partial<Observation>);
  const rule = (step: Partial<DeliveryStep>) => (entry: SpaceView['entries'][number]) => { entry.deliverySteps = [{ source: { type: 'pr', taskId: 'a', repoId: 'R1', number: 7 },
    prerequisites: [], state: 'ready', revision: 1, reasons: [], nextAction: '', ...step } as DeliveryStep]; };
  const mine = say('a', at, rule({ fulfilment: 'operator' }));
  assert.deepEqual([mine.state, mine.tone, mine.text], ['merge-you', 'needs', 'The rules of this task say that you do it.']);
  assert.match(say('a', at, rule({ fulfilment: 'agent' })).text, /^An agent does it, if it has permission\./);
  assert.match(say('a', at, rule({ fulfilment: 'agent-with-approval' })).text, /^An agent asks you first\./);
  task('b', 'Other');
  const turn = say('a', at, rule({ fulfilment: 'operator', state: 'waiting', reasons: ['Other · waiting'], prerequisites: [{ type: 'task', taskId: 'b' }] }));
  assert.deepEqual([turn.state, turn.text], ['order', '#7 waits until “Other” is done.']);
  assert.ok(turn.meaning.includes(turn.text));
  assert.equal(store.view('s')!.entries.length, 2);
});

test('old or missing evidence is called unknown, with the time of the last check', () => {
  const { task, pull, say } = garden();
  task('old');
  pull('old', 7, { at: at - 3 * hour, draft: true });
  const old = say('old');
  assert.deepEqual([old.state, old.tone, old.title], ['pr-unknown', 'unknown', 'Not known how #7 stands now']);
  assert.equal(old.text, 'Ledger last checked it 3 h ago, when it was a draft. This task waits until it is merged.');
  task('never');
  pull('never', 8, undefined);
  assert.match(say('never').text, /^Ledger has not read it yet\./);
  // An old merge stays a merge.
  task('merged');
  pull('merged', 9, { at: at - 3 * hour, state: 'merged', merged: true });
  assert.equal(say('merged').state, 'done');
  // Something known goes first, and the rest is not hidden.
  pull('old', 10, {});
  assert.equal(say('old').state, 'pr-review');
  assert.match(say('old').text, /1 more PR or release is open too\.$/);
  const missing = say('old', at, entry => { delete entry.completion; });
  assert.deepEqual([missing.state, missing.tone], ['unknown', 'unknown']);
});

test('releases, other tasks and work say what is known and no more', () => {
  const { store, op, task, after, report, say } = garden();
  task('release');
  store.applyNpmRequirement({ action: 'link-npm', operation: op(), spaceId: 's', taskId: 'release', name: '@team/garden', version: '2.0.0', revision: 0, kind: 'delivery' } as Parameters<typeof store.applyNpmRequirement>[0]);
  store.applyPrRequirement({ action: 'set-pr-handoff', operation: op(), spaceId: 's', taskId: 'release', revision: 0, localWorkComplete: true });
  const npm = (status: string, checkedAt: number | null = at - 5 * minute) => say('release', at, entry => { Object.assign(entry.npmLinks![0], { status, checkedAt }); });
  assert.deepEqual([npm('missing').state, npm('missing').title], ['npm', 'Waiting for @team/garden@2.0.0 on npm']);
  assert.match(npm('missing').text, /not published yet\. Ledger last checked it 5 min ago/);
  assert.deepEqual([npm('stale').state, npm('stale').action?.label], ['npm-unknown', 'Open release']);
  assert.match(npm('unknown', null).text, /^Ledger has not checked it yet/);

  task('first', 'First thing');
  task('second', 'Second thing');
  task('later');
  after('later', 'first');
  const one = say('later');
  assert.deepEqual([one.state, one.action], ['task', { label: 'Open task', task: 'first' }]);
  assert.equal(one.text, 'This task can start when “First thing” is done. That task has not started.');
  assert.ok(one.text.startsWith(one.meaning));
  after('later', 'second');
  assert.deepEqual([say('later').title, say('later').action], ['Waiting for 2 other tasks', undefined]);
  report('first', 'Verified');
  report('second', 'Verified');
  assert.deepEqual([say('later').state, say('first').state, say('release').tone !== 'done'], ['ready', 'done', true]);

  report('later', 'Working');
  assert.deepEqual([say('later').state, say('later').title], ['working', 'Claude is working on it']);
  assert.match(say('later').text, nothing);
  // Work that nobody reported on for a day is not called work.
  const quiet = say('later', at + 30 * hour);
  assert.deepEqual([quiet.state, quiet.tone], ['quiet', 'unknown']);
  assert.match(quiet.text, /Ledger does not know if it still goes on/);
  assert.doesNotMatch(quiet.text, nothing);
  report('later', 'Review', { review: { reviewer: 'independent', check: 'c', evidence: 'e' } });
  assert.equal(say('later').title, 'Waiting for another agent to review it');
});

test('ends, ideas and templates agree with the rules page', () => {
  const { task, report, say } = garden();
  task('thought', 'thought', 'idea');
  assert.equal(say('thought').state, 'idea');
  task('fresh');
  // A startable task's one button opens the Start sheet. @ref LLP 0026#where-start-appears
  assert.deepEqual([say('fresh').state, say('fresh').action], ['new', { label: 'Start…', start: true }]);
  assert.match(say('fresh').meaning, /No other task has to come first/);
  assert.equal(say('fresh', at, entry => { entry.template = 'root'; }).state, 'template');
  for (const [stage, state, words] of [['Verified', 'done', 'done'], ['Abandoned', 'stopped', 'stopped'], ['Archived', 'archived', 'archived'], ['Deferred', 'deferred', 'put off']] as const) {
    task(stage);
    report(stage, stage);
    const said = say(stage);
    assert.equal(said.state, state);
    assert.match(said.meaning, new RegExp(words));
    assert.equal(said.action, undefined);
  }
  const skipped = say('fresh', at, entry => { entry.completion!.stage = 'Skipped'; entry.stepState = { status: 'skipped', reason: 'Not needed', revision: 1 }; });
  assert.deepEqual([skipped.state, skipped.text], ['skipped', 'This step was skipped. Not needed.']);
});

test('a folded task shows its real state, and its parent makes no promise for it', () => {
  const { task, child, report, pull, fold, say, view, store } = garden();
  task('root', 'The parent');
  for (const id of ['busy', 'asks', 'done', 'new', 'pr']) child('root', id);
  child('new', 'deep');
  report('busy', 'Working');
  report('asks', 'Waiting', { needs: 'Secret question' });
  report('done', 'Verified');
  report('deep', 'Deferred');
  pull('pr', 7, { state: 'closed' });
  const all = new Map(store.searchSnapshot(() => [])[0].entries.map(entry => [entry.item.id, stateLabel(entry)]));
  assert.equal(say('root').state, 'subtask-needs');
  fold('root');
  const states: Record<string, string> = Object.fromEntries(view().entries.map(entry => [entry.item.id, stateLabel(entry)]));
  const { busy, asks, done, new: fresh, deep, pr, root } = states;
  assert.deepEqual(states, { ...Object.fromEntries(all), pr, root });
  assert.deepEqual([busy, asks, done, fresh, deep], ['Working', 'Waiting', 'Verified', 'Deferred', 'Deferred']);
  // It says that it asks, as the inbox does, but not what.
  assert.deepEqual([say('asks').state, say('asks').title], ['folded-needs', 'Needs you']);
  assert.match(say('asks').text, /inside “The parent”, which is folded/);
  for (const [id, title] of [['busy', 'Being worked on'], ['done', 'Done'], ['pr', 'Blocked']]) {
    const said = say(id);
    assert.deepEqual([said.state, said.title, said.action], ['folded', title, undefined]);
    assert.match(said.text, /inside “The parent”, which is folded/);
    assert.doesNotMatch(said.text, /Nothing for you|Secret/);
  }
  const lost = say('busy', at, entry => { delete entry.foldedState; });
  assert.deepEqual([lost.state, lost.title], ['folded-unknown', 'State not known']);
  assert.doesNotMatch(say('root').text, nothing);
  assert.ok(!JSON.stringify(view()).includes('Secret question'));
});

// @ref LLP 0026#what-the-operator-sees-of-an-attempt
test('attempt rows lie over the base lead, needs rows first and in their order', () => {
  const { task, child, after, report, fold, say } = garden();
  type Start = NonNullable<SpaceView['entries'][number]['start']>;
  const attempt = (state: NonNullable<Start['attempt']>['state'], extra: Partial<NonNullable<Start['attempt']>> = {}): Start['attempt'] =>
    ({ action: 'act-0000000000000001', number: 1, state, open: state !== 'failed', machine: 'mac', adapter: 'cli', mode: 'acceptEdits', at, ...extra });
  const need = (reason: Start['needs'][number]['reason'], extra: Partial<Start['needs'][number]> = {}) =>
    ({ reason, action: 'act-0000000000000001', number: 1, at, machine: 'mac', ...extra });
  const on = (start: Start) => (entry: SpaceView['entries'][number]) => { entry.start = start; };
  task('t');
  const row = (start: Start, now = at) => { const s = say('t', now, on(start)); return [s.state, s.tone, s.title, s.action?.label]; };
  assert.deepEqual(row({ attempt: attempt('dispatched'), needs: [] }), ['start-dispatched', 'working', 'Starting on mac', undefined]);
  assert.deepEqual(row({ attempt: attempt('claimed'), needs: [] }), ['start-claimed', 'working', 'mac is starting the agent', undefined]);
  assert.deepEqual(row({ attempt: attempt('claimed', { candidate: 'Claude' }), needs: [] })[2], 'The agent reported. Waiting for mac to confirm the start');
  const delivered = attempt('delivered', { deliveredAt: at, link: 'https://example.test/t/1', noArrivalAt: at + 10 * minute });
  assert.deepEqual(row({ attempt: delivered, needs: [] }), ['start-delivered', 'waiting', "Waiting for the agent's first report", 'Open thread']);
  // At ten minutes the lead changes by the clock, without a new read.
  assert.deepEqual(row({ attempt: delivered, needs: [] }, at + 10 * minute), ['start-no-arrival', 'needs', 'No first report from the agent', 'Open thread']);
  assert.deepEqual(row({ attempt: attempt('failed', { reason: { kind: 'not collected' } }), needs: [] }),
    ['start-failed', 'blocked', 'The start failed', 'Start…']);
  assert.match(say('t', at, on({ attempt: attempt('failed', { reason: { kind: 'not collected' } }), needs: [] })).text, /mac did not pick up the start in time/);
  assert.equal(row({ attempt: attempt('failed', { reason: { kind: 'not started' } }), needs: [] })[2], 'You said it did not start');
  // A failed attempt offers Start only while the task gets Start.
  assert.equal(say('t', at, entry => { entry.getsStart = false; entry.start = { attempt: attempt('failed', { reason: { kind: 'adapter', message: 'no' } }), needs: [] }; }).action, undefined);
  assert.deepEqual(row({ needs: [need('unknown')] }), ['start-unknown', 'needs', 'Did the agent start?', 'Started or not…']);
  assert.deepEqual(row({ needs: [need('unknown', { candidate: 'Claude' })] })[2], 'The agent reported. Confirm it started');
  assert.deepEqual(row({ needs: [need('conflicting results')] }), ['start-conflict', 'needs', 'Two results for one start', 'Open the attempt']);
  assert.deepEqual(row({ needs: [need('mode not confirmed')] }), ['start-mode', 'needs', "Check the agent's mode", 'Open the attempt']);
  const several = say('t', at, on({ needs: [need('unknown'), need('no arrival')] }));
  assert.deepEqual([several.state, several.text.endsWith('Also: No first report from the agent.')], ['start-unknown', true]);
  // A finished task can still have an unknown attempt; the agent's own request comes first.
  task('done');
  report('done', 'Archived');
  assert.equal(say('done', at, on({ needs: [need('unknown')] })).state, 'start-unknown');
  task('asks');
  report('asks', 'Waiting', { needs: 'Pick a colour' });
  assert.equal(say('asks', at, on({ needs: [need('unknown')] })).state, 'needs');
  // A parent says that a subtask needs you, and "can start now" reads the base lead.
  task('p');
  child('p', 'c1');
  child('p', 'c2');
  after('c2', 'c1');
  const parent = (start: Start) => say('p', at, (_entry, view) => { view.entries.find(e => e.item.id === 'c1')!.start = start; });
  assert.deepEqual([parent({ needs: [need('unknown')] }).state, parent({ needs: [need('unknown')] }).title], ['subtask-needs', 'A subtask needs you']);
  assert.match(parent({ attempt: attempt('dispatched'), needs: [] }).text, /“c1” can start now/);
  // Folded: needs rows after a pending approval, the other rows hidden.
  fold('p');
  assert.equal(say('c1', at, on({ attempt: attempt('dispatched'), needs: [] })).state, 'folded');
  assert.equal(say('c1', at, on({ needs: [need('mode not confirmed')] })).state, 'start-mode');
  assert.equal(say('c1', at).action, undefined);
});
