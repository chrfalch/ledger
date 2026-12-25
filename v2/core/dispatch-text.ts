import type { Attempt, AttemptState, FailReason, LookupFinding } from './dispatch.js';
import { exactTime } from './evidence-age.js';

// The words of a dispatched start: its states, flags, failure reasons and the
// operator's answers, for the lead box, the inbox and Activity. One module, so
// the three cannot disagree. Every label can change without changing LLP 0023.
// It runs in the browser too, so it imports types only.
// @ref LLP 0026#what-the-operator-sees-of-an-attempt

export type Tone = 'needs' | 'blocked' | 'waiting' | 'working';
export type NeedsReason = 'unknown' | 'conflicting results' | 'mode not confirmed' | 'no arrival';

/** The order of the rows that need the operator, in the lead box and in "and n more". */
export const needsOrder: NeedsReason[] = ['unknown', 'conflicting results', 'mode not confirmed', 'no arrival'];

/** What the host sends about one attempt on a space-view entry. */
export type AttemptView = {
  action: string; number: number; state: AttemptState; open: boolean;
  /** The machine's name, or its installation ID when no dispatcher named it. */
  machine: string; adapter: string; mode: string; at: number;
  reason?: Attempt['reason'];
  /** When the result made it `delivered`. */
  deliveredAt?: number;
  /** A URL from the receipt that the canvas can open. */
  link?: string;
  /** The agent that reported with the marker while the attempt was `claimed` or `unknown`. */
  candidate?: string;
  /** While nobody answered: when `no arrival` begins, so the lead can change without a reload. */
  noArrivalAt?: number;
};
/** One reason that needs the operator, with the attempt it is about. */
export type AttemptNeeds = { reason: NeedsReason; action: string; number: number; at: number; machine: string; candidate?: string; link?: string };
/** All a lead needs: the attempt whose state row applies, and every open reason. */
export type StartState = { attempt?: AttemptView; needs: AttemptNeeds[] };

export type Row = { state: string; tone: Tone; title: string; text: string; button?: 'start' | 'thread' | 'attempt' | 'answer' };

const reasonWords = (reason: NonNullable<Attempt['reason']>, machine: string, repository = 'the repository') => {
  switch (reason.kind) {
    case 'not collected': return `${machine} did not pick up the start in time`;
    case 'refused at claim': return `the task changed before ${machine} picked it up: ${checkName(reason.check)}`;
    case 'not served': return `${machine} no longer serves ${repository}`;
    case 'branch exists': return `the branch for this start already exists on ${machine}`;
    case 'adapter': return reason.message ?? 'the adapter gave no message';
    case 'not started': return 'You said it did not start';
  }
};
export const failReason = (reason: NonNullable<Attempt['reason']>, machine: string, repository?: string) => reasonWords(reason, machine, repository);

/** The five dispatch checks of LLP 0023, by what each one makes sure of. */
export const checks: Record<number, string> = {
  1: 'the start still applies',
  2: 'the task still gets Start',
  3: 'the prompt is the one shown',
  4: 'the machine still offers this choice',
  5: 'no other start races this one',
};
export const checkName = (check?: number) => check && checks[check] ? `check ${check}, ${checks[check]}` : 'a check failed';

/** A refused Start, for the sheet. */
export function refusal(check: number | undefined, message: string) {
  const text = message.replace(/\.?$/, '.');
  return check && checks[check] ? `Nothing was started. Check ${check} failed, ${checks[check]}: ${text}` : `Nothing was started. ${text}`;
}

const sentence = (text: string, name?: string) => (name && text.startsWith(name) ? text : text.charAt(0).toUpperCase() + text.slice(1)).replace(/\.?$/, '.');

/** The state row of the lead box. Undefined when the task's own lead applies. */
export function stateRow(a: AttemptView, now = Date.now()): Row | undefined {
  if (a.state === 'dispatched') return { state: 'start-dispatched', tone: 'working', title: `Starting on ${a.machine}`,
    text: `You asked ${a.machine} to start an agent with ${a.adapter}, in ${a.mode}.` };
  if (a.state === 'claimed') return a.candidate
    ? { state: 'start-claimed-reported', tone: 'working', title: `The agent reported. Waiting for ${a.machine} to confirm the start`,
      text: `${a.candidate} reported with this start's marker.` }
    : { state: 'start-claimed', tone: 'working', title: `${a.machine} is starting the agent`, text: `${a.machine} picked up the start.` };
  if (a.state === 'delivered' && a.open) {
    if (a.noArrivalAt !== undefined && now >= a.noArrivalAt) return flagRow({ reason: 'no arrival', action: a.action, number: a.number,
      at: a.noArrivalAt, machine: a.machine, link: a.link });
    return { state: 'start-delivered', tone: 'waiting', title: "Waiting for the agent's first report",
      text: `${a.machine} started the agent.`, ...(a.link && { button: 'thread' as const }) };
  }
  if (a.state === 'failed') return a.reason?.kind === 'not started'
    ? { state: 'start-failed', tone: 'blocked', title: 'You said it did not start', text: 'You can start it again.', button: 'start' }
    : { state: 'start-failed', tone: 'blocked', title: 'The start failed', text: sentence(failReason(a.reason ?? { kind: 'adapter' }, a.machine), a.machine), button: 'start' };
  return undefined;
}

/** A row that needs the operator. */
export function flagRow(n: AttemptNeeds): Row {
  switch (n.reason) {
    case 'unknown': return n.candidate
      ? { state: 'start-unknown-reported', tone: 'needs', title: 'The agent reported. Confirm it started',
        text: `${n.candidate} reported with this start's marker. Ledger could not tell from ${n.machine} whether the agent started.`, button: 'answer' }
      : { state: 'start-unknown', tone: 'needs', title: 'Did the agent start?', text: `Ledger could not tell whether the agent started on ${n.machine}.`, button: 'answer' };
    case 'conflicting results': return { state: 'start-conflict', tone: 'needs', title: 'Two results for one start',
      text: `${n.machine} sent a second, different result. Keep one.`, button: 'attempt' };
    case 'mode not confirmed': return { state: 'start-mode', tone: 'needs', title: "Check the agent's mode",
      text: "The agent's mode could not be confirmed.", button: 'attempt' };
    case 'no arrival': return { state: 'start-no-arrival', tone: 'needs', title: 'No first report from the agent',
      text: 'No first report from the agent, 10 minutes after the start.', ...(n.link && { button: 'thread' as const }) };
  }
}

/** The inbox text of a reason. */
export function inboxText(n: Pick<AttemptNeeds, 'reason' | 'candidate'>) {
  switch (n.reason) {
    case 'unknown': return n.candidate ? 'The agent reported. Confirm it started' : 'Did the agent start?';
    case 'conflicting results': return 'Two results for one start';
    case 'mode not confirmed': return "Check the agent's mode";
    case 'no arrival': return 'No first report from the agent, 10 minutes after the start';
  }
}

/** The buttons' words. */
export const buttons = { start: 'Start…', thread: 'Open thread', attempt: 'Open the attempt', answer: 'Started or not…' } as const;

export type Said = { by?: string; text: string; detail?: string; mark: 'needs' | 'bad' | 'good' | 'plain' };
type Event = Attempt['events'][number];

/**
 * The Activity sentence of one attempt event, or undefined for one that has
 * no entry. `open` says whether the reason the event began is still open.
 */
export function eventSaid(e: Event, a: Pick<AttemptView, 'machine' | 'adapter' | 'mode'> & { requested?: string; repository?: string },
  open: (reason: NeedsReason) => boolean): Said | undefined {
  const need = (reason: NeedsReason, text: string, detail?: string): Said => ({ text, ...(detail && { detail }), mark: open(reason) ? 'needs' : 'plain' });
  switch (e.kind) {
    case 'dispatched': return { by: 'You', text: `asked ${a.machine} to start an agent with ${a.adapter}, in ${a.mode}`, mark: 'plain' };
    case 'claimed': return { by: a.machine, text: 'picked up the start', mark: 'plain' };
    case 'not collected': return { text: 'The start failed: ' + failReason({ kind: 'not collected' }, a.machine), mark: 'bad' };
    case 'refused at claim': return { text: 'The start failed: ' + failReason({ kind: 'refused at claim', check: Number(e.check) }, a.machine), mark: 'bad' };
    case 'no result': return need('unknown', 'Ledger could not tell whether the agent started');
    case 'result': {
      const receipt = e.receipt as { thread?: string; session?: string; mode?: string | null } | undefined;
      if (e.state === 'unknown') return need('unknown', 'Ledger could not tell whether the agent started');
      if (e.state === 'failed') return { text: 'The start failed: ' + failReason({ kind: e.reason as FailReason, ...(e.message ? { message: String(e.message) } : {}) },
        a.machine, a.repository), mark: 'bad' };
      return { by: a.machine, text: 'started the agent', ...(receipt && { detail: receipt.thread ? 'Thread ' + receipt.thread : 'Session ' + receipt.session }), mark: 'plain' };
    }
    case 'no arrival': return need('no arrival', 'No first report from the agent, 10 minutes after the start');
    case 'answered started': return { by: 'You', text: 'said the agent started', detail: 'Thread or session ' + String(e.thread), mark: 'plain' };
    case 'answered not started': return { by: 'You', text: 'said the agent did not start', mark: 'plain' };
    case 'accepted mode': return { by: 'You', text: "accepted the agent's mode", mark: 'plain' };
    case 'kept result': return e.dismiss ? { by: 'You', text: 'dismissed the second result', mark: 'plain' }
      : { by: 'You', text: e.result === 'candidate' ? "kept the agent's report" : typeof e.keptAt === 'number' ? 'kept the result from ' + exactTime(e.keptAt) : 'kept one result', mark: 'plain' };
    case 'no arrival done': return { by: 'You', text: 'marked the missing report as done', mark: 'plain' };
    case 'lookup requested': return { by: 'You', text: `asked ${a.machine} whether the start is still running`, mark: 'plain' };
    case 'lookup': return e.inFlight === true ? { by: a.machine, text: 'answered that the start is still running', mark: 'plain' }
      : { by: a.machine, text: 'answered that nothing is still running', detail: findingsText(e.findings as LookupFinding[] ?? []).join(' · '), mark: 'plain' };
    default: return undefined;
  }
}

/** The sentences that come from a flag, not from one event. */
export const flagSaid = {
  mode: (requested: string, reported: string | null | undefined, open: boolean): Said => ({ text: "The agent's mode could not be confirmed",
    detail: `Asked for ${requested}, ${reported ? 'reported ' + reported : 'and the mode could not be read'}`, mark: open ? 'needs' : 'plain' }),
  conflict: (machine: string, open: boolean): Said => ({ by: machine, text: 'sent a second, different result', mark: open ? 'needs' : 'plain' }),
  candidate: (agent: string, open: boolean): Said => ({ by: agent, text: "reported with this start's marker", mark: open ? 'needs' : 'plain' }),
  arrival: (agent: string): Said => ({ by: agent, text: 'started work from this start', mark: 'good' }),
};

// "Not started" on an `unknown` attempt. The host asks the claiming machine
// whether its call is still running and to look for the agent again; the
// answer comes two polls later. @ref LLP 0026#machines-and-run--details

/** How long the canvas waits for the machine's answer before it says so. */
export const lookupWait = 2 * 60_000;

/** Where Not started stands, from the attempt's latest lookup. */
export type NotStartedStep =
  | { step: 'ask' }
  | { step: 'waiting' | 'silent'; request: number; since: number }
  | { step: 'in flight'; request: number; at: number }
  | { step: 'confirm'; request: number; at: number; findings: LookupFinding[] };

export function notStartedStep(lookup: Attempt['lookup'], now = Date.now()): NotStartedStep {
  if (!lookup) return { step: 'ask' };
  const { request, answer } = lookup;
  if (!answer) return { step: now - lookup.at >= lookupWait ? 'silent' : 'waiting', request, since: lookup.at };
  return answer.inFlight ? { step: 'in flight', request, at: answer.at } : { step: 'confirm', request, at: answer.at, findings: answer.findings };
}

/** One line per attempt the machine looked for. */
export function findingsText(findings: LookupFinding[]) {
  return findings.length ? findings.map(f => `Attempt ${f.attempt}: ${f.findings.length ? f.findings.join('; ') : 'found nothing'}`) : ['It found nothing'];
}

/** The words of Not started. */
export const notStarted = {
  label: 'Not started',
  ask: (machine: string) => `Ledger first asks ${machine} whether the start is still running, and to look for the agent again.`,
  askButton: (machine: string) => `Ask ${machine}`,
  asking: 'Asking…',
  waiting: (machine: string) => `Waiting for ${machine} to answer. It gets the question with its next check-in and answers in the one after.`,
  silent: (machine: string) => `${machine} has not answered in 2 minutes. It may be asleep or offline. You can ask again.`,
  askAgain: 'Ask again',
  inFlight: (machine: string) => `${machine} is still starting the agent, so Not started cannot be recorded. Wait for its result, or ask again later.`,
  answered: (machine: string) => `${machine} answered`,
  nothing: 'Nothing is still running.',
  found: 'What it found:',
  warning: 'A lookup that finds nothing is not proof that nothing started. Check the machine yourself if you can.',
  confirm: 'I checked, and the agent did not start',
  record: 'Record Not started',
  stale: 'A newer question was sent to the machine, so this answer is out of date. Wait for the answer to the newer one.',
  unanswered: (machine: string) => `${machine} has not answered yet, so Not started cannot be recorded.`,
};

/** A refused Not started, in plain words. */
export function notStartedRefusal(message: string, machine: string) {
  if (/^Stale /.test(message)) return notStarted.stale;
  if (/has not confirmed/.test(message)) return notStarted.unanswered(machine);
  if (/still in flight/.test(message)) return notStarted.inFlight(machine);
  return message.replace(/\.?$/, '.');
}
