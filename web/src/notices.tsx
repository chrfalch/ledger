import { useSyncExternalStore } from 'react';

type Notice = { id: number; text: string; failed: boolean };

let notices: readonly Notice[] = [];
let lastId = 0;
const listeners = new Set<() => void>();

function publish(next: readonly Notice[]): void {
  notices = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Shows `text` on the page until the person dismisses it: the result of a write whose editor went away before it ended. */
export const postNotice = (text: string, failed: boolean): void => publish([...notices, { id: ++lastId, text, failed }]);

/** The results posted with postNotice. It lives outside every editor, so a result outlives the editor that waited for it. */
export function PageNotices() {
  const shown = useSyncExternalStore(subscribe, () => notices);
  return (
    <div className="page-notices" role="status">
      {shown.map(({ id, text, failed }) => (
        <div key={id} className={failed ? 'page-notice failed' : 'page-notice'}>
          <p>{text}</p>
          <button aria-label="Dismiss this message" title="Dismiss" onClick={() => publish(notices.filter((notice) => notice.id !== id))}>
            ×
          </button>
        </div>
      ))}
    </div>
  );
}
