import assert from 'node:assert/strict';
import test from 'node:test';
import { readCommitChecks } from './evidence.js';
import type { Observation } from './store.js';
import { coverage, decide, parseDecision, readDecisions, readTriage, validTriage, type Logins, type Triage } from './triage.js';

const logins: Logins = { own: new Set(['robin']), internal: new Set(['kim-soil']), bots: new Set(['garden-bot']) };
const head = 'a'.repeat(40), older = 'b'.repeat(40);
const at = (minute: number) => new Date(Date.UTC(2026, 11, 1, 10, minute)).toISOString();
const ms = (minute: number) => Date.parse(at(minute));
const body = (decision: string) => '<!-- garden-reviewer -->\n## Review\n\n**Decision:** ' + decision + '\n\nSecret reasoning';
const comment = (login: string | null, minute: number, extra = {}) =>
  ({ id: 'c' + minute, author: login && { login }, createdAt: at(minute), lastEditedAt: null, authorAssociation: 'NONE', ...extra });
const review = (login: string, minute: number, extra = {}) =>
  ({ id: 'r' + minute, author: { login }, submittedAt: at(minute), state: 'COMMENTED', commit: { oid: head }, ...extra });
const pull = ({ comments = [] as object[], requests = [] as object[], pending = [] as string[] } = {}) => ({
  author: { login: 'sprout' }, commits: { nodes: [{ commit: { oid: head, committedDate: at(0) } }] },
  recent: { nodes: comments }, asked: { nodes: requests },
  reviewRequests: { nodes: pending.map(login => ({ requestedReviewer: { login } })) },
});
const reviews = (...nodes: object[]) => ({ totalCount: nodes.length, nodes });
const request = (actor: string, minute: number, to = 'garden-bot') =>
  ({ createdAt: at(minute), actor: { login: actor }, requestedReviewer: { login: to } });

test('only a marked comment with one decision from the fixed list counts', () => {
  assert.equal(parseDecision(body('Ready for human review')), 'ready');
  assert.equal(parseDecision(body('Ready for human review (with comments)')), 'comments');
  assert.equal(parseDecision(body('Request changes').replaceAll('\n', '\r\n')), 'changes');
  for (const text of [undefined, 'Ready for human review', '**Decision:** Ready for human review',
    body('Ready'), body('Ready for human review') + '\n**Decision:** Request changes',
    body('Not **Decision:** Ready for human review'), '<!-- x -->\n> **Decision:** Ready for human review'])
    assert.equal(parseDecision(text), undefined, String(text));
});

test('a green rollup with runs that wait for approval is not a pass', () => {
  const suite = (conclusion: string | null, run = true) => ({ conclusion, workflowRun: run ? { databaseId: 1 } : null });
  const read = (state: string | null, ...nodes: object[]) =>
    readCommitChecks({ statusCheckRollup: state && { state }, checkSuites: { totalCount: nodes.length, nodes } });
  assert.deepEqual(read('SUCCESS', suite('SUCCESS'), suite('ACTION_REQUIRED'), suite('ACTION_REQUIRED')), { checks: 'ACTION_REQUIRED', awaiting: 2 });
  assert.deepEqual(read(null, suite('ACTION_REQUIRED')), { checks: 'ACTION_REQUIRED', awaiting: 1 });
  assert.deepEqual(read('FAILURE', suite('ACTION_REQUIRED')), { checks: 'FAILURE', awaiting: 1 });
  assert.deepEqual(read('SUCCESS', suite('SUCCESS'), suite('ACTION_REQUIRED', false)), { checks: 'SUCCESS', awaiting: 0 });
  // A partial list cannot prove that nothing waits.
  assert.deepEqual(readCommitChecks({ statusCheckRollup: { state: 'SUCCESS' }, checkSuites: { totalCount: 101, nodes: [suite('SUCCESS')] } }), { checks: 'SUCCESS' });
});

test('who wrote last, who asked and what the team reviewed come without any text', () => {
  const { triage, unread } = readTriage(pull({
    comments: [comment('sprout', 9), comment('garden-bot', 5), comment('passer-by', 20), comment('changelog-bot', 21, { authorAssociation: 'MEMBER' }), comment(null, 22)],
    requests: [request('sprout', 2), request('robin', 4), request('robin', 6, 'kim-soil')], pending: ['garden-bot'],
  }), reviews(review('kim-soil', 7, { commit: { oid: older } }), review('leaf', 3, { authorAssociation: 'MEMBER' }), review('robin', 30, { state: 'PENDING' })), logins)!;
  assert.deepEqual(triage, { asked: [{ at: ms(4), trusted: true }, { at: ms(2), trusted: false }], pending: true,
    author: ms(9), bot: ms(5), team: ms(7), teamReview: { at: ms(7), head: older }, committed: ms(0) });
  // Our own review is told apart from a colleague's.
  assert.deepEqual(readTriage(pull(), reviews(review('robin', 8, { commit: { oid: older } })), logins)!.triage.teamReview, { at: ms(8), head: older, own: true });
  assert.deepEqual(unread!.items, [{ id: 'c5', at: ms(5), bot: 'garden-bot' }]);
  assert.ok(validTriage(triage));
  // An incomplete list of reviews says nothing.
  assert.equal(readTriage(pull(), { totalCount: 101, nodes: [] }, logins), undefined);
});

test('a decision covers a commit only with proof', () => {
  const seen = (triage: Triage, headSeen: Observation['headSeen'] = { at: ms(10), after: ms(8) }) =>
    coverage({ head, headSeen, triage } as Observation);
  const decision = (minute: number, commit: string | null = null) => ({ value: 'ready' as const, at: ms(minute), head: commit });
  assert.equal(seen({}), undefined);
  assert.equal(seen({ decision: decision(1, head) }), 'current');
  assert.equal(seen({ decision: decision(50, older) }), 'old');
  assert.equal(seen({ decision: decision(7) }), 'old');
  assert.equal(seen({ decision: decision(9), committed: ms(9) + 1 }), 'old');
  // It came after the push, but the review may have started before it.
  assert.equal(seen({ decision: decision(20) }), 'unknown');
  assert.equal(seen({ decision: decision(20), asked: [{ at: ms(12), trusted: true }] }), 'current');
  assert.equal(seen({ decision: decision(20), asked: [{ at: ms(12), trusted: false }] }), 'unknown');
  assert.equal(seen({ decision: decision(20), asked: [{ at: ms(25), trusted: true }] }), 'unknown');
  assert.equal(seen({ decision: decision(20), asked: [{ at: ms(12), trusted: true }, { at: ms(5), trusted: true }] }), 'unknown');
});

test('a comment takes its commit from a review the same bot sent with it', () => {
  const bodies = new Map([['c', body('Request changes')]]);
  const said = { id: 'c', at: ms(20), bot: 'garden-bot' };
  assert.deepEqual(decide([said, { id: 'r', at: ms(19), bot: 'garden-bot', state: 'COMMENTED', head }], bodies), { value: 'changes', at: ms(20), head });
  assert.equal(decide([said, { id: 'r', at: ms(5), bot: 'garden-bot', state: 'COMMENTED', head }], bodies)!.head, null);
  assert.equal(decide([said, { id: 'r', at: ms(19), bot: 'other-bot', state: 'COMMENTED', head }], bodies)!.head, null);
  assert.deepEqual(decide([{ id: 'r', at: ms(30), bot: 'garden-bot', state: 'APPROVED', head }, said], bodies), { value: 'ready', at: ms(30), head });
});

test('text is requested once for new bot items, never kept, and a failure keeps the decision unread', async () => {
  const read = (minute: number) => readTriage(pull({ comments: [comment('garden-bot', minute), comment('sprout', 1)] }), reviews(), logins)!;
  const asked: string[] = [];
  const run = (decision: string) => async (args: string[]) => {
    asked.push(...args.filter(arg => arg.startsWith('ids[]=')));
    return JSON.stringify({ data: { nodes: [{ id: args.at(-1)!.slice(6), body: body(decision) }] } });
  };
  const first = read(5);
  assert.equal(await readDecisions(run('Ready for human review'), [first, {}]), true);
  assert.deepEqual(first.triage.decision, { value: 'ready', at: ms(5), head: null });
  assert.deepEqual(asked, ['ids[]=c5']);
  assert.doesNotMatch(JSON.stringify(first.triage), /Secret|c5/);
  assert.ok(validTriage(first.triage));

  const same = { ...read(5), old: first.triage };
  await readDecisions(async () => { throw Error('not needed'); }, [same]);
  assert.deepEqual(same.triage, first.triage);

  const failed = { ...read(6), old: first.triage };
  assert.equal(await readDecisions(async () => { throw Error('offline'); }, [failed]), false);
  assert.deepEqual([failed.triage.unread, failed.triage.decision?.value], [true, 'ready']);

  const changed = { ...read(6), old: failed.triage };
  assert.equal(await readDecisions(run('Request changes'), [changed]), true);
  assert.deepEqual([changed.triage.unread, changed.triage.decision?.value], [undefined, 'changes']);
  // An edited comment without a decision withdraws it.
  const withdrawn = { ...read(7), old: changed.triage };
  await readDecisions(run('Still reading'), [withdrawn]);
  assert.equal(withdrawn.triage.decision, undefined);
});
