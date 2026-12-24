import { useCallback, useLayoutEffect, useRef, type RefObject } from 'react';

/**
 * Keeps the row that the reader sees where it is, when others come or go above
 * it. Rows carry a `data-key`. Call the result when the box scrolls.
 */
export function useKeepPlace(box: RefObject<HTMLElement | null>) {
  const place = useRef<{ key: string; top: number }>(undefined);
  const remember = useCallback(() => {
    const el = box.current;
    if (!el) return;
    const edge = el.getBoundingClientRect().top;
    const row = [...el.querySelectorAll<HTMLElement>('[data-key]')].find(row => row.getBoundingClientRect().bottom > edge);
    place.current = row && { key: row.dataset.key!, top: row.getBoundingClientRect().top - edge };
  }, [box]);
  useLayoutEffect(() => {
    const el = box.current;
    const old = place.current;
    const row = old && el?.querySelector<HTMLElement>(`[data-key="${CSS.escape(old.key)}"]`);
    if (el && row) el.scrollTop += row.getBoundingClientRect().top - el.getBoundingClientRect().top - old.top;
    remember();
  });
  return remember;
}

/** What Activity showed when a task was opened from it, for the way back. */
export const left: { current?: { only?: string; from: string; top: number; shown: unknown } } = {};
