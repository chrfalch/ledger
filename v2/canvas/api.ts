import type { OrderCommand, Rule } from '../core/delivery-order.js';
import type { ActivityPage, Command, InlineRow, Item, Layout, Placement, Space, SpaceView } from '../core/planning.js';
import type { Fleet } from '../server/fleet.js';
import type { FeedPage } from '../server/activity.js';
import type { LogLine } from '../server/changes.js';
import type { Inbox, InboxAction } from '../server/inbox.js';
import type { MachinesView } from '../server/machines.js';
import type { FixtureCommand } from '../server/commands.js';
import type { TreeCommand } from '../server/server.js';
import type { FieldSave } from './saveQueue.js';
import type { PrCondition, PrHandoff, PrLink } from '../core/pr-requirements.js';
import type { MergeEvaluation, PrSnapshot } from '../follow/merge.js';

export class Rejected extends Error {}
export type ItemHistoryEntry = Pick<Item, 'revision' | 'kind' | 'title'> & { typing?: string };

type SpaceChange = { action: 'remove' | 'restore'; id: string; revision: number; tag?: string | null };
export const changeSpace = (command: SpaceChange) => request('/api/removed-spaces', { command });
export const removedSpaces = async (signal: AbortSignal) =>
  (await request<Space[]>('/api/removed-spaces', { signal })).data;

// The last complete body of each polled address, in this tab's memory only. The
// browser never stores a plan. An unchanged poll returns the same object again.
// @ref LLP 0009#what-an-open-canvas-downloads [implements]
type Copy = { tag: string; data: unknown; viewTag: string | null };
const held = new Map<string, Copy>();
// A proxy may mark a tag as weak. It still names the same body.
const opaque = (tag: string | null) => tag?.replace(/^W\//, '');
function hold(path: string, copy: Copy) {
  held.delete(path);
  held.set(path, copy);
  if (held.size > 6) held.delete(held.keys().next().value!);
}

async function request<T>(path: string, options: {
  command?: OrderCommand | OperatorCommand | WorkflowCommand | GithubEdit | FixtureCommand | TreeCommand | SpaceChange | NpmEdit | PrEdit | ImageEdit | InboxAction | { repoId: string; number: number }; signal?: AbortSignal; viewTag?: string; keepalive?: boolean;
  /** Ask only for a changed body. The result is shared, so never change it. */
  poll?: boolean;
} = {}) {
  const { command, signal, viewTag, keepalive, poll } = options;
  // A 304 speaks about this copy, also if another read replaces it meanwhile.
  const copy = poll ? held.get(path) : undefined;
  const timeout = AbortSignal.timeout(15000);
  const ask = (tag?: string) => fetch(path, {
    cache: 'no-store',
    keepalive,
    signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
    headers: { ...(viewTag && { 'X-Ledger-View': viewTag }), ...(tag && { 'If-None-Match': tag }) },
    ...(command && {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Ledger-Fixture': '1' },
      body: JSON.stringify(command),
    }),
  });
  let response = await ask(copy?.tag);
  if (response.status === 304) {
    // Trust it only if it names this very copy and its plan. Else ask for everything.
    if (copy && opaque(response.headers.get('ETag')) === opaque(copy.tag) && response.headers.get('X-Ledger-View') === copy.viewTag)
      return { data: copy.data as T, viewTag: copy.viewTag, trial: response.headers.has('X-Ledger-Trial') };
    held.delete(path);
    response = await ask();
  }
  const trial = response.headers.has('X-Ledger-Trial');
  const shown = response.headers.get('X-Ledger-View');
  const data = await response.json().catch((error: unknown) => {
    if (!(error instanceof SyntaxError)) throw error;
    // A proxy can return an empty body or HTML while the service restarts.
    // Keep writes retryable with their original operation ID.
    if (response.status >= 500) throw new Error(`Canvas service unavailable (HTTP ${response.status}). Try again shortly.`);
    throw new Error(`Unexpected canvas response (HTTP ${response.status}).`);
  });
  // A server error can arrive after a write committed. Only a definite
  // rejection should allow a new operation instead of replaying the old one.
  if (response.status >= 500) throw new Error(data.error || 'Fixture unavailable');
  if (!response.ok) throw new Rejected(response.status === 413 || data.error === 'Description exceeds 15 KiB'
    ? 'The text is too long. All text and links of a task can be 15 KB together.' : data.error || `Request failed (${response.status})`);
  const tag = response.headers.get('ETag');
  // Only a body that arrived and parsed in full gets here.
  if (poll && tag && response.status === 200) hold(path, { tag, data, viewTag: shown });
  return { data: data as T, viewTag: shown, trial };
}

export async function load(spaceId?: string, signal?: AbortSignal) {
  const { data: spaces, trial } = await request<Space[]>('/api/spaces', { signal, poll: true });
  const remembered = spaces.find(space => space.id === location.hash.slice(1).split('?')[0]);
  const id = spaces.find(s => s.id === spaceId)?.id ?? remembered?.id ?? spaces.find(s => !s.parentSpaceId)?.id;
  const result = id ? await request<SpaceView>(`/api/spaces/${encodeURIComponent(id)}`, { signal, poll: true }) : undefined;
  return { spaces, trial, view: result?.data, viewTag: result?.viewTag };
}

export const loadSpaces = async () => (await request<Space[]>('/api/spaces')).data;

export async function loadFleet(signal: AbortSignal) {
  return (await request<Fleet>('/api/fleet', { signal, poll: true })).data;
}

export async function loadMachines(signal: AbortSignal) {
  return (await request<MachinesView & { dispatchers?: import('../server/dispatch.js').Dispatcher[] }>('/api/machines', { signal })).data;
}

export async function loadInbox(signal: AbortSignal) {
  return (await request<Inbox>('/api/inbox', { signal, poll: true })).data;
}

/** What happened, in one space or in all of them. */
export async function loadFeed(space: string | undefined, signal: AbortSignal, before?: number) {
  const { data } = await request<FeedPage>('/api/activity' + (space ? '/' + encodeURIComponent(space) : '') +
    (before === undefined ? '' : '?before=' + before), { signal, poll: before === undefined });
  if (!Array.isArray(data?.events) || !Array.isArray(data.unavailable)) throw Error('Unexpected canvas response.');
  return data;
}

export type ObserverHealth = { status: 'healthy' | 'limited' | 'error' | 'stale'; at: number;
  nextAt: number; requestsHour: number; budgetHour: number };
export type Log = { lines: LogLine[]; unavailable: string[]; observer?: ObserverHealth | null };

export async function loadLog(space: string | undefined, signal: AbortSignal) {
  const { data } = await request<Log>(space ? '/api/spaces/' + encodeURIComponent(space) + '/diagnostics' : '/api/diagnostics', { signal, poll: true });
  if (!Array.isArray(data?.lines) || !Array.isArray(data.unavailable)) throw Error('Unexpected canvas response.');
  return data;
}

export async function loadSearchIndex(signal: AbortSignal) {
  const { data } = await request<import('../search/index.js').SearchIndex | null>('/api/search', { signal });
  if (!Array.isArray(data?.tasks)) throw Error('Unexpected canvas response.');
  return data;
}

export async function changeInbox(command: InboxAction) {
  return (await request<{ undo?: InboxAction }>('/api/inbox', { command, signal: AbortSignal.timeout(10_000) })).data;
}

export async function loadActivity(spaceId: string, viewTag: string, signal: AbortSignal, before?: number) {
  const query = new URLSearchParams({ limit: '12' });
  if (before !== undefined) query.set('before', String(before));
  const result = await request<ActivityPage>(
    `/api/spaces/${encodeURIComponent(spaceId)}/activity?${query}`, { signal, viewTag },
  );
  return result.data;
}

export async function loadHistory(spaceId: string, itemId: string, signal?: AbortSignal) {
  const result = await request<ItemHistoryEntry[]>(
    `/api/spaces/${encodeURIComponent(spaceId)}/items/${encodeURIComponent(itemId)}/history`,
    { signal },
  );
  return result.data;
}

export const send = (command: FixtureCommand) => request<unknown>(command.action === 'arrange' ? '/api/arrange' : '/api/commands', { command });
export const uuid = () => crypto.randomUUID();

export function promoteRow(spaceId: string, { parentId, rowId, revision }: InlineRow): FixtureCommand {
  return {
    action: 'promote-and-place', operation: uuid(), parentId, rowId, revision, childId: uuid(),
    spaceId, placementOperation: uuid(),
  };
}

/** A task with its parent, description and prerequisites, or nothing at all. */
export type { TreeCommand };
export const createTask = (command: TreeCommand) => request<{ created: string[] }>('/api/commands', { command });

/** One field of the latest known item. Survives leaving the page. */
export async function saveField({ operation, item, field, text }: FieldSave) {
  const command: Command = field === 'title' ? { action: 'rename', operation, id: item.id, revision: item.revision, title: text } :
    { action: 'set-description', operation, id: item.id, revision: item.revision,
      description: { ...item.description ?? { goal: '', context: '', acceptanceCriteria: '', links: [] }, [field]: text } };
  return (await request<Item>('/api/commands', { command, keepalive: true })).data;
}

export const loadView = async (space: string) => (await request<SpaceView>(`/api/spaces/${encodeURIComponent(space)}`)).data;
export const loadEntry = async (space: string, item: string) => (await loadView(space)).entries.find(entry => entry.item.id === item);
export const loadItem = async (space: string, item: string) => (await loadEntry(space, item))?.item;

export function update(placement: Placement, changes: Partial<Layout>): Command {
  return { action: 'update-placement', operation: uuid(), ...placement, ...changes };
}

export function prerequisite(action: 'add-dependency' | 'remove-dependency',
  task: SpaceView['entries'][number], dependsOn: string): Command {
  const revisions = task.dependencyRevisions;
  const revision = revisions && Object.hasOwn(revisions, dependsOn) ? revisions[dependsOn] : 0;
  return { action, operation: uuid(), taskId: task.item.id, dependsOn, revision };
}

export async function loadExecution(space: string, item: string, signal: AbortSignal) {
  const path = `/api/spaces/${encodeURIComponent(space)}/items/${encodeURIComponent(item)}/execution`;
  return (await request<import('../lab/timeline.js').Timeline | null>(path, { signal })).data;
}

export type SpacePlacement = { spaceId: string; revision: number; placed: boolean };

export async function loadPlacements(spaceId: string, itemId: string, signal: AbortSignal) {
  const path = `/api/spaces/${encodeURIComponent(spaceId)}/items/${encodeURIComponent(itemId)}/placements`;
  return (await request<SpacePlacement[]>(path, { signal })).data;
}

export function shareItem(itemId: string, target: SpacePlacement): FixtureCommand {
  // A removed placement retains its revision, even though it is absent from the canvas.
  return { action: 'add-placement', operation: uuid(), itemId, spaceId: target.spaceId, revision: target.revision };
}

// The forge is implied by the route. A requirement is global to the task.
type PrIdentity = { repo: string; repoId: string; number: number };
export type ResolvedPr = PrIdentity & { base: string };
export type PrEdit = { operation: string; taskId: string; revision: number } & (
  | { action: 'link-pr'; pr: PrIdentity; kind: 'tracking' }
  | { action: 'link-pr'; pr: PrIdentity; kind: 'delivery'; condition: PrCondition; base: string; stacked?: true }
  | { action: 'unlink-pr'; pr: Omit<PrIdentity, 'repo'> }
  | { action: 'set-pr-handoff'; localWorkComplete: boolean });
export type TaskPrLink = PrLink & { evidence?: PrSnapshot & Partial<Pick<MergeEvaluation, 'outcome' | 'reason'>> };
export type TaskPrLinks = { taskId: string; handoffs: PrHandoff[]; links: TaskPrLink[] };

const prPath = (space: string, task: string, rest: string) =>
  `/api/spaces/${encodeURIComponent(space)}/items/${encodeURIComponent(task)}/${rest}`;

export async function loadPrLinks(space: string, task: string, signal?: AbortSignal) {
  return (await request<TaskPrLinks>(prPath(space, task, 'pr-links'), { signal })).data;
}

export async function resolvePr(space: string, task: string, reference: string) {
  return (await request<ResolvedPr>(prPath(space, task, 'pr-resolve?ref=' + encodeURIComponent(reference)))).data;
}

export const sendOrder = (command: OrderCommand) =>
  request<Rule>(prPath(command.spaceId, command.source.taskId, 'delivery-order'), { command });

export const sendPr = (space: string, command: PrEdit) => request<unknown>(prPath(space, command.taskId, 'pr-links'), { command });

export async function requestPrRefresh(space: string, task: string, repoId: string, number: number) {
  return (await request<{ queued: boolean }>(prPath(space, task, 'pr-refresh'), { command: { repoId, number } })).data;
}

export type GithubEdit = {
  action: 'link-pr' | 'link-issue' | 'unlink-issue' | 'refresh-issue';
  operation: string; revision: number; ref: string;
  kind?: 'delivery' | 'tracking'; condition?: PrCondition; base?: string;
};

export async function editGithub(space: string, task: string, command: GithubEdit) {
  return (await request<{ status: 'pending' | 'linked' | 'removed'; operation: string; base?: string }>(
    prPath(space, task, 'github'), { command })).data;
}

export async function loadIssues(space: string, task: string, signal?: AbortSignal) {
  return (await request<{ taskId: string; links: import('../follow/issues.js').IssueLink[] }>(
    prPath(space, task, 'issue-links'), { signal })).data.links;
}

export const loadSaved = async (space: string, task: string, signal?: AbortSignal) =>
  (await request<import('../core/saved.js').SavedTexts>(prPath(space, task, 'saved'), { signal })).data;

export type { TaskImage } from '../core/images.js';
type ImageReceipt = import('../core/images.js').ImageReceipt;
export type ImageEdit = { operation: string; revision: number } & (
  | { action: 'caption-image'; caption: string }
  | { action: 'remove-image' | 'restore-image' });
export const imagePath = (space: string, task: string, id: string) => prPath(space, task, 'images/' + encodeURIComponent(id));
export async function editImage(space: string, task: string, id: string, command: ImageEdit) {
  return (await request<ImageReceipt>(imagePath(space, task, id), { command })).data;
}

// fetch cannot report upload progress. A slow connection may take as long as
// it needs. Only a silent one fails.
export function sendImage(space: string, task: string, file: File, operation: string,
  progress: (sent: number) => void, signal: AbortSignal) {
  return new Promise<ImageReceipt>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    let timer: number;
    const wait = () => { clearTimeout(timer); timer = window.setTimeout(() => xhr.abort(), 90_000); };
    xhr.open('POST', prPath(space, task, 'images'));
    xhr.responseType = 'json';
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.setRequestHeader('X-Ledger-Fixture', '1');
    xhr.setRequestHeader('X-Ledger-Image', btoa(JSON.stringify({ operation })));
    xhr.upload.onprogress = event => { wait(); progress(event.total ? event.loaded / event.total : 0); };
    xhr.onloadend = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
      if (xhr.status === 200 && xhr.response?.id) resolve(xhr.response);
      else reject(Error(xhr.response?.error ?? (xhr.status ? `Upload failed (HTTP ${xhr.status}).` : 'Connection lost.')));
    };
    const stop = () => xhr.abort();
    signal.addEventListener('abort', stop);
    wait();
    xhr.send(file);
  });
}

type WorkflowCommand = import('../procedures/types.js').StepRequest | import('../procedures/types.js').RepeatRequest;
export async function workflowRequest<T>(space: string, command: WorkflowCommand, signal?: AbortSignal) {
  return (await request<T>(`/api/spaces/${encodeURIComponent(space)}/workflows`, { command, signal })).data;
}

type OperatorCommand = { guidance?: true; role?: string; context?: string; action: string; repo?: string; key?: string; value?: string; version?: number; ticket?: string; answer?: string };
export async function operatorPreferencesRequest<T>(space: string, command: OperatorCommand, signal?: AbortSignal) {
  return (await request<T>(`/api/spaces/${encodeURIComponent(space)}/operator-preferences`, { command, signal })).data;
}

export type NpmEdit = Omit<import('../core/npm-requirements.js').NpmCommand, 'spaceId'> & { kind?: 'tracking' | 'delivery' };
export const loadNpm = async (space: string, task: string) =>
  (await request<import('../core/npm-requirements.js').NpmEvidence[]>(prPath(space, task, 'npm-links'))).data;
export const sendNpm = (space: string, command: NpmEdit) =>
  request(prPath(space, command.taskId, 'npm-links'), { command });

// Dispatched starts. A refusal keeps the number of the check that failed. @ref LLP 0026#the-start-sheet
export type StartReply<T> = { ok: true; data: T } | { ok: false; error: string; check?: number };
export async function startStep<T>(space: string, task: string, body: Record<string, unknown>, keepalive = false): Promise<StartReply<T>> {
  const response = await fetch(`/api/spaces/${encodeURIComponent(space)}/items/${encodeURIComponent(task)}/start`, {
    method: 'POST', cache: 'no-store', keepalive, signal: AbortSignal.timeout(15_000),
    headers: { 'Content-Type': 'application/json', 'X-Ledger-Fixture': '1' }, body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({ error: `Unexpected canvas response (HTTP ${response.status}).` }));
  if (response.ok) return { ok: true, data: data as T };
  return { ok: false, error: data.error ?? `Request failed (${response.status})`, ...(typeof data.check === 'number' && { check: data.check }) };
}
export async function loadActions(space: string, task: string, signal: AbortSignal) {
  return (await request<(import('../core/dispatch.js').Action & { attempts: (import('../core/dispatch.js').Attempt & { machine?: string })[] })[]>(`/api/spaces/${encodeURIComponent(space)}/items/${encodeURIComponent(task)}/actions`, { signal })).data;
}
/** Each control that copies a task reference records it. A failed record never stops the copy. @ref LLP 0026#copy-events */
export function recordCopy(space: string, task: string, control: string) {
  void fetch(`/api/spaces/${encodeURIComponent(space)}/items/${encodeURIComponent(task)}/copies`, {
    method: 'POST', cache: 'no-store', keepalive: true, headers: { 'Content-Type': 'application/json', 'X-Ledger-Fixture': '1' },
    body: JSON.stringify({ control }),
  }).catch(() => undefined);
}
