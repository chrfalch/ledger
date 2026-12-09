// A port of the routing baseline scripts agents.py and rounds.py: the same transcripts, window rule, verdict regex and
// counts, so a report over the same window gives the same numbers.
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { tokensOf, usdCost, type Usage } from './cost.js';
import { fail } from './failure.js';
import { meterOf } from './meter.js';
import { parseRecord, type ReviewEvent } from './record.js';
import { readable, type LedgerStore } from './store.js';
import { revivedFrom, storedTasks } from './tasks.js';

const DAY_MS = 86_400_000;
const DEFAULT_DAYS = 7;
const IMPLEMENTERS: ReadonlySet<string> = new Set(['opus-implementer', 'sol-implementer', 'astra-implementer', 'fable-implementer']);
const REVIEWER = 'reviewer';
const LONG_RUN_TURNS = 100;

/** From `since`, included, to `until`, excluded. */
export type Window = { since: Date; until: Date };
export type Source = 'reviews' | 'transcripts';
export type AgentRow = { agent: string; model: string; runs: number; cachedReads: number };
export type Rejections = { reviews: number; rejected: number; rate: number | null; source: Source };
export type Pace = { claude: Record<string, unknown>; codex: Record<string, unknown> };
export type MeterSource = 'meter' | 'meter+worktree' | 'transcripts';
/**
 * What a task's sessions cost and took in the window. `costUsd` leaves out the `unpricedTokens` of models with no price.
 * Times are in milliseconds, of its main sessions only, as its subagents run inside them. `clearPoints` is null when
 * only transcripts tell, as they hold no clear points.
 */
export type TaskCost = {
  slug: string;
  repo: string;
  costUsd: number;
  unpricedTokens: number;
  agentMs: number;
  operatorWaitMs: number;
  questions: number;
  clearPoints: number | null;
  source: { sessions: MeterSource; questions: MeterSource };
};
/** The runs of one agent on one model: a main session is the orchestrator's run, timed without its operator wait. */
export type LaneCost = { agent: string; model: string; runs: number; turns: number; costUsd: number; unpricedTokens: number; timeMs: number };
export type RoutingReport = {
  window: { since: string; until: string };
  agents: AgentRow[];
  cachedReadsPerAcceptedStep: { implementerCachedReads: number; acceptedSteps: number; perStep: number | null; source: Source };
  /** `retry` is null from transcripts, which cannot tell a retry from split work. */
  rejections: { overall: Rejections; single: Rejections; split: Rejections; retry: Rejections | null; singleOver100Turns: Rejections };
  tasks: TaskCost[];
  lanes: LaneCost[];
  unpricedModels: string[];
  pace: Pace | null;
};

function localDate(text: string, option: string): Date {
  const [, year, month, day] = /^(\d{4})-(\d\d)-(\d\d)$/.exec(text)?.map(Number) ?? [];
  const date = year === undefined ? undefined : new Date(year, month - 1, day);
  if (date === undefined || date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) fail(`${option} takes a date such as 2026-11-05, not ${text}.`, 2);
  return date;
}

/** `since` from the start of its day, `until` to the end of its day, both local time; by default the 7 days that end now. */
export function reportWindow(now: Date, since?: string, until?: string): Window {
  const lastDay = until === undefined ? undefined : localDate(until, '--until');
  const end = lastDay === undefined ? now : new Date(lastDay.getFullYear(), lastDay.getMonth(), lastDay.getDate() + 1);
  const start = since === undefined ? new Date(end.getTime() - DEFAULT_DAYS * DAY_MS) : localDate(since, '--since');
  if (start >= end) fail(`The window from ${localTime(start)} to ${localTime(end)} holds no time: --since must come before --until.`, 2);
  return { since: start, until: end };
}

const inWindow = (time: number, { since, until }: Window): boolean => time >= since.getTime() && time < until.getTime();
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const nonEmpty = (value: unknown): string | undefined => (typeof value === 'string' && value !== '' ? value : undefined);
const tokens = (value: unknown): number => (typeof value === 'number' ? value : 0);

/** The names in `folder` a Python glob `*` matches, which skips dot files; none when it is no readable folder. */
function globbed(folder: string): string[] {
  try {
    return readdirSync(folder)
      .filter((name) => !name.startsWith('.'))
      .sort();
  } catch {
    return [];
  }
}

function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

type SubagentRun = { session: string; agent?: string; model?: string; transcript: string };

/** Each `<projects>/<project>/<session>/subagents/*.meta.json` that holds a JSON object, with a window only those modified in it. */
function subagentRuns(projects: string, window?: Window): SubagentRun[] {
  const runs: SubagentRun[] = [];
  for (const project of globbed(projects))
    for (const name of globbed(path.join(projects, project))) {
      const session = path.join(projects, project, name);
      const folder = path.join(session, 'subagents');
      for (const file of globbed(folder).filter((each) => each.endsWith('.meta.json'))) {
        const metaFile = path.join(folder, file);
        let meta: unknown;
        try {
          if (window !== undefined && !inWindow(statSync(metaFile).mtimeMs, window)) continue;
          meta = parsed(readFileSync(metaFile, 'utf8'));
        } catch {
          continue;
        }
        if (!isObject(meta)) continue;
        runs.push({ session, agent: nonEmpty(meta.agentType), model: nonEmpty(meta.model), transcript: `${metaFile.slice(0, -'.meta.json'.length)}.jsonl` });
      }
    }
  return runs;
}

function transcriptLines(file: string): string[] | undefined {
  try {
    return readFileSync(file, 'utf8').split('\n');
  } catch {
    return undefined;
  }
}

/** agents.py's usage_of, cached reads only: from each assistant line whose message carries a usage. */
function cachedReadsOf(lines: readonly string[]): number {
  let cachedReads = 0;
  for (const line of lines) {
    if (!line.includes('"usage"')) continue;
    const entry = parsed(line);
    if (!isObject(entry) || entry.type !== 'assistant' || !isObject(entry.message)) continue;
    const { usage } = entry.message;
    if (isObject(usage) && Object.keys(usage).length > 0) cachedReads += tokens(usage.cache_read_input_tokens);
  }
  return cachedReads;
}

type Scanned = { firstTimestamp?: string; turns: number; lastText: string };

/** rounds.py's scan: the first timestamp, the assistant lines, and the last text of any of them that is not blank. */
function scan(lines: readonly string[]): Scanned {
  const scanned: Scanned = { turns: 0, lastText: '' };
  for (const line of lines) {
    const entry = parsed(line);
    if (!isObject(entry)) continue;
    scanned.firstTimestamp ??= nonEmpty(entry.timestamp);
    if (entry.type !== 'assistant') continue;
    scanned.turns += 1;
    const content = isObject(entry.message) ? entry.message.content : undefined;
    for (const part of Array.isArray(content) ? content : []) {
      if (isObject(part) && part.type === 'text' && typeof part.text === 'string' && part.text.trim() !== '') scanned.lastText = part.text;
    }
  }
  return scanned;
}

// Python's \b is Unicode-aware and JavaScript's is ASCII-only, so the word edges are spelled out as Python's \w.
const VERDICT = /changes[- ]required|approve[- ]with[- ]nits|(?<![\p{L}\p{N}_])approve(?![\p{L}\p{N}_])|(?<![\p{L}\p{N}_])reject/gu;

/** The last verdict word in `text`, as rounds.py reads it; undefined when there is none. */
function verdictOf(text: string): 'approve' | 'reject' | undefined {
  const last = [...text.toLowerCase().matchAll(VERDICT)].at(-1)?.[0];
  if (last === undefined) return undefined;
  return last.startsWith('changes') || last.startsWith('reject') ? 'reject' : 'approve';
}

type SessionEvent = { timestamp: string; agent: string; turns: number; text: string };
/** A review with a verdict after implementer runs: how many runs, their turns added up, and whether it rejected. */
type ReviewRow = { runs: number; turns: number; rejected: boolean };

/** Python's tuple order of rounds.py's (timestamp, agent, turns, text). */
const byTuple = (a: SessionEvent, b: SessionEvent): number =>
  a.timestamp !== b.timestamp ? (a.timestamp < b.timestamp ? -1 : 1) : a.agent !== b.agent ? (a.agent < b.agent ? -1 : 1) : a.turns - b.turns || (a.text < b.text ? -1 : a.text > b.text ? 1 : 0);

function reviewRows(sessions: Iterable<SessionEvent[]>): ReviewRow[] {
  const rows: ReviewRow[] = [];
  for (const events of sessions) {
    let pending: number[] = [];
    for (const { agent, turns, text } of events.sort(byTuple)) {
      if (IMPLEMENTERS.has(agent)) {
        pending.push(turns);
        continue;
      }
      if (pending.length === 0) continue;
      const verdict = verdictOf(text);
      if (verdict !== undefined) rows.push({ runs: pending.length, turns: pending.reduce((sum, each) => sum + each, 0), rejected: verdict === 'reject' });
      pending = [];
    }
  }
  return rows;
}

function tally(rejected: readonly boolean[], source: Source): Rejections {
  const count = rejected.filter(Boolean).length;
  return { reviews: rejected.length, rejected: count, rate: rejected.length === 0 ? null : count / rejected.length, source };
}

/**
 * The review events timed in the window of every ledger in the store, live or archived, whose host is one of `ownHosts`:
 * the transcripts are this machine's alone. An archived copy of a live ledger counts once.
 */
function reviewEvents(store: LedgerStore | undefined, window: Window, ownHosts: ReadonlySet<string>): ReviewEvent[] {
  const seen = new Map<string, ReviewEvent>();
  for (const collection of store === undefined ? [] : [store.active, store.backlog, store.archive])
    for (const repo of collection.repos())
      for (const { text } of collection.list(repo)) {
        const record = readable(() => parseRecord(text));
        if (record?.host === undefined || !ownHosts.has(record.host)) continue;
        for (const event of record.reviews ?? []) {
          if (inWindow(Date.parse(event.at), window)) seen.set(JSON.stringify([record.slug, event]), event);
        }
      }
  return [...seen.values()];
}

function agentRows(runs: readonly (SubagentRun & { cachedReads: number })[]): AgentRow[] {
  const rows = new Map<string, AgentRow>();
  const agentRuns = new Map<string, number>();
  for (const { agent = '?', model = '?', cachedReads } of runs) {
    const key = JSON.stringify([agent, model]);
    const row = rows.get(key) ?? { agent, model, runs: 0, cachedReads: 0 };
    row.runs += 1;
    row.cachedReads += cachedReads;
    rows.set(key, row);
    agentRuns.set(agent, (agentRuns.get(agent) ?? 0) + 1);
  }
  const byName = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
  return [...rows.values()].sort((a, b) => (agentRuns.get(b.agent) ?? 0) - (agentRuns.get(a.agent) ?? 0) || byName(a.agent, b.agent) || b.runs - a.runs || byName(a.model, b.model));
}

const ORCHESTRATOR = 'orchestrator';
const OPERATOR_QUESTION = 'AskUserQuestion';

/** What one transcript tells of the window, its times in milliseconds; `first` is undefined when it has no entry in the window. */
type Spend = {
  costUsd: number;
  unpricedTokens: number;
  unpricedModels: Set<string>;
  /** Its API calls: messages that used tokens, once per id, as a synthetic message makes no call. */
  turns: number;
  /** The model of its last message that used tokens, else of its last message, as a synthetic one names a model of its own and uses none. */
  model?: string;
  first?: number;
  last?: number;
  operatorWaitMs: number;
  /** Its AskUserQuestion calls. */
  questions: number;
  cwds: Set<string>;
};

/** A session's main transcript, when the projects folder holds it, and its subagent runs. */
type SessionSpend = { main?: Spend; subagents: { agent: string; model?: string; spend: Spend }[] };

const active = (spend: Spend | undefined): spend is Spend => spend?.first !== undefined;
const spanMs = ({ first = 0, last = 0 }: Spend): number => last - first;
const agentMs = (spend: Spend): number => spanMs(spend) - spend.operatorWaitMs;
const sum = <T>(items: readonly T[], of: (item: T) => number): number => items.reduce((total, item) => total + of(item), 0);
const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const activeSpends = ({ main, subagents }: SessionSpend): Spend[] => [main, ...subagents.map(({ spend }) => spend)].filter(active);

function usageOf(value: unknown): Usage | undefined {
  if (!isObject(value)) return undefined;
  const { cache_creation: split } = value;
  const isSplit = isObject(split) && (typeof split.ephemeral_5m_input_tokens === 'number' || typeof split.ephemeral_1h_input_tokens === 'number');
  return {
    input: tokens(value.input_tokens),
    output: tokens(value.output_tokens),
    cacheRead: tokens(value.cache_read_input_tokens),
    cacheWrite5m: isSplit ? tokens(split.ephemeral_5m_input_tokens) : tokens(value.cache_creation_input_tokens),
    cacheWrite1h: isSplit ? tokens(split.ephemeral_1h_input_tokens) : 0,
  };
}

/** Adds the cost and turn of `message` to `spend` unless `counted` holds its id, as a transcript repeats it on the line of each content block. */
function addCost(spend: Spend, message: Record<string, unknown>, counted: Set<string>): void {
  const usage = usageOf(message.usage);
  const id = nonEmpty(message.id);
  if (usage === undefined || tokensOf(usage) === 0 || (id !== undefined && counted.has(id))) return;
  if (id !== undefined) counted.add(id);
  spend.turns += 1;
  const model = nonEmpty(message.model) ?? '?';
  spend.model = model;
  const cost = usdCost(model, usage);
  if (cost !== undefined) spend.costUsd += cost;
  else {
    spend.unpricedTokens += tokensOf(usage);
    spend.unpricedModels.add(model);
  }
}

/**
 * The spend of the transcript `lines` in `window`. The operator wait runs from each AskUserQuestion call to its result,
 * and from the last assistant entry of a turn to the next message the operator typed, which is a user entry that is
 * neither a tool result nor injected; time that two waits share counts once. Sidechain entries are subagent traffic: none
 * is an operator message, ends a turn or asks the operator, though their cost counts.
 */
function spendOf(lines: readonly string[], window: Window, counted: Set<string>): Spend {
  const spend: Spend = { costUsd: 0, unpricedTokens: 0, unpricedModels: new Set(), turns: 0, operatorWaitMs: 0, questions: 0, cwds: new Set() };
  const asked = new Map<string, number>();
  let turnEnd: number | undefined;
  let lastModel: string | undefined;
  let waitedUntil = -Infinity;
  const wait = (from: number, to: number): void => {
    spend.operatorWaitMs += Math.max(0, to - Math.max(from, waitedUntil));
    waitedUntil = Math.max(waitedUntil, to);
  };
  for (const line of lines) {
    const entry = parsed(line);
    if (!isObject(entry)) continue;
    const at = Date.parse(nonEmpty(entry.timestamp) ?? '');
    if (!inWindow(at, window)) continue;
    spend.first ??= at;
    spend.last = at;
    const cwd = nonEmpty(entry.cwd);
    if (cwd !== undefined) spend.cwds.add(cwd);
    const message = isObject(entry.message) ? entry.message : {};
    const parts = Array.isArray(message.content) ? message.content.filter(isObject) : [];
    if (entry.type === 'assistant') {
      lastModel = nonEmpty(message.model) ?? lastModel;
      addCost(spend, message, counted);
      if (entry.isSidechain === true) continue;
      turnEnd = at;
      for (const { type, name, id } of parts) if (type === 'tool_use' && name === OPERATOR_QUESTION && typeof id === 'string' && !asked.has(id)) asked.set(id, at);
    } else if (entry.type === 'user' && entry.isSidechain !== true) {
      const results = parts.filter(({ type }) => type === 'tool_result');
      for (const { tool_use_id: id } of results) {
        const from = typeof id === 'string' ? asked.get(id) : undefined;
        if (from !== undefined) wait(from, at);
      }
      if (results.length === 0 && entry.isMeta !== true && entry.isCompactSummary !== true && turnEnd !== undefined) {
        wait(turnEnd, at);
        turnEnd = undefined;
      }
    }
  }
  spend.questions = asked.size;
  spend.model ??= lastModel;
  return spend;
}

/** The lines of `file` when it was modified since `since`: a transcript is only appended to, so an older one has no entry after it. */
function linesSince(file: string, since: Date): string[] {
  try {
    return statSync(file).mtimeMs < since.getTime() ? [] : (transcriptLines(file) ?? []);
  } catch {
    return [];
  }
}

/** Each session under `projects`, `<project>/<id>.jsonl` and `<project>/<id>/subagents/`, by its id. */
function sessionSpends(projects: string, window: Window): Map<string, SessionSpend> {
  const counted = new Set<string>();
  const spend = (file: string): Spend => spendOf(linesSince(file, window.since), window, counted);
  const sessions = new Map<string, SessionSpend>();
  const sessionOf = (id: string): SessionSpend => {
    const session = sessions.get(id) ?? { subagents: [] };
    sessions.set(id, session);
    return session;
  };
  for (const project of globbed(projects))
    for (const name of globbed(path.join(projects, project)).filter((each) => each.endsWith('.jsonl'))) sessionOf(name.slice(0, -'.jsonl'.length)).main = spend(path.join(projects, project, name));
  for (const { session, agent = '?', model, transcript } of subagentRuns(projects)) sessionOf(path.basename(session)).subagents.push({ agent, model, spend: spend(transcript) });
  return sessions;
}

function laneRows(sessions: Iterable<SessionSpend>): LaneCost[] {
  const lanes = new Map<string, LaneCost>();
  const add = (agent: string, model: string, spend: Spend, timeMs: number): void => {
    const key = JSON.stringify([agent, model]);
    const lane = lanes.get(key) ?? { agent, model, runs: 0, turns: 0, costUsd: 0, unpricedTokens: 0, timeMs: 0 };
    lane.runs += 1;
    lane.turns += spend.turns;
    lane.costUsd += spend.costUsd;
    lane.unpricedTokens += spend.unpricedTokens;
    lane.timeMs += timeMs;
    lanes.set(key, lane);
  };
  for (const { main, subagents } of sessions) {
    if (active(main)) add(ORCHESTRATOR, main.model ?? '?', main, agentMs(main));
    for (const { agent, model, spend } of subagents) if (active(spend)) add(agent, spend.model ?? model ?? '?', spend, spanMs(spend));
  }
  return [...lanes.values()].sort((a, b) => b.costUsd - a.costUsd || byText(a.agent, b.agent) || byText(a.model, b.model));
}

/** Whether `cwd` is the folder `root` or inside it. */
const within = (root: string, cwd: string): boolean => cwd === root || cwd.startsWith(`${root}${path.sep}`);

/**
 * A row for each task with a session active in the window: the sessions its meter names, and the main sessions no meter
 * names whose first cwd lies in its worktree and in no deeper worktree of another task, each with its subagents.
 */
function taskRows(store: LedgerStore | undefined, sessions: ReadonlyMap<string, SessionSpend>, window: Window): TaskCost[] {
  if (store === undefined) return [];
  const seen = new Set<string>();
  const tasks = storedTasks(store).flatMap((task) => {
    const repo = task.currentRepo ?? task.repo;
    // Copies of one task, as an archive copy and its live task, read one meter: count it once.
    const meterKey = JSON.stringify([repo, task.slug, revivedFrom(task) ?? null]);
    if (seen.has(meterKey)) return [];
    seen.add(meterKey);
    const events = meterOf(store, task);
    const { worktree } = task.ledger.location;
    const root = worktree !== undefined && path.isAbsolute(worktree) ? path.resolve(worktree) : undefined;
    return [{ task, repo, events, ids: new Set(events.flatMap(({ session }) => session ?? [])), root }];
  });
  const metered = new Set(tasks.flatMap(({ ids }) => [...ids]));
  const roots = tasks.flatMap(({ root }) => root ?? []);
  const deepestRoot = (cwd: string): string | undefined => roots.filter((root) => within(root, cwd)).sort((a, b) => b.length - a.length)[0];
  const unmetered = [...sessions].flatMap(([id, session]) => {
    const [firstCwd] = active(session.main) ? session.main.cwds : [];
    return !metered.has(id) && firstCwd !== undefined ? [{ session, root: deepestRoot(firstCwd) }] : [];
  });

  const rows: TaskCost[] = [];
  for (const { task, repo, events, ids, root } of tasks) {
    const named = [...ids].flatMap((id) => sessions.get(id) ?? []);
    const owned = root === undefined ? [] : unmetered.flatMap((each) => (each.root === root ? [each.session] : []));
    const mine = [...named, ...owned];
    const spends = mine.flatMap(activeSpends);
    if (spends.length === 0) continue;

    const mains = mine.flatMap(({ main }) => (active(main) ? [main] : []));
    const told = events.filter(({ kind }) => kind === 'question' || kind === 'clear-point');
    const fromMeter = told.length > 0;
    const counted = (kind: 'question' | 'clear-point'): number => told.filter((event) => event.kind === kind && inWindow(Date.parse(event.at), window)).length;
    const ownedMains = owned.flatMap(({ main }) => (active(main) ? [main] : []));
    const origin = (fromMeter: boolean): MeterSource => (!fromMeter ? 'transcripts' : owned.length > 0 ? 'meter+worktree' : 'meter');
    rows.push({
      slug: task.slug,
      repo,
      costUsd: sum(spends, ({ costUsd }) => costUsd),
      unpricedTokens: sum(spends, ({ unpricedTokens }) => unpricedTokens),
      agentMs: sum(mains, agentMs),
      operatorWaitMs: sum(mains, ({ operatorWaitMs }) => operatorWaitMs),
      questions: fromMeter ? counted('question') + sum(ownedMains, ({ questions }) => questions) : sum(mains, ({ questions }) => questions),
      clearPoints: fromMeter ? counted('clear-point') : null,
      source: { sessions: origin(ids.size > 0), questions: origin(fromMeter) },
    });
  }
  return rows.sort((a, b) => b.costUsd - a.costUsd || byText(a.slug, b.slug));
}

/** What `script --json` prints, its claude and codex objects; undefined when it cannot run, fails or prints anything else. */
export function readPace(script: string, env: NodeJS.ProcessEnv): Pace | undefined {
  const ran = spawnSync(script, ['--json'], { encoding: 'utf8', env, timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'] });
  if (ran.error !== undefined || ran.status !== 0) return undefined;
  const value = parsed(ran.stdout);
  return isObject(value) && isObject(value.claude) && isObject(value.codex) ? { claude: value.claude, codex: value.codex } : undefined;
}

/** `ownHosts` are this machine's host labels, as `LedgerStore.ownHosts` gives them. */
export type ReportInputs = { projects: string; store: LedgerStore | undefined; ownHosts: ReadonlySet<string>; window: Window; pace: Pace | undefined };

/** The report over `window` of the subagent runs under `projects` and the review events in `store`. */
export function routingReport({ projects, store, ownHosts, window, pace }: ReportInputs): RoutingReport {
  const runs = subagentRuns(projects, window).map((run) => {
    const lines = transcriptLines(run.transcript);
    return { ...run, lines, cachedReads: lines === undefined ? 0 : cachedReadsOf(lines) };
  });

  const sessions = new Map<string, SessionEvent[]>();
  for (const { session, agent, lines } of runs) {
    if (lines === undefined || agent === undefined || (!IMPLEMENTERS.has(agent) && agent !== REVIEWER)) continue;
    const { firstTimestamp, turns, lastText } = scan(lines);
    if (firstTimestamp === undefined) continue;
    const ofSession = sessions.get(session) ?? [];
    ofSession.push({ timestamp: firstTimestamp, agent, turns, text: lastText });
    sessions.set(session, ofSession);
  }
  const rows = reviewRows(sessions.values());
  const fromTranscripts = (keep: (row: ReviewRow) => boolean): Rejections =>
    tally(
      rows.filter(keep).map(({ rejected }) => rejected),
      'transcripts',
    );

  const events = reviewEvents(store, window, ownHosts);
  const fromReviews = (keep: (event: ReviewEvent) => boolean): Rejections =>
    tally(
      events.filter(keep).map(({ verdict }) => verdict === 'changes-required'),
      'reviews',
    );
  const useReviews = events.length > 0;
  const rejections: RoutingReport['rejections'] = {
    overall: useReviews ? fromReviews(() => true) : fromTranscripts(() => true),
    single: useReviews ? fromReviews(({ runs }) => runs === 1) : fromTranscripts(({ runs }) => runs === 1),
    split: useReviews ? fromReviews(({ runs, split }) => runs > 1 && split) : fromTranscripts(({ runs }) => runs >= 2),
    retry: useReviews ? fromReviews(({ runs, split }) => runs > 1 && !split) : null,
    singleOver100Turns: fromTranscripts(({ runs, turns }) => runs === 1 && turns > LONG_RUN_TURNS),
  };

  const spends = sessionSpends(projects, window);
  const implementerCachedReads = runs.reduce((sum, { agent, cachedReads }) => (agent !== undefined && IMPLEMENTERS.has(agent) ? sum + cachedReads : sum), 0);
  const acceptedSteps = useReviews ? events.filter(({ verdict }) => verdict === 'approve').length : rows.filter(({ rejected }) => !rejected).length;
  return {
    window: { since: window.since.toISOString(), until: window.until.toISOString() },
    agents: agentRows(runs),
    cachedReadsPerAcceptedStep: {
      implementerCachedReads,
      acceptedSteps,
      perStep: acceptedSteps === 0 ? null : implementerCachedReads / acceptedSteps,
      source: useReviews ? 'reviews' : 'transcripts',
    },
    rejections,
    tasks: taskRows(store, spends, window),
    lanes: laneRows(spends.values()),
    unpricedModels: [...new Set([...spends.values()].flatMap(activeSpends).flatMap(({ unpricedModels }) => [...unpricedModels]))].sort(byText),
    pace: pace ?? null,
  };
}

const millions = (count: number, digits = count < 1e6 ? 1 : 0): string => `${(count / 1e6).toLocaleString('en-US', { maximumFractionDigits: digits })}M`;
function localTime(date: Date): string {
  const pad = (part: number): string => String(part).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function rejectionText(rejections: Rejections | null): string {
  if (rejections === null) return 'n/a (transcripts cannot tell a retry from split work)';
  const { reviews, rejected, rate, source } = rejections;
  return `${rate === null ? 'n/a' : `${(rate * 100).toFixed(0)}%`} (${rejected} of ${reviews} reviews, from ${source})`;
}

function columns(rows: readonly string[][]): string[] {
  const widths = rows[0]?.map((_, column) => Math.max(...rows.map((row) => row[column].length))) ?? [];
  return rows.map((row) => `  ${row.map((cell, column) => (column === row.length - 1 ? cell : cell.padEnd(widths[column]))).join('  ')}`);
}

const plural = (count: number, word: string): string => `${count} ${word}${count === 1 ? '' : 's'}`;
const usd = (costUsd: number, unpricedTokens: number): string => `$${costUsd.toFixed(2)}${unpricedTokens === 0 ? '' : ` + ${millions(unpricedTokens)} unpriced tokens`}`;
const sourceWords = (source: MeterSource): string => (source === 'meter+worktree' ? 'meter and worktree' : source);
const sourceText = ({ sessions, questions }: TaskCost['source']): string =>
  sessions === questions ? `sessions and questions from ${sourceWords(sessions)}` : `sessions from ${sourceWords(sessions)}, questions from ${sourceWords(questions)}`;

function duration(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  const hours = Math.floor(minutes / 60);
  return hours === 0 ? `${minutes}m` : `${hours}h ${String(minutes % 60).padStart(2, '0')}m`;
}

const orNone = (lines: string[]): string[] => (lines.length === 0 ? ['  none'] : lines);

export function reportText({ window, agents, cachedReadsPerAcceptedStep: perStep, rejections, tasks, lanes, unpricedModels, pace }: RoutingReport): string {
  const agentLines = columns(agents.map(({ agent, model, runs, cachedReads }) => [agent, model, `${runs} run${runs === 1 ? '' : 's'}`, `${millions(cachedReads)} cached reads`]));
  const taskLines = columns(
    tasks.map((task) => [
      task.slug,
      usd(task.costUsd, task.unpricedTokens),
      `agent ${duration(task.agentMs)}`,
      `operator ${duration(task.operatorWaitMs)}`,
      plural(task.questions, 'question'),
      task.clearPoints === null ? '— clear points' : plural(task.clearPoints, 'clear point'),
      sourceText(task.source),
    ]),
  );
  const laneLines = columns(lanes.map(({ agent, model, runs, turns, costUsd, unpricedTokens, timeMs }) => [agent, model, plural(runs, 'run'), plural(turns, 'turn'), usd(costUsd, unpricedTokens), duration(timeMs)]));
  return [
    `Window: ${localTime(new Date(window.since))} to ${localTime(new Date(window.until))}, local time`,
    '',
    'Runs per agent and model',
    ...orNone(agentLines),
    '',
    `Cached reads per accepted step: ${perStep.perStep === null ? 'n/a' : millions(perStep.perStep, 1)}`,
    `  ${millions(perStep.implementerCachedReads)} cached reads of implementer runs / ${perStep.acceptedSteps} approvals after implementer work, from ${perStep.source}`,
    '',
    'Rejection rate',
    ...columns([
      ['overall', rejectionText(rejections.overall)],
      ['after a single run', rejectionText(rejections.single)],
      ['after split work', rejectionText(rejections.split)],
      ['after a retry', rejectionText(rejections.retry)],
      [`single run over ${LONG_RUN_TURNS} turns`, rejectionText(rejections.singleOver100Turns)],
    ]),
    '',
    'Cost and time per task',
    ...orNone(taskLines),
    '',
    'Cost and time per lane',
    ...orNone(laneLines),
    ...(unpricedModels.length === 0 ? [] : [`Unpriced models: ${unpricedModels.join(', ')}`]),
    '',
    ...(pace === null ? ['pace: unavailable'] : ['Pace', `  claude: ${JSON.stringify(pace.claude)}`, `  codex: ${JSON.stringify(pace.codex)}`]),
  ].join('\n');
}
