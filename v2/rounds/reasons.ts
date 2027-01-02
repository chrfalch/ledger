import { isInternal, type PlanningStore, type Space, type SpaceView } from '../core/planning.js';
import type { Reason } from '../core/inbox.js';
import type { Observation } from '../follow/store.js';
import { coverage, reviewPatience } from '../follow/triage.js';
import { observedPrs } from '../server/pr-inbox.js';
import type { Decision } from './journal.js';
import { describeUnfinished, unfinished, type SetUp } from './setup.js';

export type Group = 'ready' | 'author' | 'wrong';
export type Fact = { id: string; group: Group; why: string; at: number };
export type PullReason = Reason & { group: Group; repoId: string; number: number; url: string };

/** What the checks of a commit really say. Runs that wait for approval have not run. */
export function ciState(o: Pick<Observation, 'checks' | 'awaiting' | 'failed'>): string {
  const waiting = o.awaiting ? `${o.awaiting} CI ${o.awaiting === 1 ? 'run waits' : 'runs wait'} for approval` : '';
  const jobs = o.failed?.jobs.slice(0, 3).map(job => job.name).join(', ');
  const said = { SUCCESS: 'CI passed', FAILURE: 'CI failed', ERROR: 'CI failed', CANCELLED: 'CI was cancelled',
    PENDING: 'CI is running', EXPECTED: 'CI is running', ACTION_REQUIRED: 'CI has not run' }[o.checks] ?? 'CI has not reported';
  return said + (jobs ? ': ' + jobs : '') + (waiting && ', ' + waiting);
}

const askGrace = 15 * 60_000;

// Every reason that this PR needs the operator now, most pressing first. Each
// begins at `at` and ends when the facts below no longer hold.
// @ref LLP 0014#pull-requests-from-outside
export function pullFacts(o: Observation, decision: Decision | undefined, asks: boolean, now: number, setUp?: SetUp): Fact[] {
  const t = o.triage;
  if (o.state !== 'open' || !t) return [];
  const bot = t.decision, covers = coverage(o), seen = o.headSeen?.at ?? 0;
  const skipped = decision?.kind === 'skip' ? decision : undefined;
  const agreed = !!decision && !skipped && decision.head === o.head;
  const reviewed = t.teamReview?.head === o.head;
  // A colleague already answered the bot's decision on this commit.
  const settled = reviewed && t.teamReview!.at > (bot?.at ?? 0);
  const replied = t.author !== undefined && t.author > Math.max(t.team ?? 0, bot?.at ?? 0) ? t.author : undefined;
  const ci = ciState(o);
  // Another answer than the bot, such as Post, leaves nothing to ask it.
  const botAgreed = setUp?.head !== o.head || setUp.parts.some(p => p.part === 'bot');
  const asked = t.asked?.some(r => r.at >= (o.headSeen?.after ?? t.committed ?? 0));
  // A failed part shows at once. One that never started gets some time.
  const left = agreed && setUp?.head === o.head ? unfinished(setUp, o).filter(p => p.state === 'failed' || now - p.at > askGrace) : [];
  const answered = agreed && botAgreed ? botAnswered(o, decision) : undefined;
  const facts: (Fact | false | undefined)[] = [
    bot?.value === 'changes' && covers === 'current' && !settled && !replied &&
      { id: 'changes', group: 'wrong', why: 'The review bot asked for changes', at: bot.at },
    agreed && ['FAILURE', 'ERROR'].includes(o.checks) &&
      { id: 'ci', group: 'wrong', at: seen, why: ci + (bot && bot.value !== 'changes' && covers === 'current' ? '. The review bot says it is ready' : '') },
    bot && covers === 'unknown' && !settled && !t.unread &&
      { id: 'unproven', group: 'wrong', why: 'The review bot decided, but not provably on the latest commit. Check it on the PR', at: bot.at },
    bot && bot.value !== 'changes' && covers === 'current' && !settled && !t.unread &&
      { id: 'ready', group: 'ready', why: 'The review bot says it is ready for your review' + (bot.value === 'comments' ? ', with comments' : '') + '. ' + ci, at: bot.at },
    answered !== undefined && decidedAt(o) <= decision!.at && !settled &&
      { id: 'unreadable', group: 'wrong', why: unreadable, at: answered },
    left.length > 0 && { id: 'setup', group: 'wrong', why: describeUnfinished(left), at: Math.max(...left.map(p => p.at)) },
    replied !== undefined && (t.team !== undefined || bot) &&
      { id: 'reply', group: 'author', why: 'The author replied and nobody has answered', at: replied },
    skipped && t.author !== undefined && t.author > skipped.at &&
      { id: 'reply', group: 'author', why: 'The author commented after you chose Later', at: t.author },
    !agreed && skipped && skipped.head !== o.head &&
      { id: 'pushed', group: 'author', why: 'New commits after you chose Later', at: seen },
    !agreed && !skipped && !(t.pending && asked) && (covers === 'old' || (t.teamReview && !reviewed)) &&
      { id: 'pushed', group: 'author', why: 'New commits after ' + (t.teamReview && !reviewed ? 'your review' : 'the bot\'s review'), at: seen },
    t.pending && t.asked && now - t.asked[0].at > reviewPatience && !((bot?.at ?? 0) > t.asked[0].at) &&
      { id: 'lost', group: 'wrong', why: 'No result 2 hours after the bot was asked for a review' +
        (t.asked[0].trusted ? '' : '. The request came from outside your team and may be ignored'), at: t.asked[0].at + reviewPatience },
    agreed && asks && botAgreed && !t.pending && covers !== 'current' && !reviewed && now - decision.at > askGrace && !asked && !left.some(p => p.part === 'bot') &&
      { id: 'unasked', group: 'wrong', why: 'You agreed, but the bot was never asked', at: decision.at },
  ];
  return facts.filter((fact): fact is Fact => !!fact)
    .filter(fact => !o.draft || fact.group === 'author')
    .filter(fact => !skipped || fact.at > skipped.at);
}

export const unreadable = 'The review bot is done, but its answer could not be read. Check it on the PR';
/** When the bot decided about the commit that the pull request has now. A decision that names another commit says nothing here. */
const decidedAt = ({ head, triage }: Observation) => triage?.decision && [null, head].includes(triage.decision.head) ? triage.decision.at : 0;

/** When the review bot was done with a pull request that waited for it: it decided, or the request is gone. */
export function botAnswered(o: Observation, decision: Decision): number | undefined {
  const t = o.triage, decided = decidedAt(o);
  if (!t || o.head !== decision.head || decision.kind === 'skip' || ['post', 'close'].includes(decision.outcome ?? '')) return;
  if (decided > decision.at) return decided;
  const asked = t.asked?.[0]?.at ?? 0;
  // The clocks of GitHub and the host differ a little.
  if (!t.pending && asked >= decision.at - 60_000 && (!t.unread || o.at - asked > reviewPatience)) return Math.max(asked, t.bot ?? 0);
}

/** Who wrote last on a pull request, and when. */
export function lastWord(o: Observation | undefined): { at: number; who: string } | undefined {
  const t = o?.triage;
  return [{ at: Math.max(t?.bot ?? 0, t?.decision?.at ?? 0), who: 'the review bot' }, { at: t?.author ?? 0, who: 'the author' }, { at: t?.team ?? 0, who: 'your team' }]
    .filter(word => word.at).sort((a, b) => b.at - a.at)[0];
}

/** Why a pull request that was already answered needs a new answer. */
export function askAgain(o: Observation, decision: Decision): string | undefined {
  const t = o.triage;
  if (o.state !== 'open' || o.draft) return;
  const answered = botAnswered(o, decision), review = t?.teamReview?.head === o.head ? t.teamReview : undefined;
  // The operator asked for this answer, so a colleague's review does not replace it. Their own later one does.
  if (review && !(answered && decision.outcome === 'bot' && !(review.own && review.at > answered))) return;
  if (o.head !== decision.head) return decision.kind === 'skip' ? 'New commits after you chose Later' : 'New commits after your answer';
  if (answered) return decidedAt(o) > decision.at ? 'The review bot answered' : unreadable;
  if (decision.kind !== 'skip' || !t) return;
  if ((t.author ?? 0) > decision.at) return 'The author commented after you chose Later';
  if (decidedAt(o) > decision.at) return 'The review bot decided after you chose Later';
}

/** A yes from before the draft came first. Its review was never posted, so it is asked again, now with the draft. */
export function neverPosted(o: Observation, decision: Decision, setUp: SetUp | undefined, asks: boolean): string | undefined {
  const t = o.triage;
  if (o.state !== 'open' || o.draft || !t || decision.kind === 'skip' || decision.outcome || decision.head !== o.head || t.teamReview?.head === o.head) return;
  if (setUp?.head === o.head) return setUp.parts.some(p => p.part === 'draft') ? 'You agreed to a review earlier, but none was posted' : undefined;
  if (asks && !t.pending && !['current', 'unknown'].includes(coverage(o) ?? '')) return 'You agreed to a review earlier, but it never started';
}

/** Who acts next on a pull request under review, when it is not the operator. */
export function waitingFor(o: Observation): 'the review bot' | 'the author' | 'CI' | undefined {
  const t = o.triage;
  if (t?.pending) return 'the review bot';
  if (coverage(o) === 'current' && t!.decision!.value === 'changes') return 'the author';
  if (t?.team !== undefined && t.team > (t.author ?? 0)) return 'the author';
  if (['PENDING', 'EXPECTED'].includes(o.checks)) return 'CI';
}

// Pull requests from outside in repositories with on-call rounds. Other tracked
// PRs only report changes. One reason for each PR, the first not marked done.
export function pullReasons(store: PlanningStore, inboxFile: string | undefined, now = Date.now(), only?: string): PullReason[] {
  const spaces = new Map<string, Space>(store.listSpaces().map(space => [space.id, space]));
  const found: PullReason[] = [];
  const read = new Set<string>();
  for (const { space, repoId } of store.roundLog().repositories()) {
    const settings = spaces.get(space);
    if (!settings || (only && only !== space) || read.has(space + ':' + repoId)) continue;
    read.add(space + ':' + repoId);
    const links = store.readPrRequirements(space).links.filter(l => !l.removed && l.kind === 'tracking' && l.pr.repoId === repoId);
    const decisions = store.roundLog().decisions(space, repoId), setUps = store.roundLog().setUps.latest(space, repoId);
    const tasks = new Map(links.map(link => [link.pr.number, link.taskId]));
    for (const { repo, number, observation: o } of observedPrs(inboxFile, links)) {
      const task = tasks.get(number)!;
      if (!o || (o.author && isInternal(settings, o.author))) continue;
      const url = 'https://github.com/' + repo + '/pull/' + number;
      const reasons = pullFacts(o, decisions.get(number), !!settings.logins?.reviewBots?.length, now, setUps.get(number))
        .map(({ id, ...fact }) => ({ ...fact, space, task, repoId, number, url, key: ['pr', repoId, number, id, fact.at].join(':'),
          pull: { label: repo + '#' + number, url } }));
      const open = reasons.find(reason => !store.reasonDone(reason));
      // Reading a task is slow, so only when it has something to say.
      const item = open && store.get(task);
      if (item) found.push({ ...open, title: item.title });
    }
  }
  return found;
}

/** The same reasons on the cards, so that a card says what the inbox lists. */
export function markReasons(store: PlanningStore, view: SpaceView, inboxFile: string | undefined) {
  const entries = new Map(view.entries.map(entry => [entry.item.id, entry]));
  for (const { task, why, at, url } of pullReasons(store, inboxFile, Date.now(), view.space.id)) {
    const entry = entries.get(task);
    if (entry && (!entry.observed || at < entry.observed.at)) entry.observed = { why, at, url };
  }
}
