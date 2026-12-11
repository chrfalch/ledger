import type { BoardTask } from '../../tools/ledger/board.ts';

// @ref LLP 0003#tree-edits-on-the-page — the page changes a tree only through the write API; the CLI enforces the rules.

/** A write to ask of `ledger serve`: a path relative to the page, as `events` is, so it works on the local port and on the hub. */
export type WriteRequest = { path: string; body: unknown };

export type WriteResult = { ok: true } | { ok: false; error: string; needsOperator: boolean };

/** The part of `fetch` a write uses, so a test can give its own. */
export type Fetch = (url: string, init: { method: 'POST'; headers: Record<string, string>; body: string }) => Promise<{ status: number; text: () => Promise<string> }>;

/** A task on a board, or one a task names: `repo` is null for a task of the board's own repo. */
export type TaskName = { slug: string; repo: string | null };

export type DependencyGroup = { repo: string | null; choices: TaskName[] };

const WRITE_HEADERS = { 'Content-Type': 'application/json', 'X-Ledger-Request': '1' };

const repoPath = (repo: string) => `tasks/${encodeURIComponent(repo)}`;
export const taskPath = (repo: string, slug: string) => `${repoPath(repo)}/${encodeURIComponent(slug)}`;

export const addChildRequest = (repo: string, parent: string, child: string): WriteRequest => ({ path: `${taskPath(repo, parent)}/tree/add`, body: { child } });

export const removeChildRequest = (repo: string, parent: string, child: string): WriteRequest => ({ path: `${taskPath(repo, parent)}/tree/remove`, body: { child } });

export const orderChildrenRequest = (repo: string, parent: string, children: string[]): WriteRequest => ({ path: `${taskPath(repo, parent)}/tree/order`, body: { children } });

/** Replaces the whole list of what `slug` waits for; an empty list clears it. */
export const dependsRequest = (repo: string, slug: string, on: string[]): WriteRequest => ({ path: `${taskPath(repo, slug)}/tree/depends`, body: { on } });

export const newTaskRequest = (repo: string, task: { slug: string; goal: string }): WriteRequest => ({ path: repoPath(repo), body: task });

const failure = (error: string, needsOperator = false): WriteResult => ({ ok: false, error, needsOperator });

function jsonRecord(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** Posts `request` and says what came of it; it never throws, so a network failure is a result too. */
export async function postWrite({ path, body }: WriteRequest, send: Fetch = (url, init) => fetch(url, init)): Promise<WriteResult> {
  let status: number;
  let text: string;
  try {
    const response = await send(path, { method: 'POST', headers: WRITE_HEADERS, body: JSON.stringify(body) });
    status = response.status;
    text = await response.text();
  } catch (error) {
    return failure(`Could not reach ledger serve: ${error instanceof Error ? error.message : String(error)}`);
  }
  const answer = jsonRecord(text);
  if (answer === undefined) return failure(`ledger serve answered ${status} with a body that is not JSON.`);
  if (status === 200 && answer.ok === true) return { ok: true };
  if (typeof answer.error !== 'string') return failure(`ledger serve refused the change (${status}) and gave no reason.`);
  if (status === 409 && answer.needsOperator === true) return failure(answer.error, true);
  // 422 carries the CLI's own refusal, such as a cycle, which reads best as it is.
  if (status === 422) return failure(answer.error);
  return failure(`ledger serve refused the change (${status}): ${answer.error}`);
}

/** Makes a backlog task, then adds it as a child of `parent`: the API has no single write for both. */
export async function addNewChild(repo: string, parent: string, task: { slug: string; goal: string }, send?: Fetch): Promise<WriteResult> {
  const slug = task.slug.trim();
  const made = await postWrite(newTaskRequest(repo, { slug, goal: task.goal.trim() }), send);
  if (!made.ok) return made;
  const added = await postWrite(addChildRequest(repo, parent, slug), send);
  return added.ok ? added : { ...added, error: `${slug} was made in the backlog, but it was not added as a child of ${parent}: ${added.error}` };
}

const isLive = ({ status }: { status: string }) => status !== 'retired';

/** Whether this machine can change the task's tree: the server refuses a retired task, and one active on another machine. */
export const canEditTree = (task: Pick<BoardTask, 'status' | 'onOtherMachine'>) => isLive(task) && !task.onOtherMachine;

/**
 * The live children in their order after `slug` moves past its live neighbour, as tree order takes them; undefined when it
 * cannot move: at an edge, retired, or while a live child is of another repo, which a tree write cannot name.
 */
export function moveChild(children: BoardTask['children'], slug: string, direction: 'up' | 'down'): string[] | undefined {
  const live = children.filter(isLive);
  if (live.some((c) => c.repo !== null)) return undefined;
  const order = live.map((c) => c.slug);
  const from = order.indexOf(slug);
  const to = from + (direction === 'up' ? -1 : 1);
  if (from === -1 || to < 0 || to >= order.length) return undefined;
  [order[from], order[to]] = [order[to], order[from]];
  return order;
}

/**
 * Whether the page can send tree order for these children: the CLI refuses an order while a live child is of another repo,
 * which a tree write cannot name, or active on another machine, whose ledger this machine cannot write.
 */
export function canReorder(children: BoardTask['children'], tasks: readonly Pick<BoardTask, 'slug' | 'onOtherMachine'>[]): boolean {
  return children.filter(isLive).every((c) => c.repo === null && !tasks.some((t) => t.slug === c.slug && t.onOtherMachine));
}

const sameKey = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** How tree depends takes a task: a bare slug in `repo`, else `<slug>@<key>`, as LLP 0003 says a page must send. */
const dependencyName = (repo: string, { slug, repo: of }: TaskName) => (of === null || sameKey(of, repo) ? slug : `${slug}@${of}`);

type Waiting = Pick<BoardTask, 'slug' | 'dependsOn'>;

// tree depends refuses a whole list that names the task itself, so a self-dependency the board holds would block every edit.
const namesOf = (task: Waiting, repo: string) => task.dependsOn.map((d) => dependencyName(repo, d)).filter((name) => name !== task.slug);

/** What `task` of `repo` waits for once it waits for `added` too; undefined when `added` is the task itself or already there. */
export function dependsAfterAdding(task: Waiting, repo: string, added: TaskName): string[] | undefined {
  const names = namesOf(task, repo);
  const name = dependencyName(repo, added);
  return name === task.slug || names.some((each) => each.toLowerCase() === name.toLowerCase()) ? undefined : [...names, name];
}

/** What a write that went through should change, for `reflects` to find on the board; a new child is an `add`. */
export type Expected = { action: 'add' | 'remove'; child: string } | { action: 'order'; children: string[] } | { action: 'depends'; on: string[] };

/** A dependency name with its repo key in lower case, as the board compares keys. */
const comparable = (name: string) => {
  const at = name.indexOf('@');
  return at === -1 ? name : name.slice(0, at + 1) + name.slice(at + 1).toLowerCase();
};

/**
 * Whether the board's `task` shows a write's result yet. A write's answer comes before the snapshot that carries it, and
 * tree order and tree depends replace a whole list, so a write from the board as it was would undo the one before.
 */
export function reflects(task: Pick<BoardTask, 'slug' | 'children' | 'dependsOn'>, repo: string, expected: Expected): boolean {
  switch (expected.action) {
    case 'add':
    case 'remove':
      return task.children.some((c) => c.repo === null && c.slug === expected.child) === (expected.action === 'add');
    case 'order': {
      const live = task.children.filter(isLive).map((c) => c.slug);
      return live.length === expected.children.length && live.every((slug, index) => slug === expected.children[index]);
    }
    case 'depends': {
      const shown = new Set(namesOf(task, repo).map(comparable));
      const sent = new Set(expected.on.map(comparable));
      return shown.size === sent.size && [...sent].every((name) => shown.has(name));
    }
  }
}

export const dependsAfterRemoving = (task: Waiting, repo: string, removed: TaskName): string[] => {
  const name = dependencyName(repo, removed);
  return namesOf(task, repo).filter((each) => each !== name);
};

type TreeTask = Pick<BoardTask, 'slug' | 'status' | 'parent' | 'children' | 'dependsOn' | 'onOtherMachine'>;

/** The tasks of the board that can become children of `task`: live, on this machine, with no parent, and not `task`, a child of it or an ancestor. */
export function childChoices<T extends TreeTask>(board: { tasks: readonly T[] }, task: TreeTask): T[] {
  const taken = new Set([task.slug, ...task.children.filter((c) => c.repo === null).map((c) => c.slug)]);
  const bySlug = new Map(board.tasks.map((t) => [t.slug, t]));
  let up = task.parent;
  while (up && !up.elsewhere && !taken.has(up.slug)) {
    taken.add(up.slug);
    up = bySlug.get(up.slug)?.parent ?? null;
  }
  return board.tasks.filter((t) => canEditTree(t) && t.parent === null && !taken.has(t.slug));
}

/** The live tasks of every board that `task` of `repo` could wait for, by repo, its own first. */
export function dependencyChoices(boards: Record<string, { tasks: readonly Pick<BoardTask, 'slug' | 'status'>[] }>, repo: string, task: Waiting): DependencyGroup[] {
  return Object.entries(boards)
    .map(([key, { tasks }]): DependencyGroup => {
      const of = sameKey(key, repo) ? null : key;
      return { repo: of, choices: tasks.filter((t) => isLive(t) && dependsAfterAdding(task, repo, { slug: t.slug, repo: of })).map((t) => ({ slug: t.slug, repo: of })) };
    })
    .filter((group) => group.choices.length > 0)
    .sort((a, b) => (a.repo === null ? -1 : b.repo === null ? 1 : a.repo.localeCompare(b.repo)));
}
