import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileStore } from '../tools/ledger/file-store.js';
import { ledgerPaths } from '../tools/ledger/paths.js';
import { fakeClock, home, ledgerText, ok, runInProcessWith, type Ran } from './ledger-core-fixtures.js';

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
  pace: typeof PACE | null;
};

async function report(h: string, args: string[], { pace = paceScript(h), now = '2026-12-06T12:00:00Z' }: { pace?: string; now?: string } = {}): Promise<Ran> {
  return runInProcessWith(h, h, { clock: fakeClock(now), env: { LEDGER_USAGE_PACE_SCRIPT: pace } }, 'report', ...args);
}

async function reportJson(h: string, args: string[] = WINDOW, options?: { pace?: string; now?: string }): Promise<Report> {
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
  assert.deepEqual(Object.keys(result), ['ok', 'window', 'agents', 'cachedReadsPerAcceptedStep', 'rejections', 'pace']);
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
