import type { Wait } from '../../tools/ledger/waiting.ts';

// formatWait of tools/ledger/waiting.ts, which the page cannot import as that module reads the file system.
export const waitText = ({ thread, task, reason }: Wait): string => `⏳ waiting for ${thread}/${task} doing ${reason}`;

/** One chip for all of a parent's waits: the first one's text, a count of the rest, and every one in the tooltip. */
export function waitChip(waits: readonly Wait[]): { text: string; more: number; title: string } | null {
  const [first] = waits;
  if (first === undefined) return null;
  return { text: waitText(first), more: waits.length - 1, title: waits.map(waitText).join('\n') };
}
