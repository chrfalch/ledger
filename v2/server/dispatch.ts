import { DispatchRefusal, type Answer, type Choice } from '../core/dispatch.js';
import type { PlanningStore, StartPrepare } from '../core/planning.js';
import { RequestError } from './request-error.js';

// The operator's Start sheet and answers. Only the verified operator or the
// local fixture reaches this. The dispatcher's signed claim and result routes,
// and the canvas wording of LLP 0026, are separate.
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
      case 'answer': {
        fields(body, ['step', 'action', 'attempt', 'answer']);
        const id = action();
        const own = store.startActions({ space, task }).find(a => a.id === id);
        if (!own) throw new RequestError(404, 'Unknown action');
        // The dispatcher's in-flight confirmation for "Not started" has no
        // route yet, so it never comes from the browser.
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
