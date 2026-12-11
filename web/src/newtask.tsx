import { useEffect, useId, useRef, useState } from 'react';
import { ListField, submitOnModEnter } from './editparts.tsx';
import { repoLabel } from './taskboard.tsx';
import { failureMessage, KINDS, newTaskBody } from './taskedit.ts';
import { pageClient } from './writeapi.ts';

interface Props {
  /** The repos the page knows, by key; a new task goes in one of them. */
  repos: readonly string[];
  /** The repo shown now, chosen at first. */
  repo: string;
  onCreated: (repo: string, slug: string) => void;
}

/** The toolbar button that opens the form of a new backlog task. */
export function NewTaskButton(props: Props) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button className="primary-button new-task-button" onClick={() => setOpen(true)}>
        <span aria-hidden="true">+</span> New task
      </button>
      {open && <NewTaskDialog {...props} onClose={() => setOpen(false)} />}
    </>
  );
}

/** `onClose` runs once the dialog has closed; the dialog's own close() gives focus back to the button that opened it. */
function NewTaskDialog({ repos, repo: shownRepo, onCreated, onClose }: Props & { onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const [repo, setRepo] = useState(shownRepo);
  const [slug, setSlug] = useState('');
  const [goal, setGoal] = useState('');
  const [kind, setKind] = useState('code');
  const [labels, setLabels] = useState<string[]>([]);
  const [requires, setRequires] = useState<string[]>([]);
  const [problem, setProblem] = useState<string>();
  const [creating, setCreating] = useState(false);

  useEffect(() => {
    if (dialog.current?.open === false) dialog.current.showModal();
  }, []);

  const changed =
    <T,>(set: (value: T) => void) =>
    (value: T) => {
      set(value);
      setProblem(undefined);
    };

  const close = () => dialog.current?.close();

  const create = async () => {
    const body = newTaskBody({ slug, goal, kind, labels, requires });
    if (typeof body === 'string') return setProblem(body);
    setCreating(true);
    const result = await pageClient.create(repo, body);
    setCreating(false);
    if (result.outcome !== 'ok') return setProblem(failureMessage(result));
    close();
    onCreated(repo, body.slug);
  };

  return (
    <dialog
      ref={dialog}
      className="new-task-dialog"
      aria-labelledby={titleId}
      onClose={onClose}
      onCancel={(event) => {
        // Escape closes the dialog, but not while the task is being made, as the page would not hear how that ended.
        event.preventDefault();
        if (!creating) close();
      }}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void create();
        }}
      >
        <h2 id={titleId}>New task</h2>
        <p className="muted small">A new task starts in the backlog.</p>
        <fieldset className="editor-body" disabled={creating}>
          <label className="edit-field">
            <span className="edit-label">Repository</span>
            <select value={repo} onChange={(event) => changed(setRepo)(event.target.value)}>
              {repos.map((each) => (
                <option key={each} value={each}>
                  {repoLabel(each)}
                </option>
              ))}
            </select>
          </label>
          <label className="edit-field">
            <span className="edit-label">Slug</span>
            <input type="text" value={slug} placeholder="fix-login" autoFocus spellCheck={false} onChange={(event) => changed(setSlug)(event.target.value)} />
            <span className="muted small">Lowercase letters, digits and hyphens. It names the task and its branch.</span>
          </label>
          <label className="edit-field">
            <span className="edit-label">Goal</span>
            <textarea rows={3} value={goal} onChange={(event) => changed(setGoal)(event.target.value)} onKeyDown={submitOnModEnter} />
          </label>
          <label className="edit-field">
            <span className="edit-label">Kind</span>
            <select value={kind} onChange={(event) => changed(setKind)(event.target.value)}>
              {KINDS.map((each) => (
                <option key={each} value={each}>
                  {each}
                </option>
              ))}
            </select>
          </label>
          <ListField label="Labels" item="label" items={labels} onChange={changed(setLabels)} normalise={(text) => text.trim().toLowerCase()} look="chips" />
          <ListField label="Requirements" item="requirement" items={requires} onChange={changed(setRequires)} placeholder="xcode>=27.3" look="rows" />
        </fieldset>
        {problem !== undefined && (
          <p className="edit-problem" role="alert">
            {problem}
          </p>
        )}
        <div className="editor-buttons">
          <button type="button" className="quiet-button" disabled={creating} onClick={close}>
            Cancel
          </button>
          <button type="submit" className="primary-button" disabled={creating}>
            {creating ? 'Creating…' : 'Create'}
          </button>
        </div>
      </form>
    </dialog>
  );
}
