import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { BoardTask, TaskBoard } from '../../tools/ledger/board.ts';
import {
  addChildRequest,
  addNewChild,
  childChoices,
  dependencyChoices,
  dependsAfterAdding,
  dependsRequest,
  reflects,
  type Expected,
  type TaskName,
} from './treewrite.ts';
import { pageClient, type ApiFailure, type ApiResult, type WriteRequest } from './writeapi.ts';

type Section = 'waits' | 'children';
type Notice = { section: Section; failure: ApiFailure } | { section: Section; stale: true };
type Pending = { slug: string; section: Section; expected: Expected };

/** How long a section waits for the snapshot that shows its write before it lets go and says the board is behind. */
const PENDING_MS = 15_000;

const pendingKey = (slug: string, section: Section) => `${section}\n${slug}`;

export interface TreeEdit {
  /** Ledger's key of the repo of the task shown. */
  repo: string;
  /** Whether a section's controls are held: a write runs, or the board does not show the section's last write yet. */
  held: (section: Section) => boolean;
  /** Runs one write, unless one runs already; false when it did not go through. */
  run: (section: Section, write: () => Promise<ApiResult>, expected: Expected) => Promise<boolean>;
  send: (section: Section, request: WriteRequest, expected: Expected) => Promise<boolean>;
  /** What a section shows under its controls. */
  status: (section: Section) => 'running' | 'pending' | Notice | undefined;
  dismiss: () => void;
}

/**
 * The tree writes of the panel of the task `slug` on a board with `tasks`. After a write, its section stays held until the
 * board shows the result, since tree order and tree depends replace a whole list. A notice stays until the next write, a
 * dismissal, or another task.
 */
export function useTreeEdit(repo: string, tasks: readonly BoardTask[], slug: string | undefined): TreeEdit {
  const [running, setRunning] = useState<{ slug: string; section: Section }>();
  // State changes only at the next render, so it cannot stop a second click that comes before it.
  const runningNow = useRef(false);
  const [pending, setPending] = useState<ReadonlyMap<string, Pending>>(new Map());
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const [notice, setNotice] = useState<Notice>();
  const [shownSlug, setShownSlug] = useState(slug);
  const slugNow = useRef(slug);
  slugNow.current = slug;
  if (shownSlug !== slug) {
    setShownSlug(slug);
    setNotice(undefined);
  }

  const settled = (p: Pending) => {
    const task = tasks.find((t) => t.slug === p.slug);
    return task !== undefined && reflects(task, repo, p.expected);
  };
  const end = (keys: string[]) => {
    for (const key of keys) {
      clearTimeout(timers.current.get(key));
      timers.current.delete(key);
    }
    setPending((now) => new Map([...now].filter(([key]) => !keys.includes(key))));
  };

  useEffect(() => {
    const done = [...pending].filter(([, p]) => settled(p)).map(([key]) => key);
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

  const waiting = (section: Section) => {
    const p = slug === undefined ? undefined : pending.get(pendingKey(slug, section));
    return p !== undefined && !settled(p);
  };

  const run: TreeEdit['run'] = async (section, write, expected) => {
    if (slug === undefined || runningNow.current) return false;
    runningNow.current = true;
    setRunning({ slug, section });
    setNotice(undefined);
    let result: ApiResult;
    try {
      result = await write();
    } finally {
      runningNow.current = false;
      setRunning(undefined);
    }
    if (!mounted.current) return result.outcome === 'ok';
    if (result.outcome !== 'ok') {
      if (slugNow.current === slug) setNotice({ section, failure: result });
      return false;
    }
    const key = pendingKey(slug, section);
    clearTimeout(timers.current.get(key));
    timers.current.set(
      key,
      setTimeout(() => {
        end([key]);
        if (slugNow.current === slug) setNotice({ section, stale: true });
      }, PENDING_MS),
    );
    setPending((now) => new Map(now).set(key, { slug, section, expected }));
    return true;
  };

  return {
    repo,
    held: (section) => running !== undefined || waiting(section),
    run,
    send: (section, request, expected) => run(section, () => pageClient.post(request), expected),
    status: (section) => (running !== undefined && running.slug === slug && running.section === section ? 'running' : waiting(section) ? 'pending' : notice?.section === section ? notice : undefined),
    dismiss: () => setNotice(undefined),
  };
}

/** Under a section's controls: its write running, the wait for the board, or the last failure or stale wait. */
export function WriteStatus({ edit, section }: { edit: TreeEdit; section: Section }) {
  const status = edit.status(section);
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
      <button aria-label="Dismiss this message" title="Dismiss" onClick={edit.dismiss}>
        ×
      </button>
    </div>
  );
}

export function RemoveButton({ label, disabled, onClick }: { label: string; disabled: boolean; onClick: () => void }) {
  return (
    <button className="tree-icon tree-remove" aria-label={label} title={label} disabled={disabled} onClick={onClick}>
      ×
    </button>
  );
}

/** Moves a child one place up or down among the live children; a direction it cannot move in is disabled. */
export function MoveButtons({ slug, disabled, up, down }: { slug: string; disabled: boolean; up: (() => void) | undefined; down: (() => void) | undefined }) {
  return (
    <span className="tree-move">
      <button className="tree-icon" aria-label={`Move ${slug} up`} title="Move up" disabled={disabled || !up} onClick={up}>
        ↑
      </button>
      <button className="tree-icon" aria-label={`Move ${slug} down`} title="Move down" disabled={disabled || !down} onClick={down}>
        ↓
      </button>
    </span>
  );
}

/** Adds an existing task of the board, or a new one, as a child of `task`; the first child makes `task` a parent. */
export function AddChild({ edit, task, board }: { edit: TreeEdit; task: BoardTask; board: TaskBoard }) {
  const [picked, setPicked] = useState('');
  const [making, setMaking] = useState(false);
  const [slug, setSlug] = useState('');
  const [goal, setGoal] = useState('');
  const choices = childChoices(board, task);
  const pickedChoice = choices.some((t) => t.slug === picked) ? picked : '';

  const held = edit.held('children');
  const addExisting = async () => {
    if (await edit.send('children', addChildRequest(edit.repo, task.slug, pickedChoice), { action: 'add', child: pickedChoice })) setPicked('');
  };
  const addNew = async (event: FormEvent) => {
    event.preventDefault();
    if (!(await edit.run('children', () => addNewChild(edit.repo, task.slug, { slug, goal }), { action: 'add', child: slug.trim() }))) return;
    setSlug('');
    setGoal('');
    setMaking(false);
  };

  if (making) {
    return (
      <form className="tree-edit new-child" onSubmit={addNew}>
        <input aria-label="Slug of the new child task" placeholder="slug" value={slug} disabled={held} onChange={(e) => setSlug(e.target.value)} autoFocus />
        <input aria-label="Goal of the new child task" placeholder="Goal" value={goal} disabled={held} onChange={(e) => setGoal(e.target.value)} />
        <div className="tree-edit-actions">
          <button type="submit" className="tree-edit-button" disabled={held || !slug.trim() || !goal.trim()}>
            Add to the backlog as a child
          </button>
          <button type="button" className="tree-edit-button quiet" disabled={held} onClick={() => setMaking(false)}>
            Cancel
          </button>
        </div>
      </form>
    );
  }
  return (
    <div className="tree-edit">
      {choices.length > 0 && (
        <>
          <select aria-label="Task to add as a child" value={pickedChoice} disabled={held} onChange={(e) => setPicked(e.target.value)}>
            <option value="">Add an existing task…</option>
            {choices.map((t) => (
              <option key={t.slug} value={t.slug}>
                {t.slug}
              </option>
            ))}
          </select>
          <button className="tree-edit-button" disabled={held || !pickedChoice} onClick={addExisting}>
            Add
          </button>
        </>
      )}
      <button className="tree-edit-button quiet" disabled={held} onClick={() => setMaking(true)}>
        New child task…
      </button>
    </div>
  );
}

const choiceValue = ({ slug, repo }: TaskName) => `${repo ?? ''} ${slug}`;

/** Adds a task of any board to what `task` waits for. */
export function AddDependency({ edit, task, boards }: { edit: TreeEdit; task: BoardTask; boards: Record<string, TaskBoard> }) {
  const [picked, setPicked] = useState('');
  const groups = dependencyChoices(boards, edit.repo, task);
  const byValue = new Map(groups.flatMap(({ choices }) => choices.map((c) => [choiceValue(c), c] as const)));
  const choice = byValue.get(picked);
  if (groups.length === 0) return null;

  const held = edit.held('waits');
  const add = async () => {
    const on = choice && dependsAfterAdding(task, edit.repo, choice);
    if (on && (await edit.send('waits', dependsRequest(edit.repo, task.slug, on), { action: 'depends', on }))) setPicked('');
  };
  return (
    <div className="tree-edit">
      <select aria-label="Task to wait for" value={choice ? picked : ''} disabled={held} onChange={(e) => setPicked(e.target.value)}>
        <option value="">Wait for a task…</option>
        {groups.map(({ repo, choices }) => (
          <optgroup key={repo ?? ''} label={boards[repo ?? edit.repo]?.repo ?? repo ?? edit.repo}>
            {choices.map((c) => (
              <option key={c.slug} value={choiceValue(c)}>
                {c.slug}
              </option>
            ))}
          </optgroup>
        ))}
      </select>
      <button className="tree-edit-button" disabled={held || !choice} onClick={add}>
        Add
      </button>
    </div>
  );
}
