import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { usdCost } from '../tools/ledger/cost.js';
import { fileStore } from '../tools/ledger/file-store.js';
import type { MeterEvent } from '../tools/ledger/meter-log.js';
import { ledgerPaths } from '../tools/ledger/paths.js';
import type { LedgerStore } from '../tools/ledger/store.js';
import { fakeClock, home, ledgerText, ok, runInProcessWith, type Ran } from './ledger-core-fixtures.js';
import { memoryStore } from './memory-store.js';

const PACE = { claude: { week: { used: 40, even: 50 }, five_hour: null, ahead: false }, codex: { windows: [], high: false, unknown: true } };

/** A usage-pace stand-in in `h` that prints `body` as a shell script would, made executable. */
function paceScript(h: string, body = `echo '${JSON.stringify(PACE)}'`): string {
  const file = path.join(h, 'usage-pace.sh');
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o755);
  return file;
}

type Line = Record<string, unknown>;
const assistant = (text: string, cacheRead = 0, timestamp?: string): Line => ({
  type: 'assistant',
  ...(timestamp === undefined ? {} : { timestamp }),
  message: { content: [{ type: 'text', text }], usage: { input_tokens: 1, cache_read_input_tokens: cacheRead } },
});
const turns = (count: number, timestamp: string, last = 'Done.'): Line[] =>
  Array.from({ length: count }, (_, index) => assistant(index === count - 1 ? last : `turn ${index}`, 0, index === 0 ? timestamp : undefined));

type Run = { session?: string; id: string; agentType?: string; model?: string; lines?: Line[]; mtime: Date; noTranscript?: boolean };

/** A subagent run under ~/.claude/projects/proj/<session>/subagents, its meta file modified at `mtime`. */
function subagent(h: string, { session = 'session-1', id, agentType, model, lines = [], mtime, noTranscript = false }: Run): void {
  const folder = path.join(h, '.claude/projects/proj', session, 'subagents');
  mkdirSync(folder, { recursive: true });
  const meta = path.join(folder, `agent-${id}.meta.json`);
  writeFileSync(meta, JSON.stringify({ agentType, model, description: id }));
  if (!noTranscript) writeFileSync(path.join(folder, `agent-${id}.jsonl`), lines.map((line) => JSON.stringify(line)).join('\n') + '\n');
  utimesSync(meta, mtime, mtime);
}

const local = (year: number, month: number, day: number, hour = 12, minute = 0): Date => new Date(year, month - 1, day, hour, minute);
const IN_WINDOW = local(2026, 11, 20);
const WINDOW = ['--since', '2026-11-05', '--until', '2026-12-05'];

type Rejection = { reviews: number; rejected: number; rate: number | null; source: 'reviews' | 'transcripts' };
type Report = {
  ok: boolean;
  window: { since: string; until: string };
  agents: { agent: string; model: string; runs: number; cachedReads: number }[];
  cachedReadsPerAcceptedStep: { implementerCachedReads: number; acceptedSteps: number; perStep: number | null; source: 'reviews' | 'transcripts' };
  rejections: { overall: Rejection; single: Rejection; split: Rejection; retry: Rejection | null; singleOver100Turns: Rejection };
  tasks: TaskRow[];
  lanes: LaneRow[];
  unpricedModels: string[];
  pace: typeof PACE | null;
};
type Origin = 'meter' | 'transcripts';
type TaskRow = {
  slug: string;
  repo: string;
  costUsd: number;
  unpricedTokens: number;
  agentMs: number;
  operatorWaitMs: number;
  questions: number;
  clearPoints: number | null;
  source: { sessions: Origin; questions: Origin };
};
type LaneRow = { agent: string; model: string; runs: number; turns: number; costUsd: number; unpricedTokens: number; timeMs: number };

type ReportOptions = { pace?: string; now?: string; store?: LedgerStore };

async function report(h: string, args: string[], { pace = paceScript(h), now = '2026-12-06T12:00:00Z', store }: ReportOptions = {}): Promise<Ran> {
  return runInProcessWith(h, h, { clock: fakeClock(now), env: { LEDGER_USAGE_PACE_SCRIPT: pace }, store }, 'report', ...args);
}

async function reportJson(h: string, args: string[] = WINDOW, options?: ReportOptions): Promise<Report> {
  return JSON.parse(ok(await report(h, [...args, '--json'], options))) as Report;
}

test('a run counts when its meta file was modified inside the window: from the start of --since to the end of --until, local time', async (t) => {
  const h = home(t);
  subagent(h, { id: 'before', agentType: 'opus-implementer', model: 'opus', mtime: local(2026, 11, 4, 23, 59) });
  subagent(h, { id: 'first', agentType: 'opus-implementer', model: 'opus', mtime: local(2026, 11, 5, 0, 1) });
  subagent(h, { id: 'last', agentType: 'opus-implementer', model: 'opus', mtime: local(2026, 12, 5, 23, 59) });
  subagent(h, { id: 'after', agentType: 'opus-implementer', model: 'opus', mtime: local(2026, 12, 6, 0, 1) });

  const { agents, window } = await reportJson(h);
  assert.deepEqual(agents, [{ agent: 'opus-implementer', model: 'opus', runs: 2, cachedReads: 0 }]);
  assert.deepEqual(window, { since: local(2026, 11, 5, 0).toISOString(), until: local(2026, 12, 6, 0).toISOString() });
});

test('without --since and --until the window is the 7 days that end now', async (t) => {
  const h = home(t);
  const now = new Date('2026-12-06T12:00:00Z');
  const daysAgo = (days: number): Date => new Date(now.getTime() - days * 86_400_000);
  subagent(h, { id: 'recent', agentType: 'reviewer', model: 'opus', mtime: daysAgo(6.9) });
  subagent(h, { id: 'old', agentType: 'reviewer', model: 'opus', mtime: daysAgo(7.1) });

  const { agents, window } = await reportJson(h, [], { now: now.toISOString() });
  assert.deepEqual(agents, [{ agent: 'reviewer', model: 'opus', runs: 1, cachedReads: 0 }]);
  assert.deepEqual(window, { since: daysAgo(7).toISOString(), until: now.toISOString() });
});

test('runs and cached reads add up per agent and model, from assistant turns that carry usage only', async (t) => {
  const h = home(t);
  const opusLines = [
    assistant('one', 1_000),
    assistant('two', 2_500),
    { type: 'user', message: { usage: { cache_read_input_tokens: 99_999 } } },
    { type: 'assistant', message: { content: [] } },
  ];
  subagent(h, { id: 'a', agentType: 'opus-implementer', model: 'opus', lines: opusLines, mtime: IN_WINDOW });
  subagent(h, { id: 'b', agentType: 'opus-implementer', model: 'opus', lines: [assistant('three', 500)], mtime: IN_WINDOW });
  subagent(h, { id: 'c', agentType: 'opus-implementer', model: 'sonnet', lines: [assistant('four', 7)], mtime: IN_WINDOW });
  subagent(h, { id: 'd', agentType: 'reviewer', model: 'opus', lines: [assistant('approve', 40)], mtime: IN_WINDOW });
  subagent(h, { id: 'gone', agentType: 'reviewer', model: 'opus', mtime: IN_WINDOW, noTranscript: true });
  subagent(h, { id: 'untyped', mtime: IN_WINDOW });

  const { agents, cachedReadsPerAcceptedStep } = await reportJson(h);
  assert.deepEqual(agents, [
    { agent: 'opus-implementer', model: 'opus', runs: 2, cachedReads: 4_000 },
    { agent: 'opus-implementer', model: 'sonnet', runs: 1, cachedReads: 7 },
    { agent: 'reviewer', model: 'opus', runs: 2, cachedReads: 40 },
    { agent: '?', model: '?', runs: 1, cachedReads: 0 },
  ]);
  assert.equal(cachedReadsPerAcceptedStep.implementerCachedReads, 4_007);
});

/**
 * Three sessions, the runs of each ordered by their first timestamp rather than by file name. session-1: a single run
 * rejected, then a single run approved after "reject" was mentioned earlier in the same text; a review with no verdict
 * drops the run before it, and a review with no run before it is no row. session-2: two runs rejected, three runs
 * approved with nits. session-3: one run of 101 turns rejected.
 */
function transcriptHistory(h: string): void {
  const run = (session: string, id: string, agentType: string, at: string, lines: Line[]): void => subagent(h, { session, id, agentType, model: 'opus', lines, mtime: IN_WINDOW });
  run('session-1', 'z1', 'opus-implementer', '2026-11-20T10:00:00Z', turns(10, '2026-11-20T10:00:00Z'));
  run('session-1', 'y2', 'reviewer', '2026-11-20T11:00:00Z', turns(2, '2026-11-20T11:00:00Z', 'Verdict: CHANGES REQUIRED.'));
  run('session-1', 'x3', 'sol-implementer', '2026-11-20T12:00:00Z', turns(5, '2026-11-20T12:00:00Z'));
  run('session-1', 'w4', 'reviewer', '2026-11-20T13:00:00Z', turns(1, '2026-11-20T13:00:00Z', 'I would reject the first draft. Verdict: approve'));
  run('session-1', 'v5', 'astra-implementer', '2026-11-20T14:00:00Z', turns(3, '2026-11-20T14:00:00Z'));
  run('session-1', 'u6', 'reviewer', '2026-11-20T15:00:00Z', turns(1, '2026-11-20T15:00:00Z', 'Looks fine to me.'));
  run('session-1', 't7', 'reviewer', '2026-11-20T16:00:00Z', turns(1, '2026-11-20T16:00:00Z', 'Approve.'));

  run('session-2', 'a', 'opus-implementer', '2026-11-21T10:00:00Z', turns(30, '2026-11-21T10:00:00Z'));
  run('session-2', 'b', 'opus-implementer', '2026-11-21T11:00:00Z', turns(40, '2026-11-21T11:00:00Z'));
  run('session-2', 'c', 'reviewer', '2026-11-21T12:00:00Z', turns(1, '2026-11-21T12:00:00Z', 'Reject: tests missing.'));
  run('session-2', 'd', 'opus-implementer', '2026-11-21T13:00:00Z', turns(1, '2026-11-21T13:00:00Z'));
  run('session-2', 'e', 'fable-implementer', '2026-11-21T14:00:00Z', turns(1, '2026-11-21T14:00:00Z'));
  run('session-2', 'f', 'opus-implementer', '2026-11-21T15:00:00Z', turns(1, '2026-11-21T15:00:00Z'));
  run('session-2', 'g', 'reviewer', '2026-11-21T16:00:00Z', turns(1, '2026-11-21T16:00:00Z', 'approve-with-nits'));

  run('session-3', 'a', 'opus-implementer', '2026-11-22T10:00:00Z', turns(101, '2026-11-22T10:00:00Z'));
  run('session-3', 'b', 'reviewer', '2026-11-22T11:00:00Z', turns(1, '2026-11-22T11:00:00Z', 'changes-required'));
  run('session-3', 'c', 'researcher', '2026-11-22T12:00:00Z', turns(1, '2026-11-22T12:00:00Z', 'reject'));
}

test('without review events in the window, rejection rates come from the reviewer transcripts, by the runs before each review', async (t) => {
  const h = home(t);
  transcriptHistory(h);

  const { rejections, cachedReadsPerAcceptedStep } = await reportJson(h);
  assert.deepEqual(rejections, {
    overall: { reviews: 5, rejected: 3, rate: 0.6, source: 'transcripts' },
    single: { reviews: 3, rejected: 2, rate: 2 / 3, source: 'transcripts' },
    split: { reviews: 2, rejected: 1, rate: 0.5, source: 'transcripts' },
    retry: null,
    singleOver100Turns: { reviews: 1, rejected: 1, rate: 1, source: 'transcripts' },
  });
  assert.equal(cachedReadsPerAcceptedStep.acceptedSteps, 2, 'only approvals after implementer work count as accepted steps');
  assert.equal(cachedReadsPerAcceptedStep.source, 'transcripts');
});

const THIS_MAC = 'this-mac';

/** A HOME whose ledger settings name this machine's host label `this-mac`. */
function hostHome(t: TestContext): string {
  const h = home(t);
  writeFileSync(path.join(h, '.claude/ledger-settings.json'), JSON.stringify({ host: THIS_MAC }));
  return h;
}

/** An active record of `slug` whose ## Location carries `- host: <host>`, none for null, and `- reviews: <reviews>`. */
function recordWithReviews(h: string, slug: string, reviews: string, host: string | null = THIS_MAC): void {
  const hostLine = host === null ? '' : `- host: ${host}\n`;
  const markdown = ledgerText({ slug, main: '/repos/app' }).replace('- design refs: none\n', `- design refs: none\n${hostLine}- reviews: ${reviews}\n`);
  assert.ok(fileStore(ledgerPaths(h)).active.create('github.com/owner/app', slug, markdown));
}

test('review events recorded in the window take precedence over transcripts for every rate but the turn count', async (t) => {
  const h = hostHome(t);
  transcriptHistory(h);
  subagent(h, { id: 'impl', session: 'session-4', agentType: 'opus-implementer', model: 'opus', lines: [assistant('done', 9_000)], mtime: IN_WINDOW });
  recordWithReviews(
    h,
    'first',
    [
      '2026-11-01T09:00:00.000Z changes-required, 1 run',
      `${local(2026, 11, 10).toISOString()} changes-required, 1 run`,
      `${local(2026, 11, 11).toISOString()} approve, 1 run`,
      `${local(2026, 11, 12).toISOString()} changes-required, 2 runs`,
    ].join('; '),
  );
  recordWithReviews(h, 'second', [`${local(2026, 11, 13).toISOString()} approve, 3 runs, split`, `${local(2026, 12, 6, 1).toISOString()} approve, 1 run`].join('; '));

  const { rejections, cachedReadsPerAcceptedStep } = await reportJson(h);
  assert.deepEqual(rejections, {
    overall: { reviews: 4, rejected: 2, rate: 0.5, source: 'reviews' },
    single: { reviews: 2, rejected: 1, rate: 0.5, source: 'reviews' },
    split: { reviews: 1, rejected: 0, rate: 0, source: 'reviews' },
    retry: { reviews: 1, rejected: 1, rate: 1, source: 'reviews' },
    singleOver100Turns: { reviews: 1, rejected: 1, rate: 1, source: 'transcripts' },
  });
  assert.deepEqual(cachedReadsPerAcceptedStep, { implementerCachedReads: 9_000, acceptedSteps: 2, perStep: 4_500, source: 'reviews' });
});

test("only the review events of records whose host is this machine's count, as transcripts are this machine's alone", async (t) => {
  const h = hostHome(t);
  transcriptHistory(h);
  const at = (day: number): string => local(2026, 11, day).toISOString();
  recordWithReviews(h, 'here', [`${at(10)} changes-required, 1 run`, `${at(11)} approve, 1 run`].join('; '));
  recordWithReviews(h, 'elsewhere', [`${at(12)} approve, 1 run`, `${at(13)} approve, 2 runs, split`].join('; '), 'other-mac');

  const { rejections, cachedReadsPerAcceptedStep } = await reportJson(h);
  assert.deepEqual(rejections.overall, { reviews: 2, rejected: 1, rate: 0.5, source: 'reviews' });
  assert.deepEqual(rejections.split, { reviews: 0, rejected: 0, rate: null, source: 'reviews' });
  assert.equal(cachedReadsPerAcceptedStep.acceptedSteps, 1);

  const onlyElsewhere = hostHome(t);
  transcriptHistory(onlyElsewhere);
  recordWithReviews(onlyElsewhere, 'elsewhere', `${at(12)} approve, 1 run`, 'other-mac');
  assert.equal((await reportJson(onlyElsewhere)).rejections.overall.source, 'transcripts');
});

test('the review events of a record that names no host are left out', async (t) => {
  const h = hostHome(t);
  transcriptHistory(h);
  recordWithReviews(h, 'hostless', `${local(2026, 11, 12).toISOString()} approve, 1 run`, null);
  assert.deepEqual((await reportJson(h)).rejections.overall, { reviews: 5, rejected: 3, rate: 0.6, source: 'transcripts' });
});

test('a review event after 1 run counts as single, also when it is marked split', async (t) => {
  const h = hostHome(t);
  recordWithReviews(h, 'part', `${local(2026, 11, 12).toISOString()} changes-required, 1 run, split`);
  const { rejections } = await reportJson(h);
  assert.deepEqual(rejections.single, { reviews: 1, rejected: 1, rate: 1, source: 'reviews' });
  assert.deepEqual(rejections.split, { reviews: 0, rejected: 0, rate: null, source: 'reviews' });
});

test('the text report shows cached reads under 1M with one decimal', async (t) => {
  const h = home(t);
  subagent(h, { id: 'small', agentType: 'sol-implementer', model: 'sol', lines: [assistant('done', 400_000)], mtime: IN_WINDOW });
  subagent(h, { id: 'large', agentType: 'opus-implementer', model: 'opus', lines: [assistant('done', 7_350_400_000)], mtime: IN_WINDOW });
  const text = ok(await report(h, WINDOW));
  assert.match(text, /sol-implementer\s+sol\s+1 run\s+0\.4M cached reads/);
  assert.match(text, /opus-implementer\s+opus\s+1 run\s+7,350M cached reads/);
});

test('--json prints one object with the window, agents, cached reads per accepted step, rejections and pace', async (t) => {
  const h = home(t);
  const result = await reportJson(h);
  assert.deepEqual(Object.keys(result), ['ok', 'window', 'agents', 'cachedReadsPerAcceptedStep', 'rejections', 'tasks', 'lanes', 'unpricedModels', 'pace']);
  assert.equal(result.ok, true);
  assert.deepEqual(result.agents, []);
  assert.deepEqual(result.cachedReadsPerAcceptedStep, { implementerCachedReads: 0, acceptedSteps: 0, perStep: null, source: 'transcripts' });
  assert.deepEqual(result.rejections.overall, { reviews: 0, rejected: 0, rate: null, source: 'transcripts' });
  assert.deepEqual(result.pace, PACE);
});

test('the text report names the divisor of cached reads per step, the source of each rate, and the pace', async (t) => {
  const h = home(t);
  transcriptHistory(h);
  const text = ok(await report(h, WINDOW));
  assert.match(text, /opus-implementer\s+opus\s+6 runs/);
  assert.match(text, /\/ 2 approvals after implementer work, from transcripts/);
  assert.match(text, /overall\s+60% \(3 of 5 reviews, from transcripts\)/);
  assert.match(text, /after a retry\s+n\/a/);
  assert.match(text, /single run over 100 turns\s+100% \(1 of 1 reviews, from transcripts\)/);
  assert.ok(text.includes(`claude: ${JSON.stringify(PACE.claude)}`), text);
  assert.ok(text.includes(`codex: ${JSON.stringify(PACE.codex)}`), text);
});

test('a missing or failing pace script prints pace: unavailable and still exits 0', async (t) => {
  const h = home(t);
  for (const pace of [path.join(h, 'no-such-script.sh'), paceScript(h, 'exit 1'), paceScript(h, 'echo not json')]) {
    assert.match(ok(await report(h, WINDOW, { pace })), /^pace: unavailable$/m);
    assert.equal((await reportJson(h, WINDOW, { pace })).pace, null);
  }
});

test('a date that is not YYYY-MM-DD, or a window that ends before it starts, exits 2', async (t) => {
  const h = home(t);
  for (const args of [['--since', '5 Nov'], ['--until', '2026-02-30'], ['--since', '2026-12-05', '--until', '2026-12-01']]) {
    const ran = await report(h, args);
    assert.equal(ran.status, 2, `${args.join(' ')}: ${ran.stdout}${ran.stderr}`);
  }
});

const OPUS = 'claude-opus-5-5';
const SONNET = 'claude-sonnet-5-5';
const HAIKU = 'claude-haiku-5-5';
const MILLION = 1_000_000;
const MINUTE = 60_000;
const APP = 'github.com/owner/app';
const atMinute = (minute: number): string => new Date(IN_WINDOW.getTime() + minute * MINUTE).toISOString();

const assertUsd = (actual: number, expected: number, what: string): void => assert.ok(Math.abs(actual - expected) < 1e-9, `${what}: ${actual}, not ${expected}`);
const NO_TOKENS = { input: 0, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 };

test('a message is priced per million tokens of its model, cache writes at 1.25x input for 5 minutes and 2x for 1 hour', () => {
  const all = { input: MILLION, output: MILLION, cacheRead: MILLION, cacheWrite5m: MILLION, cacheWrite1h: MILLION };
  assertUsd(usdCost(OPUS, all) ?? NaN, 4 + 20 + 0.2 + 5 + 8, 'opus');
  assertUsd(usdCost(`${SONNET}-20261101`, all) ?? NaN, 2 + 10 + 0.1 + 2.5 + 4, 'a date-suffixed sonnet id');
  assertUsd(usdCost('claude-fable-5-2', all) ?? NaN, 8 + 40 + 0.2 + 10 + 16, 'fable');
  assertUsd(usdCost(HAIKU, all) ?? NaN, 5 * (0.1 + 0.5 + 0.01 + 0.125 + 0.2), 'haiku over 100,000 prompt tokens');
  assert.equal(usdCost('gpt-6.2-sol', all), undefined, 'a model not in the table has no price');
  assert.equal(usdCost('claude-opus-5-50', all), undefined, 'a prefix matches whole parts of the id only');
});

test('every haiku rate is 5x for a message whose prompt, input with cache reads and writes, exceeds 100,000 tokens', () => {
  assertUsd(usdCost(HAIKU, { ...NO_TOKENS, input: 100_000, output: 1_000 }) ?? NaN, (100_000 * 0.1 + 1_000 * 0.5) / MILLION, 'a prompt of exactly 100,000');
  const over = { input: 40_000, output: 1_000, cacheRead: 50_000, cacheWrite5m: 10_000, cacheWrite1h: 1 };
  const plain = (40_000 * 0.1 + 1_000 * 0.5 + 50_000 * 0.01 + 10_000 * 0.125 + 1 * 0.2) / MILLION;
  assertUsd(usdCost(HAIKU, over) ?? NaN, 5 * plain, 'a prompt of 100,001');
  assertUsd(usdCost(OPUS, { ...NO_TOKENS, input: 200_000 }) ?? NaN, 0.8, 'no other model has the long-prompt rate');
});

type Usage = Record<string, number | Record<string, number>>;
type Reply = { id?: string; model?: string; usage?: Usage; content?: Line[] };

let replies = 0;
const reply = (minute: number, { id = `msg-${(replies += 1)}`, model = OPUS, usage = { input_tokens: 0 }, content = [] }: Reply = {}): Line => ({
  type: 'assistant',
  timestamp: atMinute(minute),
  message: { id, model, role: 'assistant', usage, content },
});
const asking = (minute: number, toolId: string): Line => reply(minute, { content: [{ type: 'tool_use', id: toolId, name: 'AskUserQuestion', input: {} }] });
const usingTool = (minute: number, toolId: string): Line => reply(minute, { content: [{ type: 'tool_use', id: toolId, name: 'Bash', input: {} }] });
const operator = (minute: number, text = 'go on'): Line => ({ type: 'user', timestamp: atMinute(minute), message: { role: 'user', content: text } });
const injected = (minute: number): Line => ({ type: 'user', isMeta: true, timestamp: atMinute(minute), message: { role: 'user', content: '<system-reminder>' } });
const toolResult = (minute: number, toolId: string): Line => ({
  type: 'user',
  timestamp: atMinute(minute),
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolId, content: 'ok' }] },
});

/** A main session transcript ~/.claude/projects/proj/<id>.jsonl, each entry run in `cwd`. */
function mainSession(h: string, id: string, lines: Line[], cwd = '/somewhere/else'): void {
  const folder = path.join(h, '.claude/projects/proj');
  mkdirSync(folder, { recursive: true });
  writeFileSync(path.join(folder, `${id}.jsonl`), lines.map((line) => JSON.stringify({ cwd, sessionId: id, ...line })).join('\n') + '\n');
}

/** A memory store with the active task `slug` of worktree `worktree`, and `events` on its meter. */
function withTask(h: string, slug: string, worktree: string, events: MeterEvent[] = [], store = memoryStore({ home: h })): LedgerStore {
  assert.ok(store.active.create(APP, slug, ledgerText({ slug, main: '/repos/app', worktree })));
  if (events.length > 0) store.meter.append(APP, slug, events);
  return store;
}
const stage = (session: string): MeterEvent => ({ kind: 'stage', at: atMinute(0), stage: 'build', outcome: 'pass', session });

test('a lane is priced from message.usage: the 5m and 1h write split when given, else cache_creation_input_tokens as 5m writes', async (t) => {
  const h = home(t);
  mainSession(h, 'split', [
    operator(0),
    reply(1, { usage: { input_tokens: MILLION, cache_creation_input_tokens: 2 * MILLION, cache_creation: { ephemeral_5m_input_tokens: MILLION, ephemeral_1h_input_tokens: MILLION } } }),
  ]);
  mainSession(h, 'legacy', [operator(0), reply(2, { model: `${SONNET}-20261101`, usage: { cache_creation_input_tokens: MILLION, output_tokens: MILLION } })]);

  const { lanes, unpricedModels } = await reportJson(h);
  assert.deepEqual(
    lanes.map(({ agent, model, runs }) => [agent, model, runs]),
    [
      ['orchestrator', OPUS, 1],
      ['orchestrator', `${SONNET}-20261101`, 1],
    ],
  );
  assertUsd(lanes[0].costUsd, 4 + 5 + 8, 'the split, not cache_creation_input_tokens');
  assertUsd(lanes[1].costUsd, 2.5 + 10, 'unsplit writes as 5m writes');
  assert.deepEqual(unpricedModels, []);
});

test('a message counts once however many content lines repeat its usage, and only inside the window', async (t) => {
  const h = home(t);
  const usage = { input_tokens: MILLION };
  mainSession(h, 'repeated', [
    { type: 'assistant', timestamp: '2026-11-01T12:00:00.000Z', message: { id: 'old', model: OPUS, usage, content: [] } },
    operator(0),
    reply(1, { id: 'one', usage, content: [{ type: 'thinking', thinking: '...' }] }),
    reply(1, { id: 'one', usage, content: [{ type: 'text', text: 'Reading.' }] }),
    reply(1, { id: 'one', usage, content: [{ type: 'tool_use', id: 't1', name: 'Read', input: {} }] }),
  ]);
  const [lane] = (await reportJson(h)).lanes;
  assertUsd(lane.costUsd, 4, 'one message of 1M input tokens');
});

test('a lane counts as turns the API calls of its runs in the window, once per message id, and the text report shows them', async (t) => {
  const h = home(t);
  const usage = { input_tokens: 1 };
  mainSession(h, 'turns', [
    { type: 'assistant', timestamp: '2026-11-01T12:00:00.000Z', message: { id: 'old', model: OPUS, usage, content: [] } },
    operator(0),
    reply(1, { id: 'first', usage, content: [{ type: 'thinking', thinking: '...' }] }),
    reply(1, { id: 'first', usage, content: [{ type: 'tool_use', id: 't1', name: 'Read', input: {} }] }),
    toolResult(2, 't1'),
    reply(3, { id: 'second', usage }),
    reply(4, { id: 'synthetic', model: '<synthetic>', usage: { input_tokens: 0 } }),
  ]);
  subagent(h, { session: 'turns', id: 'run', agentType: 'runner', model: 'sonnet', mtime: IN_WINDOW, lines: [reply(10, { model: SONNET, usage })] });

  const { lanes } = await reportJson(h);
  assert.deepEqual(
    lanes.map(({ agent, turns }) => [agent, turns]),
    [
      ['orchestrator', 2],
      ['runner', 1],
    ],
    'the repeated id once, the call before the window and the synthetic one that used no tokens not at all',
  );
  const text = ok(await report(h, WINDOW));
  assert.match(text, /^ {2}orchestrator\s+claude-opus-5-5\s+1 run\s+2 turns\s+\$/m);
  assert.match(text, /^ {2}runner\s+claude-sonnet\S*\s+1 run\s+1 turn\s+\$/m);
});

test('an unpriced model reports its tokens and no cost, and the text report names it', async (t) => {
  const h = home(t);
  mainSession(h, 'unknown', [operator(0), reply(1, { model: 'claude-mystery-9', usage: { input_tokens: 300_000, output_tokens: 100_000 } }), reply(2, { usage: { input_tokens: MILLION } })]);

  const { lanes, unpricedModels } = await reportJson(h);
  assert.deepEqual(unpricedModels, ['claude-mystery-9']);
  assert.equal(lanes.length, 1, 'one session is one run, of the model it ends on');
  assertUsd(lanes[0].costUsd, 4, 'the priced message only');
  assert.equal(lanes[0].unpricedTokens, 400_000);
  assert.match(ok(await report(h, WINDOW)), /^Unpriced models: claude-mystery-9$/m);
});

test('operator wait runs from an AskUserQuestion to its answer and from the end of a turn to the next operator message; agent time is the rest', async (t) => {
  const h = home(t);
  const store = withTask(h, 'timed', '/w/timed');
  mainSession(
    h,
    'timed-session',
    [
      operator(0),
      reply(1),
      asking(2, 'q1'),
      toolResult(5, 'q1'),
      reply(6),
      injected(8),
      operator(10),
      usingTool(12, 't1'),
      toolResult(13, 't1'),
      reply(14),
      asking(20, 'q2'),
      toolResult(22, 'q2'),
      operator(25, 'No, do this instead.'),
      reply(26),
    ],
    '/w/timed',
  );

  const { tasks, lanes } = await reportJson(h, WINDOW, { store });
  assert.equal(tasks[0].operatorWaitMs, (3 + 4 + 5) * MINUTE, 'q1 3m, from minute 6 to 10, then from 20 to 25 counted once');
  assert.equal(tasks[0].agentMs, (26 - 12) * MINUTE);
  assert.deepEqual([lanes[0].agent, lanes[0].timeMs], ['orchestrator', 14 * MINUTE]);
});

test('a task takes the sessions its meter names, else those run in its worktree or below it, with their subagents', async (t) => {
  const h = home(t);
  const store = withTask(h, 'metered', '/w/metered', [stage('s-meter')]);
  withTask(h, 'fallback', '/w/fallback', [], store);
  withTask(h, 'idle', '/w/idle', [], store);
  mainSession(h, 's-meter', [operator(0), reply(1, { usage: { input_tokens: MILLION } }), reply(2)], '/w/fallback-2');
  subagent(h, {
    session: 's-meter',
    id: 'impl',
    agentType: 'opus-implementer',
    model: 'sonnet',
    mtime: IN_WINDOW,
    lines: [reply(10, { model: SONNET, usage: { input_tokens: 1 } }), reply(40, { model: SONNET, usage: { output_tokens: MILLION } })],
  });
  mainSession(h, 's-exact', [operator(0), reply(1, { usage: { input_tokens: MILLION } })], '/w/fallback');
  mainSession(h, 's-inside', [operator(0), reply(1, { usage: { output_tokens: MILLION } })], '/w/fallback/tools');
  mainSession(h, 's-sibling', [operator(0), reply(1, { usage: { input_tokens: 25 * MILLION } })], '/w/fallback-2');

  const { tasks, lanes } = await reportJson(h, WINDOW, { store });
  assert.deepEqual(
    tasks.map(({ slug, repo, source }) => [slug, repo, source.sessions]),
    [
      ['fallback', APP, 'transcripts'],
      ['metered', APP, 'meter'],
    ],
  );
  assertUsd(tasks[0].costUsd, 4 + 20, 'the sessions in /w/fallback and below it, not /w/fallback-2');
  assertUsd(tasks[1].costUsd, 4 + 10 + 2 / MILLION, 'its main session and its subagent');
  assert.equal(tasks[1].agentMs, 2 * MINUTE, 'the subagent runs inside the main session, so its time is not added');
  const implementer = lanes.find(({ agent }) => agent === 'opus-implementer');
  assert.deepEqual(implementer && [implementer.model, implementer.runs, implementer.timeMs], [SONNET, 1, 30 * MINUTE]);
  assert.equal(lanes.filter(({ agent }) => agent === 'orchestrator').reduce((runs, lane) => runs + lane.runs, 0), 4, 'every main session is a run');
});

test('without a meter, a session belongs only to the task with the deepest worktree that holds its first cwd', async (t) => {
  const h = home(t);
  const store = withTask(h, 'main-checkout', '/repos/app');
  withTask(h, 'linked', '/repos/app/.claude/worktrees/linked', [], store);
  const at = (minute: number, cwd: string): Line => ({ ...reply(minute, { usage: { input_tokens: MILLION } }), cwd });
  mainSession(h, 's-main', [operator(0), reply(1, { usage: { input_tokens: MILLION } })], '/repos/app/tools');
  mainSession(h, 's-linked', [operator(0), reply(1, { usage: { input_tokens: 2 * MILLION } })], '/repos/app/.claude/worktrees/linked/web');
  mainSession(h, 's-moved', [operator(0), at(1, '/repos/app/.claude/worktrees/linked'), at(2, '/repos/app')], '/repos/app/.claude/worktrees/linked');

  const { tasks } = await reportJson(h, WINDOW, { store });
  const cost = (slug: string): number | undefined => tasks.find((each) => each.slug === slug)?.costUsd;
  assertUsd(cost('main-checkout') ?? 0, 4, 's-main alone, not the sessions in the nested linked worktree');
  assertUsd(cost('linked') ?? 0, 8 + 8, 's-linked and s-moved, which starts in the linked worktree');
});

test('without a meter, a task does not take a session that another task’s meter names', async (t) => {
  const h = home(t);
  const store = withTask(h, 'metered', '/w/metered', [stage('s-named')]);
  withTask(h, 'fallback', '/w/fallback', [], store);
  mainSession(h, 's-named', [operator(0), reply(1, { usage: { input_tokens: MILLION } })], '/w/fallback');
  mainSession(h, 's-own', [operator(0), reply(1, { usage: { input_tokens: 2 * MILLION } })], '/w/fallback');

  const { tasks } = await reportJson(h, WINDOW, { store });
  const cost = (slug: string): number | undefined => tasks.find((each) => each.slug === slug)?.costUsd;
  assertUsd(cost('metered') ?? 0, 4, 'the session its meter names');
  assertUsd(cost('fallback') ?? 0, 8, 's-own alone');
});

test('a metered task also takes the sessions no meter names that it owns by worktree', async (t) => {
  const h = home(t);
  const store = withTask(h, 'metered', '/w/metered', [stage('s-named')]);
  mainSession(h, 's-named', [operator(0), reply(1, { usage: { input_tokens: MILLION } })]);
  mainSession(h, 's-unnamed', [operator(0), reply(1, { usage: { input_tokens: 2 * MILLION } })], '/w/metered/tools');

  const { tasks } = await reportJson(h, WINDOW, { store });
  assert.deepEqual(
    tasks.map(({ slug, source }) => [slug, source.sessions]),
    [['metered', 'meter+worktree']],
  );
  assertUsd(tasks[0].costUsd, 4 + 8, 's-named and s-unnamed');
  assert.match(ok(await report(h, WINDOW, { store })), /^ {2}metered\s.*sessions from meter and worktree, questions from transcripts$/m);
});

test('a metered task counts its meter questions and the AskUserQuestion calls of the sessions it owns by worktree', async (t) => {
  const h = home(t);
  const store = withTask(h, 'metered', '/w/metered', [
    { kind: 'question', at: atMinute(1), session: 's-named' },
    { kind: 'clear-point', at: atMinute(2), session: 's-named' },
  ]);
  mainSession(h, 's-named', [operator(0), asking(1, 'q0'), toolResult(2, 'q0'), reply(3)]);
  mainSession(h, 's-unnamed', [operator(0), asking(1, 'q1'), toolResult(2, 'q1'), asking(3, 'q2'), toolResult(4, 'q2'), reply(5)], '/w/metered');

  const { tasks } = await reportJson(h, WINDOW, { store });
  assert.deepEqual(
    tasks.map(({ questions, clearPoints, source }) => [questions, clearPoints, source]),
    [[1 + 2, 1, { sessions: 'meter+worktree', questions: 'meter+worktree' }]],
  );
});

test('a sidechain user entry is subagent traffic: it neither ends the operator wait nor answers a question', async (t) => {
  const h = home(t);
  const store = withTask(h, 'sidechain', '/w/sidechain');
  const sidechain = (line: Line): Line => ({ ...line, isSidechain: true });
  mainSession(
    h,
    's-sidechain',
    [operator(0), reply(1), sidechain(operator(3, 'subagent prompt')), operator(10), asking(11, 'q1'), sidechain(toolResult(12, 'q1')), toolResult(15, 'q1'), reply(16)],
    '/w/sidechain',
  );

  const { tasks } = await reportJson(h, WINDOW, { store });
  assert.equal(tasks[0].operatorWaitMs, (9 + 4) * MINUTE, 'from minute 1 to 10, and from the question at 11 to its answer at 15');
});

test('a sidechain assistant entry neither ends a turn nor asks the operator, but its cost counts', async (t) => {
  const h = home(t);
  const store = withTask(h, 'sidechain', '/w/sidechain');
  const sidechain = (line: Line): Line => ({ ...line, isSidechain: true });
  mainSession(
    h,
    's-sidechain',
    [operator(0), reply(1), sidechain(reply(3, { usage: { input_tokens: MILLION } })), sidechain(asking(4, 'qs')), sidechain(toolResult(5, 'qs')), operator(10), reply(11)],
    '/w/sidechain',
  );

  const { tasks } = await reportJson(h, WINDOW, { store });
  assert.deepEqual([tasks[0].operatorWaitMs, tasks[0].questions], [9 * MINUTE, 0], 'from minute 1 to 10, with no question');
  assertUsd(tasks[0].costUsd, 4, 'the sidechain reply');
});

test("questions and clear points come from the task's meter in the window, else from AskUserQuestion calls with clear points unknown", async (t) => {
  const h = home(t);
  const question = (at: string): MeterEvent => ({ kind: 'question', at, session: 's-meter' });
  const store = withTask(h, 'metered', '/w/metered', [
    question(atMinute(1)),
    question(atMinute(3)),
    question('2026-11-01T12:00:00.000Z'),
    { kind: 'clear-point', at: atMinute(4), session: 's-meter' },
  ]);
  withTask(h, 'asked', '/w/asked', [], store);
  mainSession(h, 's-meter', [operator(0), asking(1, 'q0'), toolResult(2, 'q0'), reply(3)]);
  mainSession(h, 's-asked', [operator(0), asking(1, 'q1'), toolResult(3, 'q1'), asking(4, 'q2'), toolResult(5, 'q2'), reply(6)], '/w/asked');

  const { tasks } = await reportJson(h, WINDOW, { store });
  const counts = (slug: string): unknown[] => {
    const row = tasks.find((each) => each.slug === slug);
    return [row?.questions, row?.clearPoints, row?.source];
  };
  assert.deepEqual(counts('metered'), [2, 1, { sessions: 'meter', questions: 'meter' }]);
  assert.deepEqual(counts('asked'), [2, null, { sessions: 'transcripts', questions: 'transcripts' }]);

  const text = ok(await report(h, WINDOW, { store }));
  assert.match(text, /^Cost and time per task$/m);
  assert.match(text, /^ {2}asked\s+\$0\.00\s+agent 3m\s+operator 3m\s+2 questions\s+— clear points\s+sessions and questions from transcripts$/m);
  assert.match(text, /^ {2}metered\s+\$0\.00\s+agent 2m\s+operator 1m\s+2 questions\s+1 clear point\s+sessions and questions from meter$/m);
  assert.match(text, /^Cost and time per lane$/m);
  assert.match(text, /^ {2}orchestrator\s+claude-opus-5-5\s+2 runs\s+0 turns\s+\$0\.00\s+5m$/m);
});

test('a task takes a session its meter names by a session event alone, one that started outside its worktree and moved in later', async (t) => {
  const h = home(t);
  const store = withTask(h, 'late', '/w/late', [{ kind: 'session', at: atMinute(2), session: 's-late' }]);
  const inWorktree = (line: Line): Line => ({ ...line, cwd: '/w/late' });
  mainSession(h, 's-late', [operator(0), reply(1), inWorktree(asking(2, 'q0')), inWorktree(toolResult(3, 'q0')), inWorktree(reply(4, { usage: { input_tokens: MILLION } }))]);

  const { tasks } = await reportJson(h, WINDOW, { store });
  assert.deepEqual(
    tasks.map(({ slug, questions, clearPoints, source }) => [slug, questions, clearPoints, source]),
    [['late', 1, null, { sessions: 'meter', questions: 'transcripts' }]],
    'a session event is no question, so the questions still come from the transcripts',
  );
  assertUsd(tasks[0].costUsd, 4, "the session's cost");
});

test('session events count as neither questions nor clear points of a task whose meter has both', async (t) => {
  const h = home(t);
  const store = withTask(h, 'metered', '/w/metered', [
    { kind: 'session', at: atMinute(0), session: 's-meter' },
    { kind: 'question', at: atMinute(1), session: 's-meter' },
    { kind: 'clear-point', at: atMinute(2), session: 's-meter' },
    { kind: 'session', at: atMinute(3), session: 's-other' },
  ]);
  mainSession(h, 's-meter', [operator(0), asking(1, 'q0'), toolResult(2, 'q0'), reply(3)]);
  mainSession(h, 's-other', [operator(0), reply(1)]);

  const { tasks } = await reportJson(h, WINDOW, { store });
  assert.deepEqual(
    tasks.map(({ questions, clearPoints, source }) => [questions, clearPoints, source]),
    [[1, 1, { sessions: 'meter', questions: 'meter' }]],
  );
});

test('the text report shows none for empty cost sections, and costs and times in dollars, hours and minutes', async (t) => {
  const h = home(t);
  assert.match(ok(await report(h, WINDOW)), /^Cost and time per task\n {2}none\n\nCost and time per lane\n {2}none$/m);
  mainSession(h, 'long', [operator(0), reply(1, { usage: { input_tokens: 3_087_500 } }), reply(125)]);
  assert.match(ok(await report(h, WINDOW)), /^ {2}orchestrator\s+claude-opus-5-5\s+1 run\s+1 turn\s+\$12\.35\s+2h 05m$/m);
});
