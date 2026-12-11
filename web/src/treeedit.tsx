import { useState, type FormEvent } from 'react';
import type { BoardTask, TaskBoard } from '../../tools/ledger/board.ts';
import {
  addChildRequest,
  addNewChild,
  childChoices,
  dependencyChoices,
  dependsAfterAdding,
  dependsRequest,
  parentChoices,
  reflects,
  setParent,
  type Expected,
  type TaskName,
} from './treewrite.ts';
import { pageClient, type WriteRequest } from './writeapi.ts';
import { useWrites, WriteNotice, type Writes } from './writestate.tsx';

type Section = 'parent' | 'waits' | 'children';

export interface TreeEdit extends Writes<Section, Expected> {
  /** Ledger's key of the repo of the task shown. */
  repo: string;
  send: (section: Section, request: WriteRequest, expected: Expected) => Promise<boolean>;
}

/** The tree writes of the panel of the task `slug` on a board with `tasks`; tree order and tree depends replace a whole list. */
export function useTreeEdit(repo: string, tasks: readonly BoardTask[], slug: string | undefined): TreeEdit {
  const writes = useWrites<BoardTask, Section, Expected>(tasks, slug, (task, expected) => reflects(task, repo, expected));
  return { ...writes, repo, send: (section, request, expected) => writes.run(section, () => pageClient.post(request), expected) };
}

export function WriteStatus({ edit, section }: { edit: TreeEdit; section: Section }) {
  return <WriteNotice status={edit.status(section)} onDismiss={edit.dismiss} />;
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

// No slug holds a space, and the empty value is the placeholder's.
const NO_PARENT = ' ';

/** Moves `task` under another task of the board in one step, or out of its tree. */
export function SetParent({ edit, task, board }: { edit: TreeEdit; task: BoardTask; board: TaskBoard }) {
  const [picked, setPicked] = useState('');
  const choices = parentChoices(board, task);
  const from = task.parent?.slug ?? null;
  const valid = (from !== null && picked === NO_PARENT) || choices.some((t) => t.slug === picked);
  const pickedChoice = valid ? picked : '';
  if (from === null && choices.length === 0) return null;

  const held = edit.held('parent');
  const set = async () => {
    const to = pickedChoice === NO_PARENT ? null : pickedChoice;
    if (await edit.run('parent', () => setParent(edit.repo, task.slug, from, to), { action: 'parent', parent: to })) setPicked('');
  };
  return (
    <div className="tree-edit">
      <select aria-label="New parent of this task" value={pickedChoice} disabled={held} onChange={(e) => setPicked(e.target.value)}>
        <option value="">Move to a parent…</option>
        {from !== null && <option value={NO_PARENT}>No parent</option>}
        {choices.map((t) => (
          <option key={t.slug} value={t.slug}>
            {t.slug}
          </option>
        ))}
      </select>
      <button className="tree-edit-button" disabled={held || !pickedChoice} onClick={set}>
        Set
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
