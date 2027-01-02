import type { IncomingMessage } from 'node:http';
import { arrivalWindow, ClockRefusal, DispatchRefusal, type Action, type Answer, type Attempt, type Choice, type LookupReply, type ResultInput } from '../core/dispatch.js';
import { needsOrder, type AttemptNeeds, type AttemptView, type NeedsReason, type StartState } from '../core/dispatch-text.js';
import type { PlanningStore, SpaceView, StartPrepare } from '../core/planning.js';
import { signedDispatch } from './planning-grant.js';
import { machinesView } from './machines.js';
import { RequestError } from './request-error.js';

// The operator's Start sheet and answers. Only the verified operator or the
// local fixture reaches this. The dispatcher's signed routes are below, and
// the canvas wording of LLP 0026 is separate.
// @ref LLP 0023#dispatch

// Check 4 reads what each dispatcher offered with its last poll. Tests may
// replace it; without a replacement the store's recorded offers decide.
export type Offers = (choice: Choice) => boolean;

// What each dispatcher last reported. The dispatcher and its signed routes
// record these elsewhere; the canvas host only reads them. Until then the list
// is empty. @ref LLP 0026#machines-and-run--details
export type DispatcherAdapter = {
  adapter: string; qualified: boolean;
  providers: { provider: string; models: string[] }[];
  /** Narrowest first. `allows` is the adapter's own sentence. */
  modes: { mode: string; allows: string }[];
};
export type Dispatcher = {
  installation: string; name: string; reachedAt: number;
  repositories: { repository: string; defaultBranch?: string }[];
  adapters: DispatcherAdapter[];
};
export type Dispatchers = () => Dispatcher[];
export const noDispatchers: Dispatchers = () => [];

// The canvas view of the offers dispatchers reported in their polls. Check 4
// itself reads the store, so this listing only chooses what the sheet shows.
// The machine's name comes from the machine-report grant with the same
// installation. @ref LLP 0026#machines-and-run--details
export function recordedDispatchers(store: PlanningStore, grantFile?: string): Dispatchers {
  return () => {
    const named = new Map(machinesView(grantFile, Date.now()).machines.flatMap(m => m.installation ? [[m.installation, m.name] as const] : []));
    return store.dispatchers().map(d => {
      const adapters = new Map<string, DispatcherAdapter>();
      for (const repository of d.offer.repositories) for (const a of repository.adapters) {
        const entry = adapters.get(a.adapter) ?? { adapter: a.adapter, qualified: true, providers: [], modes: [] };
        for (const p of a.providers) {
          const provider = entry.providers.find(x => x.provider === p.provider) ?? (entry.providers.push({ provider: p.provider, models: [] }), entry.providers[entry.providers.length - 1]);
          for (const model of p.models) if (!provider.models.includes(model)) provider.models.push(model);
          for (const mode of p.modes) if (!entry.modes.some(m => m.mode === mode.mode)) entry.modes.push(mode);
        }
        adapters.set(a.adapter, entry);
      }
      return { installation: d.installation, name: named.get(d.installation) ?? d.installation, reachedAt: d.lastContact,
        repositories: d.offer.repositories.map(r => ({ repository: r.repository })), adapters: [...adapters.values()] };
    });
  };
}
export const fresh = 2 * 60_000;

// Check 4 from the same facts the sheet lists.
export function offersFrom(dispatchers: Dispatchers, now = () => Date.now()): Offers {
  return choice => dispatchers().some(d => d.installation === choice.installation && now() - d.reachedAt <= fresh &&
    d.repositories.some(r => r.repository === choice.repository) &&
    d.adapters.some(a => a.qualified && a.adapter === choice.adapter && a.modes.some(m => m.mode === choice.mode) &&
      a.providers.some(p => p.provider === choice.provider && p.models.includes(choice.model))));
}

/** What the Start sheet lists: machines that reached the host lately, and a suggestion per repository. */
export function sheetTargets(store: PlanningStore, space: string, task: string, dispatchers: Dispatchers, now = Date.now()) {
  const repositories = store.listSpaces().find(s => s.id === space)?.repositories ?? [];
  const listed = dispatchers().filter(d => now - d.reachedAt <= fresh).map(d => ({ ...d, adapters: d.adapters.filter(a => a.qualified) }))
    .filter(d => d.adapters.length);
  const delivered = (id: string) => store.startActions({ task: id }).flatMap(a => a.attempts.filter(t => t.state === 'delivered' || t.arrival))
    .sort((a, b) => a.at - b.at).at(-1)?.installation;
  const parent = store.get(task)?.parentId;
  const suggested: Record<string, string> = {};
  // @ref LLP 0023#choosing-the-target
  for (const repository of repositories) {
    const serving = listed.filter(d => d.repositories.some(r => r.repository === repository));
    const pick = [delivered(task), parent && delivered(parent)].find(id => id && serving.some(d => d.installation === id))
      ?? (serving.length === 1 ? serving[0].installation : undefined);
    if (pick) suggested[repository] = pick;
  }
  return { repositories, machines: listed, suggested, now };
}

const names = (dispatchers: Dispatcher[]) => new Map(dispatchers.map(d => [d.installation, d.name]));
const deliveredAt = (a: Attempt) => [...a.events].reverse().find(e => (e.kind === 'result' && e.state === 'delivered') ||
  e.kind === 'answered started' || e.kind === 'kept result')?.at;

function viewOf(action: Action, a: Attempt, machine: string): AttemptView {
  const at = deliveredAt(a);
  const flagged = a.flags.some(f => f.name === 'no arrival');
  return { action: action.id, number: a.number, state: a.state, open: a.open, machine, adapter: a.adapter, mode: a.mode, at: a.at,
    ...(a.reason && { reason: a.reason }), ...(at !== undefined && a.state === 'delivered' && { deliveredAt: at }),
    ...(a.receipt?.link && { link: a.receipt.link }), ...(a.candidate && { candidate: a.candidate.agent }),
    ...(a.state === 'delivered' && a.open && !a.arrival && !flagged && at !== undefined && { noArrivalAt: at + arrivalWindow }) };
}

/** The attempt rows of every entry, from the host's records. The canvas never derives them. */
export function startStates(actions: Action[], dispatchers: Dispatcher[]): Map<string, StartState> {
  const machine = names(dispatchers);
  const name = (a: Attempt) => machine.get(a.claimedBy ?? a.installation) ?? a.installation;
  const byTask = new Map<string, Action[]>();
  for (const action of actions) if (action.attempts.length) byTask.set(action.task, [...byTask.get(action.task) ?? [], action]);
  const states = new Map<string, StartState>();
  for (const [task, list] of byTask) {
    const needs: AttemptNeeds[] = [];
    for (const action of list) for (const a of action.attempts) {
      const base = { action: action.id, number: a.number, machine: name(a), ...(a.candidate && { candidate: a.candidate.agent }),
        ...(a.receipt?.link && { link: a.receipt.link }) };
      if (a.state === 'unknown') {
        const since = [...a.events].reverse().find(e => e.kind === 'no result' || (e.kind === 'result' && e.state === 'unknown'));
        needs.push({ ...base, reason: 'unknown', at: since?.at ?? a.at });
      }
      for (const flag of a.flags) if (flag.ended === undefined) needs.push({ ...base, reason: flag.name as NeedsReason, at: flag.began });
    }
    needs.sort((x, y) => needsOrder.indexOf(x.reason) - needsOrder.indexOf(y.reason) || x.at - y.at);
    // The state row: an open attempt, or a failed one that nothing superseded.
    const row = list.filter(action => action.state === 'active' || action.state === 'failed')
      .map(action => [action, action.attempts.at(-1)!] as const).sort((x, y) => x[1].at - y[1].at).at(-1);
    const attempt = row && viewOf(row[0], row[1], name(row[1]));
    if (attempt || needs.length) states.set(task, { ...(attempt && { attempt }), needs });
  }
  return states;
}

/** The actions of a task for Run & details, with each machine's name. */
export function namedActions(actions: Action[], dispatchers: Dispatchers) {
  const machine = names(dispatchers());
  return actions.map(action => ({ ...action, attempts: action.attempts.map(a => {
    const id = a.claimedBy ?? a.installation;
    return { ...a, machine: machine.get(id) ?? id };
  }) }));
}

export function markStarts(store: PlanningStore, view: SpaceView, dispatchers: Dispatchers) {
  const states = startStates(store.startActions({ space: view.space.id }), dispatchers());
  for (const entry of view.entries) {
    const state = states.get(entry.item.id);
    if (state) entry.start = state;
  }
}

type Body = Record<string, unknown>;
const fields = (body: Body, allowed: string[]) => {
  if (Object.keys(body).some(key => !allowed.includes(key))) throw new RequestError(400, 'Unexpected field');
};
const text = (value: unknown, name: string) => {
  if (typeof value !== 'string') throw new RequestError(400, 'Expected ' + name);
  return value;
};
const whole = (value: unknown, name: string) => {
  if (!Number.isSafeInteger(value) || Number(value) < 1) throw new RequestError(400, 'Expected ' + name);
  return Number(value);
};

export type StartReply = { status: number; body: unknown };

export function startStep(store: PlanningStore, space: string, task: string, body: Body, context: {
  by: string; offers?: Offers; prepare: StartPrepare; dispatchers?: Dispatchers;
}): StartReply {
  const action = () => {
    const id = text(body.action, 'action');
    if (!/^act-[0-9a-f]{16}$/.test(id)) throw new RequestError(400, 'Expected action');
    return id;
  };
  try {
    switch (body.step) {
      case 'open':
        fields(body, ['step', 'sheet']);
        return { status: 200, body: { ...store.openStartSheet(space, task, text(body.sheet, 'sheet'), context.prepare),
          targets: sheetTargets(store, space, task, context.dispatchers ?? noDispatchers) } };
      case 'note':
        fields(body, ['step', 'sheet', 'action', 'revision', 'note']);
        return { status: 200, body: store.editStartNote({ space, task, action: action(), sheet: text(body.sheet, 'sheet'),
          revision: whole(body.revision, 'revision'), note: text(body.note, 'note') }) };
      case 'close':
        fields(body, ['step', 'sheet', 'action']);
        return { status: 200, body: store.closeStartSheet({ action: action(), sheet: text(body.sheet, 'sheet') }) };
      case 'start':
        fields(body, ['step', 'sheet', 'action', 'prompt', 'press', 'choice', 'confirmations']);
        return { status: 200, body: store.dispatchStart({ space, task, action: action(), sheet: text(body.sheet, 'sheet'),
          prompt: whole(body.prompt, 'prompt revision'), press: text(body.press, 'press'), choice: body.choice as Choice,
          confirmations: (body.confirmations ?? []) as string[], by: context.by }, context.offers, context.prepare) };
      case 'lookup': {
        // "Not started" begins here: the claiming dispatcher's next poll gets
        // the in-flight check and fresh lookups, and the answer needs both.
        fields(body, ['step', 'action', 'attempt']);
        const id = action();
        if (!store.startActions({ space, task }).some(a => a.id === id)) throw new RequestError(404, 'Unknown action');
        return { status: 200, body: store.requestStartLookup(id, whole(body.attempt, 'attempt'), context.by) };
      }
      case 'answer': {
        fields(body, ['step', 'action', 'attempt', 'answer']);
        const id = action();
        const own = store.startActions({ space, task }).find(a => a.id === id);
        if (!own) throw new RequestError(404, 'Unknown action');
        // The dispatcher's in-flight confirmation for "Not started" comes only
        // from its signed poll, never from the browser.
        const answer = body.answer as Answer;
        if (!answer || typeof answer !== 'object' || 'dispatcher' in answer) throw new RequestError(400, 'Invalid answer');
        return { status: 200, body: store.answerStart(id, whole(body.attempt, 'attempt'), answer, context.by) };
      }
      default:
        throw new RequestError(400, 'Unknown step');
    }
  } catch (error) {
    if (error instanceof DispatchRefusal) return { status: 409, body: { error: error.message, check: error.check } };
    if (error instanceof RequestError) throw error;
    const message = error instanceof Error ? error.message : '';
    if (/^Unknown /.test(message)) throw new RequestError(404, message);
    if (/^Stale /.test(message)) throw new RequestError(409, message);
    throw new RequestError(400, message || 'Invalid start request');
  }
}

// The dispatcher's signed poll and result. The grant is read, and the clock
// checked, inside the planning transaction, so a revoked grant stops a retry
// and a refused request records nothing.
// @ref LLP 0023#delivery
export function dispatcherRequest(store: PlanningStore, grantFile: string | undefined, request: IncomingMessage, origin: string,
  envelope: unknown, prepare: StartPrepare, now = () => Date.now()): StartReply {
  try {
    return store.writeBatch(() => {
      const signed = signedDispatch(grantFile, request, origin, envelope);
      if (!signed) throw new RequestError(403, 'Invalid dispatch grant or signature');
      const { keyId, installation, spaceId, command } = signed;
      if (command.verb === 'poll')
        return { status: 200, body: store.pollStarts(keyId, command.sentAt, installation,
          { lookups: command.lookups as LookupReply[] | undefined, offer: command.offer, ...(spaceId !== undefined && { space: spaceId }) }, prepare, now()) };
      return { status: 200, body: store.dispatcherResult(keyId, command.sentAt, installation, command.result as ResultInput, spaceId, now()) };
    });
  } catch (error) {
    if (error instanceof RequestError) throw error;
    if (error instanceof ClockRefusal) return { status: 409, body: { error: error.message, reason: 'clock' } };
    const message = error instanceof Error ? error.message : '';
    if (message === 'Unknown attempt') throw new RequestError(404, message);
    if (/^Another installation/.test(message)) throw new RequestError(403, message);
    throw new RequestError(400, message || 'Invalid dispatch request');
  }
}
