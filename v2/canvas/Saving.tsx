import { useRef, useState } from 'react';
import { Rejected } from './api';
import { Icon } from './icons';

export type Save<C> = { change: C } & ({ status: 'saving' | 'saved' | 'conflict' } | { status: 'failed'; error: string });

/** One change at a time. Ledger is read first, so a repeat is never saved twice. */
export function useSaving<C>({ attempt, reload, reverse }: {
  /** Reads what Ledger has now and sends the change, unless it is there already. */
  attempt: (change: C) => Promise<'saved' | 'conflict'>;
  reload: () => Promise<unknown>;
  /** What puts it back, when something can. */
  reverse: (change: C) => C | undefined;
}) {
  const [save, set] = useState<Save<C>>();
  const [undo, setUndo] = useState<C>();
  const pending = useRef<Promise<boolean>>(undefined);
  async function write(change: C, undoing: boolean) {
    set({ status: 'saving', change });
    try {
      let status: 'saved' | 'conflict';
      for (let left = 4; ; left--) {
        try { status = await attempt(change); break; } catch (error) {
          if (!(error instanceof Rejected) || error.message !== 'Stale revision' || !left) throw error;
        }
      }
      await reload();
      if (status === 'saved') setUndo(undoing ? undefined : () => reverse(change));
      set({ status, change });
      return status === 'saved';
    } catch (error) {
      const reason = (error as Error).message.replace(/\.?$/, '.');
      if (error instanceof Rejected) await reload();
      set({ status: 'failed', change, error: error instanceof Rejected ? 'Not saved. ' + reason : `Not confirmed. ${reason} Trying again will not save it twice.` });
      return false;
    }
  }
  const run = (change: C, undoing = false) => { pending.current = write(change, undoing); };
  return { save, saving: save?.status === 'saving', open: save?.status === 'saving' || save?.status === 'failed' || save?.status === 'conflict', undo, pending, run, drop: () => set(undefined) };
}
export type Saving<C> = ReturnType<typeof useSaving<C>>;

/** `what` is the word for one change, such as “rule”. */
export function SavingStatus<C>({ saver: { save, undo, run }, what, locked }: { saver: Saving<C>; what: string; locked: boolean }) {
  const status = save?.status;
  return <div className="save-status">
    <span className="sr-only" role="status">{status === 'saved' ? 'Saved' : status === 'conflict' ? `The ${what} was changed somewhere else. Choose which one to keep.` : ''}</span>
    {status === 'saving' ? <span aria-hidden="true">Saving…</span> : status === 'failed' ? <span className="failed" aria-hidden="true">Not saved</span> :
      status === 'conflict' ? <span className="conflict" aria-hidden="true">Choose one</span> : save && <span className="saved" aria-hidden="true"><Icon name="check" />Saved</span>}
    {undo && (!status || status === 'saved' || status === 'saving') && <button type="button" className="link" aria-label="Undo the last change" aria-disabled={locked} onClick={() => { if (!locked) run(undo, true); }}>Undo</button>}
  </div>;
}

/** What the operator has to decide when a change did not get through. */
export function SavingProblem<C>({ saver: { save, run }, what, reads, rebase, drop }: {
  saver: Saving<C>; what: string;
  /** The changed value in words, or the one that Ledger has now. */
  reads: (change: C, changed: boolean) => string;
  /** The same wish on top of what Ledger has now. */
  rebase: (change: C) => C;
  drop: () => void;
}) {
  if (save?.status === 'failed') return <div className="field-conflict" role="alert">
    <strong>{save.error}</strong>
    <blockquote>{reads(save.change, true)}</blockquote>
    <div><button type="button" className="secondary" onClick={() => run(save.change)}>Retry</button>
      <button type="button" className="link" onClick={drop}>Discard</button></div>
  </div>;
  if (save?.status === 'conflict') return <div className="field-conflict" role="group" aria-label={`The ${what} was changed somewhere else`}>
    <strong>This {what} was changed somewhere else</strong>
    <dl><dt>Now</dt><dd>{reads(save.change, false)}</dd><dt>Yours</dt><dd>{reads(save.change, true)}</dd></dl>
    <div><button type="button" className="secondary" onClick={drop}>Use theirs</button>
      <button type="button" className="secondary" onClick={() => run(rebase(save.change))}>Keep mine</button></div>
  </div>;
  return null;
}
