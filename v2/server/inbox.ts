import { asksOperator, type InboxKey } from '../core/inbox.js';
import type { PlanningStore } from '../core/planning.js';
import type { PrLink } from '../core/pr-requirements.js';
import type { Detail } from '../follow/detail.js';
import { pullFor } from '../follow/reference.js';
import { changes, clearChanges, restoreChanges, type Receipt, type SeenUndo, type Sources } from './changes.js';
import { observedPrs } from './pr-inbox.js';
import { pullReasons } from '../rounds/reasons.js';
import { inboxText, type NeedsReason } from '../core/dispatch-text.js';
import { startStates } from './dispatch.js';

export type InboxRow = {
  space: string; task: string; title: string; revision: number; why: string;
  // Who asked, and since when. Absent when nothing recorded it.
  by?: string; at?: number;
  // The linked PR that the request is about.
  pull?: { label: string; url: string };
  // Ledger observed this. Nobody asked.
  observed?: true;
  // Present when the operator can mark this exact entry as done.
  done?: { kind: InboxKey['kind']; key: number | string };
  // The task's other reasons under "Needs you". @ref LLP 0026#the-inbox
  more?: number;
  // A dispatched start: its receipt's link, and which attempt and reason this is.
  thread?: string;
  attempt?: { action: string; number: number; reason: NeedsReason };
  // A ready row whose task gets Start, from the host's own check.
  start?: true;
};
export type InboxUpdate = { space: string; task: string; title: string; at?: number; lines: { text: string; at?: number; url?: string }[] };
export type Inbox = {
  spaces: { id: string; title: string }[];
  needs: InboxRow[]; ready: InboxRow[]; stuck: InboxRow[];
  updates: InboxUpdate[]; count: number;
  receipts: { space: string; items: Receipt[] }[];
};

type Group = { at?: number; space?: string; lines: Map<string, InboxUpdate['lines'][number]> };

const checks: Record<string, string> = { SUCCESS: 'Checks passed', FAILURE: 'Checks failed', ERROR: 'Checks failed',
  CANCELLED: 'Checks cancelled', ACTION_REQUIRED: 'Checks wait for approval', PENDING: 'Checks running', EXPECTED: 'Checks running' };

// One short sentence for each thing that changed, keyed so that a later
// result replaces an earlier one of the same kind.
export function sentences(d: Detail): [key: string, text: string][] {
  const number = '#' + d.label.split('#')[1];
  const about = (text: string) => text + ' on ' + number;
  if (d.kind === 'question') return [[d.text, 'Question: ' + d.text]];
  if (d.kind === 'instruction') return [[d.text, 'Instruction: ' + d.text]];
  if (d.kind === 'ready' && !d.url) return [[d.text, d.text]];
  if (d.kind === 'blocked' || d.kind === 'decision') return [[d.text, d.text.replace(/^(Task blocked|Review requested) · /, (_, label) =>
    label === 'Task blocked' ? 'Blocked: ' : 'Review requested: ')]];
  if (d.issue) return [['issue', 'Issue ' + number + (d.kind === 'gap' ? ' could not be checked' :
    d.changes?.includes('closed') ? ' closed' : d.changes?.includes('reopened') ? ' reopened' : ' updated')]];
  if (d.kind === 'gap') return [['watch', 'Could not check ' + number]];
  if (d.kind === 'reconnect') return [['watch', 'Checking ' + number + ' again']];
  if (!d.changes) return [['watch', 'Now following ' + number]];
  const said = d.changes.map((change): [string, string] => {
    if (change === 'state') return [change, d.state === 'merged' ? number + ' merged' : number + (d.state === 'closed' ? ' closed' :
      /\bReopened\b/.test(d.text) ? ' reopened' : d.draft ? ' is a draft again' : ' is ready for review')];
    if (change === 'checks') return [change, about(checks[d.checks ?? ''] ?? 'Checks changed')];
    if (change === 'reviews') return [change, d.reviewStates?.includes('CHANGES_REQUESTED') ? about('Changes requested') :
      d.reviewStates?.includes('APPROVED') ? number + ' approved' : about('New review')];
    if (change === 'comments') return [change, about('New comments')];
    if (change === 'head') return [change, about('New commits')];
    return [change, number + (change === 'base' ? ' has a new base branch' : ' changed')];
  });
  return said.length ? said : [['state', number + ' reopened']];
}

// A read of current state for every space. It never contacts GitHub.
// @ref LLP 0014#operator-inbox
function sections({ store, inboxFile, dispatchers }: Sources) {
  const { spaces, steps, reports, ready, signals } = store.inbox(links => observedPrs(inboxFile, links));
  const links = new Map<string, PrLink[]>();
  const row = (r: { space: string; task: string; title: string }, why: string, rest: Partial<InboxRow>): InboxRow => {
    if (!links.has(r.space)) links.set(r.space, store.readPrRequirements(r.space).links);
    const pull = pullFor(why, links.get(r.space)!.filter(l => l.taskId === r.task));
    return { space: r.space, task: r.task, title: r.title, revision: store.get(r.task)!.revision, why, ...rest, ...(pull && { pull }) };
  };
  const taken = new Set<string>();
  // Each task once, with its oldest reason. The others are counted.
  const once = (rows: InboxRow[]) => {
    const sorted = rows.sort((a, b) => (a.at ?? 0) - (b.at ?? 0) || a.task.localeCompare(b.task));
    const kept = sorted.filter(r => !taken.has(r.task) && taken.add(r.task));
    const reasons = new Map<string, number>();
    for (const r of sorted) reasons.set(r.task, (reasons.get(r.task) ?? 0) + 1);
    for (const r of kept) {
      const more = reasons.get(r.task)! - 1;
      if (more > 0) r.more = more;
    }
    return kept;
  };
  const ids = new Set(spaces.map(s => s.id));
  const starts = [...startStates(store.startActions({}), dispatchers?.() ?? [])]
    .flatMap(([task, state]) => store.startActions({ task }).filter(a => ids.has(a.space)).slice(0, 1).flatMap(({ space }) =>
      state.needs.map(n => ({ space, task, n }))));
  const needs = once([
    ...steps.map(s => row(s, s.needs === 'Decision' ? 'Decide: ' + (s.text ?? 'does this step apply?') :
      'Approve: ' + (s.text ?? 'this step'), { by: 'Workflow', at: s.at })),
    ...reports.filter(r => asksOperator(r.report) && !r.report.operatorDone).map(({ report, ...r }) =>
      row(r, report.needs ?? 'Review: ' + report.review!.check, { by: report.agent,
        at: report.needsSince ?? report.review?.since ?? report.at, done: { kind: 'report', key: report.revision } })),
    // Each source of reasons adds its own here.
    // Start reasons end by their own rules, so they have no Done. @ref LLP 0023#what-needs-the-operator
    ...starts.map(({ space, task, n }) => row({ space, task, title: store.get(task)!.title }, inboxText(n),
      { by: n.machine, at: n.at, observed: true, ...(n.link && { thread: n.link }),
        attempt: { action: n.action, number: n.number, reason: n.reason } })),
    ...pullReasons(store, inboxFile).map(({ key, by, at, pull, ...r }) =>
      row(r, r.why, { ...(by && { by }), at, ...(pull && { pull }), observed: true, done: { kind: 'reason', key } })),
  ]);
  // A task with an open attempt is not ready to start.
  const busy = store.startBusyTasks();
  const planned = once(ready.filter(r => !busy.has(r.task)).map(r => row(r, r.text.endsWith('skipped') ? 'Everything before it is done or skipped' :
    'Everything before it is done', { at: r.at, done: { kind: 'ready', key: r.id } })));
  const stuck = once(reports.filter(r => !asksOperator(r.report)).map(({ report, ...r }) =>
    row(r, report.note, { by: report.agent, at: report.at })));
  return { spaces: spaces.map(({ id, title }) => ({ id, title })), needs, ready: planned, stuck, signals };
}

// The same rows for an agent, with links it can give to the operator.
export function inboxSummary(store: PlanningStore, inboxFile: string | undefined, link: (row: InboxRow) => string) {
  const { needs, ready, stuck } = sections({ store, inboxFile });
  const list = (rows: InboxRow[]) => rows.map(({ done, at, observed, ...row }) => ({ ...row, ...(at && { at: new Date(at).toISOString() }), link: link(row) }));
  return { needs: list(needs), ready: list(ready), stuck: list(stuck) };
}

export function inbox(sources: Sources): Inbox {
  const { store } = sources;
  const { spaces, needs, ready, stuck, signals } = sections(sources);
  // Rows above already show their own signal. Everything else unread is here.
  const shown = new Set([...needs, ...ready, ...stuck].map(r => r.space + ':' + r.task));
  const found = new Map<string, Group>();
  const hidden = new Set(signals.filter(s => shown.has(s.space + ':' + s.task)).map(s => s.id));
  const snapshot = changes(sources, undefined, undefined, (task, detail, space, attention) => {
    if (attention && hidden.has(attention)) return;
    const group: Group = found.get(task) ?? { lines: new Map() };
    found.set(task, group);
    group.space ??= space;
    for (const [kind, text] of sentences(detail)) {
      const key = (detail.url ?? '') + kind;
      group.lines.delete(key);
      group.lines.set(key, { text, at: detail.observedAt, url: detail.url });
    }
    if (detail.observedAt) group.at = Math.max(group.at ?? 0, detail.observedAt);
  })!;
  const updates: InboxUpdate[] = [];
  const receipts: Inbox['receipts'] = [];
  for (const { space, items } of snapshot.spaces) {
    const rest = items.map(({ attention, ...item }) => {
      const left = attention?.filter(key => !hidden.has(key));
      return { ...item, ...(left?.length && { attention: left }) };
    }).filter(r => r.work || r.pr || r.attention);
    if (rest.length) receipts.push({ space, items: rest });
    for (const { task } of rest) {
      const group = found.get(task);
      // A shared task has one entry, in the space of its own signal if it has one.
      if (!group || (group.space && group.space !== space)) continue;
      found.delete(task);
      updates.push({ space, task, title: store.get(task)!.title, at: group.at, lines: [...group.lines.values()].reverse() });
    }
  }
  updates.sort((a, b) => (b.at ?? 0) - (a.at ?? 0) || a.task.localeCompare(b.task));
  return { spaces, needs, ready, stuck, updates, receipts,
    count: updates.reduce((sum, u) => sum + u.lines.length, 0) };
}

export type InboxAction =
  | ({ action: 'done' } & InboxKey)
  | ({ action: 'undo-done'; attention: number[] } & InboxKey)
  | { action: 'seen'; spaces: Inbox['receipts'] }
  | { action: 'undo-seen'; undo: SeenUndo }
  // The answers that need no choice, named after their LLP 0023 events. @ref LLP 0026#the-inbox
  | { action: 'accepted-mode' | 'no-arrival-done' | 'undo-no-arrival-done'; space: string; task: string; attempt: { action: string; number: number } };

const answers = { 'accepted-mode': 'accepted mode', 'no-arrival-done': 'no arrival done', 'undo-no-arrival-done': 'no arrival undone' } as const;

const id = (v: unknown) => typeof v === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(v);
const positive = (v: unknown) => Number.isSafeInteger(v) && Number(v) > 0;

// Every change returns the request that undoes exactly it.
export function changeInbox(sources: Sources, input: unknown): { undo?: InboxAction } {
  const { store } = sources;
  const command = input as InboxAction;
  const fields = Object.keys(command).length;
  if (command.action === 'accepted-mode' || command.action === 'no-arrival-done' || command.action === 'undo-no-arrival-done') {
    const { space, task, attempt } = command;
    if (![space, task].every(id) || fields !== 4 || !attempt || typeof attempt !== 'object' || Object.keys(attempt).length !== 2 ||
        typeof attempt.action !== 'string' || !/^act-[0-9a-f]{16}$/.test(attempt.action) || !positive(attempt.number)) throw Error('Invalid receipt');
    if (!store.startActions({ space, task }).some(a => a.id === attempt.action)) throw Error('Inbox entry changed');
    store.answerStart(attempt.action, attempt.number, { kind: answers[command.action] }, sources.operator ?? 'operator');
    return command.action === 'no-arrival-done' ? { undo: { action: 'undo-no-arrival-done', space, task, attempt } } : {};
  }
  if (command.action === 'done' || command.action === 'undo-done') {
    const { space, task, kind, key } = command;
    if (![space, task].every(id) || !(kind === 'reason' ? typeof key === 'string' && /^[\w:-]{1,200}$/.test(key) :
        ['report', 'ready'].includes(kind) && positive(key)) ||
        fields !== (command.action === 'done' ? 5 : 6)) throw Error('Invalid receipt');
    const entry = { space, task, kind, key } as InboxKey;
    if (command.action === 'done') return { undo: { action: 'undo-done', ...entry, attention: store.markInboxDone(entry) } };
    if (!Array.isArray(command.attention) || !command.attention.every(positive)) throw Error('Invalid receipt');
    store.undoInboxDone(entry, command.attention);
    return {};
  }
  if (command.action === 'undo-seen' && fields === 2) {
    restoreChanges(sources, command.undo);
    return {};
  }
  if (command.action !== 'seen' || fields !== 2 || !Array.isArray(command.spaces)) throw Error('Invalid receipt');
  const undo: SeenUndo = { work: [], pr: [], attention: [] };
  for (const group of command.spaces) {
    const part = clearChanges(sources, group).undo;
    undo.work.push(...part.work);
    undo.pr.push(...part.pr);
    undo.attention.push(...part.attention);
  }
  return { undo: { action: 'undo-seen', undo } };
}

// What an agent needs to continue after the operator marked a request done.
export function operatorDone(store: PlanningStore, space: string, titles: ReadonlyMap<string, string>) {
  return store.latestReports(space, [...titles.keys()]).filter(r => r.report.operatorDone).map(({ task, report }) => ({
    task, title: titles.get(task)!, url: '#' + space + '?task=' + task, reportRevision: report.revision, stage: report.stage,
    needs: report.needs ?? report.review?.check, doneAt: report.operatorDone! }));
}
