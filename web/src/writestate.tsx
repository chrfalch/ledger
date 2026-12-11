import { useEffect, useRef, useState } from 'react';
import type { ApiFailure, ApiResult } from './writeapi.ts';
import { PENDING_MS, pendingKey, sectionView, settledKeys, waitAfter, type ChangedFailure, type Notice, type Pending, type Shows, type Status } from './writestate.ts';

export interface Writes<S, E> {
  /** Whether a section's controls are held: a write runs, or the board does not show the section's last write yet. */
  held: (section: S) => boolean;
  /** Runs one write, unless one runs already; false when it did not go through, also when a part of it did. */
  run: (section: S, write: () => Promise<ApiResult | ChangedFailure<E>>, expected: E) => Promise<boolean>;
  /** What a section shows under its controls. */
  status: (section: S) => Status<S>;
  dismiss: () => void;
}

/**
 * The writes of the panel of the task `slug` on a board with `tasks`. After a write, its section stays held until `shows`
 * finds its result on the board, since a write from the board as it was could undo the one before. A notice stays until
 * the next write, a dismissal, or another task.
 */
export function useWrites<T extends { slug: string }, S extends string, E>(tasks: readonly T[], slug: string | undefined, shows: Shows<T, E>): Writes<S, E> {
  const [running, setRunning] = useState<{ slug: string; section: S }>();
  // State changes only at the next render, so it cannot stop a second click that comes before it.
  const runningNow = useRef(false);
  const [pending, setPending] = useState<ReadonlyMap<string, Pending<S, E>>>(new Map());
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const [notice, setNotice] = useState<Notice<S>>();
  const [shownSlug, setShownSlug] = useState(slug);
  const slugNow = useRef(slug);
  slugNow.current = slug;
  if (shownSlug !== slug) {
    setShownSlug(slug);
    setNotice(undefined);
  }

  const end = (keys: string[]) => {
    for (const key of keys) {
      clearTimeout(timers.current.get(key));
      timers.current.delete(key);
    }
    setPending((now) => new Map([...now].filter(([key]) => !keys.includes(key))));
  };

  useEffect(() => {
    const done = settledKeys(pending, tasks, shows);
    if (done.length > 0) end(done);
  });
  // A write that ends after the panel is gone must not start a timer that nothing clears.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    const started = timers.current;
    return () => {
      mounted.current = false;
      started.forEach(clearTimeout);
    };
  }, []);

  const view = (section: S) => sectionView({ running, pending, notice }, tasks, shows, slug, section);

  const run: Writes<S, E>['run'] = async (section, write, expected) => {
    if (slug === undefined || runningNow.current) return false;
    runningNow.current = true;
    setRunning({ slug, section });
    setNotice(undefined);
    let result: ApiResult | ChangedFailure<E>;
    try {
      result = await write();
    } finally {
      runningNow.current = false;
      setRunning(undefined);
    }
    if (!mounted.current) return result.outcome === 'ok';
    if (result.outcome !== 'ok' && slugNow.current === slug) setNotice({ section, failure: result });
    const wait = waitAfter(result, expected);
    if (wait === undefined) return false;
    const key = pendingKey(slug, section);
    clearTimeout(timers.current.get(key));
    timers.current.set(
      key,
      setTimeout(() => {
        end([key]);
        // A failure's error says more than that the board is behind.
        if (slugNow.current === slug && !wait.failed) setNotice({ section, stale: true });
      }, PENDING_MS),
    );
    setPending((now) => new Map(now).set(key, { slug, section, ...wait }));
    return result.outcome === 'ok';
  };

  return {
    held: (section) => view(section).held,
    run,
    status: (section) => view(section).status,
    dismiss: () => setNotice(undefined),
  };
}

/** Under a section's controls: its write running, the wait for the board, or the last failure or stale wait. */
export function WriteNotice({ status, onDismiss }: { status: Status<unknown> | { failure: ApiFailure }; onDismiss: () => void }) {
  if (status === undefined) return null;
  if (status === 'running' || status === 'pending') {
    return (
      <p className="write-busy" role="status">
        {status === 'running' ? 'Asking Ledger…' : 'Waiting for the board to show the change…'}
      </p>
    );
  }
  return (
    <div className={'failure' in status ? 'write-error' : 'write-error write-stale'} role={'failure' in status ? 'alert' : 'status'}>
      {'failure' in status ? (
        <div>
          <p>{status.failure.error}</p>
          {status.failure.outcome === 'needsOperator' && <p className="write-error-note">A person must act on this in Ledger first; trying again will not help.</p>}
        </div>
      ) : (
        <div>
          <p>Ledger took the change, but the board has not shown it after {PENDING_MS / 1000} seconds. Check it on the board before the next change here.</p>
        </div>
      )}
      <button aria-label="Dismiss this message" title="Dismiss" onClick={onDismiss}>
        ×
      </button>
    </div>
  );
}
