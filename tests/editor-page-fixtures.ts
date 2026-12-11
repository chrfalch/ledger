import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { shownRecord } from '../tools/ledger/show.js';
import type { TaskStatus } from '../tools/ledger/tasks.js';
import { startServer, type CliInput, type CliKind, type CliRun, type LedgerServer } from '../tools/ledger/serve.js';
import { pageBuilder } from '../tools/ledger/web-build.js';

export const REPO_KEY = 'github.com/me/app';
export const MAIN = '/repos/app';
/** A task as the server's writes name it: by its main checkout. */
export const ref = (slug: string): string => `${slug}@${MAIN}`;

type TaskRecord = NonNullable<ReturnType<typeof shownRecord>>;
/** A record as the fake store keeps it: its entries unnumbered, numbered as `ledger show` numbers them when shown. */
type Stored = Omit<TaskRecord, 'decisions' | 'constraints' | 'questions' | 'notes'> & {
  decisions: { text: string; reason?: string; tag?: string }[];
  constraints: { text: string; source?: string }[];
  questions: { text: string; id: number }[];
  notes: { text: string; removable: boolean }[];
};
type Row = Record<string, unknown> & { slug: string; status: string };

export type Call = { args: string[]; kind: CliKind; stdin?: string; cwd?: string };

const row = (slug: string, status: string, more: Partial<Row> = {}): Row => ({
  slug,
  repo: REPO_KEY,
  main: MAIN,
  status,
  place: status === 'backlog' ? 'backlog' : 'active',
  branch: status === 'backlog' ? '' : slug,
  labels: [],
  updated: '2026-12-01T10:00:00.000Z',
  goal: '',
  next: '',
  current: null,
  ...more,
});

const blankRecord = (status: TaskStatus, goal: string): Stored => ({
  goal,
  kind: null,
  status,
  labels: [],
  requires: [],
  next: null,
  decisions: [],
  constraints: [],
  questions: [],
  notes: [],
  parkedReason: null,
  blockedOn: null,
});

const json = (value: unknown, code = 0): CliRun => ({ code, stdout: JSON.stringify(value), stderr: '' });

/** The value of `--name=value` in `args`, before any `--`. */
const option = (args: readonly string[], name: string): string | undefined => {
  const end = args.includes('--') ? args.indexOf('--') : args.length;
  return args
    .slice(0, end)
    .find((arg) => arg.startsWith(`--${name}=`))
    ?.slice(name.length + 3);
};
const afterDashes = (args: readonly string[]): string[] => (args.includes('--') ? args.slice(args.indexOf('--') + 1) : []);
const slugOf = (taskRef: string): string => taskRef.split('@')[0] ?? taskRef;

/**
 * A fake ledger CLI with two tasks of one repo: fix-login, active, and tidy-docs, in the backlog. It answers list and
 * show from what it holds, applies each write the page sends to it, as the real CLI would, and then tells the server
 * the store changed, so the page gets a snapshot. `answer` can answer a command first, as a refusal does.
 */
export function editorRunner({ answer }: { answer?: (args: string[]) => CliRun | undefined } = {}) {
  const rows = new Map<string, Row>([
    ['fix-login', row('fix-login', 'active', { labels: ['ios', 'stale'], goal: 'Users cannot log in.', next: 'Find the cause.' })],
    ['tidy-docs', row('tidy-docs', 'backlog', { goal: 'Tidy the docs.' })],
  ]);
  const records = new Map<string, Stored>([
    [
      'fix-login',
      {
        ...blankRecord('active', 'Users cannot log in.'),
        kind: 'code',
        labels: ['ios', 'stale'],
        next: 'Find the cause.',
        decisions: [{ text: 'Keep the old token format.', reason: 'clients cache it', tag: 'observed' }],
        constraints: [{ text: 'The port is fixed.', source: 'the operator' }],
        notes: [
          { text: 'Seen on the login page.', removable: true },
          { text: '## Copied heading', removable: false },
        ],
      },
    ],
    ['tidy-docs', blankRecord('backlog', 'Tidy the docs.')],
  ]);
  const calls: Call[] = [];
  const store = { changed: (): void => {} };

  const shown = (stored: Stored): TaskRecord => ({
    ...stored,
    decisions: stored.decisions.map((entry, index) => ({ ...entry, number: index + 1 })),
    constraints: stored.constraints.map((entry, index) => ({ ...entry, number: index + 1 })),
    questions: stored.questions.map((entry, index) => ({ ...entry, number: index + 1 })),
    notes: stored.notes.map((entry, index) => ({ ...entry, number: index + 1 })),
  });

  const setStatus = (slug: string, status: TaskStatus, hold: Pick<Stored, 'parkedReason' | 'blockedOn'>): void => {
    const record = records.get(slug);
    const listed = rows.get(slug);
    if (record) Object.assign(record, { status, ...hold });
    if (listed) listed.status = status;
  };

  const applyNotes = (record: Stored, items: string[][]): void => {
    for (const item of items) {
      const [word, ...rest] = item;
      const [text = ''] = afterDashes(rest);
      if (word === 'remove') {
        const [section, number] = rest;
        const list = { decision: record.decisions, constraint: record.constraints, question: record.questions, note: record.notes }[section ?? ''];
        list?.splice(Number(number) - 1, 1);
      } else if (word === 'note') record.notes.push({ text, removable: true });
      else if (word === 'question') record.questions.push({ text, id: record.questions.length + 1 });
      else if (word === 'decide') record.decisions.push({ text, reason: option(rest, 'because'), tag: option(rest, 'tag') });
      else if (word === 'constraint') record.constraints.push({ text, source: option(rest, 'source') });
      else if (word === 'next') record.next = text;
    }
  };

  const apply = (args: string[], stdin: string | undefined): void => {
    const [first, second, third] = args;
    const words = afterDashes(args);
    const record = (taskRef: string | undefined) => records.get(slugOf(taskRef ?? ''));
    if (first === 'task' && second === 'new') {
      const [slug = ''] = words;
      const labels = args.filter((arg) => arg.startsWith('--label=')).map((arg) => arg.slice('--label='.length));
      rows.set(slug, row(slug, 'backlog', { goal: option(args, 'goal') ?? '', labels }));
      records.set(slug, { ...blankRecord('backlog', option(args, 'goal') ?? ''), labels });
    } else if (first === 'task' && second === 'discard') {
      rows.delete(words[0] ?? '');
      records.delete(words[0] ?? '');
    } else if (first === 'task' && second === 'edit') {
      const target = record(words[0]);
      if (target) Object.assign(target, { goal: option(args, 'goal') ?? target.goal, kind: option(args, 'kind') ?? target.kind });
    } else if (first === 'task' && second === 'park') setStatus(slugOf(words[0] ?? ''), 'parked', { parkedReason: option(args, 'reason') ?? '', blockedOn: null });
    else if (first === 'task' && second === 'block') setStatus(slugOf(words[0] ?? ''), 'blocked', { parkedReason: null, blockedOn: option(args, 'on') ?? '' });
    else if (first === 'task' && (second === 'unpark' || second === 'unblock')) setStatus(slugOf(words[0] ?? ''), 'active', { parkedReason: null, blockedOn: null });
    else if (first === 'notes' && second === 'label') {
      const target = record(option(args, 'task'));
      if (target) target.labels = third === 'add' ? [...new Set([...target.labels, ...words])] : target.labels.filter((label) => !words.includes(label));
    } else if (first === 'notes' && second === 'batch') {
      const target = record(option(args, 'task'));
      if (target) applyNotes(target, JSON.parse(stdin ?? '[]') as string[][]);
    }
  };

  const run = async (args: string[], _signal: AbortSignal, kind: CliKind, input?: CliInput): Promise<CliRun> => {
    calls.push({ args, kind, ...(input?.stdin === undefined ? {} : { stdin: input.stdin }), ...(input?.cwd === undefined ? {} : { cwd: input.cwd }) });
    const given = answer?.(args);
    if (given !== undefined) return given;
    if (args[0] === 'list') return json({ ok: true, tasks: [...rows.values()], labelColours: {} });
    if (args[0] === 'show') {
      const slug = args.at(-1) ?? '';
      const stored = records.get(slug);
      if (!rows.has(slug)) return json({ ok: false, error: `No task named ${slug}.` }, 1);
      return json({ ok: true, repo: REPO_KEY, name: slug, location: `/store/${slug}.md`, text: `# ${slug}\n`, record: stored ? shown(stored) : null });
    }
    if (kind === 'write') {
      apply(args, input?.stdin);
      setTimeout(() => store.changed(), 0);
    }
    return json({ ok: true });
  };
  return Object.assign(run, {
    calls,
    store,
    records,
    /** The command lines of the writes run so far. */
    writes: () => calls.filter((call) => call.kind === 'write').map((call) => call.args),
    /** The last write run, with its input; a list read follows each write, so the last call is no write. */
    lastWrite: () => calls.filter((call) => call.kind === 'write').at(-1),
  });
}

export type EditorRunner = ReturnType<typeof editorRunner>;

/** Builds the page once per change of its sources, in a cache the runs share, as `ledger serve` builds it on first request. */
export const editorPage = pageBuilder({ cache: path.join(tmpdir(), 'ledger-editor-page'), print: () => {}, env: process.env });

/** `ledger serve` with the built page, serving `run`'s tasks, whose boards follow each write of `run` within about 20 ms. */
export async function editorServer(run: EditorRunner, home = mkdtempSync(path.join(tmpdir(), 'ledger-editor-'))): Promise<LedgerServer> {
  return startServer({
    port: 0,
    lockPath: path.join(home, '.claude', 'ledger-server.lock'),
    run,
    webDist: editorPage,
    changes: {
      storePaths: ['/store'],
      print: () => {},
      gh: async () => ({ state: 'OPEN', mergedAt: null }),
      watchPath: (_target, onChange) => {
        run.store.changed = () => onChange();
        return { close: () => {} };
      },
      debounceMs: 20,
      pullEveryMs: 24 * 60 * 60_000,
      prEveryMs: 24 * 60 * 60_000,
      boardSources: async () => ({ defaultBranch: 'main' }),
    },
  });
}
