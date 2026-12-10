import { buildBoards, type BoardRow, type TaskBoard } from '../../tools/ledger/board.ts';

export const REPO_KEY = 'github.com/acme/todo';
export const PARENT = 'todo-app';

export type Frame = { atMs: number; boards: Record<string, TaskBoard> };

/**
 * A message of the Claude Code session that drives the graph: what the operator types, what the agent says, a shell
 * command it runs, with one command a line, the command's output, or a helper agent's result.
 */
export type LogLine =
  | { kind: 'prompt' | 'agent' | 'cmd' | 'out'; text: string }
  | { kind: 'helper'; helper: string; text: string; ok: boolean };
export type LogEntry = LogLine & { atMs: number };

/** The rows the terminal panel shows, and the characters a row holds. */
export const TERMINAL_ROWS = 14;
export const TERMINAL_COLUMNS = 101;

export type SpanStyle = 'prompt' | 'mark' | 'tool' | 'bold' | 'dim' | 'elbow' | 'helper' | 'ok' | 'fail';
export type Span = { text: string; style?: SpanStyle };
/** `typed` rows type out their last span; `tint` shades a test run's result, as the README's terminal does. */
export type TerminalRow = { spans: Span[]; typed?: true; tint?: 'ok' | 'fail' };

/** A log line as Claude Code prints it: a command of several lines, or output, continues on rows indented under its first. */
export function terminalRows(line: LogLine): TerminalRow[] {
  const lines = line.text.split('\n');
  switch (line.kind) {
    case 'prompt':
      return [{ spans: [{ text: '❯ ', style: 'prompt' }, { text: line.text }], typed: true }];
    case 'agent':
      return [{ spans: [{ text: '● ', style: 'mark' }, { text: line.text }] }];
    case 'cmd':
      return lines.map((text, i) => ({
        spans: [
          ...(i === 0 ? [{ text: '● ', style: 'tool' as const }, { text: 'Bash', style: 'bold' as const }, { text: '(' }] : [{ text: ' '.repeat(7) }]),
          { text: i === lines.length - 1 ? `${text})` : text },
        ],
      }));
    case 'out':
      return lines.map((text, i) => ({ spans: [{ text: '  ' }, { text: i === 0 ? '⎿' : ' ', style: 'elbow' }, { text: `  ${text}`, style: 'dim' }] }));
    case 'helper':
      return [
        {
          spans: [{ text: line.ok ? '✓ ' : '✗ ', style: line.ok ? 'ok' : 'fail' }, { text: line.helper.padEnd(13), style: 'helper' }, { text: line.text }],
          ...(line.helper === 'tests' && { tint: line.ok ? 'ok' : 'fail' }),
        },
      ];
  }
}

type Child = { slug: string; goal: string; after: string[]; steps: string[]; stepMs: number };

// In planning order, which is also an order where each task comes after what it waits for.
const CHILDREN: Child[] = [
  { slug: 'data-model', goal: 'Store to-do items in a local database.', after: [], steps: ['Write the failing tests', 'Add the items table'], stepMs: 1700 },
  { slug: 'add-items', goal: 'Add a new to-do from a text box.', after: ['data-model'], steps: ['Write the failing tests', 'Build the input row'], stepMs: 1600 },
  { slug: 'due-dates', goal: 'Give each item an optional due date.', after: ['data-model'], steps: ['Write the failing tests', 'Add the date picker'], stepMs: 1700 },
  { slug: 'sync', goal: 'Keep the list in sync across devices.', after: ['data-model'], steps: ['Write the failing tests', 'Push changes to the server', 'Merge edits from other devices'], stepMs: 1400 },
  { slug: 'complete-items', goal: 'Tick items off and hide the finished ones.', after: ['add-items'], steps: ['Write the failing tests', 'Add the checkbox'], stepMs: 1400 },
  { slug: 'reminders', goal: 'Send a reminder when an item falls due.', after: ['due-dates'], steps: ['Write the failing tests', 'Schedule the notifications'], stepMs: 1400 },
  { slug: 'release', goal: 'Ship version 1.0 to the app stores.', after: ['complete-items', 'reminders', 'sync'], steps: ['Bump the version', 'Write the release notes'], stepMs: 1000 },
];

const PARENT_GOAL = 'Build a small to-do list app.';
const PARENT_STEPS = ['Split the app into child tasks', 'Work through the children'];
const FIRST_CHILD_MS = 2000;
const PLAN_EVERY_MS = 900;
const LAST_CHILD_MS = FIRST_CHILD_MS + (CHILDREN.length - 1) * PLAN_EVERY_MS;
/** From the last child planned to the work starting: the agent asks, and the operator types yes. */
const PLAN_PAUSE_MS = 2200;
/** From the tasks that can start being known to the agent asking ledger which they are. */
const READY_CHECK_MS = 300;
/** How long a task that can start waits to be picked up, and how far apart tasks that can start at once are. */
const PICKUP_MS = 800;
const STAGGER_MS = 800;
/** How long before its PR a task's review comes back. */
const REVIEWED_MS = 500;
const REVIEW_MS = 1400;
const PARENT_DONE_AFTER_MS = 800;
const FINAL_HOLD_MS = 3000;
const FIRST_PR = 12;

type Apply = (rows: Map<string, BoardRow>, prs: Map<string, string>, stamp: string) => void;
/** A change to the graph, the terminal line that goes with it, or both. */
type Event = { atMs: number; apply?: Apply; line?: LogLine };

const prUrl = (number: number) => `https://github.com/${REPO_KEY.replace('github.com/', '')}/pull/${number}`;
const sh = (...commands: string[]): LogLine => ({ kind: 'cmd', text: commands.join('\n') });
const say = (text: string): LogLine => ({ kind: 'agent', text });

const backlogRow = (slug: string, goal: string, after: string[], stamp: string, parent?: string): BoardRow => ({
  slug,
  repo: REPO_KEY,
  status: 'backlog',
  branch: slug,
  labels: [],
  updated: stamp,
  goal,
  next: '',
  current: null,
  dependsOn: after.map((dependency) => ({ slug: dependency, repo: REPO_KEY })),
  ...(parent === undefined ? {} : { parent: { slug: parent } }),
});

const working = (number: number, step: string) => ({ status: 'active', current: { number: String(number), step, status: 'in progress' } });

function change(slug: string, fields: Partial<BoardRow>): Apply {
  return (rows, _prs, stamp) => rows.set(slug, { ...rows.get(slug)!, ...fields, updated: stamp });
}

function retire(slug: string): Apply {
  // Ledger names an archived ledger by its date alone.
  return (rows, _prs, stamp) => rows.set(slug, { ...rows.get(slug)!, status: 'retired', archived: stamp.slice(0, 10), updated: stamp });
}

function planningEvents(): Event[] {
  return [
    {
      atMs: 0,
      apply: (rows, _prs, stamp) => rows.set(PARENT, { ...backlogRow(PARENT, PARENT_GOAL, [], stamp), ...working(1, PARENT_STEPS[0]), branch: '' }),
      line: { kind: 'prompt', text: 'Build me a small to-do list app. Split it into tasks and work through them.' },
    },
    { atMs: 0, line: sh(`ledger task new ${PARENT} --goal "${PARENT_GOAL}"`, `ledger go ${PARENT}`) },
    { atMs: 900, line: say(`I'll split it into ${CHILDREN.length} child tasks, each waiting for the tasks it builds on.`) },
    ...CHILDREN.map(({ slug, goal, after }, i): Event => ({
      atMs: FIRST_CHILD_MS + i * PLAN_EVERY_MS,
      apply: (rows, _prs, stamp) => rows.set(slug, backlogRow(slug, goal, after, stamp, PARENT)),
      line: sh(
        `ledger task new ${slug} --goal "${goal}"`,
        [`ledger tree add ${PARENT} ${slug}`, ...(after.length ? [`ledger tree depends ${slug} ${after.join(' ')}`] : [])].join(' && '),
      ),
    })),
    { atMs: LAST_CHILD_MS + 700, line: say('The plan is in the tree: data-model first, release last. Shall I start?') },
    { atMs: LAST_CHILD_MS + 1500, line: { kind: 'prompt', text: 'yes' } },
  ];
}

/**
 * Each child starts once all it waits for is done, works through its steps, opens a PR and retires when it merges.
 * Children that can start at the same moment are found with `ledger tree ready` and picked up a little apart.
 */
function implementationEvents(startMs: number): { events: Event[]; endMs: number } {
  const doneAt = new Map<string, number>();
  const events: Event[] = [
    {
      atMs: startMs,
      apply: change(PARENT, working(2, PARENT_STEPS[1])),
      line: sh(`ledger notes step 1 --status done --task ${PARENT}`),
    },
  ];
  const readyAt = new Map<number, string[]>();
  const opened: { atMs: number; slug: string }[] = [];
  for (const [i, { slug, after, steps, stepMs }] of CHILDREN.entries()) {
    const ready = Math.max(startMs, ...after.map((dependency) => doneAt.get(dependency)!));
    const together = readyAt.get(ready) ?? [];
    readyAt.set(ready, [...together, slug]);
    const start = ready + PICKUP_MS + together.length * STAGGER_MS;
    const prAt = start + steps.length * stepMs;
    steps.forEach((step, n) => events.push({ atMs: start + n * stepMs, apply: change(slug, working(n + 1, step)) }));
    events.push({ atMs: start, line: sh(`ledger go ${slug}`) });
    // The first task shows each helper at work; the rest only their review, so the terminal stays readable.
    if (i === 0)
      events.push(
        { atMs: start + stepMs, line: { kind: 'helper', helper: 'tests', text: `${slug}: 4 new tests fail, as they should`, ok: false } },
        { atMs: prAt - 2 * REVIEWED_MS, line: { kind: 'helper', helper: 'implementer', text: `${slug}: items table added, 4 tests pass`, ok: true } },
      );
    events.push({ atMs: prAt - REVIEWED_MS, line: { kind: 'helper', helper: 'reviewer', text: `${slug}: accepted`, ok: true } });
    opened.push({ atMs: prAt, slug });
    doneAt.set(slug, prAt + REVIEW_MS);
  }
  for (const [atMs, slugs] of readyAt)
    if (slugs.length > 1)
      events.push(
        { atMs: atMs + READY_CHECK_MS, line: sh(`ledger tree ready ${PARENT}`) },
        { atMs: atMs + READY_CHECK_MS, line: { kind: 'out', text: slugs.map((slug) => `${PARENT} ${slug}`).join('\n') } },
      );
  // PR numbers follow the order the PRs open in, as GitHub's would.
  opened.sort((a, b) => a.atMs - b.atMs);
  opened.forEach(({ atMs, slug }, i) => {
    const url = prUrl(FIRST_PR + i);
    const opens = change(slug, { pr: url });
    const merges = retire(slug);
    events.push({ atMs, apply: (rows, prs, stamp) => opens(rows, prs.set(url, 'OPEN'), stamp), line: sh(`gh pr create --fill --head ${slug}`, `ledger task pr ${url} --task ${slug}`) });
    events.push({ atMs: doneAt.get(slug)!, apply: (rows, prs, stamp) => merges(rows, prs.set(url, 'MERGED'), stamp), line: sh(`ledger task retire ${slug}`) });
  });
  const endMs = Math.max(...doneAt.values()) + PARENT_DONE_AFTER_MS;
  events.push(
    { atMs: endMs, apply: retire(PARENT), line: sh(`ledger task done ${PARENT}`, `ledger task retire ${PARENT}`) },
    { atMs: endMs + 600, line: say(`${PARENT} is done: ${CHILDREN.length} child tasks, ${CHILDREN.length} PRs merged.`) },
    { atMs: endMs + 1000, line: { kind: 'prompt', text: '' } },
  );
  return { events, endMs };
}

/**
 * The boards a scripted `ledger serve` sends while an agent plans the to-do app's child tasks and then works through
 * them, built by the real board code from the rows `ledger list` would give, and the session log that drives them;
 * `startMs` is the wall-clock time of frame 0.
 */
export function demoTimeline(startMs = Date.UTC(2026, 11, 10, 9)): { frames: Frame[]; durationMs: number; log: LogEntry[] } {
  const planning = planningEvents();
  const { events: implementation, endMs } = implementationEvents(LAST_CHILD_MS + PLAN_PAUSE_MS);
  // Stable, so lines at the same moment keep the order they were written in.
  const events = [...planning, ...implementation].sort((a, b) => a.atMs - b.atMs);
  const changes = events.filter((event): event is Event & { apply: Apply } => event.apply !== undefined);
  const rows = new Map<string, BoardRow>();
  const prs = new Map<string, string>();
  const frames: Frame[] = [];
  for (const [i, { atMs, apply }] of changes.entries()) {
    apply(rows, prs, new Date(startMs + atMs).toISOString());
    if (changes[i + 1]?.atMs === atMs) continue;
    const boards = buildBoards({
      tasks: [...rows.values()],
      repos: { [REPO_KEY]: { defaultBranch: 'main' } },
      prs: Object.fromEntries([...prs].map(([url, state]) => [url, { state }])),
    });
    frames.push({ atMs, boards });
  }
  const log = events.flatMap(({ atMs, line }) => (line ? [{ ...line, atMs }] : []));
  return { frames, durationMs: endMs + FINAL_HOLD_MS, log };
}
