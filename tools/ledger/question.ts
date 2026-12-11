import { setLocationBullet } from './edit.js';
import { fail } from './failure.js';
import { parseLedger, questionOpenText } from './format.js';
import { meterTime } from './meter.js';
import { runClock } from './run-io.js';
import type { Task } from './tasks.js';
import { updateLedger, type Context } from './write.js';

/** What ledger task question open or close did: `changed` is false when the task had that mark, or none, already. */
export type QuestionMark = { slug: string; changed: boolean; questionOpen?: string };

/**
 * Marks a question box of `session` open on `task` since `at`, or closes it when `at` is undefined, in one write of its
 * record; a mark open already keeps its first time. A task another session claims is refused, as the mark is the claim
 * holder's: a box of a session that lost the claim must not close the question of the session that took it.
 */
export function markQuestion(context: Context, task: Task, session: string, at: string | undefined): QuestionMark {
  let mark: QuestionMark | undefined;
  updateLedger(context, task, (text) => {
    const { claim, questionOpen } = parseLedger(text).location;
    if (claim !== undefined && claim.session !== session) fail(`${task.slug} is claimed by session ${claim.session}.`);
    const kept = at === undefined ? undefined : (questionOpen ?? at);
    mark = { slug: task.slug, changed: kept !== questionOpen, ...(kept === undefined ? {} : { questionOpen: kept }) };
    if (!mark.changed) return undefined;
    return setLocationBullet(text, 'question', kept === undefined ? undefined : questionOpenText(kept)) ?? fail(`${task.file} has no ## Location section.`);
  });
  return mark ?? fail(`The ledger ${task.file} is gone.`);
}

/** The time `--at` gives, such as 2026-11-20T12:00:00Z, as toISOString writes it; by default now. */
export const openedAt = (at: string | undefined): string => (at === undefined ? runClock().now().toISOString() : meterTime(at, '--at'));

/** What ledger task question says it did. */
export const questionText = ({ slug, changed, questionOpen }: QuestionMark): string =>
  questionOpen !== undefined
    ? `${slug} has a question open since ${questionOpen}${changed ? '' : ' already'}.`
    : changed
      ? `Closed the open question of ${slug}.`
      : `${slug} has no question open.`;
