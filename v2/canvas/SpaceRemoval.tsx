import { useEffect, useRef, useState } from 'react';
import type { Space, SpaceView } from '../core/planning.js';
import { removedSpaces, changeSpace } from './api';

export function SpaceRemoval({ view, tag, close, done }: {
  view?: SpaceView; tag?: string | null; close: () => void; done: (id?: string) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [removed, setRemoved] = useState<Space[]>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    const controller = new AbortController();
    if (!view) removedSpaces(controller.signal).then(setRemoved).catch(() => {
      if (!controller.signal.aborted) setError('Could not load removed spaces. Close and try again.');
    });
    return () => { controller.abort(); el.close(); };
  }, [view]);
  async function submit(space: Space) {
    setBusy(true);
    try {
      await changeSpace({ action: view ? 'remove' : 'restore', id: space.id, revision: space.revision, tag });
      done(view ? undefined : space.id);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Refresh to check the space.');
      setBusy(false);
    }
  }
  const count = view?.entries.length ?? 0;
  return <dialog className="space-removal" ref={dialog} aria-labelledby="removal-heading"
    onCancel={event => { event.preventDefault(); if (!busy) close(); }}>
    <h2 id="removal-heading">{view ? <>Remove “{view.space.title}”?</> : 'Removed spaces'}</h2>
    {view ? <>
      <p>{count} {count === 1 ? 'item' : 'items'} in this space. Shared items stay in their other spaces.</p>
      <p>Restore this space from the space menu to bring back its items, history and layout.</p>
    </> : !removed ? !error && <p>Loading…</p> : removed.length === 0 ? <p>No removed spaces.</p> :
      removed.map(space => <div key={space.id}><span>{space.title}</span>
        <button className="secondary" disabled={busy} aria-label={'Restore ' + space.title}
          onClick={() => submit(space)}>Restore</button></div>)}
    {error && <p role="alert">{error}</p>}
    <footer><button className="secondary" disabled={busy} onClick={close}>{view ? 'Cancel' : 'Close'}</button>
      {view && <button className="danger" disabled={busy || !tag} onClick={() => submit(view.space)}>Remove space</button>}
    </footer>
  </dialog>;
}
