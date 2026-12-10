import { buildBoards, type BoardRow, type TaskBoard } from '../../tools/ledger/board.ts';

export const REPO_KEY = 'github.com/acme/todo';
export const PARENT = 'todo-app';

export type Frame = { atMs: number; boards: Record<string, TaskBoard> };

type Child = { slug: string; goal: string; after: string[]; steps: string[]; stepMs: number };

// In planning order, which is also an order where each task comes after what it waits for.
const CHILDREN: Child[] = [
  { slug: 'data-model', goal: 'Store to-do items in a local database.', after: [], steps: ['Write the failing tests', 'Add the items table'], stepMs: 1200 },
  { slug: 'add-items', goal: 'Add a new to-do from a text box.', after: ['data-model'], steps: ['Write the failing tests', 'Build the input row'], stepMs: 1200 },
  { slug: 'due-dates', goal: 'Give each item an optional due date.', after: ['data-model'], steps: ['Write the failing tests', 'Add the date picker'], stepMs: 1300 },
  { slug: 'sync', goal: 'Keep the list in sync across devices.', after: ['data-model'], steps: ['Write the failing tests', 'Push changes to the server', 'Merge edits from other devices'], stepMs: 1600 },
  { slug: 'complete-items', goal: 'Tick items off and hide the finished ones.', after: ['add-items'], steps: ['Write the failing tests', 'Add the checkbox'], stepMs: 1100 },
  { slug: 'reminders', goal: 'Send a reminder when an item falls due.', after: ['due-dates'], steps: ['Write the failing tests', 'Schedule the notifications'], stepMs: 1100 },
  { slug: 'release', goal: 'Ship version 1.0 to the app stores.', after: ['complete-items', 'reminders', 'sync'], steps: ['Bump the version', 'Write the release notes'], stepMs: 1100 },
];

const PARENT_GOAL = 'Build a small to-do list app.';
const PARENT_STEPS = ['Split the app into child tasks', 'Work through the children'];
const FIRST_CHILD_MS = 1600;
const PLAN_EVERY_MS = 800;
const PLAN_PAUSE_MS = 1000;
/** How long a task that can start waits to be picked up. */
const PICKUP_MS = 400;
const REVIEW_MS = 1400;
const PARENT_DONE_AFTER_MS = 1000;
const FINAL_HOLD_MS = 3000;
const FIRST_PR = 12;

type Event = { atMs: number; apply: (rows: Map<string, BoardRow>, prs: Map<string, string>, stamp: string) => void };

const prUrl = (number: number) => `https://github.com/${REPO_KEY.replace('github.com/', '')}/pull/${number}`;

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

function change(slug: string, fields: Partial<BoardRow>): Event['apply'] {
  return (rows, _prs, stamp) => rows.set(slug, { ...rows.get(slug)!, ...fields, updated: stamp });
}

function retire(slug: string): Event['apply'] {
  // Ledger names an archived ledger by its date alone.
  return (rows, _prs, stamp) => rows.set(slug, { ...rows.get(slug)!, status: 'retired', archived: stamp.slice(0, 10), updated: stamp });
}

function planningEvents(): Event[] {
  const parent: Event = { atMs: 0, apply: (rows, _prs, stamp) => rows.set(PARENT, { ...backlogRow(PARENT, PARENT_GOAL, [], stamp), ...working(1, PARENT_STEPS[0]), branch: '' }) };
  const children = CHILDREN.map(({ slug, goal, after }, i): Event => ({
    atMs: FIRST_CHILD_MS + i * PLAN_EVERY_MS,
    apply: (rows, _prs, stamp) => rows.set(slug, backlogRow(slug, goal, after, stamp, PARENT)),
  }));
  return [parent, ...children];
}

/** Each child starts once all it waits for is done, works through its steps, opens a PR and retires when it merges. */
function implementationEvents(startMs: number): { events: Event[]; endMs: number } {
  const doneAt = new Map<string, number>();
  const events: Event[] = [{ atMs: startMs, apply: change(PARENT, working(2, PARENT_STEPS[1])) }];
  const opened: { atMs: number; slug: string }[] = [];
  for (const { slug, after, steps, stepMs } of CHILDREN) {
    const start = Math.max(startMs, ...after.map((dependency) => doneAt.get(dependency)!)) + PICKUP_MS;
    steps.forEach((step, i) => events.push({ atMs: start + i * stepMs, apply: change(slug, working(i + 1, step)) }));
    const prAt = start + steps.length * stepMs;
    opened.push({ atMs: prAt, slug });
    doneAt.set(slug, prAt + REVIEW_MS);
  }
  // PR numbers follow the order the PRs open in, as GitHub's would.
  opened.sort((a, b) => a.atMs - b.atMs);
  opened.forEach(({ atMs, slug }, i) => {
    const url = prUrl(FIRST_PR + i);
    const opens = change(slug, { pr: url });
    const merges = retire(slug);
    events.push({ atMs, apply: (rows, prs, stamp) => opens(rows, prs.set(url, 'OPEN'), stamp) });
    events.push({ atMs: doneAt.get(slug)!, apply: (rows, prs, stamp) => merges(rows, prs.set(url, 'MERGED'), stamp) });
  });
  const endMs = Math.max(...doneAt.values()) + PARENT_DONE_AFTER_MS;
  events.push({ atMs: endMs, apply: retire(PARENT) });
  return { events, endMs };
}

/**
 * The boards a scripted `ledger serve` sends while an agent plans the to-do app's child tasks and then works through
 * them, built by the real board code from the rows `ledger list` would give; `startMs` is the wall-clock time of frame 0.
 */
export function demoTimeline(startMs = Date.UTC(2026, 11, 10, 9)): { frames: Frame[]; durationMs: number } {
  const planning = planningEvents();
  const { events: implementation, endMs } = implementationEvents(planning.at(-1)!.atMs + PLAN_PAUSE_MS);
  const events = [...planning, ...implementation].sort((a, b) => a.atMs - b.atMs);
  const rows = new Map<string, BoardRow>();
  const prs = new Map<string, string>();
  const frames: Frame[] = [];
  for (const [i, { atMs, apply }] of events.entries()) {
    apply(rows, prs, new Date(startMs + atMs).toISOString());
    if (events[i + 1]?.atMs === atMs) continue;
    const boards = buildBoards({
      tasks: [...rows.values()],
      repos: { [REPO_KEY]: { defaultBranch: 'main' } },
      prs: Object.fromEntries([...prs].map(([url, state]) => [url, { state }])),
    });
    frames.push({ atMs, boards });
  }
  return { frames, durationMs: endMs + FINAL_HOLD_MS };
}
