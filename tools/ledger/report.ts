// A port of the routing baseline scripts agents.py and rounds.py: the same transcripts, window rule, verdict regex and
// counts, so a report over the same window gives the same numbers.
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fail } from './failure.js';
import { parseRecord, type ReviewEvent } from './record.js';
import { readable, type LedgerStore } from './store.js';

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
export type RoutingReport = {
  window: { since: string; until: string };
  agents: AgentRow[];
  cachedReadsPerAcceptedStep: { implementerCachedReads: number; acceptedSteps: number; perStep: number | null; source: Source };
  /** `retry` is null from transcripts, which cannot tell a retry from split work. */
  rejections: { overall: Rejections; single: Rejections; split: Rejections; retry: Rejections | null; singleOver100Turns: Rejections };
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

/** Each `<projects>/<project>/<session>/subagents/*.meta.json` modified in the window that holds a JSON object. */
function subagentRuns(projects: string, window: Window): SubagentRun[] {
  const runs: SubagentRun[] = [];
  for (const project of globbed(projects))
    for (const name of globbed(path.join(projects, project))) {
      const session = path.join(projects, project, name);
      const folder = path.join(session, 'subagents');
      for (const file of globbed(folder).filter((each) => each.endsWith('.meta.json'))) {
        const metaFile = path.join(folder, file);
        let meta: unknown;
        try {
          if (!inWindow(statSync(metaFile).mtimeMs, window)) continue;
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

export function reportText({ window, agents, cachedReadsPerAcceptedStep: perStep, rejections, pace }: RoutingReport): string {
  const agentLines = columns(agents.map(({ agent, model, runs, cachedReads }) => [agent, model, `${runs} run${runs === 1 ? '' : 's'}`, `${millions(cachedReads)} cached reads`]));
  return [
    `Window: ${localTime(new Date(window.since))} to ${localTime(new Date(window.until))}, local time`,
    '',
    'Runs per agent and model',
    ...(agentLines.length === 0 ? ['  none'] : agentLines),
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
    ...(pace === null ? ['pace: unavailable'] : ['Pace', `  claude: ${JSON.stringify(pace.claude)}`, `  codex: ${JSON.stringify(pace.codex)}`]),
  ].join('\n');
}
