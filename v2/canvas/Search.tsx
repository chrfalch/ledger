import { useEffect, useMemo, useRef, useState } from 'react';
import type { SpaceView } from '../core/planning.js';
import { searchEntries } from '../search/search.js';
import { Icon } from './icons';
import './search.css';

type SearchProps = {
  entries: SpaceView['entries'];
  onPick: (id: string) => void;
  disabled: boolean;
};

export function Search({ entries, onPick, disabled }: SearchProps) {
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (disabled) {
      setOpen(false);
      return;
    }
    function shortcut(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing || !(event.metaKey || event.ctrlKey)
        || event.key.toLowerCase() !== 'k' || document.querySelector('dialog[open]')) return;
      const target = event.target;
      if (target instanceof HTMLElement && (target.isContentEditable || target.matches('input, textarea, select'))) return;
      event.preventDefault();
      setOpen(true);
    }
    document.addEventListener('keydown', shortcut);
    return () => document.removeEventListener('keydown', shortcut);
  }, [disabled]);

  return <>
    <button aria-label="Search tasks" title="Search tasks (⌘K / Ctrl+K)" aria-haspopup="dialog"
      disabled={disabled} onClick={() => setOpen(true)}>
      <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24"
        fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
        <circle cx="10" cy="10" r="7" /><path d="m15 15 6 6" />
      </svg>
    </button>
    {open && !disabled && <SearchDialog entries={entries} close={() => setOpen(false)} onPick={onPick} />}
  </>;
}

function SearchDialog({ entries, close, onPick }: Omit<SearchProps, 'disabled'> & { close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [query, setQuery] = useState('');
  const [index, setIndex] = useState(0);
  const cards = useMemo(() => new Map(entries.map(({ item }) => [item.id, item])), [entries]);
  const results = useMemo(() => searchEntries(entries, query), [entries, query]);
  const active = Math.min(index, results.length - 1);

  useEffect(() => { dialog.current?.showModal(); }, []);
  useEffect(() => {
    dialog.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [active, results]);

  function pick(id: string) {
    dialog.current?.close();
    close();
    onPick(id);
  }

  return <dialog ref={dialog} className="task-search" aria-label="Search tasks and ideas" onClose={close}>
    <div className="search-bar">
      <input role="combobox" aria-label="Search tasks and ideas" placeholder="Search by title, ID or subtask"
        autoComplete="off" aria-controls="search-results" aria-expanded="true" aria-autocomplete="list"
        aria-activedescendant={active >= 0 ? 'result-' + active : undefined}
        value={query} onChange={event => { setQuery(event.target.value); setIndex(0); }}
        onKeyDown={event => {
          if (!results.length || event.nativeEvent.isComposing) return;
          if (event.key === 'Enter') {
            event.preventDefault();
            pick(results[active].id);
          } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            setIndex((active + (event.key === 'ArrowDown' ? 1 : -1) + results.length) % results.length);
          }
        }} />
      <button aria-label="Close search" onClick={() => dialog.current?.close()}><Icon name="close" /></button>
    </div>
    <div id="search-results" role="listbox" aria-label="Search results">
      {results.map(({ id, rowTitle }, i) => {
        const item = cards.get(id)!;
        return <div role="option" key={id} id={'result-' + i} className={item.kind}
          aria-selected={active === i} onClick={() => pick(id)}>
          <Icon name={item.kind} />
          <div><strong>{item.title}</strong>
            {rowTitle && <p>Subtask · {rowTitle}</p>}
            <small>{id}</small>
          </div>
        </div>;
      })}
    </div>
    {query.trim() && !results.length && <p role="status">No results found</p>}
  </dialog>;
}
