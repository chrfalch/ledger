import { useEffect, useId, useImperativeHandle, useLayoutEffect, useRef, useState, type ReactNode, type Ref, type RefObject } from 'react';
import { flushSync } from 'react-dom';
import type { SpaceView } from '../core/planning.js';
import { choices, type Choice } from './addInput';
import { addAll, onAdded } from './addQueue';
import { useChanges } from './Changes';
import { PrIcon } from './ChangeVisual';
import { stateLabel } from './delivery';
import { Icon } from './icons';
import { useKeyboardInset } from './InPlace';
import { useMediaQuery } from './TopBar';
import { AddJobs, addName } from './Unsaved';
import './add-box.css';

// Half-typed text stays with its task in this tab.
const place = (item: string) => 'ledger.v2.add.' + item;
function typed(item: string) {
  try { return sessionStorage.getItem(place(item)) ?? ''; } catch { return ''; }
}
function store(item: string, text: string) {
  try {
    if (text) sessionStorage.setItem(place(item), text);
    else sessionStorage.removeItem(place(item));
  } catch { /* Memory only. */ }
}

/** The box on a phone covers the task, so the choices stay above the keyboard. */
function AddSheet({ input, close, children }: { input: RefObject<HTMLInputElement | null>; close: () => void; children: ReactNode }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useKeyboardInset(dialog);
  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    input.current!.focus();
    return () => element.close();
  }, []);
  return <dialog ref={dialog} className="add-sheet" aria-label="Add to this task" onCancel={event => { event.preventDefault(); event.stopPropagation(); close(); }}>{children}</dialog>;
}

function Mark({ icon, pull }: Choice) {
  if (icon === 'pull' || icon === 'follow') return <PrIcon state={pull?.state === 'draft' ? 'open' : pull?.state === 'unknown' ? undefined : pull?.state} draft={pull?.state === 'draft'} />;
  return icon === 'more' ? <span /> : <Icon name={icon} />;
}

/** One place to add anything to a task. Nothing is sent before a choice. */
export function AddBox({ entry, view, pickImages, open }: {
  entry: SpaceView['entries'][number]; view: SpaceView; pickImages: RefObject<(() => void) | null>;
  /** Puts the caret in the box, for a button elsewhere. */
  open: Ref<() => void>;
}) {
  const { item } = entry;
  const list = useId();
  const phone = useMediaQuery('(max-width: 680px)');
  const input = useRef<HTMLInputElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const [text, setText] = useState(() => typed(item.id));
  const [listed, setListed] = useState(false);
  const [sheet, setSheet] = useState(false);
  const [conditions, setConditions] = useState(false);
  const [marked, mark] = useState<string>();
  const [said, say] = useState('');
  const { references } = useChanges();
  const options = listed ? choices(text, { entry, view, references, conditions, state: stateLabel }) : [];
  const active = options.find(option => option.key === marked) ?? options.find(option => !option.blocked) ?? options[0];
  const optionId = (option: Choice) => list + option.key;

  useEffect(() => onAdded(job => { if (job.for === item.id) say(`Added ${addName(job)}.`); }), [item.id]);
  useEffect(() => { if (active) document.getElementById(optionId(active))?.scrollIntoView({ block: 'nearest' }); }, [active?.key]);
  function edit(next: string) {
    setText(next);
    store(item.id, next);
    setListed(true);
    setConditions(false);
    mark(undefined);
    say('');
  }
  function show() {
    // A phone only opens its keyboard inside the tap itself.
    if (phone) flushSync(() => { setListed(true); setSheet(true); });
    else input.current?.focus();
  }
  useImperativeHandle(open, () => show);
  function hide() {
    flushSync(() => setSheet(false));
    trigger.current?.focus();
  }
  function choose(option?: Choice) {
    if (!option || option.blocked) return;
    if (option.act === 'conditions') {
      setConditions(true);
      mark(undefined);
      return;
    }
    edit('');
    if (option.add) addAll({ space: view.space.id, for: item.id, to: item.title }, [option.add]);
    // Subtasks come in rows. After anything else the task itself is of interest.
    if (sheet && option.add?.type !== 'subtask') hide();
    if (option.act === 'image') pickImages.current?.();
  }

  const placeholder = item.kind === 'idea' ? 'Add a link or image' : 'Add a subtask, link, PR or image';
  const box = <div className="add-box" onKeyDown={event => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Escape' && options.length && !sheet) {
      event.preventDefault();
      setListed(false);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      if (listed) choose(active);
      else setListed(true);
    } else if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && text.trim()) {
      event.preventDefault();
      if (!listed) return setListed(true);
      const next = options.indexOf(active!) + (event.key === 'ArrowDown' ? 1 : -1);
      mark(options[(next + options.length) % options.length].key);
    }
  }}>
    <div className="add-line">
      <Icon name="add" />
      <input ref={input} id="add-anything" type="text" role="combobox" aria-label="Add to this task" placeholder={placeholder} value={text}
        autoComplete="off" enterKeyHint={options.length ? 'done' : undefined}
        aria-expanded={!!options.length} aria-controls={list} aria-autocomplete="list" aria-activedescendant={active && optionId(active)}
        onFocus={() => setListed(true)} onChange={event => edit(event.target.value)} />
      {sheet && <button type="button" aria-label="Close" onClick={hide}><Icon name="close" /></button>}
    </div>
    <div id={list} role="listbox" aria-label="What to add" hidden={!options.length} onMouseDown={event => event.preventDefault()}>
      {options.map(option => <button type="button" key={option.key} id={optionId(option)} role="option" tabIndex={-1} data-icon={option.icon}
        aria-selected={option === active} aria-disabled={!!option.blocked} onClick={() => choose(option)}>
        <Mark {...option} />
        <span><strong>{option.label}</strong>{(option.blocked ?? option.hint) && <small>{option.blocked ?? option.hint}</small>}</span>
        {option === active && !option.blocked && <kbd aria-hidden="true">↵</kbd>}
      </button>)}
    </div>
  </div>;
  const status = <><AddJobs task={item.id} /><p role="status" className={sheet ? 'add-said' : 'sr-only'}>{said}</p></>;
  return <section className="task-add" aria-label="Add" data-in-place="">
    {phone ? <button ref={trigger} id={sheet ? undefined : 'add-anything'} type="button" className="add-open" data-typed={text ? '' : undefined} onClick={show}><Icon name="add" /><span>{text || placeholder}</span></button> : box}
    {sheet ? <AddSheet input={input} close={hide}>{box}{status}</AddSheet> : status}
  </section>;
}
