import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { Command, Item, SpaceView } from '../core/planning.js';
import { visibleTaskIds } from '../core/visibility.js';
import { newItem, prerequisite, uuid } from './api';
import { Icon } from './icons';

export type Panel = { type: 'add' | 'create-space' | 'rename-space' }
  | { type: 'details'; id: string }
  | { type: 'row'; id: string; rowId?: string };
type Entry = SpaceView['entries'][number];

function Prerequisites({ entry, entries, disabled, save }: {
  entry: Entry;
  entries: Entry[];
  disabled: boolean;
  save: (commands: Command[]) => void;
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

export function Sheet({ panel, view, entry, close, disabled, save, notice, visit }: {
  panel: Panel;
  view?: SpaceView;
  entry?: Entry;
  close: () => void;
  disabled: boolean;
  save: (commands: Command[]) => void;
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
    element.querySelector('input')?.focus();
    return () => element.close();
  }, []);

  function submit() {
    const name = title.trim();
    if (!name || disabled) return;
    switch (panel.type) {
      case 'add':
        return save(newItem(space!.id, kind, name));
      case 'create-space':
        return save([{ action: 'create-space', operation: uuid(), spaceId: uuid(), title: name }]);
      case 'rename-space':
        return save([{ action: 'rename-space', operation: uuid(), spaceId: space!.id, revision: space!.revision, title: name }]);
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
          <button title="Close" onClick={close}><Icon name="close" /></button>
        </header>
        {notice}
        {item && <div className={item.kind}>
          <span className="kind"><Icon name={item.kind} />{item.kind}</span>
          <h3>{row?.title ?? item.title}</h3>
          {row && <p>{item.title}{row.link && <> · {row.link}</>}</p>}
          {!editingRow && parent && <button className="parent" disabled={disabled} onClick={() => visit(parent.id)}>
            <Icon name="branch" />Parent · {parent.title}
          </button>}
        </div>}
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
            {editingRow && <label>Link (optional)
              <input type="url" value={link} placeholder="https:// or t3-thread://" onChange={event => setLink(event.target.value)} />
            </label>}
            {item && <p>{editingRow ? 'Subtask edits apply in every space.' : 'Renaming or promoting this item changes it in every space.'}</p>}
            <button className="primary" disabled={!title.trim() ||
              (title.trim() === initialTitle && link.trim() === (row?.link ?? ''))}>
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
          {item.kind === 'task' && <Prerequisites entry={entry!} entries={view!.entries} disabled={disabled} save={save} />}
          <dl>
            {item.completed !== undefined && <><dt>Progress</dt><dd>{item.completed ? 'Completed' : 'Open'}</dd></>}
            {item.link && <><dt>Link</dt><dd><a href={item.link} rel="noreferrer" target="_blank">{item.link}</a></dd></>}
            <dt>Item ID</dt><dd><code>{item.id}</code></dd>
            <dt>Revision</dt><dd>{item.revision}</dd>
            <dt>Space</dt><dd>{space.title}</dd>
            <dt>Position</dt><dd>{placement.position ?
              `${Math.round(placement.position.x)}, ${Math.round(placement.position.y)}` : 'Automatic'}</dd>
          </dl>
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
