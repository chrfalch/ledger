import { ago } from '../core/evidence-age.js';
import type { PullFacts } from './pulls.js';
import type { PullReason } from './reasons.js';

/** A pull request without an answer, and since when it waits for one. */
export type Waiting = { author: string; since: number; again?: string; botAt?: number; facts?: Pick<PullFacts, 'additions' | 'deletions' | 'ciSafety'> };

const week = 7 * 86_400_000, smallLines = 100;

// What waited for the review bot, ready for the operator or answered by the author, then the author who comes
// first, then small, unknown size, the rest. Each step counts as one week of
// waiting. `at` holds no current time, so the order is the same on any machine.
// @ref LLP 0021#five-at-a-time
export function place(pull: Waiting, reason: Pick<PullReason, 'group' | 'key' | 'at'> | undefined, firstAuthor: string | undefined, now: number): { at: number; why: string } {
  const { facts, again, author, since } = pull;
  const age = ago(since, now), waits = age === 'just now' ? 'just arrived' : 'waiting ' + age.replace(/ ago$/, '');
  const on = (step: number, why: string) => ({ at: since + step * week, why: again ?? why });
  // The operator asked for this answer and waits for it, so it comes before all others.
  if (pull.botAt) return on(-52, 'The review bot answered');
  if (reason ? reason.group !== 'wrong' : again)
    return on(0, reason?.group === 'ready' ? 'The review bot said it is ready ' + ago(reason.at, now)
      : `The author ${reason?.key.includes(':pushed:') ? 'pushed new commits' : 'answered'} ${ago(reason?.at ?? since, now)}`);
  if (author.toLowerCase() === firstAuthor) return on(1, `From ${author}, ${waits}`);
  // Few changed lines are only low risk when no file can alter CI, a build or dependencies.
  if (facts && facts.additions + facts.deletions <= smallLines && facts.ciSafety.safe) return on(2, 'Small change, ' + waits);
  return on(facts ? 4 : 3, waits[0].toUpperCase() + waits.slice(1));
}
