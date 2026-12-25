import { useRef } from 'react';

/** Equal by value. Functions are only equal to themselves. */
export function same(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || !a || !b || Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false;
  if (Array.isArray(a)) return a.length === (b as unknown[]).length && a.every((value, i) => same(value, (b as unknown[])[i]));
  if (a instanceof Map) return a.size === (b as typeof a).size && same([...a], [...b as typeof a]);
  if (a instanceof Set) return a.size === (b as typeof a).size && same([...a], [...b as typeof a]);
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length &&
    keys.every(key => Object.hasOwn(b, key) && same(a[key as keyof typeof a], b[key as keyof typeof b]));
}

/** Put the old object back where its data is equal. React Flow and React skip an object they have seen. */
export function reuse<T extends { id: string }>(old: T[], next: T[]): T[] {
  const byId = new Map(old.map(item => [item.id, item]));
  const items = next.map(item => {
    const before = byId.get(item.id);
    return before && same(before, item) ? before : item;
  });
  return items.length === old.length && items.every((item, i) => item === old[i]) ? old : items;
}

/** The previous value for as long as the new one is equal to it. */
export function useKept<T>(value: T): T {
  const kept = useRef(value);
  if (!same(kept.current, value)) kept.current = value;
  return kept.current;
}

export function useReused<T extends { id: string }>(items: T[]): T[] {
  const kept = useRef(items);
  return kept.current = reuse(kept.current, items);
}
