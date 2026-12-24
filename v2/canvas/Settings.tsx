import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { Mark } from './ChoicePicker';
import type { IconName } from './choices';
import { Icon } from './icons';
import { useKeyboardInset } from './InPlace';
import './settings.css';

/** A dialog that is open for as long as it is there. */
export function useSheet(focus: string) {
  const dialog = useRef<HTMLDialogElement>(null);
  useKeyboardInset(dialog);
  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    element.querySelector<HTMLElement>(focus)?.focus();
    return () => element.close();
  }, []);
  return dialog;
}

/** One setting: its name, its value and what that means. */
export function Row({ name, label, hint, children }: { name: string; label: string; hint?: ReactNode; children: ReactNode }) {
  return <div className="setting" role="group" aria-label={label} data-setting={name}>
    <span className="setting-label" aria-hidden="true">{label}</span>
    <div><div className="setting-value">{children}</div>{hint && <small>{hint}</small>}</div>
  </div>;
}

type Opens = { id: string; at?: string; locked: boolean; open: () => void };
/** A value that opens its choices. */
export function Value({ id, at, locked, open, label, menu = true, empty, icon, children }: Opens & {
  /** What the button does, for someone who does not see the row. */
  label: string; menu?: boolean; empty?: boolean; icon?: IconName; children: ReactNode;
}) {
  return <button type="button" className="setting-button" data-word={id} data-empty={empty} aria-haspopup={menu ? 'listbox' : undefined} aria-expanded={at === id}
    aria-disabled={locked} onClick={open}><Mark icon={icon} /><span>{children}</span><span className="sr-only">. {label}</span></button>;
}
export const AddValue = ({ id, at, locked, open, children }: Opens & { children: ReactNode }) =>
  <button type="button" className="link setting-add" data-word={id} aria-haspopup="listbox" aria-expanded={at === id} aria-disabled={locked} onClick={open}><Icon name="add" />{children}</button>;

export function Chip({ icon, text, note, removeLabel, locked, remove }: {
  icon?: IconName; text: string; note?: string; removeLabel?: string; locked?: boolean; remove?: () => void;
}) {
  return <span className="setting-chip"><Mark icon={icon} /><span>{text}{note && <small> {note}</small>}</span>
    {remove && <button type="button" title={removeLabel} aria-label={removeLabel + ' · ' + text} aria-disabled={locked} onClick={() => { if (!locked) remove(); }}><Icon name="close" /></button>}</span>;
}

/** Text that was typed here, but not saved. It waits until someone decides. */
export const Unsaved = ({ text, open }: { text?: string; open: () => void }) => text === undefined ? null :
  <button type="button" className="link setting-unsaved" onClick={open}>Not saved yet: “{text}”. Continue</button>;
