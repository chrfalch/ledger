import { useEffect, useId, useRef, useState } from 'react';
import type { InlineRow, SpaceView } from '../core/planning.js';
import { visibleTaskIds } from '../core/visibility.js';
import type { FixtureCommand } from '../server/commands.js';
import { prerequisite, promoteRow, uuid } from './api';
import { PullLink } from './Changes';
import { stateLabel } from './delivery';
import { needsOperator } from './runRows';
import { Icon } from './icons';
import './relations.css';

type Entry = SpaceView['entries'][number];
type Props = {
  addIssue: () => void;
  addNpm: () => void;
  addPull: () => void;
  entry: Entry;
  entries: Entry[];
  disabled: boolean;
  save: (commands: FixtureCommand[]) => Promise<boolean>;
  visit: (id: string) => void;
};

export function Picker({ choices, disabled, choose, close, label = 'prerequisite' }: {
  choices: Entry[]; disabled: boolean; label?: string; choose: (id: string) => void; close: () => void;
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
        aria-label={'Choose a ' + label} aria-expanded="true" aria-controls={list} aria-autocomplete="list"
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
      <button type="button" aria-label={'Cancel ' + label} onClick={close}><Icon name="close" /></button>
    </div>
    <div id={list} role="listbox" aria-label="Visible tasks in this space">
      {results.map((other,i) => <button type="button" key={other.item.id} id={list + i} role="option" tabIndex={-1}
        aria-selected={active === i} disabled={disabled} onClick={() => choose(other.item.id)}>
        <span>{other.item.title}{counts.get(other.item.title)! > 1 &&
          <small> · {other.item.id}</small>}</span><small>{stateLabel(other)}</small>
      </button>)}
    </div>
    {!results.length && <p role="status">No matching visible tasks in this space.</p>}
  </div>;
}

type Draft = { original?: InlineRow; title: string; link: string };

function Subtasks({ entry, entries, disabled, save, visit, draft, edit, add }: Props & {
  draft?: Draft; edit: (draft?: Draft) => void; add: React.RefObject<HTMLButtonElement | null>;
}) {
  const [confirm, setConfirm] = useState(false);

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
    setConfirm(false);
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
      {original && !stale && !confirm && <button type="button" title="Promote to child task"
        aria-label={'Promote ' + original.title + ' to child task'} disabled={!!dirty}
        onClick={() => void submit(promoteRow(entry.placement.spaceId, original))}>Promote to child task</button>}
      {original && !stale && <button type="button" className="danger" onClick={() => confirm ?
        void submit({ action: 'delete-row', operation: uuid(), parentId: original.parentId,
          rowId: original.rowId, revision: original.revision }) : setConfirm(true)}>
        {confirm ? 'Confirm delete' : 'Delete'}</button>}
      <button type="button" onClick={() => confirm ? setConfirm(false) : close()}>Cancel</button>
      {!confirm && <button type="submit" className="primary" disabled={!dirty || !draft.title.trim() || !!stale}>Save</button>}
    </div>
  </form>;
  if (!rows.length && !draft) return null;
  return <div>
    <div className="relation-line">
      <h4>Subtasks{rows.length ? ' · ' + rows.length : ''}</h4>
    </div>
    {rows.map(row => {
      const { rowId, title, childId, link, completed, revision, parentId } = row;
      const child = childId && byId.get(childId);
      if (original?.rowId === rowId) return <div key={rowId}>{editor}</div>;
      return <div key={rowId} className="relation-line">
        {row.promoted ? <button className="relation-target" disabled={!child}
          onClick={() => childId && visit(childId)}>
          <Icon name="branch" /><span>{child ? child.item.title : title}</span>
          {child && needsOperator(child, byId) ? <span className="chip run-needs">Needs you</span> :
            <small>{child ? stateLabel(child) : 'Outside space'}</small>}
        </button> : <>
          <label className="relation-check">
            <input type="checkbox" checked={completed} onChange={() => void save([{
              action: 'edit-row', operation: uuid(), parentId, rowId, revision, completed: !completed,
            }])} /><span>{title}</span>
          </label>
          <button title="Edit subtask" aria-label={'Edit subtask ' + title} disabled={!!draft}
            onClick={e => begin(e.currentTarget,row)}><Icon name="edit" /></button>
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
  const [draft, edit] = useState<Draft>();
  const [adding, setAdding] = useState(false);
  const [picking, pick] = useState(false);
  const [removed, setRemoved] = useState<{id:string; revision:number}>();
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!adding) return;
    const outside = (e: Event) => { if (!menu.current?.contains(e.target as Node)) setAdding(false); };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('focusin', outside);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('focusin', outside);
    };
  }, [adding]);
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
  return <fieldset id="task-dependencies" className="task-relations" disabled={disabled}>
    <Subtasks {...props} draft={draft} edit={edit} add={trigger} />
    {visible.has(entry.item.id) && <>
      {!!(waiting.length || picking || undo) && <div>
        <div className="relation-line">
          <h4>Waits for</h4>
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
      </div>}
      {!!blocks.length && <div>
        <div className="relation-line"><h4>Blocks</h4></div>
        {blocks.map(other => <TaskLink key={other.item.id} other={other} visit={visit} />)}
      </div>}
    </>}
    <div className="relation-menu" ref={menu} onKeyDown={e => {
      if (adding && e.key === 'Escape') { e.preventDefault(); setAdding(false); trigger.current?.focus(); }
    }}>
      <button id="add-relationship" ref={trigger} className="relation-add" aria-expanded={adding}
        onClick={() => setAdding(!adding)}><Icon name="add" />Add relationship</button>
      {adding && <div role="group" aria-label="Add relationship">
        <button disabled={!!draft} onClick={() => {
          setAdding(false); edit({ title:'', link:'' });
        }}>Add subtask</button>
        <button disabled={picking} onClick={() => { setAdding(false); pick(true); }}>Add prerequisite</button>
        <button onClick={() => { setAdding(false); props.addPull(); }}>Add pull request</button>
        <button onClick={() => { setAdding(false); props.addNpm(); }}>Add npm release</button>
        <button onClick={() => { setAdding(false); props.addIssue(); }}>Add issue</button>
      </div>}
    </div>
  </fieldset>;
}

export function Relations(props: Props) {
  return <TaskRelations key={props.entry.item.id} {...props} />;
}
