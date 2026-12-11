import { useEffect, useId, useState, type ComponentProps, type KeyboardEvent } from 'react';
import { ListField, pageClient, submitOnModEnter } from './editparts.tsx';
import { TaskDetail } from './taskboard.tsx';
import { deleteAction, draftOf, draftWrites, failureMessage, KINDS, noteWrites, TAGS, type Hold, type NoteChange, type NoteSection, type Tag, type TaskDraft } from './taskedit.ts';
import type { TaskName, TaskRecord, TaskWrite } from './writeapi.ts';

type DetailProps = Omit<ComponentProps<typeof TaskDetail>, 'actions'>;

/** The task detail with an Edit button, which turns the panel into the editor of that task until it is closed. */
export function EditableTaskDetail({ repo, ...detail }: DetailProps & { repo: string }) {
  const [editing, setEditing] = useState<string>();
  const [backFromEditor, setBackFromEditor] = useState(false);
  const task = detail.board.tasks.find((t) => t.slug === detail.selected);
  if (task && editing === task.slug) {
    return (
      <TaskEditor
        name={{ repo, slug: task.slug }}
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
  // A retired task does not change.
  const actions = task && task.column !== 'retired' && (
    <div className="detail-actions">
      <button className="focus-button" autoFocus={backFromEditor} onClick={() => setEditing(task.slug)}>
        Edit
      </button>
    </div>
  );
  return <TaskDetail repo={repo} {...detail} actions={actions} />;
}

type Loaded = { phase: 'loading' } | { phase: 'failed'; message: string } | { phase: 'ready'; record: TaskRecord };

interface EditorProps {
  name: TaskName;
  onClose: () => void;
  onDeleted: () => void;
}

/** Reads the task's record, and edits it once it is read. */
function TaskEditor({ name, onClose, onDeleted }: EditorProps) {
  const [loaded, setLoaded] = useState<Loaded>({ phase: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const { repo, slug } = name;
  useEffect(() => {
    let current = true;
    setLoaded({ phase: 'loading' });
    void pageClient.read({ repo, slug }).then((read) => {
      if (current) setLoaded(read.outcome === 'ok' ? { phase: 'ready', record: read.data } : { phase: 'failed', message: failureMessage(read) });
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
            <button type="button" className="quiet-button" onClick={() => setAttempt((n) => n + 1)}>
              Try again
            </button>
          </div>
        </>
      )}
    </aside>
  );
}

/** What a write changes, as a person names it. */
function writeName(write: TaskWrite): string {
  switch (write.word) {
    case 'edit':
      return write.body.goal !== undefined && write.body.kind !== undefined ? 'the goal and kind' : write.body.goal !== undefined ? 'the goal' : 'the kind';
    case 'labels':
      return 'the labels';
    case 'requires':
      return 'the requirements';
    case 'notes':
      return write.body.items.every(([word]) => word === 'next') ? 'the next step' : 'the notes';
    case 'park':
      return 'parking the task';
    case 'unpark':
      return 'unparking the task';
    case 'block':
      return 'blocking the task';
    case 'unblock':
      return 'unblocking the task';
    case 'discard':
      return 'deleting the task';
  }
}

const listed = (names: string[]): string => (names.length < 2 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);

/** The writes a save runs, the note write among them, or why the draft cannot be saved. */
function pendingWrites(record: TaskRecord, draft: TaskDraft, changes: readonly NoteChange[]): { writes: TaskWrite[]; notes: TaskWrite[] } | string {
  const fields = draftWrites(record, draft);
  if (typeof fields === 'string') return fields;
  const notes = noteWrites(record, changes);
  if (typeof notes === 'string') return notes;
  return { writes: [...fields, ...notes], notes };
}

type Outcome = { saved: true } | { saved: false; error: string; applied: string[] };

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
  const [problem, setProblem] = useState<string>();
  const [outcome, setOutcome] = useState<Outcome>();
  const [saving, setSaving] = useState(false);

  const pending = pendingWrites(record, draft, noteChanges);
  const changed = typeof pending === 'string' || pending.writes.length > 0;
  const edit = (next: Partial<TaskDraft>) => {
    setDraft((shown) => ({ ...shown, ...next }));
    setProblem(undefined);
    setOutcome(undefined);
  };
  const changeNotes = (next: NoteChange[]) => {
    setNoteChanges(next);
    setProblem(undefined);
    setOutcome(undefined);
  };

  const save = async () => {
    if (typeof pending === 'string') return setProblem(pending);
    if (pending.writes.length === 0) return;
    setSaving(true);
    setProblem(undefined);
    setOutcome(undefined);
    const run = await pageClient.writeAll(name, pending.writes);
    // Re-read even after a failed write: the writes before it went through, and the next save must not send them again.
    const read = await pageClient.read(name);
    setSaving(false);
    if (read.outcome !== 'ok') return onLost(`${run.stopped ? 'Not everything was saved' : 'Saved'}, but the page could not read the task again: ${failureMessage(read)}`);
    setRecord(read.data);
    if (run.stopped === undefined) {
      setDraft(draftOf(read.data));
      setNoteChanges([]);
      setOutcome({ saved: true });
      return;
    }
    // The note numbers of a change are those of the record before the save, so they are dropped once written.
    if (run.applied.some((write) => pending.notes.includes(write))) setNoteChanges([]);
    setOutcome({ saved: false, error: failureMessage(run.stopped.failure), applied: run.applied.map(writeName) });
  };

  const onKeyDown = (event: KeyboardEvent<HTMLFormElement>) => {
    if (event.key === 'Escape' && !saving) onClose();
  };

  return (
    <aside className="detail task-editor">
      <form
        aria-labelledby={headingId}
        onKeyDown={onKeyDown}
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <h2 id={headingId}>Edit {name.slug}</h2>
        <fieldset className="editor-body" disabled={saving}>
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
          {problem !== undefined && (
            <p className="edit-problem" role="alert">
              {problem}
            </p>
          )}
          {outcome?.saved === false && (
            <div className="edit-problem" role="alert">
              <p>{outcome.error}</p>
              <p>{outcome.applied.length > 0 ? `Saved before it stopped: ${listed(outcome.applied)}.` : 'Nothing was saved.'}</p>
            </div>
          )}
          <div className="editor-buttons">
            <p className="edit-saved" role="status">
              {outcome?.saved === true && 'Saved.'}
            </p>
            <button type="button" className="quiet-button" disabled={saving} onClick={onClose}>
              {changed ? 'Cancel' : 'Close'}
            </button>
            <button type="submit" className="primary-button" disabled={saving || !changed}>
              {saving ? 'Saving…' : 'Save'}
            </button>
          </div>
        </div>
      </form>
      <DeleteSection name={name} record={record} busy={saving} onDeleted={onDeleted} />
    </aside>
  );
}

const HOLDS: { state: Hold['state']; label: string }[] = [
  { state: 'none', label: 'Not held' },
  { state: 'parked', label: 'Parked' },
  { state: 'blocked', label: 'Blocked' },
];

function HoldField({ record, hold, onChange }: { record: TaskRecord; hold: Hold; onChange: (hold: Hold) => void }) {
  const before = draftOf(record).hold;
  // draftWrites is the one that knows which tasks can be held: a park it refuses is not offered.
  const holdable = before.state !== 'none' || Array.isArray(draftWrites(record, { ...draftOf(record), hold: { state: 'parked', reason: 'a reason' } }));
  if (!holdable) return <p className="muted small">This task is {record.status}, so it cannot be parked or blocked.</p>;
  // Going back to the state the task is in brings back its reason.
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

/** The decisions, constraints, questions and notes of the task, with the removes and adds the person has made but not saved. */
function NoteSections({ record, changes, onChange }: { record: TaskRecord; changes: NoteChange[]; onChange: (changes: NoteChange[]) => void }) {
  const [adding, setAdding] = useState<NoteSection>();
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
              <li key={changes.indexOf(change)} className="adding">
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
              setAdding(undefined);
            }}
            onCancel={() => setAdding(undefined)}
          />
        ) : (
          <button type="button" className="text-button" onClick={() => setAdding(section)}>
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

/** Discard for a backlog task, after a confirm step; for any other task, the retire command, which runs in the CLI. */
function DeleteSection({ name, record, busy, onDeleted }: { name: TaskName; record: TaskRecord; busy: boolean; onDeleted: () => void }) {
  const action = deleteAction(record, name.slug);
  const [confirming, setConfirming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [problem, setProblem] = useState<string>();
  const [copied, setCopied] = useState('');
  const textId = useId();

  const discard = async (write: TaskWrite) => {
    setDeleting(true);
    const result = await pageClient.write(name, write);
    setDeleting(false);
    if (result.outcome === 'ok') onDeleted();
    else setProblem(failureMessage(result));
  };
  const cancel = () => {
    setConfirming(false);
    setProblem(undefined);
  };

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
      ) : confirming ? (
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
            <button type="button" className="danger-button" disabled={deleting} onClick={() => void discard(action.write)}>
              {deleting ? 'Deleting…' : 'Delete'}
            </button>
          </div>
        </div>
      ) : (
        <button type="button" className="danger-button" disabled={busy} onClick={() => setConfirming(true)}>
          Discard
        </button>
      )}
    </section>
  );
}
