import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { flushSync } from 'react-dom';
import { PrIcon } from './ChangeVisual';
import type { Menu, Option, Write } from './choices';
import { keep, recover } from './drafts';
import { Icon } from './icons';
import { useKeyboardInset } from './InPlace';
import { useFleet } from './Machines';
import type { Save } from './Saving';
import { useMediaQuery } from './TopBar';
import './choice-picker.css';

type Open<C> = Menu<C> | Write<C>;
type Texts = Record<string, string>;

// Half-written text that outlives the page, by form and then by field.
const stores = new Map<string, { all: Record<string, Texts>; ready: Promise<void> }>();
function storeOf(name: string) {
  const known = stores.get(name);
  if (known) return known;
  const store: { all: Record<string, Texts>; ready: Promise<void> } = { all: {}, ready: Promise.resolve() };
  stores.set(name, store);
  store.ready = recover<Record<string, Texts>>(name, found => {
    for (const [scope, texts] of Object.entries(found)) store.all[scope] = { ...texts, ...store.all[scope] };
    return keep(name, store.all);
  });
  return store;
}
export type Kept = { name: string; scope: string };
/** Text by field. With `kept` it is still there after a reload. */
export function useTexts(kept?: Kept) {
  const [texts, set] = useState<Texts>(() => kept ? storeOf(kept.name).all[kept.scope] ?? {} : {});
  const latest = useRef(texts);
  const show = (next: Texts) => { latest.current = next; set(next); };
  useEffect(() => {
    if (!kept) return;
    let gone = false;
    void storeOf(kept.name).ready.then(() => { if (!gone) show(storeOf(kept.name).all[kept.scope] ?? {}); });
    return () => { gone = true; };
  }, []);
  return [texts, (key: string, text?: string) => {
    const { [key]: _, ...rest } = latest.current;
    const next = text === undefined ? rest : { ...rest, [key]: text };
    show(next);
    if (!kept) return;
    const { all } = storeOf(kept.name);
    if (Object.keys(next).length) all[kept.scope] = next; else delete all[kept.scope];
    keep(kept.name, Object.keys(all).length ? all : undefined);
  }] as const;
}

/** One open choice at a time in a form, and the way back to where it was opened. */
export function usePicker<C>({ root, locked, run, status, kept }: {
  root: RefObject<HTMLElement | null>; locked: boolean; run: (change: C) => void;
  status?: Save<C>['status'];
  /** Keeps half-written text over a reload. */
  kept?: Kept;
}) {
  const [picking, pick] = useState<{ at: string; card: string; open: Open<C>[] }>();
  const [texts, write] = useTexts(kept);
  const phone = useMediaQuery('(max-width: 680px)');
  const word = (id?: string) => id ? root.current?.querySelector<HTMLElement>(`[data-word="${CSS.escape(id)}"]`) : undefined;
  // Text stays until its change is saved or given up.
  const sent = useRef<string>(undefined);
  useEffect(() => {
    if (!sent.current || (status && status !== 'saved')) return;
    write(sent.current);
    sent.current = undefined;
  }, [status]);

  function shut() {
    const at = picking?.at;
    flushSync(() => pick(undefined));
    word(at)?.focus();
  }
  function start(at: string, card: string, open: Open<C>) {
    if (locked) return;
    if (picking?.at === at) return shut();
    // A phone only opens its keyboard inside the tap itself.
    flushSync(() => pick({ at, card, open: [open] }));
  }
  function choose(change: C) {
    if (locked) return;
    shut();
    run(change);
  }
  const top = picking?.open.at(-1);
  const key = picking && top && picking.at + '\n' + top.title;
  const save = (change: C) => {
    if (key! in texts) sent.current = key;
    choose(change);
  };
  const picker = (card: string, label: string) => picking?.card === card && <Picker key={picking.at + picking.open.length} open={top!} phone={phone} label={label}
    choose={option => { if (option.change) save(option.change); else if (option.open) flushSync(() => pick({ ...picking, open: [...picking.open, option.open!] })); }}
    save={save} draft={texts[key!]} write={text => write(key!, text)} close={() => { write(key!); shut(); }} />;
  return { at: picking?.at, start, choose, picker, word, drafted: !!Object.keys(texts).length,
    /** What was typed here and is not saved. */
    unsaved: (at: string) => picking?.at === at || status === 'saving' || status === 'failed' || status === 'conflict' ? undefined :
      Object.entries(texts).find(([field]) => field.startsWith(at + '\n'))?.[1] };
}

export function Mark({ icon, pull }: Pick<Option<unknown>, 'icon' | 'pull'>) {
  if (pull) return <PrIcon state={!pull.fresh || pull.state === 'unknown' ? undefined : pull.state === 'draft' ? 'open' : pull.state} draft={pull.fresh && pull.state === 'draft'} />;
  return icon && <Icon name={icon} />;
}

/** Reads the machines only while their choices are on screen. */
function Fleet({ report }: { report: (capabilities: string[] | 'error') => void }) {
  const feed = useFleet();
  useEffect(() => { if (feed) report(feed === 'error' ? feed : [...new Set(feed.machines.flatMap(machine => machine.capabilities))]); }, [feed]);
  return null;
}

/** A sheet from the bottom, in reach of a thumb. */
function PickerSheet({ title, close, children }: { title: string; close: () => void; children: ReactNode }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useKeyboardInset(dialog);
  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    element.querySelector<HTMLElement>('form input, [role=listbox]')?.focus();
    return () => element.close();
  }, []);
  return <dialog ref={dialog} className="rule-sheet" aria-label={title} onClick={event => { if (event.target === dialog.current) close(); }}
    onCancel={event => { event.preventDefault(); event.stopPropagation(); close(); }}>
    <div className="rule-sheet-head"><strong>{title}</strong><button type="button" aria-label="Close choices" onClick={close}><Icon name="close" /></button></div>
    {children}
  </dialog>;
}

type Text<C> = { draft?: string; write: (text?: string) => void; save: (change: C) => void; close: () => void };
function Picker<C>({ open, phone, label, choose, ...text }: Text<C> & { open: Open<C>; phone: boolean; label: string; choose: (option: Option<C>) => void }) {
  const { close } = text;
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => { if (!phone) box.current?.scrollIntoView({ block: 'nearest' }); }, []);
  const body = <div className="rule-picker" ref={box} onKeyDown={event => {
    if (event.key !== 'Escape' || event.nativeEvent.isComposing) return;
    event.preventDefault();
    event.stopPropagation();
    close();
  }}>{'options' in open ? <Choices menu={open} phone={phone} choose={choose} draft={text.draft} write={text.write} /> : <Writing {...open} {...text} />}</div>;
  return phone ? <PickerSheet title={open.title} close={close}>{body}</PickerSheet> : <div role="group" aria-label={label + ' · ' + open.title}>{body}</div>;
}

function Choices<C>({ menu, phone, choose, draft, write }: Pick<Text<C>, 'draft' | 'write'> & { menu: Menu<C>; phone: boolean; choose: (option: Option<C>) => void }) {
  const id = useId();
  const { typed } = menu;
  const [capabilities, report] = useState<string[] | 'error'>();
  const [text, setText] = useState('');
  // A name that is typed here is worth keeping. A search is not.
  const query = typed ? draft ?? '' : text;
  const search = (next: string) => typed ? write(next || undefined) : setText(next);
  const [marked, mark] = useState<string>();
  const options = useMemo(() => menu.options(Array.isArray(capabilities) ? capabilities : []), [menu, capabilities]);
  const words = query.trim().toLowerCase();
  const found = options.filter(({ label, hint = '' }) => (label + ' ' + hint).toLowerCase().includes(words));
  const own = words && !options.some(option => option.label.toLowerCase() === words) ? typed?.option(query.trim()) : undefined;
  const shown = own ? [...found, own] : found;
  const active = shown.find(option => option.key === marked) ?? shown.find(option => option.selected) ?? shown.find(option => !option.blocked) ?? shown[0];
  const optionId = (option: Option<C>) => id + (option === own ? 'own' : options.indexOf(option));
  const searchable = options.length > 7 || !!typed;
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  // On a phone the keyboard would hide most of the choices.
  useEffect(() => { (searchable && (!phone || !options.length) ? input : list).current?.focus({ preventScroll: true }); }, [searchable]);
  useEffect(() => { if (active) document.getElementById(optionId(active))?.scrollIntoView({ block: 'nearest' }); }, [active?.key]);
  const take = (option?: Option<C>) => { if (option && !option.blocked) choose(option); };
  const at = { 'aria-controls': id, 'aria-activedescendant': active && optionId(active) };
  return <div onKeyDown={event => {
    if (event.nativeEvent.isComposing || !shown.length) return;
    const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
    if (step) mark(shown[(shown.indexOf(active!) + step + shown.length) % shown.length].key);
    else if (event.key === 'Enter' || (event.key === ' ' && event.target !== input.current)) take(active);
    else return;
    event.preventDefault();
  }}>
    {menu.fleet && <Fleet report={report} />}
    {searchable && <input ref={input} type="text" role="combobox" aria-label={'Search · ' + menu.title} placeholder={typed?.placeholder ?? 'Search…'} aria-expanded="true" aria-autocomplete="list" {...at}
      autoCapitalize={typed && 'none'} autoCorrect={typed && 'off'} spellCheck={typed && false} value={query} onChange={event => { search(event.target.value); mark(undefined); }} />}
    <div ref={list} id={id} role="listbox" aria-label={menu.title} tabIndex={0} {...at}>
      {shown.map(option => <div key={option.key} id={optionId(option)} role="option" aria-selected={!!option.selected} aria-disabled={!!option.blocked} data-active={option === active || undefined}
        data-danger={option.danger} onMouseDown={event => event.preventDefault()} onClick={() => take(option)}>
        <span className="rule-mark"><Mark {...option} /></span>
        <span><strong>{option.label}</strong>{(option.blocked ?? option.hint) && <small>{option.blocked ?? option.hint}</small>}</span>
        {option.selected && <Icon name="check" />}
      </div>)}
    </div>
    {!shown.length && <p role="status">{options.length || words ? 'Nothing matches.' : menu.fleet && !capabilities ? 'Asking the machines…' : capabilities === 'error' ? 'The machine reports are not available now.' : menu.empty}</p>}
  </div>;
}

function Writing<C>({ title, label, value, placeholder, max, change, draft: text = value, write, save, close }: Write<C> & Text<C>) {
  const [wrong, setWrong] = useState('');
  const about = useId();
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => { input.current?.focus({ preventScroll: true }); input.current?.select(); }, []);
  return <form onSubmit={event => {
    event.preventDefault();
    const next = change(text.trim());
    if (typeof next === 'string') setWrong(next); else save(next);
  }}>
    <strong aria-hidden="true">{title}</strong>
    <input ref={input} type="text" aria-label={label} aria-invalid={!!wrong} aria-describedby={about} value={text} maxLength={max} placeholder={placeholder} enterKeyHint="done"
      onChange={event => { setWrong(''); write(event.target.value === value ? undefined : event.target.value); }} />
    <p id={about} role="status">{wrong}</p>
    <div><button type="submit" className="primary">Save</button><button type="button" onClick={close}>Cancel</button></div>
  </form>;
}
