import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import type { Space, SpaceView } from '../core/planning.js';
import { visibleTaskIds } from '../core/visibility.js';
import { indexView, type IndexedReference, type IndexedTask } from '../search/index.js';
import { findSubjects, subjectName, type SubjectRef } from '../search/reference.js';
import { matches, placeOf, prepare, search, split, termsOf, type Found, type Prepared, type ReferenceHit } from '../search/search.js';
import { loadSearchIndex, recordCopy } from './api';
import { PrIcon } from './ChangeVisual';
import { Icon } from './icons';
import { useKeyboardInset } from './InPlace';
import { readRoute } from './navigation';
import { forgetTasks, recentTasks } from './recent';
import { taskReference } from './reference';
import { spaceChoices } from './spaceTree';
import { useMediaQuery } from './TopBar';
import './search.css';

/** Something to open. Nothing here changes or removes anything. */
export type SearchAction = { key: string; label: string; icon: ReactNode; run: () => void };
type SearchProps = {
  view: SpaceView; spaces: Space[]; actions: SearchAction[];
  onTask: (space: string, id: string) => void;
  onSpace: (id: string) => void;
  onSubject: (subject: SubjectRef) => void;
  onAdd: (text: string) => void;
  disabled: boolean; open: boolean; show: (open: boolean) => void;
};
type Option = { key: string; label: string; icon: ReactNode; className?: string; sub?: ReactNode; meta?: string; keys?: string;
  /** A task that can be copied for an agent. */
  task?: { space: string; task: IndexedTask };
  gone?: boolean; run: () => void };
type Group = { key: string; title: string; options: Option[] };

const noRepositories: string[] = [];
const mac = navigator.platform.startsWith('Mac');
const command = mac ? '⌘' : 'Ctrl ';
const states: Record<string, string> = { open: 'Open', draft: 'Draft', closed: 'Closed', merged: 'Merged' };
const seen = ({ state, stale }: IndexedReference) => !state ? undefined : stale && state !== 'merged' ? 'Last seen ' + state : states[state];

export function Search({ disabled, open, show, ...rest }: SearchProps) {
  useEffect(() => {
    if (disabled) {
      show(false);
      return;
    }
    function shortcut(event: globalThis.KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing || !(event.metaKey || event.ctrlKey)
        || event.key.toLowerCase() !== 'k' || document.querySelector('dialog:modal')) return;
      const target = event.target;
      if (target instanceof HTMLElement && (target.isContentEditable || target.matches('input, textarea, select'))) return;
      event.preventDefault();
      show(true);
    }
    document.addEventListener('keydown', shortcut);
    return () => document.removeEventListener('keydown', shortcut);
  }, [disabled, show]);

  return open && !disabled && <SearchDialog {...rest} close={() => show(false)} />;
}

export function SearchButton({ phone, disabled, onClick }: { phone: boolean; disabled: boolean; onClick: () => void }) {
  return <button type="button" className={phone ? undefined : 'topbar-search'} aria-label="Search or do anything"
    title={`Search or do anything (${command}K)`} aria-haspopup="dialog" disabled={disabled} onClick={onClick}>
    <Magnifier /><span>{phone ? 'Search' : 'Search or do anything'}</span>
    {!phone && <kbd aria-hidden="true">{command}K</kbd>}
  </button>;
}

const Magnifier = () => <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24"
  fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"><circle cx="10" cy="10" r="7" /><path d="m15 15 6 6" /></svg>;

const Marked = ({ text, terms }: { text: string; terms: string[] }) =>
  split(text, terms).map((part, index) => index % 2 ? <mark key={index}>{part}</mark> : part);

function SearchDialog({ view, spaces, actions, close, onTask, onSpace, onSubject, onAdd }: Omit<SearchProps, 'disabled' | 'open' | 'show'> & { close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  // Selecting text can end outside. That is not a click there.
  const outside = useRef(false);
  const id = useId();
  const phone = useMediaQuery('(max-width: 680px)');
  const here = view.space.id;
  // The open space as it was when this opened, so that a refresh behind it moves nothing.
  const [local] = useState(() => prepare(indexView(view, visibleTaskIds(view.entries))));
  const [all, setAll] = useState<Prepared>();
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  // What the rows on screen were found in. A late index only adds rows below them.
  const [base, setBase] = useState(local);
  const [query, setQuery] = useState('');
  const [only, setOnly] = useState(false);
  const [full, setFull] = useState<ReadonlySet<string>>(new Set());
  const [marked, mark] = useState<string>();
  const [copied, setCopied] = useState<{ key: string; text?: string }>();
  const [recent] = useState(() => recentTasks().filter(task => task.id !== readRoute().task));
  const loading = !all && !failed;
  const latest = all ?? local;
  useKeyboardInset(dialog);

  useLayoutEffect(() => { dialog.current?.showModal(); input.current?.focus(); }, []);
  useEffect(() => {
    const controller = new AbortController();
    setFailed(false);
    loadSearchIndex(controller.signal).then(index => {
      if (controller.signal.aborted) return;
      const next = prepare(index);
      setAll(next);
      forgetTasks(recent.filter(task => !next.byId.has(task.id)).map(task => task.id));
    }, () => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [attempt]);

  function change(next: { query?: string; only?: boolean }) {
    setQuery(next.query ?? query);
    setOnly(next.only ?? only);
    setBase(latest);
    setFull(new Set());
    mark(undefined);
    setCopied(undefined);
  }

  const names = useMemo(() => {
    const rows = spaceChoices(spaces);
    const twice = (title: string) => rows.filter(row => row.space.title === title).length > 1;
    return { rows: rows.map(({ space, label }) => ({ id: space.id, label })),
      of: new Map(rows.map(({ space, label }) => [space.id, twice(space.title) ? label : space.title])) };
  }, [spaces]);
  const nameOf = (space: string) => names.of.get(space) ?? space;
  const text = query.trim();
  const terms = termsOf(query);

  function leave(run: () => void) {
    dialog.current?.close();
    close();
    run();
  }

  /** Its latest known title and state. The row stays where it is. */
  function taskOption(task: IndexedTask, sub?: ReactNode, prefer = here): Option {
    const place = placeOf(task, task.places.some(({ space }) => space === here) ? here : prefer);
    const others = task.places.filter(other => other !== place).map(({ space }) => nameOf(space));
    return { key: 'task ' + task.id, label: task.title, icon: <Icon name={task.kind} />, className: task.kind, sub, task: { space: place.space, task },
      meta: [[nameOf(place.space), ...others].join(', '), place.state].filter(Boolean).join(' · '),
      run: () => leave(() => onTask(place.space, task.id)) };
  }
  function referenceOption(one: ReferenceHit, type: 'pull' | 'issue'): Option {
    const [task] = one.tasks;
    const inSpaces = new Set(one.tasks.map(task => nameOf(placeOf(task, here).space)));
    return { key: type + ' ' + one.ref, label: one.title || one.ref,
      icon: type === 'issue' ? <Icon name="issue" /> : <PrIcon state={one.state === 'draft' ? 'open' : one.state as 'open' | 'closed' | 'merged' | undefined} draft={one.state === 'draft'} />,
      sub: one.tasks.length > 1 ? one.tasks.length + ' tasks have it' : 'On ' + task.title,
      meta: [one.title && one.ref, seen(one), [...inSpaces].join(', ')].filter(Boolean).join(' · '),
      run: () => one.tasks.length > 1 ? change({ query: one.ref }) : leave(() => onTask(placeOf(task, here).space, task.id)) };
  }

  function groupsOf(found: Found) {
    const about = (key: string) => {
      const one = [...latest.pulls, ...latest.issues].find(one => one.ref === key);
      return one ? [one.ref, seen(one), one.title].filter(Boolean).join(' · ') : key.startsWith('npm:') ? key.slice(4) : 'Has this link';
    };
    const tasks = found.tasks.map(({ task, row, byId, held }) => taskOption(latest.byId.get(task.id) ?? task,
      held ? about(held) : row ? <>Subtask · <Marked text={row} terms={terms} /></> : byId && <Marked text={task.id} terms={terms} />));
    // Only the repositories of the open space have reviews and rounds here.
    const { subjects, unregistered } = findSubjects(query, view.space.repositories ?? noRepositories);
    const reviews: Group = { key: 'reviews', title: 'Reviews and on-call rounds', options: subjects.map(subject => ({ key: 'subject ' + subject.repo,
      label: subjectName(subject), icon: <Icon name="activity" />, meta: nameOf(here), run: () => leave(() => onSubject(subject)) })) };
    const count = (space: string) => all?.tasks.filter(task => task.places.some(place => place.space === space)).length;
    const groups: Group[] = [
      { key: 'tasks', title: 'Tasks', options: tasks },
      { key: 'spaces', title: 'Spaces', options: found.spaces.map(({ id, label }) => ({ key: 'space ' + id, label: label.split(' › ').at(-1)!, icon: <Icon name="space" />,
        meta: [label.split(' › ').slice(0, -1).join(' › '), all && count(id) + (count(id) === 1 ? ' task' : ' tasks'), id === here && 'Open now'].filter(Boolean).join(' · '),
        run: () => leave(() => onSpace(id)) })) },
      { key: 'pulls', title: 'Pull requests', options: found.pulls.map(one => referenceOption(one, 'pull')) },
      { key: 'issues', title: 'Issues', options: found.issues.map(one => referenceOption(one, 'issue')) },
    ];
    // An exact number leads to its tasks, and otherwise to its history.
    groups.splice(found.asked?.held ? 1 : 0, 0, reviews);
    return { groups: groups.filter(group => group.options.length), asked: found.asked, unregistered };
  }

  const find = (index: Prepared) => search(index, query, { space: here, only, spaces: names.rows });
  const first = useMemo(() => find(base), [base, query, only, names]);
  const later = useMemo(() => base === latest ? undefined : find(latest), [base, latest, query, only, names]);
  const main = groupsOf(first);
  const late = later && groupsOf(later);
  const have = new Set(main.groups.flatMap(group => group.options.map(option => option.key)));
  const added = late?.groups.flatMap(group => group.options.filter(option => !have.has(option.key))) ?? [];

  const remembered = recent.filter(({ id, space }) => !only || (latest.byId.get(id)?.places ?? [{ space }]).some(place => place.space === here)).slice(0, 7)
    .map((task): Option => {
      const known = latest.byId.get(task.id);
      if (known) return taskOption(known, undefined, task.space);
      const gone = !!all || !names.of.has(task.space);
      return { key: 'task ' + task.id, label: task.title, icon: <Icon name="task" />, className: 'task', gone,
        meta: gone ? 'No longer in Ledger' : nameOf(task.space), run: () => leave(() => onTask(task.space, task.id)) };
    });
  const link = !!main.asked && URL.canParse(text);
  const add: Option = { key: 'add', label: link ? 'Add a task with this link' : `Add a task called “${text}”`, icon: <Icon name="add" />, meta: nameOf(here),
    keys: command + '↵', run: () => leave(() => onAdd(text)) };
  const doing = actions.filter(({ label }) => !text || matches(terms, label)).map(({ run, ...action }): Option => ({ ...action, run: () => leave(run) }));
  const groups: Group[] = [
    ...text ? main.groups : remembered.length ? [{ key: 'recent', title: 'Recent tasks', options: remembered }] : [],
    { key: 'do', title: 'Do', options: text ? [add, ...doing] : doing },
    { key: 'added', title: 'Also found', options: added },
  ].filter(group => group.options.length).map(group => {
    const some = group.key === 'tasks' || group.key === 'added' ? 5 : 3;
    if (['recent', 'do'].includes(group.key) || group.options.length <= some + 1 || full.has(group.key)) return group;
    const rest = group.options.length - some;
    const more = 'More ' + (group.key === 'added' ? 'results' : group.title.toLowerCase());
    return { ...group, options: [...group.options.slice(0, some), { key: 'more ' + group.key, label: more, icon: null, className: 'search-more', meta: String(rest),
      run: () => { setFull(new Set(full).add(group.key)); mark(group.options[some].key); } }] };
  });

  const options = groups.flatMap(group => group.options);
  const hits = text ? [...main.groups.flatMap(group => group.options), ...added] : remembered;
  // Without a result, Enter must not add a task while other spaces are still being read.
  const active = options.find(option => option.key === marked) ?? (hits.length ? options.find(option => option.key === hits[0].key) : loading || !text ? undefined : options[0]);
  const at = (option?: Option) => option && id + 'result-' + options.indexOf(option);
  useEffect(() => { if (active) document.getElementById(at(active)!)?.scrollIntoView({ block: 'nearest' }); }, [active?.key]);

  // One line above the rows. Its height never changes for one query.
  const empty = !text ? !recent.length && 'Tasks you open are listed here.' : !main.groups.length || (main.asked && !main.asked.held);
  const it = main.asked?.type === 'link' ? 'this link' : text.startsWith('http') && main.asked ? 'this ' + ({ pull: 'pull request', issue: 'issue', package: 'release' } as Record<string, string>)[main.asked.type] : text;
  const none = main.asked ? 'No task has ' + it : 'No results found';
  const message = typeof empty === 'string' ? empty : !empty ? `${hits.length} ${hits.length === 1 ? 'result' : 'results'}` :
    later?.asked?.held || (!main.asked && added.length) ? 'Not in this space. Other spaces have it, see below.' :
      (loading ? main.asked ? none + ' in this space. Reading the other spaces…' : 'Nothing in this space. Reading the other spaces…' :
        failed || only ? none + ' in this space.' : none + '.') + (main.unregistered ? ' ' + main.unregistered + ' is not registered in this space.' : '');

  const target = active?.task;
  async function copy(control: 'copy for agent in search' | 'search shortcut') {
    if (!target) return;
    const reference = taskReference(target.space, target.task);
    // Recorded either way: the fallback box selects the text when it is focused. @ref LLP 0026#copy-events
    recordCopy(target.space, target.task.id, control);
    try {
      await navigator.clipboard.writeText(reference);
      setCopied({ key: active.key });
    } catch { setCopied({ key: active.key, text: reference }); }
  }

  function keys(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing) return;
    const field = event.currentTarget;
    const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
    const modified = event.metaKey || event.ctrlKey;
    if (event.key === 'Enter') {
      event.preventDefault();
      if (modified) add.run(); else if (!event.repeat && active && !active.gone) active.run();
    } else if (step && options.length) {
      event.preventDefault();
      const index = active ? options.indexOf(active) + step : step > 0 ? 0 : -1;
      mark(options.at(index % options.length)!.key);
    } else if (event.key.toLowerCase() === 'c' && modified && !event.shiftKey && !event.altKey && target &&
      field.selectionStart === field.selectionEnd && !getSelection()?.toString()) {
      event.preventDefault();
      void copy('search shortcut');
    }
  }
  const stay = (event: React.MouseEvent) => event.preventDefault();

  return <dialog ref={dialog} className="task-search" aria-label="Search" onClose={close}
    onPointerDown={event => { outside.current = event.target === dialog.current; }}
    onClick={event => { if (outside.current && event.target === dialog.current) dialog.current.close(); }}>
    <div className="search-bar">
      <Magnifier />
      <input ref={input} type="text" role="combobox" aria-label="Search or do anything" placeholder={phone ? 'Search' : 'Search, or paste a PR, issue or link'}
        autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false} enterKeyHint="go"
        aria-controls={id} aria-expanded="true" aria-autocomplete="list" aria-activedescendant={at(active)}
        value={query} onChange={event => change({ query: event.target.value })} onKeyDown={keys} />
      <div className="search-scope" role="group" aria-label="Where to search" onMouseDown={stay}>
        <button type="button" aria-pressed={!only} onClick={() => change({ only: false })}>All spaces</button>
        <button type="button" aria-pressed={only} title={nameOf(here)} onClick={() => change({ only: true })}>This space</button>
      </div>
      <button type="button" className="search-close" aria-label="Close search" onClick={() => dialog.current?.close()}><Icon name="close" /></button>
    </div>
    <div className="search-list" onMouseDown={stay}>
      <p className={empty ? 'search-note' : 'sr-only'} role="status">{message}</p>
      <div id={id} role="listbox" aria-label="Results">
        {groups.map(group => <div role="group" key={group.key} aria-labelledby={id + group.key}>
          <h3 id={id + group.key}>{group.title}</h3>
          {group.options.map(option => <div role="option" key={option.key} id={at(option)} className={option.className}
            aria-selected={option === active} aria-disabled={option.gone || undefined} onClick={() => { if (!option.gone) option.run(); }}>
            <span className="search-icon">{option.icon}</span>
            <span className="search-text"><strong><Marked text={option.label} terms={option.key === 'add' ? [] : terms} /></strong>
              {option.sub && <small>{option.sub}</small>}</span>
            {option.meta && <small className="search-meta" title={option.meta}>{option.meta}</small>}
            {!phone && (option.keys || option === active) && <kbd aria-hidden="true">{option.keys ?? '↵'}</kbd>}
          </div>)}
        </div>)}
      </div>
    </div>
    {copied?.text && <textarea className="search-copy" aria-label="T3 reference" readOnly rows={4} value={copied.text} onFocus={event => event.currentTarget.select()} />}
    <footer data-quiet={(!failed && !loading) || undefined}>
      {!phone && <>
        <span aria-hidden="true"><kbd>↑↓</kbd> Move</span><span aria-hidden="true"><kbd>↵</kbd> Open</span>
        <button type="button" disabled={!target} onMouseDown={stay} onClick={() => void copy('copy for agent in search')}><kbd aria-hidden="true">{command}C</kbd> Copy for agent</button>
      </>}
      <span className="search-state" role="status">{copied && !copied.text && copied.key === active?.key ? 'Copied.' :
        failed ? `The other spaces could not be read. This is only ${nameOf(here)}.` : loading ? 'Reading the other spaces…' : ''}</span>
      {failed && <button type="button" className="secondary" onMouseDown={stay} onClick={() => setAttempt(attempt + 1)}>Try again</button>}
    </footer>
  </dialog>;
}
