import { useEffect, useMemo, useRef, useState } from 'react';
import type { SpaceView } from '../core/planning.js';
import { findSubjects, subjectName, type SubjectRef } from '../search/reference.js';
import { searchEntries } from '../search/search.js';
import { Icon } from './icons';
import './search.css';

type SearchProps = {
  entries: SpaceView['entries'];
  repositories: readonly string[];
  onPick: (id: string) => void;
  onSubject: (subject: SubjectRef) => void;
  disabled: boolean;
};

export function Search({ entries, repositories, onPick, onSubject, disabled }: SearchProps) {
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (disabled) {
      setOpen(false);
      return;
    }
    function shortcut(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing || !(event.metaKey || event.ctrlKey)
        || event.key.toLowerCase() !== 'k' || document.querySelector('dialog:modal')) return;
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
    {open && !disabled && <SearchDialog entries={entries} repositories={repositories} close={() => setOpen(false)}
      onPick={onPick} onSubject={onSubject} />}
  </>;
}

function SearchDialog({ entries, repositories, close, onPick, onSubject }: Omit<SearchProps, 'disabled'> & { close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [query, setQuery] = useState('');
  const [index, setIndex] = useState(0);
  const cards = useMemo(() => new Map(entries.map(({ item }) => [item.id, item])), [entries]);
  const results = useMemo(() => searchEntries(entries, query), [entries, query]);
  // Exact references lead. Matching cards stay available below them.
  const { subjects, unregistered } = useMemo(() => findSubjects(query, repositories), [query, repositories]);
  const count = subjects.length + results.length;
  const active = Math.min(index, count - 1);

  useEffect(() => { dialog.current?.showModal(); }, []);
  useEffect(() => {
    dialog.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [active, results, subjects]);

  function pick(at: number) {
    dialog.current?.close();
    close();
    if (at < subjects.length) onSubject(subjects[at]);
    else onPick(results[at - subjects.length].id);
  }

  return <dialog ref={dialog} className="task-search" aria-label="Search tasks and ideas" onClose={close}>
    <div className="search-bar">
      <input role="combobox" aria-label="Search tasks and ideas" placeholder="Search by title, ID, subtask or PR"
        autoComplete="off" aria-controls="search-results" aria-expanded="true" aria-autocomplete="list"
        aria-activedescendant={active >= 0 ? 'result-' + active : undefined}
        value={query} onChange={event => { setQuery(event.target.value); setIndex(0); }}
        onKeyDown={event => {
          if (!count || event.nativeEvent.isComposing) return;
          if (event.key === 'Enter') {
            event.preventDefault();
            pick(active);
          } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            setIndex((active + (event.key === 'ArrowDown' ? 1 : -1) + count) % count);
          }
        }} />
      <button aria-label="Close search" onClick={() => dialog.current?.close()}><Icon name="close" /></button>
    </div>
    <div id="search-results" role="listbox" aria-label="Search results">
      {subjects.map((subject, i) => <div role="option" key={subject.repo} id={'result-' + i}
        aria-selected={active === i} onClick={() => pick(i)}>
        <Icon name="activity" />
        <div><strong>{subjectName(subject)}</strong><small>Reviews and on-call rounds</small></div>
      </div>)}
      {results.map(({ id, rowTitle }, index) => {
        const i = subjects.length + index;
        const item = cards.get(id)!;
        return <div role="option" key={id} id={'result-' + i} className={item.kind}
          aria-selected={active === i} onClick={() => pick(i)}>
          <Icon name={item.kind} />
          <div><strong>{item.title}</strong>
            {rowTitle && <p>Subtask · {rowTitle}</p>}
            <small>{id}</small>
          </div>
        </div>;
      })}
    </div>
    {query.trim() && !count && <p role="status">{unregistered ? unregistered + ' is not registered in this space' : 'No results found'}</p>}
  </dialog>;
}
