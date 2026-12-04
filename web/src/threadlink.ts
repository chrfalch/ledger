import type { BoardTask } from '../../tools/ledger/board.ts';

const segment = (id: string) => encodeURIComponent(id).replaceAll('%3A', ':');

// a task links its T3 thread only when Ledger recorded both the thread and its environment
/** The link that opens a task's T3 thread, e.g. "t3-thread://v2/<environment>/mcp:launch:…"; null without both ids. */
export function threadUrl({ thread, environment }: Pick<BoardTask, 'thread' | 'environment'>): string | null {
  return thread && environment ? `t3-thread://v2/${segment(environment)}/${segment(thread)}` : null;
}
