import type { BoardTask } from '../../tools/ledger/board.ts';
import { taskPath, type WriteRequest, type WriteResult } from './treewrite.ts';

// @ref LLP 0003#run-controls-on-the-page — the server never starts a session; Start copies a /ledger:go for a T3 thread.

export type RunControls = { start: boolean; park: boolean; resume: boolean };

const NONE: RunControls = { start: false, park: false, resume: false };

/**
 * The run controls of a task's panel. A retired task, and one whose worktree is on another machine, get none, as this
 * machine cannot change them. Only an active task can park, by the state table of `ledger task park`; `/ledger:go` unparks a parked task itself.
 */
export function runControls({ status, onOtherMachine }: Pick<BoardTask, 'status' | 'onOtherMachine'>): RunControls {
  if (status === 'retired' || onOtherMachine) return NONE;
  return { start: status === 'backlog' || status === 'parked', park: status === 'active', resume: status === 'parked' };
}

/**
 * The command that starts `slug` of `repo` once pasted into a T3 thread. The task goes as `<slug>@<key>`, as the T3 mod's own
 * launches name it, so a thread of any repo finds it. With no machine, Ledger picks one when the command runs.
 */
export const goCommand = (repo: string, slug: string, machine?: string): string => `/ledger:go ${slug}@${repo}${machine ? ` --on ${machine}` : ''}`;

/** Undefined for a blank reason, which `ledger task park` refuses. */
export function parkRequest(repo: string, slug: string, reason: string): WriteRequest | undefined {
  const text = reason.trim();
  return text ? { path: `${taskPath(repo, slug)}/park`, body: { reason: text } } : undefined;
}

export const unparkRequest = (repo: string, slug: string): WriteRequest => ({ path: `${taskPath(repo, slug)}/unpark`, body: {} });

/** What a park or unpark that went through changes, for `showsRun` to find on the board. */
export type RunExpected = 'parked' | 'unparked';

/** Whether the board shows a run write's result yet; its answer comes before the snapshot that carries it. */
export const showsRun = ({ status }: Pick<BoardTask, 'status'>, expected: RunExpected): boolean => (status === 'parked') === (expected === 'parked');

export const pickPath = (repo: string, slug: string): string => `${taskPath(repo, slug)}/dispatch`;

/** The part of `fetch` a pick uses, so a test can give its own. */
export type Get = (url: string, init: { method: 'GET' }) => Promise<{ status: number; text: () => Promise<string> }>;

export type MachinePick = {
  /** The machine `ledger dispatch pick` picks; null when it picks none. */
  host: string | null;
  /** Why it picks none, or why it would ask the operator before a launch. */
  reason?: string;
  /** Each machine it names, eligible ones first; `leftOut` is why it left one out. */
  machines: { host: string; leftOut?: string }[];
};

type Failure = Extract<WriteResult, { ok: false }>;

export type PickResult = ({ ok: true } & MachinePick) | Failure;

const failure = (error: string, needsOperator = false): Failure => ({ ok: false, error, needsOperator });

type Fields = Record<string, unknown>;

const isFields = (value: unknown): value is Fields => typeof value === 'object' && value !== null && !Array.isArray(value);
const textOf = (value: unknown): string | undefined => (typeof value === 'string' && value !== '' ? value : undefined);
const list = (value: unknown): Fields[] => (Array.isArray(value) ? value.filter(isFields) : []);

function jsonFields(body: string): Fields | undefined {
  try {
    const value: unknown = JSON.parse(body);
    return isFields(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

const hostOf = (value: unknown): string | undefined => (isFields(value) ? textOf(value.host) : undefined);

/** A machine the pick names, by `host`, with why it left the machine out, if it did. */
function named(host: string | undefined, leftOut?: unknown): MachinePick['machines'] {
  const why = textOf(leftOut);
  return host === undefined ? [] : [why === undefined ? { host } : { host, leftOut: why }];
}

/** The pick in what `ledger dispatch pick --json` printed; undefined when it is no pick. */
function pickOf(answer: Fields): MachinePick | undefined {
  const reason = textOf(answer.pick === null ? answer.reason : answer.askReason);
  const why = reason === undefined ? {} : { reason };
  if (answer.pick === null) return { host: null, ...why, machines: [] };
  const host = hostOf(answer.pick);
  if (host === undefined) return undefined;
  const machines = [
    ...list(answer.alternatives).flatMap((each) => named(hostOf(each))),
    ...list(answer.overridable).flatMap((each) => named(hostOf(each.pick), each.reason)),
    ...list(answer.excluded).flatMap((each) => named(hostOf(each), each.reason)),
  ];
  return { host, ...why, machines: machines.filter((each, at) => machines.findIndex((other) => other.host === each.host) === at) };
}

/** Asks `ledger serve` which machine to start a task on; it never throws, so a network failure is a result too. */
export async function fetchPick(path: string, get: Get = (url, init) => fetch(url, init)): Promise<PickResult> {
  let status: number;
  let body: string;
  try {
    const response = await get(path, { method: 'GET' });
    status = response.status;
    body = await response.text();
  } catch (error) {
    return failure(`Could not reach ledger serve: ${error instanceof Error ? error.message : String(error)}`);
  }
  const answer = jsonFields(body);
  if (answer === undefined) return failure(`ledger serve answered ${status} with a body that is not JSON.`);
  if (status === 200 && answer.ok === true) {
    const pick = pickOf(answer);
    return pick ? { ok: true, ...pick } : failure('ledger serve gave a machine pick that this page cannot read.');
  }
  const error = textOf(answer.error);
  if (error === undefined) return failure(`ledger serve could not pick a machine (${status}) and gave no reason.`);
  if (status === 409 && answer.needsOperator === true) return failure(error, true);
  // 422 carries the CLI's own refusal, which reads best as it is.
  if (status === 422) return failure(error);
  return failure(`ledger serve could not pick a machine (${status}): ${error}`);
}

export type MachineChoice = { host: string; note?: string };

/**
 * The machines the operator can start a task on: only the machine of the task's worktree when it has one; else the pick,
 * the machines the pick named, then the other `known` machines, each once by its host label in any case.
 */
export function machineChoices(pick: Pick<MachinePick, 'host' | 'machines'>, taskMachine: string | undefined, known: readonly string[]): MachineChoice[] {
  // a worktree cannot follow the task to another machine, and dispatch pick gives no pick for a parked task
  if (taskMachine) return [{ host: taskMachine, note: 'has its worktree' }];
  const all: MachineChoice[] = [
    ...(pick.host ? [{ host: pick.host, note: "Ledger's pick" }] : []),
    ...pick.machines.map(({ host, leftOut }) => (leftOut ? { host, note: `left out: ${leftOut}` } : { host })),
    ...known.map((host) => ({ host })),
  ];
  const seen = new Set<string>();
  return all.filter(({ host }) => !seen.has(host.toLowerCase()) && seen.add(host.toLowerCase()));
}

/** Copies `text`; false where the page has no clipboard or the browser refuses, so the field that shows it is the way. */
export async function copyText(text: string, clipboard: Pick<Clipboard, 'writeText'> | undefined = globalThis.navigator?.clipboard): Promise<boolean> {
  try {
    if (!clipboard) return false;
    await clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}
