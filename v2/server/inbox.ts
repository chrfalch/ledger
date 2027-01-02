import { readyKey, type InboxKey } from '../core/inbox.js';
import type { PlanningStore } from '../core/planning.js';
import type { Detail } from '../follow/detail.js';
import { namesPull, parseReference, pullFor } from '../follow/reference.js';
import { changes, clearChanges, restoreChanges, type Receipt, type SeenUndo, type Sources } from './changes.js';
import { observedPrs } from './pr-inbox.js';
import { pullReasons } from '../rounds/reasons.js';
import { inboxText, type NeedsReason } from '../core/dispatch-text.js';
import { startStates } from './dispatch.js';
import type { Membership } from '../procedures/history.js';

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
  // The title of the workflow step that asks. The row's own title names its pull request.
  step?: string;
  // The task's own title, for the reference that "Copy for agent" makes.
  name?: string;
  // The other reasons of this task or pull request under "Needs you". @ref LLP 0026#the-inbox
  more?: number;
  // Those on another card, so that each can be read and opened from here.
  also?: { task: string; why: string }[];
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
  const { spaces, items, steps, reports, deliveries, ready, stuck: blocked, signals } = store.inbox(links => observedPrs(inboxFile, links));
  // A start can outlive the placement of its card.
  const itemOf = (task: string) => items.get(task) ?? store.get(task)!;
  type Pull = { repo: string; repoId?: string; number: number };
  const known = new Map<string, { byTask: Map<string, Pull[]>; cards: Map<string, string>; key: (pull: Pull) => string }>();
  const linksOf = (space: string) => {
    let found = known.get(space);
    if (!found) {
      const links = store.readPrRequirements(space).links.filter(l => !l.removed);
      // A run that was started without the repository's ID names it only.
      const ids = new Map(links.map(({ pr }) => [pr.repo.toLowerCase(), pr.repoId]));
      const key = ({ repo, repoId, number }: Pull) => (repoId ?? ids.get(repo.toLowerCase()) ?? repo.toLowerCase()) + '#' + number;
      found = { key, byTask: new Map(), cards: new Map() };
      for (const { taskId, pr, kind } of links) {
        found.byTask.set(taskId, [...found.byTask.get(taskId) ?? [], pr]);
        if (kind === 'tracking' && !found.cards.has(key(pr))) found.cards.set(key(pr), taskId);
      }
      known.set(space, found);
    }
    return found;
  };
  type Asked = { space: string; task: string; title: string; run?: Membership };
  // Each row with the pull request that everything on its card is about.
  const about = new Map<InboxRow, string>();
  // The title, the text and the link of a row name the same pull request, or none.
  // `exact` is the one that an observed fact is about.
  const named = ({ space, task, title: own, run }: Asked, why: string, rest: Partial<InboxRow>, exact?: { repoId: string; number: number }): InboxRow => {
    const { byTask, cards, key } = linksOf(space);
    const linked = [...byTask.get(task) ?? [], ...(run?.repo ? [{ repo: run.repo, repoId: run.repoId ?? undefined, number: run.number! }] : [])];
    const pulls = new Map(linked.map(pull => [key(pull), pull]));
    const pull = rest.pull ?? pullFor(why, [...pulls.values()].map(pr => ({ pr })));
    const made: InboxRow = { space, task, title: own, revision: itemOf(task).revision, why, ...rest, ...(pull && { pull }) };
    const only = pulls.size === 1 ? [...pulls.values()][0] : undefined;
    const pr = exact ? { repo: '', ...exact } : pull ? parseReference(pull.label) : namesPull(why) ? undefined : only;
    if (pr && only && key(pr) === key(only)) about.set(made, space + ':' + key(pr));
    if (run) {
      const card = pr && cards.get(key(pr));
      made.title = (card && itemOf(card).title) ?? run.title;
      if (run.root !== task) made.step = own;
    }
    if (pr) made.title = `#${pr.number} ${made.title.replace(/^#\d+\b\s*/, '')}`.trim();
    return made;
  };
  const shown = new Set<string>();
  const oldest = (a: InboxRow, b: InboxRow) => (a.at ?? 0) - (b.at ?? 0) || a.task.localeCompare(b.task);
  // Each card once in a space, in the first section that fits. What someone asked goes
  // before what Ledger observed, then the oldest. @ref LLP 0014#operator-inbox
  const once = (rows: InboxRow[], join = false) => {
    const cards = new Map<string, InboxRow[]>();
    for (const r of rows.sort((a, b) => Number(!!a.observed) - Number(!!b.observed) || oldest(a, b))) {
      const card = r.space + ':' + r.task;
      if (shown.has(card)) continue;
      // A start is answered on its own row, so it never waits behind a request.
      const key = r.attempt ? card + ':start' : card;
      cards.set(key, [...cards.get(key) ?? [], r]);
    }
    const kept: InboxRow[] = [], pulls = new Map<string, InboxRow>();
    for (const own of cards.values()) {
      const [first] = own;
      shown.add(first.space + ':' + first.task);
      // Cards share a row only when everything on them is about the same pull request.
      // What has no Done is answered in a place of its own, so it keeps its own row.
      const pull = join && own.every(r => r.done && about.get(r) === about.get(first)) ? about.get(first) : undefined;
      const shared = pull && pulls.get(pull);
      if (shared) {
        shared.more = (shared.more ?? 0) + own.length;
        (shared.also ??= []).push(...own.map(({ task, why }) => ({ task, why })));
        continue;
      }
      if (own.length > 1) first.more = own.length - 1;
      if (pull) pulls.set(pull, first);
      kept.push(first);
    }
    return kept.sort(oldest);
  };
  const ids = new Set(spaces.map(s => s.id));
  const actions = store.startActions({}), spaceOf = new Map(actions.map(a => [a.id, a.space]));
  const starts = [...startStates(actions, dispatchers?.() ?? [])]
    .flatMap(([task, state]) => state.needs.map(n => ({ space: spaceOf.get(n.action)!, task, n }))).filter(s => ids.has(s.space));
  const needs = once([
    ...steps.map(s => named(s, s.needs === 'Decision' ? 'Decide: ' + (s.text ?? 'does this step apply?') :
      'Approve: ' + (s.text ?? 'this step'), { by: 'Workflow', at: s.at })),
    ...reports.map(({ report, ...r }) =>
      named(r, report.needs ?? 'Review: ' + report.review!.check, { by: report.agent,
        at: report.needsSince ?? report.review?.since ?? report.at, done: { kind: 'report', key: report.revision } })),
    // The answer to these is the merge or the publication itself, so they have no Done.
    ...deliveries.map(({ at, source, ...r }) => 'pr' in r ? named(r, 'Merge #' + r.pr!.number, { at, observed: true, pull: pullLink(r.pr!) }, r.pr) :
      named(r, `Publish ${r.release!.name}@${r.release!.version}`, { at, observed: true })),
    // Each source of reasons adds its own here.
    // Start reasons end by their own rules, so they have no Done. @ref LLP 0023#what-needs-the-operator
    ...starts.map(({ space, task, n }) => named({ space, task, title: itemOf(task).title }, inboxText(n),
      { by: n.machine, at: n.at, observed: true, ...(n.link && { thread: n.link }),
        attempt: { action: n.action, number: n.number, reason: n.reason } })),
    ...pullReasons(store, inboxFile).map(({ key, by, at, pull, ...r }) =>
      named(r, r.why, { ...(by && { by }), at, ...(pull && { pull }), observed: true, done: { kind: 'reason', key } }, r)),
  ], true);
  const planned = once(ready.map(({ signal, at, start, approved, skipped, ...r }) =>
    named(r, approved ? 'You approved it' : skipped ? 'Everything before it is done or skipped' : 'Everything before it is done', { name: r.title, at, ...(start && { start }),
      done: signal === undefined ? { kind: 'reason', key: readyKey } : { kind: 'ready', key: signal } })));
  const stuck = once(blocked.map(({ report, ...r }) => named(r, report.note, { by: report.agent, at: report.at })));
  return { spaces: spaces.map(({ id, title }) => ({ id, title })), needs, ready: planned, stuck, signals, shown };
}

const pullLink = (pr: { repo: string; number: number }) => ({ label: pr.repo + '#' + pr.number, url: parseReference(pr.repo + '#' + pr.number).url });

// The same rows for an agent, with links it can give to the operator.
export function inboxSummary(store: PlanningStore, inboxFile: string | undefined, link: (row: InboxRow) => string) {
  const { needs, ready, stuck } = sections({ store, inboxFile });
  const list = (rows: InboxRow[]) => rows.map(({ done, at, observed, also, name, start, ...row }) => ({ ...row, ...(at && { at: new Date(at).toISOString() }), link: link(row),
    ...(also && { also: also.map(other => ({ ...other, link: link({ ...row, task: other.task }) })) }) }));
  return { needs: list(needs), ready: list(ready), stuck: list(stuck) };
}

export function inbox(sources: Sources): Inbox {
  const { store } = sources;
  // The rows already show the signals of their tasks. Everything else unread is here.
  const { spaces, needs, ready, stuck, signals, shown } = sections(sources);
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
