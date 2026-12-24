import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import type { SpaceView } from '../core/planning.js';
import { requirements } from '../core/requirements.js';
import { loadView, Rejected, send, sendOrder, uuid } from './api';
import { Mark, usePicker } from './ChoicePicker';
import { stateLabel } from './delivery';
import { Icon } from './icons';
import { addMenu, command, meaning, obstacle, plain, reads, rebase, reverse, rules, standing, summary, wordOf, type Change, type Menu, type Rule, type Word, type Write } from './ruleText';
import { SavingProblem, SavingStatus, useSaving } from './Saving';
import './rules.css';

type Entry = SpaceView['entries'][number];
type Props = { view: SpaceView; entry: Entry };

// Requirements were once kept only in the browser. They stay here until the
// operator saves or forgets them.
export const localKey = (id: string) => 'ledger.placement.' + id;
export function localNeeds({ id, requirements: saved }: Entry['item']): string[] {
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

/** Reads the space and saves one change of a task, unless Ledger has it already. */
export async function saveOnTask(space: string, id: string, change: Change) {
  const view = await loadView(space);
  const entry = view.entries.find(other => other.item.id === id);
  if (!entry) throw new Rejected('This task is no longer in this space.');
  const context = { view, entry };
  const blocked = obstacle(context, change);
  if (blocked) throw new Rejected(blocked);
  const now = standing(entry, change);
  if (now !== 'ready') return now === 'done' ? 'saved' : now;
  const next = command(context, change, uuid());
  try {
    await (next.action === 'set-delivery-order' ? sendOrder(next) : send(next));
  } catch (error) {
    throw error instanceof Rejected && /cycle/.test(error.message) ? new Rejected('Two things would wait for each other.') : error;
  }
  return 'saved';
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
  const root = useRef<HTMLDivElement>(null);
  const saver = useSaving<Change>({ attempt: change => saveOnTask(view.space.id, item.id, change), reload, reverse });
  const { save, saving, pending, run } = saver;
  const locked = disabled || saving;
  const { at, start, choose, picker, word, drafted } = usePicker({ root, locked, run, status: save?.status });
  const heading = useRef<HTMLHeadingElement>(null);

  useEffect(() => heading.current?.focus({ preventScroll: true }), []);
  // A changed word can be another element. Keep the place for the keyboard.
  useEffect(() => {
    if (save?.status === 'saved' && document.activeElement === document.body) (word(wordOf(save.change)) ?? word('add'))?.focus();
  }, [save]);

  async function leave() {
    if (!saving) back();
    else if (await pending.current) back(true);
  }

  const all = rules(context, local);
  return <div className="sheet rules" ref={root} data-in-place="" data-unsaved-rules={saver.open || drafted}>
    <header>
      <div className="sheet-heading">
        <div className="task-path">
          <button type="button" className="task-back" aria-label={'Back to ' + item.title} onClick={() => void leave()}><Icon name="unfold" /><span>{item.title}</span></button>
          <SavingStatus saver={saver} what="rule" locked={locked} />
        </div>
        <h2 id="heading" ref={heading} tabIndex={-1}>Waiting and approval</h2>
      </div>
      <button type="button" aria-label="Close" title="Close" onClick={close}><Icon name="close" /></button>
    </header>
    <div className="sheet-body">
      <p className="rules-about">{all.length ? 'Every rule reads as a sentence. Choose a word to change it.' : 'This task has no rules yet.'}</p>
      <SavingProblem saver={saver} what="rule" reads={(change, changed) => reads(context, change, changed)} rebase={change => rebase(entry, change)}
        drop={() => { flushSync(saver.drop); word('add')?.focus(); }} />
      {!!all.length && <ul className="rule-list">
        {all.map(rule => <RuleCard key={rule.key} rule={rule} locked={locked} at={at} start={start} change={choose}
          forget={() => { try { localStorage.removeItem(localKey(item.id)); } catch { /* Nothing was kept. */ } setLocal([]); word('add')?.focus(); }}>
          {picker(rule.key, plain(rule))}</RuleCard>)}
      </ul>}
      <div className="rule-add">
        <button type="button" className="secondary" data-word="add" aria-haspopup="listbox" aria-expanded={at === 'add'} aria-disabled={locked}
          onClick={() => start('add', 'add', addMenu(context))}><Icon name="add" />Add rule</button>
        {picker('add', 'Add a rule')}
      </div>
      <section className="rules-now" aria-labelledby="rules-now"><h3 id="rules-now">What this means now</h3><p>{meaning(context)}</p></section>
      <p className="rules-about">A rule never gives an agent permission to merge or publish.</p>
    </div>
  </div>;
}

/** One rule as a sentence, with the words that can be changed. */
export function RuleCard({ rule, locked, at, start, change, forget, children }: {
  rule: Rule; locked: boolean; at?: string; start: (at: string, card: string, open: Menu | Write) => void; change: (change: Change) => void; forget?: () => void; children: ReactNode;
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
