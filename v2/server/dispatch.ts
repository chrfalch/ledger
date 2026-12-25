import type { IncomingMessage } from 'node:http';
import { ClockRefusal, DispatchRefusal, type Answer, type Choice, type LookupReply, type ResultInput } from '../core/dispatch.js';
import type { PlanningStore, StartPrepare } from '../core/planning.js';
import { signedDispatch } from './planning-grant.js';
import { RequestError } from './request-error.js';

// The operator's Start sheet and answers. Only the verified operator or the
// local fixture reaches this. The dispatcher's signed routes are below, and
// the canvas wording of LLP 0026 is separate.
// @ref LLP 0023#dispatch

// Check 4 reads what each dispatcher reported it offers. Until dispatchers
// report, no machine offers anything, and every Start stops at check 4.
export type Offers = (choice: Choice) => boolean;
export const noOffers: Offers = () => false;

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
  by: string; offers: Offers; prepare: StartPrepare;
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
        return { status: 200, body: store.openStartSheet(space, task, text(body.sheet, 'sheet'), context.prepare) };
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
          { lookups: command.lookups as LookupReply[] | undefined, ...(spaceId !== undefined && { space: spaceId }) }, prepare, now()) };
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
