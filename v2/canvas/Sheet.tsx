import { PullLink } from './Changes';
import { SelectForAgent } from './AgentSelection';
import { Usage } from './Usage';
import { DescriptionEditor } from './Description';
import { Execution } from './Execution';
import { Worktree } from './Worktree';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { FixtureCommand } from '../server/commands.js';
import type { Item, SpaceView } from '../core/planning.js';
import { visibleTaskIds } from '../core/visibility.js';
import { loadHistory, newItem, prerequisite, uuid, type ItemHistoryEntry } from './api';
import { PlacementPreview } from './PlacementPreview';
import { Icon } from './icons';

export type Panel = { type: 'add' | 'create-space' | 'rename-space' }
  | { type: 'details'; id: string }
  | { type: 'row'; id: string; rowId?: string };
type Entry = SpaceView['entries'][number];

function CopyForT3({ spaceId, item }: { spaceId: string; item: Item }) {
  const [status, setStatus] = useState<'copied' | 'manual'>();
  const reference = [
    `Space ID: ${spaceId}`, `Item ID: ${item.id}`,
    `Title: ${JSON.stringify(item.title)}`, `Item revision: ${item.revision}`,
  ].join('\n');

  async function copy() {
    try {
      await navigator.clipboard.writeText(reference);
      setStatus('copied');
    } catch {
      setStatus('manual');
    }
  }

  return <div className="copy-reference">
    <button type="button" className="secondary" onClick={copy}>Copy for T3</button>
    <p role="status">{status === 'copied' ? 'Reference copied.' : status === 'manual' ?
      'Clipboard unavailable. Copy the reference below.' : 'Copies a reference only. Grants no permission to edit.'}</p>
    {status === 'manual' && <textarea aria-label="T3 reference" readOnly rows={5} value={reference}
      autoFocus onFocus={event => event.target.select()} />}
  </div>;
}

function Prerequisites({ entry, entries, disabled, save }: {
  entry: Entry;
  entries: Entry[];
  disabled: boolean;
  save: (commands: FixtureCommand[]) => void;
}) {
  const [choice, setChoice] = useState('');
  const visible = visibleTaskIds(entries);
  if (!visible.has(entry.item.id)) return null;
  const others = entries.filter(e => e.item.id !== entry.item.id && visible.has(e.item.id));
  const active = (e: Entry) => entry.dependencyIds?.includes(e.item.id);
  const waitingFor = others.filter(active);
  const choices = others.filter(e => !active(e));
  const selected = choices.find(e => e.item.id === choice);
  return (
    <fieldset className="prerequisites" disabled={disabled}>
      <legend>Prerequisites</legend>
      <p>This task waits for its prerequisites. Edits apply across spaces and keep parent links intact.</p>
      <div role="status">
        {waitingFor.length ? waitingFor.map(({ item }) =>
          <div className="prerequisite" key={item.id}>
            <span>{item.title}<code>{item.id}</code></span>
            <button className="danger" aria-label={`Remove prerequisite ${item.title} (${item.id})`}
              onClick={() => save([prerequisite('remove-dependency', entry, item.id)])}>Remove</button>
          </div>) : 'No visible prerequisites.'}
      </div>
      {choices.length > 0 && <>
        <label>Choose a prerequisite
          <select value={selected ? choice : ''} onChange={event => setChoice(event.target.value)}>
            <option value="" disabled>Select a visible task</option>
            {choices.map(({ item }) => <option key={item.id} value={item.id}>{item.title} · {item.id}</option>)}
          </select>
        </label>
        <button className="secondary" disabled={!selected} onClick={() => {
          if (selected) save([prerequisite('add-dependency', entry, selected.item.id)]);
          setChoice('');
        }}>Add prerequisite</button>
      </>}
    </fieldset>
  );
}

function formatHistory(entries: ItemHistoryEntry[]) {
  return entries.map((entry, index) => {
    const previous = entries[index - 1];
    let change: string;
    let title: string | undefined = entry.title;
    if (!previous) {
      change = `Created as ${entry.kind}`;
    } else if (entry.kind !== previous.kind && entry.title !== previous.title) {
      change = `Promoted from ${previous.kind} to ${entry.kind} and renamed`;
    } else if (entry.kind !== previous.kind) {
      change = `Promoted from ${previous.kind} to ${entry.kind}`;
      title = undefined;
    } else if (entry.title !== previous.title) {
      change = 'Renamed';
    } else {
      change = 'Updated';
    }
    return { revision: entry.revision, change, title };
  }).reverse();
}

function History({ spaceId, itemId, revision }: { spaceId: string; itemId: string; revision: number }) {
  const [state, setState] = useState<
    | { status: 'loading' }
    | { status: 'ready'; entries: ItemHistoryEntry[] }
    | { status: 'error'; message: string }
  >({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setState({ status: 'loading' });
    void loadHistory(spaceId, itemId, controller.signal).then(
      entries => { if (!controller.signal.aborted) setState({ status: 'ready', entries }); },
      cause => {
        if (controller.signal.aborted) return;
        setState({ status: 'error', message: cause instanceof Error ? cause.message : 'Request failed' });
      },
    );
    return () => controller.abort();
  }, [spaceId, itemId, revision, attempt]);

  const rows = state.status === 'ready' ? formatHistory(state.entries) : [];
  return (
    <div className="history" role="region" aria-labelledby="history-heading">
      <div className="history-header">
        <h4 id="history-heading">History</h4>
        {state.status === 'ready' && <small>{rows.length} {rows.length === 1 ? 'revision' : 'revisions'}</small>}
      </div>
      <p>Title and promotion revisions for this item.</p>
      {state.status === 'loading' && <p role="status">Loading history…</p>}
      {state.status === 'error' && <div className="history-error" role="status">
        <span>Could not load history. {state.message}</span>
        <button type="button" className="secondary" onClick={() => setAttempt(count => count + 1)}>Retry</button>
      </div>}
      {state.status === 'ready' && (rows.length ? <ol reversed>
        {rows.map(row => <li key={row.revision}>
          <code className="rev">r{row.revision}</code>
          <span className="change">{row.change}</span>
          {row.title && <span className="snapshot">{row.title}</span>}
        </li>)}
      </ol> : <p>No recorded revisions.</p>)}
    </div>
  );
}

export function Sheet({ panel, view, entry, close, disabled, save, notice, visit, showRelated }: {
  showRelated: (id: string) => void;
  panel: Panel;
  view?: SpaceView;
  entry?: Entry;
  close: () => void;
  disabled: boolean;
  save: (commands: FixtureCommand[]) => void;
  notice: ReactNode;
  visit: (id: string) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const { item, placement } = entry ?? {};
  const space = view?.space;
  const editingRow = panel.type === 'row';
  const row = editingRow ? entry?.rows?.find(r => r.rowId === panel.rowId) : undefined;
  const parent = item?.parentId && view?.entries.find(e => e.item.id === item.parentId)?.item;
  const initialTitle = editingRow ? row?.title : panel.type === 'rename-space' ? space!.title : item?.title;
  // On conflict, keep edited fields and pick up fresh values for untouched ones.
  const [note, setNote] = useState('');
  const initialRepos = panel.type === 'rename-space' ? space!.repositories?.join(', ') ?? '' : '';
  const [repoText, setRepoText] = useState(initialRepos);
  const repositories = repoText.split(',').map(r => r.trim()).filter(Boolean);
  const [draftTitle, setTitle] = useState<string>();
  const [draftLink, setLink] = useState<string>();
  const title = draftTitle ?? initialTitle ?? '';
  const link = draftLink ?? row?.link ?? '';
  const [kind, setKind] = useState<Item['kind']>('idea');
  const [confirm, setConfirm] = useState(false);
  const heading = {
    row: row ? 'Edit subtask' : 'Add subtask',
    add: 'Add item', 'create-space': 'New space', 'rename-space': 'Rename space', details: 'Item details',
  }[panel.type];

  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    if (panel.type !== 'details') element.querySelector('input')?.focus();
    return () => element.close();
  }, [panel.type]);

  function submit() {
    const name = title.trim();
    if (!name || disabled) return;
    switch (panel.type) {
      case 'add':
        return save([{ ...newItem(space!.id, kind, name), ...(note.trim() ? {
          description: { context: note.trim(), goal: '', acceptanceCriteria: '', links: [] },
        } : {}) }]);
      case 'create-space':
        return save([{ action: 'create-space', repositories, operation: uuid(), spaceId: uuid(), title: name }]);
      case 'rename-space':
        return save([{ action: 'rename-space', repositories, operation: uuid(), spaceId: space!.id, revision: space!.revision, title: name }]);
      case 'row': {
        const fields = { operation: uuid(), parentId: panel.id, title: name, link: link.trim() || null };
        if (panel.rowId) {
          if (!row || row.promoted) return;
          return save([{ ...fields, action: 'edit-row', rowId: row.rowId, revision: row.revision }]);
        }
        return save([{ ...fields, action: 'create-row', rowId: uuid(), revision: 0 }]);
      }
      case 'details':
        return save([{ action: 'rename', operation: uuid(), id: item!.id, revision: item!.revision, title: name }]);
    }
  }

  return (
    <dialog ref={dialog} aria-labelledby="heading" onCancel={event => { event.preventDefault(); close(); }}
      onClick={event => { if (event.target === dialog.current) close(); }}>
      <div className="sheet">
        <header>
          <h2 id="heading">{heading}</h2>
          <button aria-label="Close" title="Close" onClick={close}><Icon name="close" /></button>
        </header>
        {notice}
        {item && <div className={item.kind}>
          <span className="kind"><Icon name={item.kind} />{item.kind}</span>
          <h3>{row?.title ?? item.title}</h3>
          {row && <p>{item.title}{row.link && <> · <PullLink url={row.link} fallback={row.link} /></>}</p>}
          {!editingRow && item.kind === 'task' && <button className="secondary" disabled={disabled}
            onClick={() => showRelated(item.id)}><Icon name="branch" />Focus on related tasks</button>}
          {!editingRow && parent && <button className="parent" disabled={disabled} onClick={() => visit(parent.id)}>
            <Icon name="branch" />Parent · {parent.title}
          </button>}
        </div>}
        {panel.type === 'details' && space && item?.kind === 'task' && <>
          <Execution key={JSON.stringify([space.id, item.id])} spaceId={space.id} itemId={item.id}
            parent={parent || undefined} visit={visit} />
          <Worktree key={JSON.stringify(['worktree', space.id, item.id])} spaceId={space.id} itemId={item.id} />
          <Usage key={JSON.stringify(['usage', space.id, item.id])} spaceId={space.id} itemId={item.id} />
        </>}
        {!row && entry?.updates && <section className="reports" aria-label="Progress reports">
          <h4>Progress reports</h4>
          {entry.updates.map(update => <div key={update.revision}>
            <span className={'chip report ' + update.stage}>
              <span className="chip-text">{update.stage} · {update.agent}</span>
            </span>
            <time dateTime={new Date(update.at).toISOString()}>{new Date(update.at).toLocaleString()}</time>
            <p>{update.note}</p>
          </div>)}
        </section>}
        <form onSubmit={event => { event.preventDefault(); submit(); }}>
          <fieldset disabled={disabled}>
            {panel.type === 'add' && <div className="kinds">
              {(['idea', 'task'] as const).map(value =>
                <button type="button" className={value} key={value} aria-pressed={kind === value}
                  onClick={() => setKind(value)}><Icon name={value} />{value}</button>)}
            </div>}
            <label>{panel.type.endsWith('space') ? 'Space name' : 'Title'}
              <input required value={title} placeholder={panel.type === 'add' ? `Give your ${kind} a title` : ''}
                onChange={event => setTitle(event.target.value)} />
            </label>
            {panel.type === 'add' && <label>Note (optional)
              <textarea rows={3} value={note} onChange={event => setNote(event.target.value)}
                placeholder="What should you remember?" />
            </label>}
            {panel.type.endsWith('space') && <label>Repositories (optional)
              <input value={repoText} onChange={event => setRepoText(event.target.value)}
                placeholder="expo/expo, facebook/react-native" />
              <small>Comma-separated owner/repo names. Planning context only.</small>
            </label>}
            {editingRow && <label>Link (optional)
              <input type="url" value={link} placeholder="https:// or t3-thread://" onChange={event => setLink(event.target.value)} />
            </label>}
            {item && <p>{editingRow ? 'Subtask edits apply in every space.' : 'Renaming or promoting this item changes it in every space.'}</p>}
            <button className="primary" disabled={!title.trim() ||
              (title.trim() === initialTitle && repoText === initialRepos && link.trim() === (row?.link ?? ''))}>
              {editingRow ? (row ? 'Save subtask' : 'Add subtask') :
                item || panel.type === 'rename-space' ? 'Save name' : panel.type === 'add' ? `Add ${kind}` : 'Create space'}
            </button>
            {item?.kind === 'idea' &&
              <button type="button" className="secondary" disabled={title !== item.title}
                onClick={() => save([{ action: 'promote', operation: uuid(), id: item.id, revision: item.revision }])}>
                <Icon name="promote" />Promote to task
              </button>}
          </fieldset>
        </form>
        {!editingRow && item && placement && space && <>
          {(item.kind === 'idea' || visibleTaskIds(view!.entries).has(item.id)) &&
            <DescriptionEditor key={item.id} item={item} disabled={disabled} save={save} />}
          <CopyForT3 key={item.revision} spaceId={space.id} item={item} />
          {item.kind === 'task' && <SelectForAgent id={item.id} />}
          {item.kind === 'task' && <PlacementPreview entry={entry!} disabled={disabled} save={save} />}
          {item.kind === 'task' && <Prerequisites entry={entry!} entries={view!.entries} disabled={disabled} save={save} />}
          <dl>
            {item.completed !== undefined && <><dt>Progress</dt><dd>{item.completed ? 'Completed' : 'Open'}</dd></>}
            {item.link && <><dt>Link</dt><dd><PullLink url={item.link} fallback={<a href={item.link} rel="noreferrer" target="_blank">{item.link}</a>} /></dd></>}
            <dt>Item ID</dt><dd><code>{item.id}</code></dd>
            <dt>Revision</dt><dd>{item.revision}</dd>
            <dt>Space</dt><dd>{space.title}</dd>
            <dt>Position</dt><dd>{placement.position ?
              `${Math.round(placement.position.x)}, ${Math.round(placement.position.y)}` : 'Automatic'}</dd>
          </dl>
          <History spaceId={space.id} itemId={item.id} revision={item.revision} />
          <div className="remove">
            {confirm && <p>Remove this card from {space.title}? The item stays in Ledger and in any other spaces.</p>}
            <button className="danger" disabled={disabled} onClick={() => confirm ?
              save([{ action: 'remove-placement', operation: uuid(), spaceId: space.id, itemId: item.id, revision: placement.revision }]) :
              setConfirm(true)}>{confirm ? 'Confirm removal' : 'Remove from space'}</button>
            {confirm && <button onClick={() => setConfirm(false)}>Cancel</button>}
          </div>
        </>}
      </div>
    </dialog>
  );
}
