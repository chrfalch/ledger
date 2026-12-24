import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import type { SpaceView } from '../core/planning.js';
import { requirements } from '../core/requirements.js';
import { loadView, Rejected, send, sendOrder, uuid } from './api';
import { PrIcon } from './ChangeVisual';
import { stateLabel } from './delivery';
import { Icon } from './icons';
import { useKeyboardInset } from './InPlace';
import { useFleet } from './Machines';
import { addMenu, command, meaning, obstacle, plain, reads, rebase, reverse, rules, standing, summary, wordOf, type Change, type Menu, type Option, type Rule, type Word, type Write } from './ruleText';
import { useMediaQuery } from './TopBar';
import './rules.css';

type Entry = SpaceView['entries'][number];
type Props = { view: SpaceView; entry: Entry };

// Requirements were once kept only in the browser. They stay here until the
// operator saves or forgets them.
const localKey = (id: string) => 'ledger.placement.' + id;
function localNeeds({ id, requirements: saved }: Entry['item']): string[] {
  if (saved) return [];
  try { return requirements(JSON.parse(localStorage.getItem(localKey(id)) ?? '[]')); } catch { return []; }
}

/** The rules in a few lines, and the way to change them. */
export function RulesSummary({ view, entry, disabled, open }: Props & { disabled: boolean; open: () => void }) {
  const lines = useMemo(() => summary({ view, entry, state: stateLabel }, localNeeds(entry.item)), [view, entry]);
  const about = useId();
  return <section className="rules-summary" aria-label="Waiting and approval">
    <button type="button" id="open-rules" aria-describedby={about} disabled={disabled} onClick={open}>
      <span><strong>Waiting and approval</strong>
        <span id={about}>{lines.slice(0, 4).map((line, index) => <span key={index}>{line} </span>)}
          {lines.length > 4 && <span>And {lines.length - 4} more.</span>}
          {!lines.length && <span>No rules.</span>}</span>
      </span><Icon name="unfold" />
    </button>
  </section>;
}

type Save = { change: Change } & ({ status: 'saving' | 'saved' | 'conflict' } | { status: 'failed'; error: string });

/** One change at a time. Ledger is read first, so a repeat is never saved twice. */
function useRuleSave(space: string, id: string, reload: () => Promise<unknown>) {
  const [save, set] = useState<Save>();
  const [undo, setUndo] = useState<Change>();
  const pending = useRef<Promise<boolean>>(undefined);
  async function write(change: Change, undoing: boolean) {
    set({ status: 'saving', change });
    try {
      for (let left = 4; ; left--) {
        const view = await loadView(space);
        const entry = view.entries.find(other => other.item.id === id);
        if (!entry) throw new Rejected('This task is no longer in this space.');
        const context = { view, entry };
        const blocked = obstacle(context, change);
        if (blocked) throw new Rejected(blocked);
        const now = standing(entry, change);
        if (now === 'done') break;
        if (now === 'conflict') {
          await reload();
          set({ status: 'conflict', change });
          return false;
        }
        const next = command(context, change, uuid());
        try {
          await (next.action === 'set-delivery-order' ? sendOrder(next) : send(next));
          break;
        } catch (error) {
          if (!(error instanceof Rejected) || error.message !== 'Stale revision' || !left) throw error;
        }
      }
      await reload();
      setUndo(undoing ? undefined : reverse(change));
      set({ status: 'saved', change });
      return true;
    } catch (error) {
      const reason = (error as Error).message.replace(/\.?$/, '.');
      if (error instanceof Rejected) await reload();
      set({ status: 'failed', change, error: !(error instanceof Rejected) ? `Not confirmed. ${reason} Trying again will not save it twice.` :
        /cycle/.test(reason) ? 'Not saved. Two things would wait for each other.' : 'Not saved. ' + reason });
      return false;
    }
  }
  return { save, undo, pending, drop: () => set(undefined), run: (change: Change, undoing = false) => { pending.current = write(change, undoing); } };
}

/** The sentences of one task, and what they mean now. */
export function Rules({ view, entry, disabled, reload, back, close }: Props & {
  disabled: boolean; reload: () => Promise<unknown>;
  /** `sure` when there is nothing left to lose. */
  back: (sure?: boolean) => void; close: () => void;
}) {
  const { item } = entry;
  const context = { view, entry, state: stateLabel };
  const [local, setLocal] = useState(() => localNeeds(item));
  const { save, undo, pending, drop, run } = useRuleSave(view.space.id, item.id, reload);
  const [picking, pick] = useState<{ at: string; card: string; open: (Menu | Write)[] }>();
  // Half-written text by the word it belongs to. Another word can be opened meanwhile.
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const root = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const phone = useMediaQuery('(max-width: 680px)');
  const saving = save?.status === 'saving';
  const locked = disabled || saving;
  const word = (id?: string) => id ? root.current?.querySelector<HTMLElement>(`[data-word="${CSS.escape(id)}"]`) : undefined;

  useEffect(() => heading.current?.focus({ preventScroll: true }), []);
  // A changed word can be another element. Keep the place for the keyboard.
  useEffect(() => {
    if (save?.status === 'saved' && document.activeElement === document.body) (word(wordOf(save.change)) ?? word('add'))?.focus();
  }, [save]);

  function shut() {
    const at = picking?.at;
    flushSync(() => pick(undefined));
    word(at)?.focus();
  }
  function start(at: string, card: string, open: Menu | Write) {
    if (locked) return;
    if (picking?.at === at) return shut();
    // A phone only opens its keyboard inside the tap itself.
    flushSync(() => pick({ at, card, open: [open] }));
  }
  function choose(change: Change) {
    if (locked) return;
    shut();
    run(change);
  }
  async function leave() {
    if (!saving) back();
    else if (await pending.current) back(true);
  }
  const top = picking?.open.at(-1);
  const draft = picking && top && picking.at + top.title;
  function write(text?: string) {
    setDrafts(({ [draft!]: _, ...rest }) => text === undefined ? rest : { ...rest, [draft!]: text });
  }
  const picker = (card: string, label: string) => picking?.card === card && <Picker key={picking.at + picking.open.length} open={top!} phone={phone} label={label}
    choose={option => { if (option.change) choose(option.change); else if (option.open) flushSync(() => pick({ ...picking, open: [...picking.open, option.open!] })); }}
    save={change => { write(); choose(change); }} draft={drafts[draft!]} write={write} close={() => { write(); shut(); }} />;

  const all = rules(context, local);
  const failed = save?.status === 'failed' && save;
  const conflict = save?.status === 'conflict' && save;
  return <div className="sheet rules" ref={root} data-in-place="" data-unsaved-rules={saving || !!failed || !!conflict || !!Object.keys(drafts).length}>
    <header>
      <div className="sheet-heading">
        <div className="task-path">
          <button type="button" className="task-back" aria-label={'Back to ' + item.title} onClick={() => void leave()}><Icon name="unfold" /><span>{item.title}</span></button>
          <div className="save-status">
            <span className="sr-only" role="status">{save?.status === 'saved' ? 'Saved' : conflict ? 'The rule was changed somewhere else. Choose which one to keep.' : ''}</span>
            {saving ? <span aria-hidden="true">Saving…</span> : failed ? <span className="failed" aria-hidden="true">Not saved</span> :
              conflict ? <span className="conflict" aria-hidden="true">Choose a rule</span> : save && <span className="saved" aria-hidden="true"><Icon name="check" />Saved</span>}
            {undo && !failed && !conflict && <button type="button" className="link" aria-label="Undo the last change" aria-disabled={locked} onClick={() => { if (!locked) run(undo, true); }}>Undo</button>}
          </div>
        </div>
        <h2 id="heading" ref={heading} tabIndex={-1}>Waiting and approval</h2>
      </div>
      <button type="button" aria-label="Close" title="Close" onClick={close}><Icon name="close" /></button>
    </header>
    <div className="sheet-body">
      <p className="rules-about">{all.length ? 'Every rule reads as a sentence. Choose a word to change it.' : 'This task has no rules yet.'}</p>
      {failed && <div className="field-conflict" role="alert">
        <strong>{failed.error}</strong>
        <blockquote>{reads(context, failed.change, true)}</blockquote>
        <div><button type="button" className="secondary" onClick={() => run(failed.change)}>Retry</button>
          <button type="button" className="link" onClick={() => { flushSync(drop); word('add')?.focus(); }}>Discard</button></div>
      </div>}
      {conflict && <div className="field-conflict" role="group" aria-label="The rule was changed somewhere else">
        <strong>This rule was changed somewhere else</strong>
        <dl><dt>Now</dt><dd>{reads(context, conflict.change, false)}</dd><dt>Yours</dt><dd>{reads(context, conflict.change, true)}</dd></dl>
        <div><button type="button" className="secondary" onClick={() => { flushSync(drop); word('add')?.focus(); }}>Use theirs</button>
          <button type="button" className="secondary" onClick={() => run(rebase(entry, conflict.change))}>Keep mine</button></div>
      </div>}
      {!!all.length && <ul className="rule-list">
        {all.map(rule => <Card key={rule.key} rule={rule} locked={locked} at={picking?.at} start={start} change={choose}
          forget={() => { try { localStorage.removeItem(localKey(item.id)); } catch { /* Nothing was kept. */ } setLocal([]); word('add')?.focus(); }}>
          {picker(rule.key, plain(rule))}</Card>)}
      </ul>}
      <div className="rule-add">
        <button type="button" className="secondary" data-word="add" aria-haspopup="listbox" aria-expanded={picking?.at === 'add'} aria-disabled={locked}
          onClick={() => start('add', 'add', addMenu(context))}><Icon name="add" />Add rule</button>
        {picker('add', 'Add a rule')}
      </div>
      <section className="rules-now" aria-labelledby="rules-now"><h3 id="rules-now">What this means now</h3><p>{meaning(context)}</p></section>
      <p className="rules-about">A rule never gives an agent permission to merge or publish.</p>
    </div>
  </div>;
}

function Mark({ icon, pull }: Pick<Option, 'icon' | 'pull'>) {
  if (pull) return <PrIcon state={!pull.fresh || pull.state === 'unknown' ? undefined : pull.state === 'draft' ? 'open' : pull.state} draft={pull.fresh && pull.state === 'draft'} />;
  return icon && <Icon name={icon} />;
}

function Card({ rule, locked, at, start, change, forget, children }: {
  rule: Rule; locked: boolean; at?: string; start: (at: string, card: string, open: Menu | Write) => void; change: (change: Change) => void; forget: () => void; children: ReactNode;
}) {
  const { sentence, note, remove, repair, local } = rule;
  const show = (part: Word) => !part.open ? <b className="rule-name" key={part.id}><Mark {...part} />{part.text}</b> :
    <button type="button" key={part.id} className="rule-word" data-word={part.id} data-extra={part.extra} aria-haspopup={'options' in part.open ? 'listbox' : undefined}
      aria-expanded={at === part.id} aria-disabled={locked} onClick={() => start(part.id, rule.key, part.open!)}>
      <Mark {...part} /><span>{part.text}</span><span className="sr-only">. {part.label}</span></button>;
  return <li className="rule" data-rule={rule.key.split('-')[0]}>
    <div className="rule-line">
      <p>{sentence.map((part, index) => {
        // A full stop stays with a long word before it.
        const next = sentence[index + 1];
        if (typeof part !== 'string') return part.open && typeof next === 'string' && next.startsWith('.') ? <span key={part.id} className="rule-end">{show(part)}.</span> : show(part);
        const before = sentence[index - 1];
        return <span key={index}>{typeof before === 'object' && before.open && part.startsWith('.') ? part.slice(1) : part}</span>;
      })}</p>
      {remove && <button type="button" className="rule-remove" title="Remove rule" aria-label={'Remove rule · ' + plain(rule)} aria-disabled={locked}
        onClick={() => { if (!locked) change(remove); }}><Icon name="close" /></button>}
    </div>
    {note && <small>{note}</small>}
    {repair && <div className="rule-repair"><button type="button" className="secondary" aria-disabled={locked} onClick={() => { if (!locked) change(repair.change); }}>{repair.label}</button>
      {local && <button type="button" className="link" onClick={forget}>Forget it</button>}</div>}
    {children}
  </li>;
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

type Text = { draft?: string; write: (text?: string) => void; save: (change: Change) => void; close: () => void };
function Picker({ open, phone, label, choose, ...text }: Text & { open: Menu | Write; phone: boolean; label: string; choose: (option: Option) => void }) {
  const { close } = text;
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => { if (!phone) box.current?.scrollIntoView({ block: 'nearest' }); }, []);
  const body = <div className="rule-picker" ref={box} onKeyDown={event => {
    if (event.key !== 'Escape' || event.nativeEvent.isComposing) return;
    event.preventDefault();
    event.stopPropagation();
    close();
  }}>{'options' in open ? <Choices menu={open} phone={phone} choose={choose} /> : <Writing {...open} {...text} />}</div>;
  return phone ? <PickerSheet title={open.title} close={close}>{body}</PickerSheet> : <div role="group" aria-label={label + ' · ' + open.title}>{body}</div>;
}

function Choices({ menu, phone, choose }: { menu: Menu; phone: boolean; choose: (option: Option) => void }) {
  const id = useId();
  const [capabilities, report] = useState<string[] | 'error'>();
  const [query, search] = useState('');
  const [marked, mark] = useState<string>();
  const options = useMemo(() => menu.options(Array.isArray(capabilities) ? capabilities : []), [menu, capabilities]);
  const words = query.trim().toLowerCase();
  const shown = options.filter(({ label, hint = '' }) => (label + ' ' + hint).toLowerCase().includes(words));
  const active = shown.find(option => option.key === marked) ?? shown.find(option => option.selected) ?? shown.find(option => !option.blocked) ?? shown[0];
  const optionId = (option: Option) => id + options.indexOf(option);
  const searchable = options.length > 7;
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  // On a phone the keyboard would hide most of the choices.
  useEffect(() => { (phone ? list : searchable ? input : list).current?.focus({ preventScroll: true }); }, [searchable]);
  useEffect(() => { if (active) document.getElementById(optionId(active))?.scrollIntoView({ block: 'nearest' }); }, [active?.key]);
  const take = (option?: Option) => { if (option && !option.blocked) choose(option); };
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
    {searchable && <input ref={input} type="text" role="combobox" aria-label={'Search · ' + menu.title} placeholder="Search…" aria-expanded="true" aria-autocomplete="list" {...at}
      value={query} onChange={event => { search(event.target.value); mark(undefined); }} />}
    <div ref={list} id={id} role="listbox" aria-label={menu.title} tabIndex={0} {...at}>
      {shown.map(option => <div key={option.key} id={optionId(option)} role="option" aria-selected={!!option.selected} aria-disabled={!!option.blocked} data-active={option === active || undefined}
        data-danger={option.danger} onMouseDown={event => event.preventDefault()} onClick={() => take(option)}>
        <span className="rule-mark"><Mark {...option} /></span>
        <span><strong>{option.label}</strong>{(option.blocked ?? option.hint) && <small>{option.blocked ?? option.hint}</small>}</span>
        {option.selected && <Icon name="check" />}
      </div>)}
    </div>
    {!shown.length && <p role="status">{options.length ? 'Nothing matches.' : menu.fleet && !capabilities ? 'Asking the machines…' : capabilities === 'error' ? 'The machine reports are not available now.' : menu.empty}</p>}
  </div>;
}

function Writing({ title, label, value, placeholder, max, change, draft: text = value, write, save, close }: Write & Text) {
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
