import { barePrNumber, githubPr } from './git.js';
import { byCodeUnit } from './store.js';
import type { Wait } from './waiting.js';

export type TaskColumn = 'backlog' | 'active' | 'ready' | 'review' | 'parked' | 'retired';

/** An LLP a task names: `number` when the ref reads as one, `title` and `url` when the document is in the repo's llp/. */
export type DesignRef = { ref: string; number?: string; title?: string; url?: string };

export type WorktreeChanges = {
  path: string;
  /** Whether it has changes not yet committed, outside .claude/. */
  dirty: boolean;
  /** Each file changed against the merge base with the default branch, committed or not. */
  files: { path: string; status: 'added' | 'modified' | 'deleted' | 'renamed'; added: number; removed: number }[];
  added: number;
  removed: number;
};

/** One task on a board, as `ledger list` gives it, with its PR and its worktree's changes. */
export type BoardTask = {
  slug: string;
  /** Ledger's own status, such as backlog, active, lost or retired. */
  status: string;
  column: TaskColumn;
  /** The goal's first sentence, or the slug of a task with no goal. */
  title: string;
  goal: string;
  next: string;
  step: { number: string; text: string; status: string } | null;
  updated: string;
  archived: string | null;
  /** The task is active in a worktree on another machine, so this machine cannot change it. */
  onOtherMachine: boolean;
  /** `elsewhere`: the parent is a task of another repo, named by its lower-case key, or its checkout when Ledger has no row for it. */
  parent: { slug: string; elsewhere: boolean; repo: string | null } | null;
  /** Every child, retired ones too; `repo` is the key of a child in another repo. */
  children: { slug: string; status: string; repo: string | null }[];
  /** `repo` is the key of a task of another repo; `done` once Ledger lists it retired or marked done. */
  dependsOn: { slug: string; repo: string | null; done: boolean }[];
  branch: string | null;
  worktree: WorktreeChanges | null;
  /** `state` is GitHub's OPEN, MERGED or CLOSED, DRAFT for an open draft, null when unknown; `repo` is "owner/name" for a PR of another repo. */
  pr: { number: number; state: string | null; url: string; repo: string | null } | null;
  thread?: string;
  environment?: string;
  /** Since when the task's session waits on the operator's answer to a question box; only an active or blocked task has one. */
  questionOpen?: string;
  /** The children the task's thread started and waits on while they run; empty when it waits on none. */
  waiting: Wait[];
  /** The host label of the machine a task with a worktree runs on, when known; a backlog or retired task has none. */
  machine?: string;
  /** A retired child older than the newest retired tasks, kept for its live parent. */
  pastLimit: boolean;
  designRefs?: DesignRef[];
  labels?: string[];
};

export type TaskBoard = {
  schema: 'ledger.task-board/1';
  /** "owner/name" for a GitHub repo, else its key. */
  repo: string;
  /** The old keys of the repo that some of its tasks are still filed under, as the activity log names such a task. */
  aliases?: string[];
  /** The newest `updated` of the repo's tasks, so the same store gives the same board. */
  asOf: string;
  defaultBranch: string;
  retired: { shown: number; total: number; limit: number };
  labelColours?: Record<string, { hex: string }>;
  /** Live tasks newest first, then the newest retired ones, then older retired children kept for a live parent. */
  tasks: BoardTask[];
};

/** A row of `ledger list --archived --json --no-pr-check`, as far as the board reads it, with the review state serve gives it. */
export type BoardRow = {
  slug: string;
  repo: string;
  currentRepo?: string;
  main?: string;
  status: string;
  worktree?: string;
  /** The task's worktree is on another machine. */
  elsewhere?: boolean;
  /** The machine of a task whose worktree is on another machine. */
  host?: string;
  branch: string;
  pr?: string;
  thread?: string;
  environment?: string;
  questionOpen?: string;
  waiting?: Wait[];
  dependsOn?: { slug: string; repo: string }[];
  labels: string[];
  designRefs?: string[] | 'none';
  parent?: { slug: string; main?: string };
  /** The children as `ledger tree show` orders them. */
  children?: { slug: string; main?: string }[];
  updated: string;
  goal: string;
  next: string;
  current: { number: string; step: string; status: string } | null;
  archived?: string;
  reviewState?: 'ready' | 'in-review';
};

type GithubPr = { number: number; state: string; isDraft: boolean; headRefName: string };

export type RepoSources = {
  defaultBranch: string;
  /** What one `gh pr list --state all --json number,state,isDraft,headRefName` gave, newest first; missing when gh could not tell. */
  prList?: GithubPr[];
  /** The changes of each worktree of the repo, by its path as the rows give it. */
  worktrees?: Record<string, WorktreeChanges>;
  /** The LLP documents of the repo, by number, such as "0009". */
  designDocs?: Record<string, { title: string; url: string }>;
};

export type BoardInput = {
  tasks: BoardRow[];
  labelColours?: Record<string, { hex: string }>;
  /** A board is built for each repo named here, by Ledger's repo key, such as "github.com/chrfalch/ledger". */
  repos: Record<string, RepoSources>;
  /**
   * What serve's PR poll last heard of each PR, by the PR as a row records it. A bare number names a PR of each board's
   * own repo, so answers for bare numbers fit only a build of one repo's board.
   */
  prs?: Record<string, { state: string; isDraft?: boolean }>;
  /** The host label of the machine the boards are built on, which a running task not on another machine runs on. */
  thisHost?: string;
};

/** The newest retired tasks a board shows, by count, so that the board depends only on the store. */
export const RETIRED_LIMIT = 30;

const COLUMN_OF: Record<string, TaskColumn> = { backlog: 'backlog', active: 'active', lost: 'active', parked: 'parked', done: 'retired', retired: 'retired' };
const LLP_REF = /^(?:LLP\s*)?(\d{1,4})((?:\.\d{3})*)$/i;
const HEX_COLOUR = /^#[0-9a-f]{6}$/i;
const GITHUB = 'github.com/';

/** The LLP number a design ref names, its main part padded to four digits: "9" and "LLP 0009" are "0009". */
export function llpNumber(ref: string): string | undefined {
  const match = LLP_REF.exec(ref.trim());
  return match ? match[1].padStart(4, '0') + match[2] : undefined;
}

/** The rows of a `ledger list --json` task list that can go on a board. */
export const boardRows = (tasks: unknown[]): BoardRow[] =>
  tasks.filter((task): task is BoardRow => typeof task === 'object' && task !== null && typeof (task as BoardRow).slug === 'string' && typeof (task as BoardRow).repo === 'string');

/** The repo key a row is listed under now: the one it moved to, if it moved. */
export const repoKeyOf = (row: Pick<BoardRow, 'repo' | 'currentRepo'>): string => row.currentRepo ?? row.repo;

/** The repos that have a task that is not retired, by the key each is listed under now. */
export const liveRepos = (rows: BoardRow[]): string[] => [...new Set(rows.filter((row) => row.status !== 'retired').map(repoKeyOf))];

const sameKey = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/** "owner/name" of a GitHub repo key; undefined for any other key, such as a checkout path. */
export const githubSlugOf = (key: string): string | undefined => (key.toLowerCase().startsWith(GITHUB) ? key.slice(GITHUB.length) : undefined);

const firstSentence = (text: string): string => /^.*?[.!?](?=\s|$)/.exec(text)?.[0] ?? text;

/** GitHub calls an open draft OPEN; the board tells it apart. */
const prStateOf = ({ state, isDraft }: { state: string; isDraft?: boolean }): string => (state === 'OPEN' && isDraft === true ? 'DRAFT' : state);

/** The step a ledger names, or null for the template's placeholder that a backlog ledger still holds. */
function currentStep(current: BoardRow['current']): BoardTask['step'] {
  if (!current?.step || current.step.startsWith('<')) return null;
  return { number: current.number, text: current.step, status: current.status };
}

const isNamedChild = (entry: unknown): entry is { slug: string; main?: string } =>
  typeof entry === 'object' && entry !== null && typeof (entry as { slug?: unknown }).slug === 'string' && ['string', 'undefined'].includes(typeof (entry as { main?: unknown }).main);

/** The children named in `listed`'s order, then the others, each kept in its order; an entry with no main matches by slug alone. */
function inListedOrder<T extends { slug: string; main?: string }>(children: T[], listed: unknown): T[] {
  const named = Array.isArray(listed) ? listed.filter(isNamedChild) : [];
  const rank = (child: T): number => {
    const at = named.findIndex(({ slug, main }) => slug === child.slug && (main === undefined || child.main === undefined || main === child.main));
    return at === -1 ? named.length : at;
  };
  return children
    .map((child, index) => ({ child, index, rank: rank(child) }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map(({ child }) => child);
}

function columnOf({ status, reviewState }: BoardRow, pr: BoardTask['pr']): TaskColumn {
  const column = COLUMN_OF[status] ?? 'active';
  if (column !== 'active') return column;
  if (reviewState === 'in-review') return 'review';
  return reviewState === 'ready' || pr?.state === 'OPEN' ? 'ready' : 'active';
}

/** Whether Ledger lists a task, by slug and repo key, as retired or marked done; a task it does not list is not. */
function finishedTasks(rows: BoardRow[]): (slug: string, repo: string) => boolean {
  const keyOf = (slug: string, repo: string): string => `${repo.toLowerCase()}\n${slug}`;
  const isLive = (row: BoardRow): boolean => row.status !== 'retired';
  // Ledger reads a slug's active, then backlog, then archived ledger, so a live row outranks an archived one.
  const outranks = (row: BoardRow, held: BoardRow): boolean => (isLive(row) === isLive(held) ? row.updated > held.updated : isLive(row));
  const read = new Map<string, BoardRow>();
  for (const row of rows) {
    const key = keyOf(row.slug, repoKeyOf(row));
    const held = read.get(key);
    if (held === undefined || outranks(row, held)) read.set(key, row);
  }
  return (slug, repo) => {
    const status = read.get(keyOf(slug, repo))?.status;
    return status === 'retired' || status === 'done';
  };
}

/** Links a task's design refs to the repo's LLP documents, each number once, in the order written. */
function designRefsOf(refs: BoardRow['designRefs'], documents: RepoSources['designDocs'] = {}): DesignRef[] | undefined {
  if (!Array.isArray(refs) || refs.length === 0) return undefined;
  const named = new Set<string>();
  return refs.flatMap((ref): DesignRef[] => {
    const number = llpNumber(ref);
    if (named.has(number ?? ref)) return [];
    named.add(number ?? ref);
    return [number === undefined ? { ref } : { ref, number, ...documents[number] }];
  });
}

/** The colours of the labels the tasks carry; only a plain #rrggbb gets through, as the page makes it an inline style. */
function colourOfLabels(tasks: BoardTask[], colours: NonNullable<BoardInput['labelColours']>): TaskBoard['labelColours'] {
  const used = [...new Set(tasks.flatMap((task) => task.labels ?? []))].sort(byCodeUnit);
  const known = used.flatMap((label) => {
    const hex = colours[label]?.hex;
    return hex !== undefined && HEX_COLOUR.test(hex) ? [[label, { hex }] as const] : [];
  });
  return known.length > 0 ? Object.fromEntries(known) : undefined;
}

const newestFirst = (a: BoardTask, b: BoardTask): number =>
  byCodeUnit(b.archived ?? '', a.archived ?? '') || byCodeUnit(b.updated, a.updated) || byCodeUnit(a.slug, b.slug);

type Shared = {
  rows: BoardRow[];
  isFinished: (slug: string, repo: string) => boolean;
  labelColours: NonNullable<BoardInput['labelColours']>;
  prs: NonNullable<BoardInput['prs']>;
  thisHost: string | undefined;
};

// A session that ends while its question box shows leaves the mark behind, so only a task a session can still run keeps it.
const ASKING = new Set(['active', 'blocked']);

/** The machine a row's worktree is on. */
const machineOf = ({ elsewhere, host, worktree }: BoardRow, thisHost: string | undefined): string | undefined =>
  elsewhere ? host : worktree === undefined ? undefined : thisHost;

function buildBoard(key: string, sources: RepoSources, { rows, isFinished, labelColours, prs, thisHost }: Shared): TaskBoard {
  const githubSlug = githubSlugOf(key);
  const isMine = (row: Pick<BoardRow, 'repo' | 'currentRepo'>): boolean => sameKey(repoKeyOf(row), key);
  const mine = rows.filter(isMine);
  const checkouts = new Set(mine.flatMap((row) => row.main ?? []));
  const repoOf = (row: BoardRow): string => repoKeyOf(row).toLowerCase();
  /** The repo of a row's parent, null when it is this one; a parent with no row is this repo's when its checkout is. */
  const parentRepo = ({ slug, main }: NonNullable<BoardRow['parent']>): string | null => {
    const parent = rows.find((row) => row.slug === slug && row.main === main);
    if (parent !== undefined) return isMine(parent) ? null : repoOf(parent);
    return main === undefined || checkouts.has(main) ? null : main;
  };

  type Child = BoardTask['children'][number] & { main?: string };
  const childrenOf = new Map<string, Child[]>();
  for (const row of rows) {
    if (row.parent === undefined || parentRepo(row.parent) !== null) continue;
    const child = { slug: row.slug, status: row.status, repo: isMine(row) ? null : repoOf(row), main: row.main };
    childrenOf.set(row.parent.slug, [...(childrenOf.get(row.parent.slug) ?? []), child]);
  }
  const childrenOfRow = (row: BoardRow): BoardTask['children'] => {
    const byRepoAndSlug = (childrenOf.get(row.slug) ?? []).sort((a, b) => byCodeUnit(a.repo ?? '', b.repo ?? '') || byCodeUnit(a.slug, b.slug));
    return inListedOrder(byRepoAndSlug, row.children).map(({ slug, status, repo }) => ({ slug, status, repo }));
  };

  const byNumber = new Map<number, GithubPr>();
  const byBranch = new Map<string, GithubPr>();
  for (const pr of sources.prList ?? []) {
    byNumber.set(pr.number, pr);
    // gh lists newest first, so a branch keeps its newest PR.
    if (!byBranch.has(pr.headRefName)) byBranch.set(pr.headRefName, pr);
  }
  /** A PR's state: serve's own poll, by the PR as the row records it, wins over the PR list, which covers only this repo. */
  const stateOf = (recorded: string, listed: GithubPr | undefined): string | null => {
    const polled = prs[recorded];
    const known = polled === undefined ? listed : { ...polled, isDraft: polled.isDraft ?? listed?.isDraft };
    return known === undefined ? null : prStateOf(known);
  };
  const prOf = (row: BoardRow): BoardTask['pr'] => {
    const recorded = row.pr ?? '';
    const address = githubPr(recorded);
    if (address !== undefined) {
      const prRepo = `${address.owner}/${address.name}`;
      const number = Number(address.number);
      const here = githubSlug !== undefined && sameKey(prRepo, githubSlug);
      return { number, state: stateOf(recorded, here ? byNumber.get(number) : undefined), url: `https://github.com/${prRepo}/pull/${number}`, repo: here ? null : prRepo };
    }
    const bare = barePrNumber(recorded);
    if (bare !== undefined && githubSlug !== undefined) {
      const number = Number(bare);
      return { number, state: stateOf(recorded, byNumber.get(number)), url: `https://github.com/${githubSlug}/pull/${number}`, repo: null };
    }
    const found = row.branch === '' ? undefined : byBranch.get(row.branch);
    if (found === undefined || githubSlug === undefined) return null;
    const url = `https://github.com/${githubSlug}/pull/${found.number}`;
    return { number: found.number, state: stateOf(url, found), url, repo: null };
  };

  const tasks = mine.map((row): BoardTask => {
    const pr = prOf(row);
    const designRefs = designRefsOf(row.designRefs, sources.designDocs);
    const machine = machineOf(row, thisHost);
    return {
      slug: row.slug,
      status: row.status,
      column: columnOf(row, pr),
      title: row.goal ? firstSentence(row.goal) : row.slug,
      goal: row.goal,
      next: row.next,
      step: currentStep(row.current),
      updated: row.updated,
      archived: row.archived ?? null,
      onOtherMachine: row.elsewhere === true,
      parent: row.parent === undefined ? null : { slug: row.parent.slug, elsewhere: parentRepo(row.parent) !== null, repo: parentRepo(row.parent) },
      children: childrenOfRow(row),
      dependsOn: (row.dependsOn ?? []).map((dependency) => ({ slug: dependency.slug, repo: sameKey(dependency.repo, key) ? null : dependency.repo, done: isFinished(dependency.slug, dependency.repo) })),
      branch: row.branch || null,
      worktree: row.worktree === undefined || row.status === 'retired' || row.elsewhere ? null : (sources.worktrees?.[row.worktree] ?? null),
      pr,
      ...(row.thread ? { thread: row.thread } : {}),
      ...(row.environment ? { environment: row.environment } : {}),
      ...(row.questionOpen && ASKING.has(row.status) ? { questionOpen: row.questionOpen } : {}),
      waiting: row.waiting ?? [],
      ...(machine ? { machine } : {}),
      pastLimit: false,
      ...(designRefs === undefined ? {} : { designRefs }),
      ...(row.labels.length > 0 ? { labels: row.labels } : {}),
    };
  });

  // A task marked done is in Done but not yet archived, so the limit on archived tasks never cuts it.
  const retired = tasks.filter((task) => task.status === 'retired').sort(newestFirst);
  const live = tasks.filter((task) => task.status !== 'retired').sort(newestFirst);
  // Older retired children of a live parent stay, so that a page that filters on the parent shows all of them.
  const liveSlugs = new Set(live.map((task) => task.slug));
  const older = retired
    .slice(RETIRED_LIMIT)
    .filter((task) => task.parent !== null && !task.parent.elsewhere && liveSlugs.has(task.parent.slug))
    .map((task) => ({ ...task, pastLimit: true }));
  const shown = [...live, ...retired.slice(0, RETIRED_LIMIT), ...older];
  const colours = colourOfLabels(shown, labelColours);
  const aliases = [...new Set(mine.map((row) => row.repo).filter((repo) => repo !== key))].sort(byCodeUnit);
  return {
    schema: 'ledger.task-board/1',
    repo: githubSlug ?? key,
    ...(aliases.length === 0 ? {} : { aliases }),
    asOf: tasks.map((task) => task.updated).sort(byCodeUnit).at(-1) ?? '',
    defaultBranch: sources.defaultBranch,
    retired: { shown: Math.min(retired.length, RETIRED_LIMIT), total: retired.length, limit: RETIRED_LIMIT },
    ...(colours === undefined ? {} : { labelColours: colours }),
    tasks: shown,
  };
}

/** A board of each repo in `input.repos`, by its key, with the tasks of every repo to resolve parents, children and dependencies. */
export function buildBoards({ tasks, labelColours = {}, repos, prs = {}, thisHost }: BoardInput): Record<string, TaskBoard> {
  const shared: Shared = { rows: tasks, isFinished: finishedTasks(tasks), labelColours, prs, thisHost };
  return Object.fromEntries(Object.entries(repos).map(([key, sources]) => [key, buildBoard(key, sources, shared)]));
}
