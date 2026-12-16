import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { Command, Item, SpaceView } from '../core/planning.js';
import { newItem, uuid } from './api';
import { Icon } from './icons';

export type Panel = { type: 'add' | 'create-space' | 'rename-space' } | { type: 'details'; id: string };
type Entry = SpaceView['entries'][number];

export function Sheet({ panel, view, entry, close, disabled, save, notice }: {
  panel: Panel;
  view?: SpaceView;
  entry?: Entry;
  close: () => void;
  disabled: boolean;
  save: (commands: Command[]) => void;
  notice: ReactNode;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const { item, placement } = entry ?? {};
  const space = view?.space;
  const [title, setTitle] = useState(item?.title ?? (panel.type === 'rename-space' ? space!.title : ''));
  const [kind, setKind] = useState<Item['kind']>('idea');
  const [confirm, setConfirm] = useState(false);
  const heading = {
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
          <h3>{item.title}</h3>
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
            {item && <p>Renaming or promoting this item changes it in every space.</p>}
            <button className="primary" disabled={!title.trim() || title.trim() === item?.title ||
              (panel.type === 'rename-space' && title.trim() === space?.title)}>
              {item || panel.type === 'rename-space' ? 'Save name' : panel.type === 'add' ? `Add ${kind}` : 'Create space'}
            </button>
            {item?.kind === 'idea' &&
              <button type="button" className="secondary" disabled={title !== item.title}
                onClick={() => save([{ action: 'promote', operation: uuid(), id: item.id, revision: item.revision }])}>
                <Icon name="promote" />Promote to task
              </button>}
          </fieldset>
        </form>
        {item && placement && space && <>
          <dl>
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
