import { useEffect, useId, useRef, useState, type ComponentProps, type KeyboardEvent } from 'react';
import { ListField, submitOnModEnter } from './editparts.tsx';
import { postNotice } from './notices.tsx';
import { TaskDetail } from './taskboard.tsx';
import {
  canHold,
  deleteAction,
  discardProblem,
  draftOf,
  failureMessage,
  KINDS,
  NOTES_DROPPED,
  noteWrites,
  rebaseDraft,
  saveTask,
  saveWrites,
  TAGS,
  type DeleteAction,
  type Hold,
  type NoteChange,
  type NoteSection,
  type Rebased,
  type SaveResult,
  type SaveWrites,
  type Tag,
  type TaskDraft,
} from './taskedit.ts';
import { pageClient, type TaskName, type TaskRecord, type TaskWrite } from './writeapi.ts';

type DetailProps = Omit<ComponentProps<typeof TaskDetail>, 'actions'>;

/**
 * A value for autoFocus that clears itself once used: autoFocus acts as an element mounts, and a value left set would
 * take focus again whenever that element mounts later for another reason.
 */
function useFocusOnce<T>(): [T | undefined, (value: T) => void] {
  const [value, setValue] = useState<T>();
  useEffect(() => {
    if (value !== undefined) setValue(undefined);
  }, [value]);
  return [value, setValue];
}

/** Whether the component is still on the page: a write can end after its editor is gone. */
function useMounted(): { readonly current: boolean } {
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  return mounted;
}

/** The task detail with an Edit button, which turns the panel into the editor of that task until it is closed. */
export function EditableTaskDetail({ repo, ...detail }: DetailProps & { repo: string }) {
  const [editing, setEditing] = useState<string>();
  const [backFromEditor, setBackFromEditor] = useFocusOnce<true>();
  const task = detail.board.tasks.find((t) => t.slug === detail.selected);
  if (task && editing === task.slug) {
    return (
      <TaskEditor
        name={{ repo, slug: task.slug }}
        status={task.status}
        onClose={() => {
          setEditing(undefined);
          setBackFromEditor(true);
        }}
        onDeleted={() => {
          setEditing(undefined);
          detail.onSelect(undefined);
        }}
      />
    );
  }
  const discard = task && deleteAction({ status: task.status }, task.slug);
  const actions =
    task &&
    (task.status === 'retired' ? (
      <p className="detail-actions muted small">This task is already retired, so it cannot be edited.</p>
    ) : (
      <div className="detail-actions">
        <button className="focus-button" autoFocus={backFromEditor} onClick={() => setEditing(task.slug)}>
          Edit
        </button>
        {discard?.action === 'discard' && (
          // Keyed so a confirm step left open does not carry over to the next task shown.
          <DiscardControl key={`${repo}/${task.slug}`} name={{ repo, slug: task.slug }} action={discard} busy={false} onDeleted={() => detail.onSelect(undefined)} />
        )}
      </div>
    ));
  return <TaskDetail repo={repo} {...detail} actions={actions} />;
}

type Loaded = { phase: 'loading' } | { phase: 'failed'; message: string } | { phase: 'unavailable'; message: string; discardable: boolean } | { phase: 'ready'; record: TaskRecord };

interface EditorProps {
  name: TaskName;
  onClose: () => void;
  onDeleted: () => void;
}

/** Reads the task's record, and edits it once it is read. `status` is the board's, which a task with no record still has. */
function TaskEditor({ name, status, onClose, onDeleted }: EditorProps & { status: string }) {
  const [loaded, setLoaded] = useState<Loaded>({ phase: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const { repo, slug } = name;
  useEffect(() => {
    let current = true;
    setLoaded({ phase: 'loading' });
    void pageClient.read({ repo, slug }).then((read) => {
      if (!current) return;
      if (read.outcome === 'ok') setLoaded({ phase: 'ready', record: read.data });
      // An archived copy is not the task a discard deletes.
      else if (read.outcome === 'unavailable') setLoaded({ phase: 'unavailable', message: failureMessage(read), discardable: read.reason === 'legacy' });
      else setLoaded({ phase: 'failed', message: failureMessage(read) });
    });
    return () => {
      current = false;
    };
  }, [repo, slug, attempt]);

  if (loaded.phase === 'ready') {
    return <TaskForm name={name} initial={loaded.record} onClose={onClose} onDeleted={onDeleted} onLost={(message) => setLoaded({ phase: 'failed', message })} />;
  }
  return (
    <aside className="detail task-editor">
      <h2>Edit {slug}</h2>
      {loaded.phase === 'loading' ? (
        <p className="muted">Reading the task…</p>
      ) : (
        <>
          <p className="edit-problem" role="alert">
            {loaded.message}
          </p>
          <div className="editor-buttons">
            <button type="button" className="quiet-button" onClick={onClose}>
              Close
            </button>
            {loaded.phase === 'failed' && (
              <button type="button" className="quiet-button" onClick={() => setAttempt((n) => n + 1)}>
                Try again
              </button>
            )}
          </div>
          {loaded.phase === 'unavailable' && loaded.discardable && <DeleteSection name={name} status={status} busy={false} onDeleted={onDeleted} />}
        </>
      )}
    </aside>
  );
}

/** Whether `save` would change the task: a save the form refuses is a change the person made too. */
const changesTask = (save: SaveWrites | string): boolean => typeof save === 'string' || save.fields.length > 0 || save.notes !== undefined;

/**
 * What a person reads of a save that ended, and whether it went wrong. `staged` says the person had note changes staged,
 * and `rebased` is their draft moved onto the task as it is now, with the edit it could not keep.
 */
function resultLines(result: SaveResult, staged: boolean, rebased: Rebased | undefined): { lines: string[]; failed: boolean } {
  const dropped = rebased?.dropped;
  const droppedLines = dropped === undefined ? [] : [dropped];
  switch (result.outcome) {
    case 'saved':
      return { lines: ['Saved.'], failed: false };
    case 'changed': {
      // Staged note changes are always dropped here, so only the draft can hold a kept edit.
      const kept = rebased !== undefined && changesTask(saveWrites(result.record, rebased.draft, []));
      const others = dropped !== undefined || staged ? 'other ' : '';
      const changed = `The task changed elsewhere since you opened it, so nothing was saved. The form shows it as it is now${kept ? `, with your ${others}edits kept` : ''}.`;
      return { lines: [changed, ...(staged ? [NOTES_DROPPED] : []), ...droppedLines], failed: true };
    }
    case 'stopped':
      return { lines: [...result.lines, ...droppedLines], failed: true };
    case 'unread':
    case 'lost':
      return { lines: [result.message], failed: true };
  }
}

interface FormProps extends EditorProps {
  initial: TaskRecord;
  /** The record could not be read again after a save, so the form has nothing true to edit. */
  onLost: (message: string) => void;
}

function TaskForm({ name, initial, onClose, onDeleted, onLost }: FormProps) {
  const headingId = useId();
  const [record, setRecord] = useState(initial);
  const [draft, setDraft] = useState(() => draftOf(initial));
  const [noteChanges, setNoteChanges] = useState<NoteChange[]>([]);
  const [message, setMessage] = useState<{ lines: string[]; failed: boolean }>();
  const [saving, setSaving] = useState(false);
  const [discarding, setDiscarding] = useState(false);
  // State changes only at the next render, so it cannot stop a second submit that comes before it.
  const savingNow = useRef(false);
  const mounted = useMounted();
  const form = useRef<HTMLFormElement>(null);
  const saveButton = useRef<HTMLButtonElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const [savesEnded, setSavesEnded] = useState(0);

  const busy = saving || discarding;
  const save = saveWrites(record, draft, noteChanges);
  const changed = changesTask(save);
  const edit = (next: Partial<TaskDraft>) => {
    setDraft((shown) => ({ ...shown, ...next }));
    setMessage(undefined);
  };
  const changeNotes = (next: NoteChange[]) => {
    setNoteChanges(next);
    setMessage(undefined);
  };

  // The control that had focus was disabled while saving, so focus goes to one the person can use, unless they moved it off the form.
  useEffect(() => {
    if (savesEnded === 0) return;
    const active = document.activeElement;
    if (active !== null && active !== document.body && !form.current?.contains(active)) return;
    (saveButton.current?.disabled ? closeButton.current : saveButton.current)?.focus();
  }, [savesEnded]);

  const submit = async () => {
    if (typeof save === 'string') return setMessage({ lines: [save], failed: true });
    if (!changed || savingNow.current) return;
    savingNow.current = true;
    setSaving(true);
    setMessage(undefined);
    const result = await saveTask(pageClient, name, record, save);
    savingNow.current = false;
    const rebased = result.outcome === 'changed' || result.outcome === 'stopped' ? rebaseDraft(record, draft, result.record) : undefined;
    const shown = resultLines(result, noteChanges.length > 0, rebased);
    if (!mounted.current) return postNotice(`${name.slug}: ${shown.lines.join(' ')}`, shown.failed);
    setSaving(false);
    if (result.outcome === 'lost') return onLost(result.message);
    setSavesEnded((n) => n + 1);
    setMessage(shown);
    if (result.outcome === 'unread') return;
    setRecord(result.record);
    setDraft(rebased?.draft ?? draftOf(result.record));
    // Staged notes are numbered against the record the form had, so they go once that record is gone or they were sent.
    if (result.outcome !== 'stopped' || !result.notesKept) setNoteChanges([]);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLFormElement>) => {
    if (event.key === 'Escape' && !busy) onClose();
  };

  return (
    <aside className="detail task-editor">
      <form
        ref={form}
        aria-labelledby={headingId}
        onKeyDown={onKeyDown}
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <h2 id={headingId}>Edit {name.slug}</h2>
        <fieldset className="editor-body" disabled={busy}>
          <label className="edit-field">
            <span className="edit-label">Goal</span>
            <textarea rows={3} value={draft.goal} onChange={(event) => edit({ goal: event.target.value })} onKeyDown={submitOnModEnter} autoFocus />
          </label>
          <label className="edit-field">
            <span className="edit-label">Kind</span>
            <select value={draft.kind} onChange={(event) => edit({ kind: event.target.value })}>
              {(KINDS.includes(draft.kind) ? KINDS : [draft.kind, ...KINDS]).map((kind) => (
                <option key={kind} value={kind}>
                  {kind}
                </option>
              ))}
            </select>
          </label>
          <ListField label="Labels" item="label" items={draft.labels} onChange={(labels) => edit({ labels })} normalise={(text) => text.trim().toLowerCase()} look="chips" />
          <ListField label="Requirements" item="requirement" items={draft.requires} onChange={(requires) => edit({ requires })} placeholder="xcode>=27.3" look="rows" />
          <label className="edit-field">
            <span className="edit-label">Next step</span>
            <input type="text" value={draft.next} onChange={(event) => edit({ next: event.target.value })} />
          </label>
          <HoldField record={record} hold={draft.hold} onChange={(hold) => edit({ hold })} />
          <NoteSections record={record} changes={noteChanges} onChange={changeNotes} />
        </fieldset>
        <div className="editor-footer">
          {message?.failed && (
            <div className="edit-problem" role="alert">
              {message.lines.map((line, index) => (
                <p key={index}>{line}</p>
              ))}
            </div>
          )}
          <div className="editor-buttons">
            <p className="edit-saved" role="status">
              {message?.failed === false && message.lines.join(' ')}
            </p>
            <button ref={closeButton} type="button" className="quiet-button" disabled={busy} onClick={onClose}>
              {changed ? 'Cancel' : 'Close'}
            </button>
            <button ref={saveButton} type="submit" className="primary-button" disabled={busy || !changed}>
              {saving ? 'Saving…' : 'Save'}
            </button>
          </div>
        </div>
      </form>
      <DeleteSection name={name} status={record.status} busy={saving} onBusy={setDiscarding} onDeleted={onDeleted} />
    </aside>
  );
}

const HOLDS: { state: Hold['state']; label: string }[] = [
  { state: 'none', label: 'Not held' },
  { state: 'parked', label: 'Parked' },
  { state: 'blocked', label: 'Blocked' },
];

function HoldField({ record, hold, onChange }: { record: TaskRecord; hold: Hold; onChange: (hold: Hold) => void }) {
  if (!canHold(record)) return <p className="muted small">This task is {record.state}, so it cannot be parked or blocked.</p>;
  const before = draftOf(record).hold;
  const holdFor = (state: Hold['state']): Hold => (state === before.state ? before : state === 'parked' ? { state, reason: '' } : state === 'blocked' ? { state, on: '' } : { state });
  return (
    <fieldset className="edit-field">
      <legend className="edit-label">Hold</legend>
      <div className="hold-choices">
        {HOLDS.map(({ state, label }) => (
          <label key={state} className="toggle">
            <input type="radio" name="hold" checked={hold.state === state} onChange={() => onChange(holdFor(state))} />
            {label}
          </label>
        ))}
      </div>
      {hold.state === 'parked' && (
        <label className="edit-field">
          <span className="edit-label">Reason</span>
          <input type="text" value={hold.reason} onChange={(event) => onChange({ state: 'parked', reason: event.target.value })} />
        </label>
      )}
      {hold.state === 'blocked' && (
        <label className="edit-field">
          <span className="edit-label">Blocked on</span>
          <input type="text" value={hold.on} onChange={(event) => onChange({ state: 'blocked', on: event.target.value })} />
        </label>
      )}
    </fieldset>
  );
}

type Entry = { number: number; text: string; detail?: string; removable: boolean };

const SECTIONS: { section: NoteSection; title: string; entries: (record: TaskRecord) => Entry[] }[] = [
  {
    section: 'decision',
    title: 'Decisions',
    entries: ({ decisions }) =>
      decisions.map(({ number, text, reason, tag }) => ({ number, text, detail: [reason && `Because ${reason}`, tag].filter(Boolean).join(' · '), removable: true })),
  },
  { section: 'constraint', title: 'Constraints', entries: ({ constraints }) => constraints.map(({ number, text, source }) => ({ number, text, detail: source && `From ${source}`, removable: true })) },
  { section: 'question', title: 'Questions', entries: ({ questions }) => questions.map(({ number, text, resolved }) => ({ number, text, detail: resolved ? 'Answered' : undefined, removable: true })) },
  { section: 'note', title: 'Notes', entries: ({ notes }) => notes.map(({ number, text, removable }) => ({ number, text, removable })) },
];

const addedDetail = (change: Extract<NoteChange, { add: NoteSection }>): string =>
  change.add === 'decision' ? `New · Because ${change.because} · ${change.tag}` : change.add === 'constraint' ? `New · From ${change.source}` : 'New';

const stagedKeys = new WeakMap<NoteChange, number>();
let lastStagedKey = 0;

/** A key that stays with a staged change while others are added and undone around it. */
function stagedKey(change: NoteChange): number {
  const key = stagedKeys.get(change) ?? ++lastStagedKey;
  stagedKeys.set(change, key);
  return key;
}

/** The decisions, constraints, questions and notes of the task, with the removes and adds the person has made but not saved. */
function NoteSections({ record, changes, onChange }: { record: TaskRecord; changes: NoteChange[]; onChange: (changes: NoteChange[]) => void }) {
  const [adding, setAdding] = useState<NoteSection>();
  const [backFromAdder, setBackFromAdder] = useFocusOnce<NoteSection>();
  const closeAdder = (section: NoteSection) => {
    setAdding(undefined);
    setBackFromAdder(section);
  };
  const removing = (section: NoteSection, number: number) => changes.some((change) => 'remove' in change && change.remove === section && change.number === number);
  const toggleRemove = (section: NoteSection, number: number) =>
    onChange(removing(section, number) ? changes.filter((change) => !('remove' in change && change.remove === section && change.number === number)) : [...changes, { remove: section, number }]);

  return SECTIONS.map(({ section, title, entries }) => {
    const shown = entries(record);
    const added = changes.filter((change): change is Extract<NoteChange, { add: NoteSection }> => 'add' in change && change.add === section);
    return (
      <section key={section} className="note-section">
        <h3>{title}</h3>
        {shown.length + added.length === 0 ? (
          <p className="muted small">No {title.toLowerCase()} yet.</p>
        ) : (
          <ul className="note-list" aria-label={title}>
            {shown.map(({ number, text, detail, removable }) => {
              const gone = removing(section, number);
              return (
                <li key={number} className={gone ? 'removing' : undefined}>
                  <div className="note-text">
                    {gone ? <del>{text}</del> : text}
                    {detail && <div className="muted small">{detail}</div>}
                  </div>
                  {removable && (
                    <button type="button" className="text-button" aria-label={`${gone ? 'Undo remove' : 'Remove'} ${section} ${number}`} onClick={() => toggleRemove(section, number)}>
                      {gone ? 'Undo' : 'Remove'}
                    </button>
                  )}
                </li>
              );
            })}
            {added.map((change) => (
              <li key={stagedKey(change)} className="adding">
                <div className="note-text">
                  {change.text}
                  <div className="muted small">{addedDetail(change)}</div>
                </div>
                <button type="button" className="text-button" aria-label={`Undo new ${section}: ${change.text}`} onClick={() => onChange(changes.filter((each) => each !== change))}>
                  Undo
                </button>
              </li>
            ))}
          </ul>
        )}
        {adding === section ? (
          <NoteAdder
            record={record}
            section={section}
            onAdd={(change) => {
              onChange([...changes, change]);
              closeAdder(section);
            }}
            onCancel={() => closeAdder(section)}
          />
        ) : (
          <button type="button" className="text-button" autoFocus={backFromAdder === section} onClick={() => setAdding(section)}>
            New {section}
          </button>
        )}
      </section>
    );
  });
}

const capital = (word: string): string => `${word.charAt(0).toUpperCase()}${word.slice(1)}`;

/** The fields one new entry of `section` needs. Enter adds it and Escape drops it; neither reaches the form around it. */
function NoteAdder({ record, section, onAdd, onCancel }: { record: TaskRecord; section: NoteSection; onAdd: (change: NoteChange) => void; onCancel: () => void }) {
  const [text, setText] = useState('');
  const [because, setBecause] = useState('');
  const [tag, setTag] = useState<Tag>(TAGS[0]);
  const [source, setSource] = useState('');
  const [problem, setProblem] = useState<string>();

  const change = (): NoteChange =>
    section === 'decision' ? { add: section, text, because, tag } : section === 'constraint' ? { add: section, text, source } : { add: section, text };
  const add = () => {
    const made = change();
    const checked = noteWrites(record, [made]);
    if (typeof checked === 'string') setProblem(checked);
    else onAdd(made);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.stopPropagation();
      onCancel();
    } else if (event.key === 'Enter' && event.target instanceof HTMLInputElement) {
      event.preventDefault();
      add();
    }
  };
  const field = (label: string, value: string, set: (value: string) => void, autoFocus = false) => (
    <label className="edit-field">
      <span className="edit-label">{label}</span>
      <input
        type="text"
        value={value}
        autoFocus={autoFocus}
        onChange={(event) => {
          set(event.target.value);
          setProblem(undefined);
        }}
      />
    </label>
  );

  return (
    <div role="group" aria-label={`New ${section}`} className="note-adder" onKeyDown={onKeyDown}>
      {field(capital(section), text, setText, true)}
      {section === 'decision' && (
        <>
          {field('Because', because, setBecause)}
          <label className="edit-field">
            <span className="edit-label">How it is known</span>
            <select value={tag} onChange={(event) => setTag(TAGS.find((each) => each === event.target.value) ?? TAGS[0])}>
              {TAGS.map((each) => (
                <option key={each} value={each}>
                  {each}
                </option>
              ))}
            </select>
          </label>
        </>
      )}
      {section === 'constraint' && field('Source', source, setSource)}
      {problem !== undefined && (
        <p className="edit-problem" role="alert">
          {problem}
        </p>
      )}
      <div className="editor-buttons">
        <button type="button" className="quiet-button" onClick={onCancel}>
          Cancel
        </button>
        <button type="button" className="quiet-button" onClick={add}>
          Add
        </button>
      </div>
    </div>
  );
}

interface DeleteProps {
  name: TaskName;
  /** Where the task is kept: only a backlog task is discarded here. */
  status: string;
  /** A save runs, so a discard must wait. */
  busy: boolean;
  /** Whether a discard runs, so the form waits for it. */
  onBusy?: (discarding: boolean) => void;
  onDeleted: () => void;
}

/** Discard for a backlog task, after a confirm step; for any other task, the retire command, which runs in the CLI. */
function DeleteSection({ name, status, ...discard }: DeleteProps) {
  const action = deleteAction({ status }, name.slug);
  const [copied, setCopied] = useState('');

  return (
    <section className="delete-section">
      <h3>Delete</h3>
      {action.action === 'command' ? (
        <>
          <p>{action.reason}</p>
          <div className="command-row">
            <code>{action.command}</code>
            <button
              type="button"
              className="quiet-button"
              aria-label="Copy the retire command"
              onClick={() =>
                navigator.clipboard.writeText(action.command).then(
                  () => setCopied('Copied.'),
                  () => setCopied('Could not copy. Select the command and copy it.'),
                )
              }
            >
              Copy
            </button>
            <span className="muted small" role="status">
              {copied}
            </span>
          </div>
        </>
      ) : (
        <DiscardControl name={name} action={action} {...discard} />
      )}
    </section>
  );
}

type DiscardProps = Omit<DeleteProps, 'status'> & { action: Extract<DeleteAction, { action: 'discard' }> };

/** The Discard button, which turns into a confirm step that deletes the task. */
function DiscardControl({ name, action, busy, onBusy = () => {}, onDeleted }: DiscardProps) {
  const [confirming, setConfirming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [problem, setProblem] = useState<string>();
  const [backFromConfirm, setBackFromConfirm] = useFocusOnce<true>();
  const mounted = useMounted();
  const textId = useId();

  const discard = async (write: TaskWrite) => {
    setDeleting(true);
    onBusy(true);
    const result = await pageClient.write(name, write);
    // With the control gone, the panel may show another task now, which onDeleted would clear.
    if (!mounted.current) {
      const notice = result.outcome === 'ok' ? 'Deleted.' : result.outcome === 'failed' ? discardProblem(result) : `Not deleted. ${discardProblem(result)}`;
      return postNotice(`${name.slug}: ${notice}`, result.outcome !== 'ok');
    }
    setDeleting(false);
    onBusy(false);
    if (result.outcome === 'ok') onDeleted();
    else setProblem(discardProblem(result));
  };
  const cancel = () => {
    setConfirming(false);
    setProblem(undefined);
    setBackFromConfirm(true);
  };

  if (!confirming) {
    return (
      <button type="button" className="danger-button" disabled={busy} autoFocus={backFromConfirm} onClick={() => setConfirming(true)}>
        Discard
      </button>
    );
  }
  return (
    <div
      className="confirm-box"
      role="alertdialog"
      aria-label={`Discard ${name.slug}`}
      aria-describedby={textId}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && !deleting) cancel();
      }}
    >
      <p id={textId}>{action.confirm}</p>
      {problem !== undefined && (
        <p className="edit-problem" role="alert">
          {problem}
        </p>
      )}
      <div className="editor-buttons">
        <button type="button" className="quiet-button" disabled={deleting} onClick={cancel} autoFocus>
          Cancel
        </button>
        <button type="button" className="danger-button" disabled={deleting || busy} onClick={() => void discard(action.write)}>
          {deleting ? 'Deleting…' : 'Delete'}
        </button>
      </div>
    </div>
  );
}
