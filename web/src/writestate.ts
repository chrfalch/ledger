import type { ApiFailure, ApiResult } from './writeapi.ts';

// @ref LLP 0003#tree-edits-on-the-page — a section stays held until the board shows its write, or 15 seconds pass.

/** How long a section waits for the snapshot that shows its write before it lets go and says the board is behind. */
export const PENDING_MS = 15_000;

export type Notice<S> = { section: S; failure: ApiFailure } | { section: S; stale: true };
/** `failed`: the write failed after it changed something, so its error shows while the section waits. */
export type Pending<S, E> = { slug: string; section: S; expected: E; failed?: true };
/** A write that failed after a part of it went through, such as a move whose add failed after its remove: the board will show `changed`. */
export type ChangedFailure<E> = ApiFailure & { changed: E };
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

/** What a write's section waits for the board to show: what it expected when it went through, or what a failure still changed. */
export function waitAfter<E>(result: ApiResult | ChangedFailure<E>, expected: E): { expected: E; failed?: true } | undefined {
  if (result.outcome === 'ok') return { expected };
  return 'changed' in result ? { expected: result.changed, failed: true } : undefined;
}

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
  const shown = notice?.section === section ? notice : undefined;
  const status = running !== undefined && running.slug === slug && running.section === section ? 'running' : waiting && !(p.failed && shown) ? 'pending' : shown;
  return { held: running !== undefined || waiting, status };
}
