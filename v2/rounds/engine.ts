// Disposable round rehearsal. The caller owns binding, verified observations and
// operator decisions. This module has no forge, network, planning or launch client.
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, lstatSync, openSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

export type RoundScope = {
  operator: string;
  space: string;
  repo: string;
  repoId: string;
  parentId: string;
  version: number;
  workflowVersion: number;
  since: number;
  priority?: string;
};
type Source = 'board' | 'pr' | 'issue';
export type Observation = {
  kind: 'pr' | 'issue';
  number: number;
  event: string;
  at: number;
  author: string;
  external: boolean | null;
  open: boolean;
  draft?: boolean;
  head?: string;
  taskId?: string;
  passive?: boolean;
  triage?: { observedAt: number; botPercent?: number; files?: number; checksPassed?: number };
};
type Position = { since: number; cursor: string | null; done: boolean; pages: number; gap?: string };
type Entry = {
  observation: Observation;
  previouslyLinked?: boolean;
  linked: string[];
  passive: boolean;
  disposition?: 'Workflow' | 'Skip' | 'pending';
};
type Prompt = { ticket: string; number: number; head: string; choices: ['Workflow', 'Skip'] };
type State = {
  scope: RoundScope;
  generation: number;
  owner: string;
  until: number;
  active: boolean;
  sources: Record<Source, Position>;
  requests: number;
  budget: number;
  entries: Record<string, Entry>;
  pending?: Prompt;
  paused: boolean;
};
type Row = Observation & {
  url: string;
  operation: string;
  disposition?: Entry['disposition'];
  reconciliation: 'existing' | 'add' | 'ambiguous' | 'passive';
  linked: string[];
};
export type RoundView = Omit<State, 'scope' | 'entries' | 'pending'> & {
  queue: Row[];
  drafts: number[];
  complete: boolean;
  gap?: string;
  prompt?: Prompt;
  authority: 'none';
};
const sources: Source[] = ['board', 'pr', 'issue'];
function check(ok: unknown, reason = 'Invalid round request'): asserts ok {
  if (!ok) throw Error(reason);
}
function id(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9_.:-]{1,128}$/.test(value);
}
function integer(value: unknown, min = 0): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min;
}
function digest(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}
function fields(obj: object, names: string[]) {
  check(
    Object.keys(obj).every((k) => names.includes(k)),
    'Unexpected round field',
  );
}

function validateScope(scope: RoundScope) {
  fields(scope, [
    'operator',
    'space',
    'repo',
    'repoId',
    'parentId',
    'version',
    'workflowVersion',
    'since',
    'priority',
  ]);
  check(
    [scope.operator, scope.space, scope.repoId, scope.parentId].every(id) &&
      typeof scope.repo === 'string' &&
      /^[\w.-]+\/[\w.-]+$/.test(scope.repo) &&
      scope.repo.split('/').every((s) => !/^\.+$/.test(s)) &&
      integer(scope.version, 1) &&
      integer(scope.workflowVersion, 1) &&
      integer(scope.since) &&
      (scope.priority === undefined || id(scope.priority)),
    'Invalid round scope',
  );
  return digest([scope.operator, scope.space, scope.repoId]);
}

function eligible(item: Observation) {
  return item.open && (item.kind === 'issue' || (item.external === true && !item.draft));
}

function ingest(state: State, source: Source, item: Observation) {
  check(item && typeof item === 'object');
  fields(item, [
    'kind',
    'number',
    'event',
    'at',
    'author',
    'external',
    'open',
    'draft',
    'head',
    'taskId',
    'passive',
    'triage',
  ]);
  check(
    (item.kind === 'pr' || item.kind === 'issue') &&
      integer(item.number, 1) &&
      id(item.event) &&
      integer(item.at) &&
      id(item.author) &&
      typeof item.open === 'boolean' &&
      (item.external === null || typeof item.external === 'boolean'),
    'Invalid observation',
  );
  if (source === 'issue' && item.kind === 'pr') return;
  check(source === 'board' || source === item.kind, 'Wrong source');
  check(
    (item.taskId === undefined || id(item.taskId)) &&
      (item.passive === undefined || typeof item.passive === 'boolean'),
  );
  if (item.kind === 'pr') {
    check(
      typeof item.draft === 'boolean' && typeof item.head === 'string' && /^[a-f0-9]{40}$/.test(item.head),
      'Expected PR head and draft status',
    );
  } else check(item.head === undefined && item.draft === undefined);
  const triage = item.triage;
  if (triage !== undefined) {
    check(triage && typeof triage === 'object');
    fields(triage, ['observedAt', 'botPercent', 'files', 'checksPassed']);
    check(
      integer(triage.observedAt) &&
        triage.observedAt <= state.until &&
        (triage.botPercent === undefined || (integer(triage.botPercent) && triage.botPercent <= 100)) &&
        (triage.files === undefined || integer(triage.files)) &&
        (triage.checksPassed === undefined || integer(triage.checksPassed)),
      'Invalid triage figures',
    );
  }
  check(
    source === 'board' || (item.taskId === undefined && item.passive === undefined),
    'Only board pages supply links',
  );
  if (item.at > state.until || (source !== 'board' && item.at < state.sources[source].since)) return;
  const key = item.kind + ':' + item.number;
  const entry = (state.entries[key] ??= { observation: item, linked: [], passive: false });
  if (item.passive) entry.passive = true;
  if (item.taskId && !item.passive && !entry.linked.includes(item.taskId)) {
    check(entry.linked.length < 64, 'Too many linked tasks');
    entry.linked.push(item.taskId);
    entry.linked.sort();
  }
  const prev = entry.observation;
  if (item.at < prev.at) return;
  // At equal timestamps, never choose between contradictory eligibility facts
  // based on source order. Require an authoritative replacement page.
  if (item.at === prev.at) {
    check(
      item.head === prev.head &&
        item.open === prev.open &&
        item.draft === prev.draft &&
        item.external === prev.external &&
        item.author === prev.author,
      'Conflicting simultaneous observations',
    );
    if (item.event < prev.event) return;
  }
  if (item.event !== prev.event || item.head !== prev.head || eligible(item) !== eligible(prev)) {
    delete entry.disposition;
  }
  entry.observation = item;
}

function complete(state: State) {
  return sources.every((s) => state.sources[s].done);
}
function rows(state: State) {
  const { scope } = state;
  const priority = (row: Row) => Number(row.author.toLowerCase() === scope.priority?.toLowerCase());
  const result: Row[] = [];
  for (const { observation, linked, passive, previouslyLinked, disposition } of Object.values(
    state.entries,
  )) {
    if (observation.at < scope.since || !eligible(observation)) continue;
    const { kind, number } = observation;
    result.push({
      ...observation,
      linked,
      disposition,
      url: 'https://github.com/' + scope.repo + (kind === 'pr' ? '/pull/' : '/issues/') + number,
      operation: digest([scope.operator, scope.space, scope.repoId, scope.parentId, kind, number]),
      reconciliation:
        linked.length > 1
          ? 'ambiguous'
          : linked.length
            ? 'existing'
            : passive || previouslyLinked
              ? 'passive'
              : 'add',
    });
  }
  return result.sort(
    (a, b) => priority(b) - priority(a) || a.at - b.at || a.number - b.number || a.kind.localeCompare(b.kind),
  );
}

function view(state: State, prompt?: Prompt): RoundView {
  const { entries, scope, pending, ...publicState } = state;
  const gap =
    sources.map((s) => state.sources[s].gap).find(Boolean) ??
    (!complete(state) && state.requests >= state.budget ? 'budget' : undefined);
  return {
    ...publicState,
    complete: complete(state),
    gap,
    queue: rows(state),
    authority: 'none',
    prompt,
    drafts: Object.values(entries)
      .map((e) => e.observation)
      .filter((o) => o.at >= scope.since && o.kind === 'pr' && o.open && o.draft && o.external === true)
      .map((o) => o.number)
      .sort((a, b) => a - b),
  };
}
type Input = Record<string, unknown>;
function start(scope: RoundScope, old: State | undefined, input: Input): State {
  fields(input, ['action', 'owner', 'until', 'budget']);
  const { owner, until, budget } = input;
  check(!old?.active, 'Resume the active round first');
  check(id(owner) && integer(until, old?.until ?? scope.since) && integer(budget, 1) && budget <= 1000);
  const position = (): Position => ({
    since: old?.until ?? scope.since,
    cursor: null,
    done: false,
    pages: 0,
  });
  // Each round requires the complete board inventory. An absent former
  // link needs reconciliation, never automatic recreation.
  const entries = old?.entries ?? {};
  for (const entry of Object.values(entries)) {
    entry.previouslyLinked ||= entry.passive || entry.linked.length > 0;
    entry.linked = [];
    entry.passive = false;
    delete entry.observation.taskId;
    delete entry.observation.passive;
  }
  return {
    scope,
    generation: (old?.generation ?? 0) + 1,
    owner,
    until,
    budget,
    requests: 0,
    active: true,
    paused: false,
    entries,
    sources: { board: position(), pr: position(), issue: position() },
  };
}

function change(state: State, input: Input): Prompt | undefined {
  const { action, owner, generation } = input;
  const only = (...args: string[]) => fields(input, ['action', 'owner', 'generation', ...args]);
  check(state.active && owner === state.owner && generation === state.generation, 'Stale round writer');
  if (action === 'transfer') {
    only('to', 'confirmed');
    check(id(input.to) && input.to !== owner && input.confirmed === true, 'Confirm transfer first');
    state.owner = input.to;
    state.generation++;
    delete state.pending;
    return;
  }
  if (action === 'resume') {
    only('budget');
    if (input.budget !== undefined) {
      check(integer(input.budget, state.budget) && input.budget <= 1000);
      state.budget = input.budget;
    }
    state.paused = false;
    return;
  }
  check(!state.paused, 'Round paused');
  if (action === 'pause') {
    only();
    state.paused = true;
    delete state.pending;
    return;
  }
  if (action === 'page') {
    only('source', 'cursor', 'next', 'items', 'gap');
    const { source, cursor, next, items, gap } = input;
    check(source === 'board' || source === 'pr' || source === 'issue');
    const position = state.sources[source];
    check(!position.done && cursor === position.cursor, 'Unexpected page cursor');
    check(state.requests < state.budget, 'Round request budget exhausted');
    state.requests++;
    if (gap !== undefined) {
      check(gap === 'rate-limit' || gap === 'clock' || gap === 'incomplete');
      position.gap = gap;
      return;
    }
    check((next === null || (id(next) && next !== cursor)) && Array.isArray(items) && items.length <= 100);
    for (const item of items) ingest(state, source, item);
    check(Object.keys(state.entries).length <= 2000, 'Fixture checkpoint full');
    position.pages++;
    position.cursor = next;
    position.done = next === null;
    delete position.gap;
    return;
  }
  check(complete(state), 'Finish discovery before processing items');
  if (action === 'finish') {
    only();
    state.active = false;
    delete state.pending;
    return;
  }
  if (action === 'offer') {
    only('number');
    check(!state.pending, 'A PR decision is pending');
    const n = input.number;
    check(n === undefined || integer(n, 1));
    const item = rows(state).find(
      (r) => r.kind === 'pr' && (n === undefined ? !r.disposition : r.number === n),
    );
    if (!item) return;
    state.entries['pr:' + item.number].disposition = 'pending';
    return (state.pending = {
      ticket: randomUUID(),
      number: item.number,
      head: item.head!,
      choices: ['Workflow', 'Skip'],
    });
  }
  if (action === 'dismiss') {
    only('ticket');
    check(state.pending && state.pending.ticket === input.ticket, 'Stale PR decision');
    // Keep the row pending but do not use silence as consent or repeat it.
    delete state.pending;
    return;
  }
  check(action === 'answer');
  only('ticket', 'head', 'answer');
  const prompt = state.pending;
  check(prompt && prompt.ticket === input.ticket && prompt.head === input.head, 'Stale PR decision');
  check(input.answer === 'Workflow' || input.answer === 'Skip');
  state.entries['pr:' + prompt.number].disposition = input.answer;
  delete state.pending;
}

// Use one host-local, private SQLite file. A caller-supplied owner or transfer
// flag simulates a previously verified owner and is never live authorization.
export function runRound(file: string, scope: RoundScope, command: unknown): RoundView {
  const key = validateScope(scope);
  check(command && typeof command === 'object' && !Array.isArray(command));
  const input = command as Input;
  const read = input.action === 'read';
  // A malformed first request must not strand a definition behind an empty file.
  if (input.action === 'start') {
    start(scope, undefined, input);
    try {
      closeSync(openSync(file, 'wx', 0o600));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
  }
  const stat = lstatSync(file);
  check(stat.isFile() && !(stat.mode & 0o077) && stat.nlink === 1, 'Private round file required');
  const db = new DatabaseSync(file, { readOnly: read });
  try {
    db.exec('PRAGMA busy_timeout=2000');
    if (!read)
      db.exec(
        'BEGIN IMMEDIATE; CREATE TABLE IF NOT EXISTS round_fixture(scope TEXT PRIMARY KEY, state TEXT NOT NULL) STRICT',
      );
    const row = db.prepare('SELECT state FROM round_fixture WHERE scope=?').get(key);
    let state = row ? (JSON.parse(String(row.state)) as State) : undefined;
    if (state) {
      const previous = state.scope;
      check(
        previous.repo === scope.repo &&
          previous.parentId === scope.parentId &&
          previous.version === scope.version &&
          previous.workflowVersion === scope.workflowVersion &&
          previous.since === scope.since &&
          previous.priority === scope.priority,
        'Round scope changed',
      );
    }
    let prompt: Prompt | undefined;
    if (input.action === 'start') state = start(scope, state, input);
    else {
      check(state, 'No round checkpoint');
      if (read) {
        fields(input, ['action']);
        return view(state);
      }
      prompt = change(state, input);
    }
    db.prepare('INSERT OR REPLACE INTO round_fixture VALUES (?,?)').run(key, JSON.stringify(state));
    db.exec('COMMIT');
    return view(state, prompt);
  } finally {
    db.close();
  }
}
