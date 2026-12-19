const sources = new Set(['parent', 'worker', 'operator', 'ledger']);

export function filterExecution<T extends { source: string }>(
  events: readonly T[],
  source: string,
): readonly T[] {
  if (source === 'all') return events;
  if (!sources.has(source)) return [];
  return events.filter(event => event.source === source);
}
