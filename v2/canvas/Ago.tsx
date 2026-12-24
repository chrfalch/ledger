import { useEffect, useId, useState, useSyncExternalStore } from 'react';
import { ago, exactTime } from '../core/evidence-age.js';
import './ago.css';

// One clock for every age on the page. It stops when nothing shows one.
const listeners = new Set<() => void>();
let ticks = 0;
let timer: number;
function subscribe(listener: () => void) {
  if (!listeners.size) timer = window.setInterval(() => { ticks++; listeners.forEach(tell => tell()); }, 20_000);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (!listeners.size) clearInterval(timer);
  };
}

/** Renders again as time passes, for a sentence with an age in it. */
export const useClock = () => useSyncExternalStore(subscribe, () => ticks);

/** Only the words, for inside a control that shows the exact time itself. It renders again when they change. */
export function AgoText({ at }: { at: number }) {
  return useSyncExternalStore(subscribe, () => ago(at));
}

/** "3 min ago". The exact time shows on hover, after a tap or Enter, and is the description for screen readers. */
export function Ago({ at, prefix = '' }: { at: number | string; prefix?: string }) {
  const date = new Date(at);
  const id = useId();
  const [open, setOpen] = useState(false);
  const exact = prefix + exactTime(+date);
  useEffect(() => {
    if (!open) return;
    // It has a fixed place, so it must not stay behind when its line moves away.
    const close = () => document.getElementById(id)?.hidePopover();
    window.addEventListener('scroll', close, true);
    return () => window.removeEventListener('scroll', close, true);
  }, [open, id]);
  return <>
    <button type="button" className="ago" title={exact} popoverTarget={id} onKeyDown={event => {
      if (event.key !== 'Escape' || !open) return;
      // Closes the time, not the panel around it.
      event.preventDefault();
      event.stopPropagation();
      document.getElementById(id)!.hidePopover();
    }}><time dateTime={date.toISOString()}><AgoText at={+date} /></time></button>
    <span id={id} popover="auto" className="ago-exact" onBeforeToggle={event => {
      setOpen(event.newState === 'open');
      const { left, top, bottom } = event.currentTarget.previousElementSibling!.getBoundingClientRect();
      const { style } = event.currentTarget;
      style.left = Math.max(8, Math.min(left, innerWidth - 248)) + 'px';
      style.top = (bottom + 48 > innerHeight ? top - 40 : bottom + 6) + 'px';
    }}>{open && exact}</span>
  </>;
}
