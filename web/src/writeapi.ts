import type { shownRecord } from '../../tools/ledger/show.ts';

/** The editable fields of a task, as `ledger show --json` gives them in `record`. */
export type TaskRecord = NonNullable<ReturnType<typeof shownRecord>>;

/** What a request of the client passes to `fetch`: none for a read. */
export type PostInit = { method: 'POST'; headers: Record<string, string>; body: string };

/** The part of `fetch` the client uses, so that a test can pass its own. */
export type Fetch = (url: string, init?: PostInit) => Promise<Pick<Response, 'status' | 'text'>>;

/** A task as the server's routes name it: the key of its repo and its slug. */
export interface TaskName {
  repo: string;
  slug: string;
}

/** One write to a task: the route word after tasks/<repo>/<slug>/ and the body that word takes. */
export type TaskWrite =
  | { word: 'edit'; body: { goal?: string; kind?: string } }
  | { word: 'labels'; body: { add: string[]; remove: string[] } }
  | { word: 'notes'; body: { items: string[][] } }
  | { word: 'park'; body: { reason: string } }
  | { word: 'unpark'; body: Record<string, never> }
  | { word: 'block'; body: { on: string } }
  | { word: 'unblock'; body: Record<string, never> }
  | { word: 'requires'; body: { requirements: string[] } }
  | { word: 'discard'; body: Record<string, never> };

/** The body of POST tasks/<repo key>, which makes a backlog task. */
export interface NewTaskBody {
  slug: string;
  goal: string;
  kind?: string;
  labels?: string[];
  requires?: string[];
}

/** What the CLI printed for a write that went through. */
export type WriteOutput = Record<string, unknown>;

/**
 * Why a request did not go through. `added` names the labels a labels write added before its remove was refused.
 * `failed` is a request that got no answer the page can read.
 */
export type ApiFailure =
  | { outcome: 'refused'; status: number; error: string; added?: string[] }
  | { outcome: 'needsOperator'; error: string; added?: string[] }
  | { outcome: 'failed'; error: string };

export type ApiResult<T = WriteOutput> = { outcome: 'ok'; data: T } | ApiFailure;

/**
 * A task the page cannot edit: its ledger is legacy Markdown, so the server gives no record, or the server read an
 * archived copy, while each write goes to the live task.
 */
export type Unavailable = { outcome: 'unavailable'; reason: 'legacy' | 'archived'; error: string };

export type TaskRead = ApiResult<TaskRecord> | Unavailable;

/** How a run of writes ended: the writes that went through, in order, and the one that stopped it, if any. */
export interface WritesRun {
  applied: TaskWrite[];
  stopped: { write: TaskWrite; failure: ApiFailure } | undefined;
}

/** A write by its path relative to the page, as `events` is, so it works on the local port and on the hub. */
export type WriteRequest = { path: string; body: object };

export interface TaskClient {
  read(task: TaskName): Promise<TaskRead>;
  write(task: TaskName, write: TaskWrite): Promise<ApiResult>;
  /** Runs `writes` in order, and stops at the first that does not go through. */
  writeAll(task: TaskName, writes: readonly TaskWrite[]): Promise<WritesRun>;
  create(repo: string, body: NewTaskBody): Promise<ApiResult>;
  /** A write its caller built by path, such as a tree write. */
  post(request: WriteRequest): Promise<ApiResult>;
  /** What `ledger dispatch pick --json` prints for the task, a read that writes nothing. */
  pick(task: TaskName): Promise<ApiResult>;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

const strings = (value: unknown): string[] | undefined => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : undefined);

const repoPath = (repo: string): string => `tasks/${encodeURIComponent(repo)}`;
export const taskPath = ({ repo, slug }: TaskName): string => `${repoPath(repo)}/${encodeURIComponent(slug)}`;

/** The headers a write needs: the server takes a write only with X-Ledger-Request, which a page of another site cannot send. */
const WRITE_HEADERS = { 'Content-Type': 'application/json', 'X-Ledger-Request': '1' };

/** Each failure the server sends is {ok:false, error, needsOperator?, added?}; anything else is an answer the page cannot read. */
async function resultOf(response: ReturnType<Fetch>): Promise<ApiResult> {
  let status: number;
  let text: string;
  try {
    const answer = await response;
    status = answer.status;
    text = await answer.text();
  } catch (error) {
    return { outcome: 'failed', error: `Could not reach ledger serve: ${error instanceof Error ? error.message : String(error)}.` };
  }
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    body = undefined;
  }
  if (!isRecord(body)) return { outcome: 'failed', error: `ledger serve sent an answer the page cannot read (HTTP ${status}).` };
  if (body.ok === true && status >= 200 && status < 300) return { outcome: 'ok', data: body };
  const error = typeof body.error === 'string' ? body.error : `ledger serve refused the request (HTTP ${status}).`;
  const added = strings(body.added);
  const partial = added === undefined ? {} : { added };
  return body.needsOperator === true ? { outcome: 'needsOperator', error, ...partial } : { outcome: 'refused', status, error, ...partial };
}

/** A client of the task routes of `ledger serve`, which serves the page, so each URL is relative to it. */
export function taskClient(fetchFn: Fetch = (url, init) => fetch(url, init)): TaskClient {
  const post = ({ path, body }: WriteRequest): Promise<ApiResult> => resultOf(fetchFn(path, { method: 'POST', headers: WRITE_HEADERS, body: JSON.stringify(body) }));
  const write = (task: TaskName, { word, body }: TaskWrite): Promise<ApiResult> => post({ path: `${taskPath(task)}/${word}`, body });

  return {
    async read(task) {
      const result = await resultOf(fetchFn(taskPath(task)));
      if (result.outcome !== 'ok') return result;
      const { record } = result.data;
      if (record === null) {
        return { outcome: 'unavailable', reason: 'legacy', error: `${task.slug} has a ledger in the old Markdown form, so the page cannot change it. Change it with the ledger CLI.` };
      }
      if (!isRecord(record)) return { outcome: 'failed', error: `ledger serve sent no record of ${task.slug}.` };
      if (record.place === 'archive') return { outcome: 'unavailable', reason: 'archived', error: 'This is an archived copy of the task, so it cannot be changed or deleted here.' };
      // The page trusts the record its own server sends, as it trusts the boards.
      return { outcome: 'ok', data: record as TaskRecord };
    },
    write,
    async writeAll(task, writes) {
      const applied: TaskWrite[] = [];
      for (const each of writes) {
        const result = await write(task, each);
        if (result.outcome !== 'ok') return { applied, stopped: { write: each, failure: result } };
        applied.push(each);
      }
      return { applied, stopped: undefined };
    },
    create: (repo, body) => post({ path: repoPath(repo), body }),
    post,
    pick: (task) => resultOf(fetchFn(`${taskPath(task)}/dispatch`)),
  };
}

/** The client of the `ledger serve` that serves the page: the one way the page reads a task to edit and writes. */
export const pageClient = taskClient();
