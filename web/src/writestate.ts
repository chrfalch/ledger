import type { WriteResult } from './treewrite.ts';

// @ref LLP 0003#tree-edits-on-the-page — a section stays held until the board shows its write, or 15 seconds pass.

/** How long a section waits for the snapshot that shows its write before it lets go and says the board is behind. */
export const PENDING_MS = 15_000;

export type Failure = Extract<WriteResult, { ok: false }>;
export type Notice<S> = { section: S; failure: Failure } | { section: S; stale: true };
export type Pending<S, E> = { slug: string; section: S; expected: E };
/** What a section shows under its controls. */
export type Status<S> = 'running' | 'pending' | Notice<S> | undefined;
/** Whether the board's `task` shows a write's result yet: its answer comes before the snapshot that carries it. */
export type Shows<T, E> = (task: T, expected: E) => boolean;

export type WriteState<S, E> = {
  running?: { slug: string; section: S };
  /** By `pendingKey`. */
  pending: ReadonlyMap<string, Pending<S, E>>;
  notice?: Notice<S>;
};

export const pendingKey = (slug: string, section: string) => `${section}\n${slug}`;

function settled<T extends { slug: string }, E>({ slug, expected }: Pending<unknown, E>, tasks: readonly T[], shows: Shows<T, E>): boolean {
  const task = tasks.find((t) => t.slug === slug);
  return task !== undefined && shows(task, expected);
}

/** The keys of the pending writes that the board shows now, which end their wait. */
export const settledKeys = <T extends { slug: string }, S, E>(pending: WriteState<S, E>['pending'], tasks: readonly T[], shows: Shows<T, E>): string[] =>
  [...pending].filter(([, p]) => settled(p, tasks, shows)).map(([key]) => key);

/**
 * What `section` of the panel of the task `slug` shows, and whether its controls are held: a running write holds every
 * section, and a write the board does not show yet holds its own section of its task.
 */
export function sectionView<T extends { slug: string }, S, E>(
  { running, pending, notice }: WriteState<S, E>,
  tasks: readonly T[],
  shows: Shows<T, E>,
  slug: string | undefined,
  section: S,
): { held: boolean; status: Status<S> } {
  const p = slug === undefined ? undefined : pending.get(pendingKey(slug, String(section)));
  const waiting = p !== undefined && !settled(p, tasks, shows);
  const status = running !== undefined && running.slug === slug && running.section === section ? 'running' : waiting ? 'pending' : notice?.section === section ? notice : undefined;
  return { held: running !== undefined || waiting, status };
}
