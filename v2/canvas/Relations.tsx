import { useEffect, useId, useRef, useState } from 'react';
import type { InlineRow, SpaceView } from '../core/planning.js';
import { visibleTaskIds } from '../core/visibility.js';
import type { FixtureCommand } from '../server/commands.js';
import { prerequisite, promoteRow, uuid } from './api';
import { PullLink } from './Changes';
import { stateLabel } from './delivery';
import { Icon } from './icons';
import './relations.css';

type Entry = SpaceView['entries'][number];
type Props = {
  entry: Entry;
  entries: Entry[];
  disabled: boolean;
  save: (commands: FixtureCommand[]) => Promise<boolean>;
  visit: (id: string) => void;
};

function Picker({ choices, disabled, choose, close }: {
  choices: Entry[]; disabled: boolean; choose: (id: string) => void; close: () => void;
}) {
  const list = useId();
  const [query, search] = useState('');
  const [index, highlight] = useState(0);
  const text = query.trim().toLowerCase();
  const results = choices.filter(({ item }) => (item.title + ' ' + item.id).toLowerCase().includes(text));
  const counts = new Map<string, number>();
  for (const { item } of choices) counts.set(item.title, (counts.get(item.title) ?? 0) + 1);
  const active = Math.min(index, results.length - 1);
  useEffect(() => {
    document.getElementById(list + active)?.scrollIntoView({ block: 'nearest' });
  }, [list, active, query]);
  return <div className="relation-picker" onKeyDown={event => {
    if (event.key === 'Escape') { event.preventDefault(); close(); }
  }}>
    <div className="relation-line">
      <input autoFocus type="text" placeholder="Search visible tasks…" role="combobox"
        aria-label="Choose a prerequisite" aria-expanded="true" aria-controls={list} aria-autocomplete="list"
        aria-activedescendant={active >= 0 ? list + active : undefined}
        value={query} onChange={e => { search(e.target.value); highlight(0); }}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing || !results.length) return;
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            highlight((active + (event.key === 'ArrowDown' ? 1 : -1) + results.length) % results.length);
          } else if (event.key === 'Enter') {
            event.preventDefault();
            if (!disabled) choose(results[active].item.id);
          }
        }} />
      <button aria-label="Cancel prerequisite" onClick={close}><Icon name="close" /></button>
    </div>
    <div id={list} role="listbox" aria-label="Visible tasks in this space">
      {results.map((other,i) => <button key={other.item.id} id={list + i} role="option" tabIndex={-1}
        aria-selected={active === i} disabled={disabled} onClick={() => choose(other.item.id)}>
        <span>{other.item.title}{counts.get(other.item.title)! > 1 &&
          <small> · {other.item.id}</small>}</span><small>{stateLabel(other)}</small>
      </button>)}
    </div>
    {!results.length && <p role="status">No matching visible tasks in this space.</p>}
  </div>;
}

type Draft = { original?: InlineRow; title: string; link: string };

function Subtasks({ entry, entries, disabled, save, visit }: Props) {
  const [draft, edit] = useState<Draft>();
  const [confirm, setConfirm] = useState(false);
  const add = useRef<HTMLButtonElement>(null);
  const origin = useRef<HTMLButtonElement | null>(null);
  const rows = entry.rows ?? [];
  const byId = new Map(entries.map(e => [e.item.id, e]));
  const original = draft?.original;
  const current = rows.find(row => row.rowId === original?.rowId);
  const stale = original && original.revision !== current?.revision;
  const dirty = draft && (draft.title !== (original?.title ?? '') || draft.link !== (original?.link ?? ''));
  function begin(button: HTMLButtonElement, row?: InlineRow) {
    origin.current = button;
    setConfirm(false);
    edit({ original: row, title: row?.title ?? '', link: row?.link ?? '' });
  }
  function close() {
    edit(undefined);
    requestAnimationFrame(() => (origin.current?.isConnected ? origin.current : add.current)?.focus());
  }
  async function submit(command: FixtureCommand) {
    if (!disabled && await save([command])) close();
  }
  const editor = draft && <form className="relation-editor" data-unsaved-relation={!!dirty}
    onKeyDown={event => {
      if (event.key === 'Escape') { event.preventDefault(); close(); }
    }} onSubmit={event => {
      event.preventDefault();
      if (!dirty || !draft.title.trim() || stale || confirm || disabled) return;
      const fields = { operation: uuid(), parentId: entry.item.id, title: draft.title.trim(), link: draft.link.trim() || null };
      void submit(original
        ? { ...fields, action: 'edit-row', rowId: original.rowId, revision: original.revision }
        : { ...fields, action: 'create-row', rowId: uuid(), revision: 0 });
    }}>
    <input autoFocus required aria-label="Subtask title" placeholder="Subtask title" value={draft.title}
      onChange={e => edit({ ...draft, title: e.target.value })} />
    <input type="url" aria-label="Subtask link" placeholder="Link (optional)" value={draft.link}
      onChange={e => edit({ ...draft, link: e.target.value })} />
    {stale && <p role="alert">This subtask changed. Copy your draft before reopening it.</p>}
    {confirm && <p>Delete this subtask from every space?</p>}
    <div className="relation-buttons">
      {original && !stale && <button type="button" className="danger" onClick={() => confirm ?
        void submit({ action: 'delete-row', operation: uuid(), parentId: original.parentId,
          rowId: original.rowId, revision: original.revision }) : setConfirm(true)}>
        {confirm ? 'Confirm delete' : 'Delete'}</button>}
      <button type="button" onClick={() => confirm ? setConfirm(false) : close()}>Cancel</button>
      {!confirm && <button type="submit" className="primary" disabled={!dirty || !draft.title.trim() || !!stale}>Save</button>}
    </div>
  </form>;
  return <div>
    <div className="relation-line">
      <h4>Subtasks{rows.length ? ' · ' + rows.length : ''}</h4>
      <button ref={add} className="relation-add" aria-label="Add subtask" disabled={!!draft}
        onClick={e => begin(e.currentTarget)}><Icon name="add" />Add</button>
    </div>
    {rows.map(row => {
      const { rowId, title, childId, link, completed, revision, parentId } = row;
      const child = childId && byId.get(childId);
      if (original?.rowId === rowId) return <div key={rowId}>{editor}</div>;
      return <div key={rowId} className="relation-line">
        {row.promoted ? <button className="relation-target" disabled={!child}
          onClick={() => childId && visit(childId)}>
          <Icon name="branch" /><span>{child ? child.item.title : title}</span>
          <small>{child ? stateLabel(child) : 'Outside space'}</small>
        </button> : <>
          <label className="relation-check">
            <input type="checkbox" checked={completed} onChange={() => void save([{
              action: 'edit-row', operation: uuid(), parentId, rowId, revision, completed: !completed,
            }])} /><span>{title}</span>
          </label>
          <button title="Edit subtask" aria-label={'Edit subtask ' + title} disabled={!!draft}
            onClick={e => begin(e.currentTarget,row)}><Icon name="edit" /></button>
          <button title="Promote to child task" aria-label={'Promote ' + title + ' to child task'}
            onClick={() => void save([promoteRow(entry.placement.spaceId,row)])}><Icon name="promote" /></button>
        </>}
        {link && <a href={link} target="_blank" rel="noreferrer" title={link} aria-label={'Link for ' + title}>
          <PullLink url={link} icon fallback={<Icon name="link" />} /></a>}
      </div>;
    })}
    {!current && editor}
  </div>;
}

function TaskLink({ other, visit }: {other: Entry; visit: Props['visit']}) {
  return <button className="relation-target" onClick={() => visit(other.item.id)}>
    <span>{other.item.title}</span><small>{stateLabel(other)}</small><Icon name="unfold" />
  </button>;
}

function TaskRelations(props: Props) {
  const { entry, entries, disabled, save, visit } = props;
  const [picking, pick] = useState(false);
  const [removed, setRemoved] = useState<{id:string; revision:number}>();
  const trigger = useRef<HTMLButtonElement>(null);
  const visible = visibleTaskIds(entries);
  const others = entries.filter(e => e.item.id !== entry.item.id && visible.has(e.item.id));
  const active = (e: Entry) => entry.dependencyIds?.includes(e.item.id);
  const waiting = others.filter(active);
  const blocks = others.filter(e => e.dependencyIds?.includes(entry.item.id));
  // Undo only the exact edge removal, never a subsequent edit by another agent.
  const undo = removed && entry.dependencyRevisions?.[removed.id] === removed.revision &&
    others.find(e => e.item.id === removed.id && !active(e));
  function close() {
    pick(false);
    requestAnimationFrame(() => trigger.current?.focus());
  }
  async function link(id: string) {
    if (await save([prerequisite('add-dependency', entry, id)])) {
      close();
      setRemoved(undefined);
    }
  }
  return <fieldset className="task-relations" disabled={disabled}>
    <Subtasks {...props} />
    {visible.has(entry.item.id) && <>
      <div>
        <div className="relation-line">
          <h4>Waits for</h4>
          <button ref={trigger} className="relation-add" aria-label="Add prerequisite"
            aria-expanded={picking} onClick={() => pick(!picking)}><Icon name="add" />Add</button>
        </div>
        {picking && <Picker choices={others.filter(e => !active(e))} disabled={disabled} close={close}
          choose={id => void link(id)} />}
        {waiting.map(other => <div className="relation-line" key={other.item.id}>
          <TaskLink other={other} visit={visit} />
          <button aria-label={`Remove prerequisite ${other.item.title} (${other.item.id})`} title="Remove prerequisite"
            onClick={async () => {
              const id = other.item.id;
              const revision = entry.dependencyRevisions?.[id];
              if (revision && await save([prerequisite('remove-dependency', entry, id)])) {
                setRemoved({ id, revision: revision + 1 });
              }
            }}><Icon name="close" /></button>
        </div>)}
        {undo && <div className="relation-line" role="status">
          <span>Removed {undo.item.title}</span><button className="relation-add" onClick={() => void link(undo.item.id)}>Undo</button>
        </div>}
      </div>
      {!!blocks.length && <div>
        <div className="relation-line"><h4>Blocks</h4></div>
        {blocks.map(other => <TaskLink key={other.item.id} other={other} visit={visit} />)}
      </div>}
    </>}
  </fieldset>;
}

export function Relations(props: Props) {
  return <TaskRelations key={props.entry.item.id} {...props} />;
}
