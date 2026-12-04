import type { BoardTask } from '../../tools/ledger/board.ts';

/** What a search reads of a task; a graph ghost has only its slug. */
export type Searchable = Pick<BoardTask, 'slug'> & Partial<Pick<BoardTask, 'title' | 'labels' | 'branch'>>;

/** found: the search finds the task; dimmed: it does not. */
export type SearchMark = 'found' | 'dimmed';

const wordsOf = (query: string) => query.toLowerCase().split(/\s+/).filter(Boolean);

// a search finds a task when every word of it is in the slug, the title, a label or the branch, whatever the case
export function searchMatch({ slug, title, labels = [], branch }: Searchable, query: string) {
  const fields = [slug, title ?? '', ...labels, branch ?? ''].map((field) => field.toLowerCase());
  return wordsOf(query).every((word) => fields.some((field) => field.includes(word)));
}

/** How a search marks a task; while the query is blank it marks none. */
export const searchMark = (task: Searchable, query: string): SearchMark | undefined =>
  !query.trim() ? undefined : searchMatch(task, query) ? 'found' : 'dimmed';

/** "N of M" beside the search box: the shown tasks it finds, out of all shown. */
export const searchCount = (shown: readonly Searchable[], query: string) => ({
  found: shown.filter((task) => searchMatch(task, query)).length,
  total: shown.length,
});
