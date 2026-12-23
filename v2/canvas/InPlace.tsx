import { Fragment, useEffect, useId, useLayoutEffect, useRef, type ClipboardEvent, type ComponentProps, type KeyboardEvent, type MouseEvent, type ReactNode, type RefObject } from 'react';
import type { Item } from '../core/planning.js';
import { Icon } from './icons';
import { readField, type Edit, type Field } from './saveQueue';
import { textEdits, textIsKept, useEdits } from './textEdits';
import './in-place.css';

export const labels: Record<Field, string> = { title: 'Title', goal: 'Goal', acceptanceCriteria: 'Done when', context: 'Context' };
const lower = (field: Field) => labels[field].toLowerCase();

const address = /((?:https?|t3-thread):\/\/[^\s<>"]+)/;
function Linked({ text }: { text: string }) {
  return text.split(address).map((part, index) => {
    if (index % 2 === 0) return part;
    const url = part.replace(/[.,;:!?)\]}'*]+$/, '');
    // A link to this canvas opens here.
    const local = url.startsWith(location.origin + location.pathname + '#');
    return <Fragment key={index}><a href={url} {...(!local && { target: '_blank', rel: 'noreferrer' })}>{url}</a>{part.slice(url.length)}</Fragment>;
  });
}

const growsAlone = CSS.supports('field-sizing', 'content');
/** A text area as tall as its text. */
export function GrowingText({ value, input, ...props }: ComponentProps<'textarea'> & { input?: RefObject<HTMLTextAreaElement | null> }) {
  const own = useRef<HTMLTextAreaElement>(null);
  const element = input ?? own;
  useLayoutEffect(() => {
    if (growsAlone) return;
    element.current!.style.height = '0';
    element.current!.style.height = element.current!.scrollHeight + 'px';
  }, [value]);
  return <textarea ref={element} rows={1} value={value} {...props} />;
}

function place(element: HTMLTextAreaElement | null | undefined, at: number) {
  element?.focus();
  element?.setSelectionRange(at, at);
}

const bullet = /^\s*(?:[-*•]\s+(?:\[[ xX]\]\s+)?|\d+[.)]\s+)/;
/** One line of text for each criterion. The marker is not a checkbox, since nothing stores a tick. */
export function Criteria({ value, onChange, caret, label = 'Done when' }: {
  value: string; onChange: (text: string) => void; label?: string;
  /** Where to put the caret when this opens. */
  caret?: number;
}) {
  const list = useRef<HTMLDivElement>(null);
  const want = useRef(caret);
  const lines = value.split('\n');
  const start = (row: number) => lines.slice(0, row).reduce((sum, line) => sum + line.length + 1, 0);
  useLayoutEffect(() => {
    if (want.current === undefined) return;
    let at = want.current;
    want.current = undefined;
    let row = 0;
    while (row < lines.length - 1 && at > lines[row].length) at -= lines[row++].length + 1;
    place(list.current!.querySelectorAll('textarea')[row], at);
  });
  function edit(text: string, at: number) {
    want.current = at;
    onChange(text);
  }
  function keys(event: KeyboardEvent<HTMLTextAreaElement>, row: number) {
    const { selectionStart: at, selectionEnd: end, value: line } = event.currentTarget;
    if (event.nativeEvent.isComposing || at !== end || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
    const before = start(row);
    if (event.key === 'Backspace' && at === 0 && row > 0) {
      event.preventDefault();
      edit(value.slice(0, before - 1) + value.slice(before), before - 1);
    } else if (event.key === 'Backspace' && !line && lines.length > 1) {
      event.preventDefault();
      edit(value.slice(1), 0);
    } else if ((event.key === 'ArrowUp' && at === 0 && row > 0) || (event.key === 'ArrowDown' && at === line.length && row < lines.length - 1)) {
      event.preventDefault();
      place(list.current!.querySelectorAll('textarea')[row + (event.key === 'ArrowUp' ? -1 : 1)], event.key === 'ArrowUp' ? lines[row - 1].length : 0);
    }
  }
  function paste(event: ClipboardEvent<HTMLTextAreaElement>, row: number) {
    const pasted = event.clipboardData.getData('text/plain').split(/\r?\n/).filter(line => line.trim());
    if (pasted.length < 2) return;
    event.preventDefault();
    const { selectionStart, selectionEnd } = event.currentTarget;
    const text = pasted.map(line => line.replace(bullet, '').trimEnd()).join('\n');
    const at = start(row) + selectionStart;
    edit(value.slice(0, at) + text + value.slice(start(row) + selectionEnd), at + text.length);
  }
  return <div className="criteria" ref={list}>
    {lines.map((line, row) => <div key={row}>
      <GrowingText aria-label={label + ' ' + (row + 1)} value={line} placeholder={value ? undefined : 'One check on each line'} enterKeyHint="next" onKeyDown={event => keys(event, row)} onPaste={event => paste(event, row)}
        onChange={event => {
          const text = [...lines.slice(0, row), event.target.value, ...lines.slice(row + 1)].join('\n');
          // Enter adds a line. The caret follows it into the new row.
          if (event.target.value.includes('\n')) edit(text, start(row) + event.target.selectionStart);
          else onChange(text);
        }} />
    </div>)}
    {lines.at(-1) && <button type="button" className="criteria-add" onClick={() => edit(value + '\n', value.length + 1)}>Add another</button>}
  </div>;
}

// A click that leaves a field can move the page. Wait until it has landed.
let pressed = false;
window.addEventListener('pointerdown', () => { pressed = true; }, true);
for (const name of ['pointerup', 'pointercancel']) window.addEventListener(name, () => { pressed = false; }, true);
export function afterPress(act: () => void) {
  if (!pressed) return void setTimeout(act);
  const done = () => {
    window.removeEventListener('pointerup', done);
    window.removeEventListener('pointercancel', done);
    setTimeout(act);
  };
  window.addEventListener('pointerup', done);
  window.addEventListener('pointercancel', done);
}

/** The caret position in the stored text for a click on the shown text. */
function clickedAt(event: MouseEvent, length: number) {
  const { clientX: x, clientY: y } = event;
  const found = document.caretPositionFromPoint?.(x, y);
  const range = found ? undefined : document.caretRangeFromPoint?.(x, y);
  const node = found?.offsetNode ?? range?.startContainer;
  const line = (node instanceof Element ? node : node?.parentElement)?.closest<HTMLElement>('[data-start]');
  if (!node || !line || !event.currentTarget.contains(line)) return length;
  const before = document.createRange();
  before.setStart(line, 0);
  before.setEnd(node, found?.offset ?? range!.startOffset);
  return Number(line.dataset.start) + before.toString().length;
}

/** Text that turns into its own editor. It saves while the operator types. */
export function EditField({ space, item, field }: { space: string; item: Item; field: Field }) {
  const edit = useEdits().find(other => other.item === item.id && other.field === field);
  const editing = !!edit && (edit.open || edit.status === 'conflict');
  const text = edit && (editing || edit.text !== edit.base) ? edit.text : readField(item, field);
  const box = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const caret = useRef<number>(undefined);
  const refocus = useRef(false);
  const id = useId();

  function begin(at = text.length) {
    caret.current = at;
    textEdits.start(space, item, field);
  }
  function end(focus = false) {
    refocus.current = focus;
    textEdits.finish(item.id, field);
  }
  // Focus moves in the same task as the tap, or a phone shows no keyboard.
  useLayoutEffect(() => {
    if (editing && caret.current !== undefined) {
      if (field !== 'acceptanceCriteria') place(input.current, caret.current);
      caret.current = undefined;
    } else if (!editing && refocus.current) trigger.current?.focus({ preventScroll: true });
    refocus.current = false;
  }, [editing]);
  useEffect(() => () => textEdits.finish(item.id, field), [item.id, field]);

  function resolve(choice: 'theirs' | 'mine' | 'both') {
    refocus.current = true;
    textEdits.resolve(item.id, field, choice);
    if (edit!.open || choice === 'both') (input.current ?? box.current?.querySelector('textarea'))?.focus();
  }

  if (!editing && !text) return <button type="button" ref={trigger} className="field-add" onClick={() => begin()}>
    <Icon name="add" />{'Add ' + lower(field)}</button>;

  const change = (next: string) => textEdits.type(item.id, field, next);
  let start = 0;
  const shown = field === 'acceptanceCriteria' ? <ul>{text.split('\n').map((line, index) => {
    const from = start;
    start += line.length + 1;
    return line.trim() && <li key={index} data-start={from}><Linked text={line} /></li>;
  })}</ul> : field === 'title' ? <h2 id="heading" data-start={0}>{text}</h2> : <p id={id} data-start={0}><Linked text={text} /></p>;

  return <div className="field" data-field={field} data-editing={editing || undefined} ref={box}
    onBlur={event => {
      if (!editing || event.currentTarget.contains(event.relatedTarget)) return;
      textEdits.flush();
      // Another window took the focus. The field is still being edited.
      if (document.hasFocus()) afterPress(() => { if (!box.current?.contains(document.activeElement)) end(); });
    }}
    onKeyDown={event => {
      if (!editing || event.nativeEvent.isComposing) return;
      if (event.key === 'Escape' || (event.key === 'Enter' && (field === 'title' || event.metaKey || event.ctrlKey) && event.target instanceof HTMLTextAreaElement)) {
        event.preventDefault();
        event.stopPropagation();
        end(true);
      }
    }}
    onClick={event => {
      if (editing || (event.target as Element).closest('a, button')) return;
      const selection = getSelection();
      if (selection && !selection.isCollapsed && selection.containsNode(event.currentTarget, true)) return;
      begin(clickedAt(event, text.length));
    }}>
    {editing ? <>
      <div className="field-box" data-in-place="" role="group" aria-label={'Edit ' + lower(field)}>
        {field === 'title' ? <h2 id="heading" className="sr-only">{item.title}</h2> : <label htmlFor={id}>{labels[field]}</label>}
        {field === 'acceptanceCriteria' ? <Criteria value={text} onChange={change} caret={caret.current} /> :
          <GrowingText id={id} input={input} value={text} aria-label={labels[field]} onChange={event => change(event.target.value)}
            enterKeyHint={field === 'title' ? 'done' : undefined} />}
      </div>
      <EditNote edit={edit} />
      {edit.status === 'conflict' && <div className="field-conflict" role="group" aria-label={labels[field] + ' was changed somewhere else'}>
        <strong>The {lower(field)} was changed somewhere else while you were writing</strong>
        <blockquote>{edit.theirs || '(empty)'}</blockquote>
        <div>
          <button type="button" className="secondary" onClick={() => resolve('theirs')}>Use theirs</button>
          <button type="button" className="secondary" onClick={() => resolve('mine')}>Keep mine</button>
          <button type="button" className="link" onClick={() => resolve('both')}>Combine</button>
        </div>
      </div>}
    </> : <>
      {field !== 'title' && <span className="field-label">{labels[field]}</span>}
      {shown}
      <button type="button" ref={trigger} className="field-open" aria-label={'Edit ' + lower(field)}
        aria-describedby={field === 'goal' || field === 'context' ? id : undefined} onClick={() => begin()} />
    </>}
  </div>;
}

function EditNote({ edit }: { edit: Edit }) {
  if (edit.status === 'failed') return <p className="field-note" data-failed="">
    <span>Not saved. {edit.error} {textIsKept() ? 'Your text is kept in this browser.' : 'Keep this open. This browser cannot keep your text.'}</span>
    <button type="button" className="link" onMouseDown={event => event.preventDefault()} onClick={() => textEdits.retry(edit.item, edit.field)}>Retry</button>
  </p>;
  return <p className="field-note"><span>Saves as you type</span><span className="with-keys"><kbd>esc</kbd> Done</span>
    {edit.field === 'title' ? <span>Renames it in every space</span> : <span className="with-keys">Paste an image to add it</span>}</p>;
}

/** One quiet line for all fields of a task, with Undo for the last edit. */
export function SaveStatus({ item }: { item: string }) {
  const edits = useEdits().filter(edit => edit.item === item);
  const conflict = edits.find(edit => edit.status === 'conflict');
  const failed = edits.find(edit => edit.status === 'failed');
  const busy = edits.some(edit => edit.status === 'waiting' || edit.status === 'saving');
  const saved = edits.some(edit => edit.status === 'saved' && edit.saves > 0);
  const undo = textEdits.undoable(item);
  // Spoken when it matters, not after every pause.
  const spoken = conflict ? `The ${lower(conflict.field)} was changed somewhere else. Choose which text to keep.` : failed ? 'Not saved. ' + failed.error :
    saved && !busy && !edits.some(edit => edit.open) ? 'Saved' : '';
  return <div className="save-status" onMouseDown={event => event.preventDefault()}>
    <span className="sr-only" role="status">{spoken}</span>
    {conflict ? <span className="conflict" aria-hidden="true">Choose a text</span> :
      failed ? <><span className="failed" aria-hidden="true">Not saved</span>
        <button type="button" className="link" aria-label={'Retry saving ' + lower(failed.field)} onClick={() => textEdits.retry(item, failed.field)}>Retry</button></> :
        busy ? <span aria-hidden="true">Saving…</span> : saved && <span className="saved" aria-hidden="true"><Icon name="check" />Saved</span>}
    {undo && <button type="button" className="link" aria-label={'Undo edit of ' + lower(undo.field)} onClick={() => textEdits.undo(item)}>Undo</button>}
  </div>;
}

/** Keeps the end of a phone sheet above the keyboard. Sets --keyboard on it. */
export function useKeyboardInset(sheet: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const view = window.visualViewport;
    if (!view) return;
    function fit() {
      // Safari scrolls the page for its keyboard and changes innerHeight, so compare
      // where the sheet really ends. Zooming in also shrinks the visual viewport.
      const end = sheet.current?.getBoundingClientRect().bottom ?? 0;
      const inset = view!.scale > 1.01 ? 0 : Math.max(0, Math.round(end - (view!.pageTop - scrollY + view!.height)));
      sheet.current?.style.setProperty('--keyboard', inset + 'px');
      if (inset && sheet.current?.contains(document.activeElement)) document.activeElement!.scrollIntoView({ block: 'nearest' });
    }
    fit();
    view.addEventListener('resize', fit);
    view.addEventListener('scroll', fit);
    return () => {
      view.removeEventListener('resize', fit);
      view.removeEventListener('scroll', fit);
    };
  }, []);
}

/** The buttons above a phone keyboard. Pressing one keeps the keyboard open. */
export function EditBar({ children, done }: { children: ReactNode; done: () => void }) {
  return <div className="edit-bar" role="toolbar" aria-label="Add to this task" onPointerDown={event => event.preventDefault()} onMouseDown={event => event.preventDefault()}>
    {children}
    <button type="button" className="link" onClick={done}>Done</button>
  </div>;
}
