import type { BoardTask, TaskColumn } from '../../tools/ledger/board.ts';

export type PullRequest = NonNullable<BoardTask['pr']>;
type PrTone = 'good' | 'info' | 'neutral' | 'muted';

const TONES: Record<string, PrTone> = { MERGED: 'good', OPEN: 'info', DRAFT: 'neutral', CLOSED: 'muted' };
const WORDS: Record<string, string> = { OPEN: 'ready for review' };

// an open PR reads "ready for review", "in review" on a task in the In review column, or "open" on a done task; every other state reads as GitHub names it
/** A PR's tag, e.g. "PR #12 · ready for review", or "PR chrfalch/ledger#187 · merged" for one of another repo. */
export function prTag({ number, state, repo }: PullRequest, column?: TaskColumn): { text: string; tone: PrTone } {
  const name = `PR ${repo ?? ''}#${number}`;
  const openWord = column === 'review' ? 'in review' : column === 'retired' ? 'open' : undefined;
  const word = state === 'OPEN' && openWord ? openWord : state && (WORDS[state] ?? state.toLowerCase());
  return { text: word ? `${name} · ${word}` : name, tone: (state && TONES[state]) || 'neutral' };
}
