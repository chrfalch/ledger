// Read-only baseline extras for a `ledger report --json` file: ledger notes call counts, PR size and group stats per task.
// Session-to-task mapping follows taskRows in tools/ledger/report.ts (meter-named sessions, else deepest worktree of the first cwd).
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { meterOf } from '../../tools/ledger/meter.js';
import { openToRead } from '../../tools/ledger/open-store.js';
import { ledgerPaths } from '../../tools/ledger/paths.js';
import { readStorage } from '../../tools/ledger/settings.js';
import { revivedFrom, storedTasks } from '../../tools/ledger/tasks.js';

const [reportPath, outPath] = process.argv.slice(2);
if (reportPath === undefined || outPath === undefined) {
  console.error('usage: npx tsx docs/freehand-baseline-2026-12/baseline-extra.ts <ledger report --json file> <output file>');
  process.exit(2);
}
type ReportTask = { slug: string; repo: string; costUsd: number; agentMs: number; operatorWaitMs: number; questions: number };
type ReportLane = { agent: string; model: string; runs: number; costUsd: number; timeMs: number };
const report = JSON.parse(readFileSync(reportPath, 'utf8')) as {
  window: { since: string; until: string };
  tasks: ReportTask[];
  lanes: ReportLane[];
};
const since = Date.parse(report.window.since);
const until = Date.parse(report.window.until);
const inWindow = (at: number): boolean => at >= since && at < until;
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const parse = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};
const list = (folder: string): string[] => {
  try {
    return readdirSync(folder).filter((name) => !name.startsWith('.')).sort();
  } catch {
    return [];
  }
};

type Transcript = { firstCwd?: string; active: boolean; commands: Map<string, string>; questions: Set<string> };
function readTranscript(file: string): Transcript {
  const result: Transcript = { active: false, commands: new Map(), questions: new Set() };
  try {
    if (statSync(file).mtimeMs < since) return result;
  } catch {
    return result;
  }
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const entry = parse(line);
    if (!isObject(entry) || !inWindow(Date.parse(typeof entry.timestamp === 'string' ? entry.timestamp : ''))) continue;
    result.active = true;
    if (result.firstCwd === undefined && typeof entry.cwd === 'string' && entry.cwd !== '') result.firstCwd = entry.cwd;
    if (entry.type !== 'assistant' || !isObject(entry.message) || !Array.isArray(entry.message.content)) continue;
    for (const part of entry.message.content) {
      if (isObject(part) && part.type === 'tool_use' && part.name === 'AskUserQuestion' && entry.isSidechain !== true && typeof part.id === 'string') result.questions.add(part.id);
      if (isObject(part) && part.type === 'tool_use' && part.name === 'Bash' && typeof part.id === 'string' && isObject(part.input) && typeof part.input.command === 'string')
        result.commands.set(part.id, part.input.command);
    }
  }
  return result;
}

type Session = { main?: Transcript; subagents: Transcript[] };
const projects = path.join(os.homedir(), '.claude/projects');
const sessions = new Map<string, Session>();
const sessionOf = (id: string): Session => {
  const session = sessions.get(id) ?? { subagents: [] };
  sessions.set(id, session);
  return session;
};
for (const project of list(projects)) {
  const folder = path.join(projects, project);
  for (const name of list(folder)) {
    if (name.endsWith('.jsonl')) sessionOf(name.slice(0, -6)).main = readTranscript(path.join(folder, name));
    const subagents = path.join(folder, name, 'subagents');
    if (existsSync(subagents))
      for (const file of list(subagents).filter((each) => each.endsWith('.meta.json')))
        sessionOf(name).subagents.push(readTranscript(path.join(subagents, `${file.slice(0, -'.meta.json'.length)}.jsonl`)));
  }
}

const store = openToRead(ledgerPaths(os.homedir()), readStorage(os.homedir()));
if (store === undefined) throw new Error('no ledger store');
const seen = new Set<string>();
const tasks = storedTasks(store).flatMap((task) => {
  const meterKey = JSON.stringify([task.currentRepo ?? task.repo, task.slug, revivedFrom(task) ?? null]);
  if (seen.has(meterKey)) return [];
  seen.add(meterKey);
  const ids = new Set(meterOf(store, task).flatMap(({ session }) => session ?? []));
  const { worktree } = task.ledger.location;
  const root = worktree !== undefined && path.isAbsolute(worktree) ? path.resolve(worktree) : undefined;
  return [{ task, ids, root }];
});
const metered = new Set(tasks.flatMap(({ ids }) => [...ids]));
const roots = tasks.flatMap(({ root }) => root ?? []);
const within = (root: string, cwd: string): boolean => cwd === root || cwd.startsWith(`${root}${path.sep}`);
const deepestRoot = (cwd: string): string | undefined => roots.filter((root) => within(root, cwd)).sort((a, b) => b.length - a.length)[0];
const ownerRoot = new Map<string, string | undefined>();
for (const [id, session] of sessions)
  if (!metered.has(id) && session.main?.active === true && session.main.firstCwd !== undefined) ownerRoot.set(id, deepestRoot(session.main.firstCwd));

const gh = (args: string[]): unknown => {
  const ran = spawnSync('gh', args, { encoding: 'utf8' });
  return ran.status === 0 ? parse(ran.stdout) : undefined;
};
type Pr = { url: string; additions: number; deletions: number };
const isPr = (value: unknown): value is Pr => isObject(value) && typeof value.url === 'string' && typeof value.additions === 'number' && typeof value.deletions === 'number';

const median = (values: number[]): number | null => {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};
const ratio = (a: number, b: number): number | null => (b === 0 ? null : a / b);

const rows = report.tasks.map((row) => {
  const matches = tasks.filter(({ task }) => task.slug === row.slug && `${task.currentRepo ?? task.repo}` === row.repo);
  const match = matches[0];
  const ids = match === undefined ? [] : [...sessions.keys()].filter((id) => match.ids.has(id) || (match.root !== undefined && ownerRoot.has(id) && ownerRoot.get(id) === match.root));
  const transcripts = ids.flatMap((id) => {
    const { main, subagents } = sessions.get(id)!;
    return [main, ...subagents].filter((each): each is Transcript => each?.active === true);
  });
  const commands = new Map(transcripts.flatMap(({ commands }) => [...commands]));
  const count = (pattern: RegExp): number => [...commands.values()].filter((command) => pattern.test(command)).length;
  // Only a ledger call at a command position that is not a help call: text in sed, python or PR bodies is not a write.
  const invoked = (sub: string): RegExp => new RegExp(`(^|[;&|\\n(]|\\bdo|\\bthen)\\s*(\\S*/)?ledger\\s+notes${sub}\\b(?![^;&|\\n]*--help)`, 'm');
  const notesCalls = count(invoked(''));
  const stageCalls = count(invoked('\\s+stage'));
  const stepCalls = count(invoked('\\s+step'));

  const location = match?.task.ledger.location;
  const ownerRepo = row.repo.replace(/^github\.com\//, '');
  const branch = location?.branch ?? row.slug;
  let pr: Pr | undefined;
  let prSource = 'none';
  if (location?.pr !== undefined) {
    const viewed = gh(['pr', 'view', location.pr, '--json', 'url,additions,deletions']);
    if (isPr(viewed)) [pr, prSource] = [viewed, 'ledger record pr field + gh pr view'];
  }
  if (pr === undefined) {
    const found = gh(['pr', 'list', '--repo', ownerRepo, '--head', branch, '--state', 'all', '--json', 'url,additions,deletions']);
    if (Array.isArray(found) && isPr(found[0])) [pr, prSource] = [found[0], `gh pr list --head ${branch}${location?.branch !== undefined ? ' (record branch)' : ' (slug as branch)'}${found.length > 1 ? `, ${found.length} PRs, first taken` : ''}`];
    else prSource = `none: record pr=${location?.pr ?? '-'}, gh pr list --repo ${ownerRepo} --head ${branch} found nothing`;
  }
  const linesChanged = pr === undefined ? null : pr.additions + pr.deletions;
  const size = linesChanged === null ? 'no-pr' : linesChanged < 100 ? 'small' : linesChanged <= 500 ? 'medium' : 'large';
  return {
    slug: row.slug,
    repo: row.repo,
    costUsd: row.costUsd,
    agentMs: row.agentMs,
    operatorWaitMs: row.operatorWaitMs,
    questions: row.questions,
    notesCalls,
    stageCalls,
    stepCalls,
    notesPerStage: ratio(notesCalls, stageCalls),
    notesPerStep: ratio(notesCalls, stepCalls),
    prUrl: pr?.url ?? null,
    linesChanged,
    size,
    prSource,
    mapping: { mainQuestions: ids.reduce((total, id) => total + (sessions.get(id)!.main?.questions.size ?? 0), 0), reportQuestions: row.questions, storeMatches: matches.length, sessions: ids.length, transcripts: transcripts.length, worktree: match?.root ?? null },
  };
});

type Row = (typeof rows)[number];
const metrics = ['costUsd', 'agentMs', 'operatorWaitMs', 'questions', 'notesCalls'] as const;
const group = (members: Row[]) => ({
  count: members.length,
  ...Object.fromEntries(metrics.map((key) => [key, { sum: members.reduce((total, each) => total + each[key], 0), median: median(members.map((each) => each[key])) }])),
  notesPerStage: { median: median(members.flatMap(({ notesPerStage }) => notesPerStage ?? [])) },
  notesPerStep: { median: median(members.flatMap(({ notesPerStep }) => notesPerStep ?? [])) },
});
const bySize = Object.fromEntries(['small', 'medium', 'large', 'no-pr'].map((size) => [size, group(rows.filter((each) => each.size === size))]));
const totalCost = report.lanes.reduce((total, { costUsd }) => total + costUsd, 0);
const totalTime = report.lanes.reduce((total, { timeMs }) => total + timeMs, 0);
const lanes = report.lanes.map(({ agent, model, runs, costUsd, timeMs }) => ({ agent, model, runs, costUsd, costShare: costUsd / totalCost, timeMs, timeShare: timeMs / totalTime }));

writeFileSync(outPath, `${JSON.stringify({ window: report.window, tasks: rows, bySize, overall: group(rows), lanes }, null, 2)}\n`);
store.close?.();
