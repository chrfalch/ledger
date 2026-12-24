import { referenceKey, type IndexedReference, type IndexedTask, type SearchIndex } from './index.js';

// Text without case, accents and extra spaces.
function normalize(text: string): string {
  return text.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').trim().replace(/\s+/g, ' ');
}
export const termsOf = (query: string) => normalize(query).split(' ').filter(Boolean);
export const matches = (terms: string[], ...texts: string[]) => {
  const words = texts.map(normalize);
  return terms.every(term => words.some(text => text.includes(term)));
};

/** Splits text so that the parts at odd positions are the ones that match. */
export function split(text: string, terms: string[]): string[] {
  // An accent or a capital can change the length, so remember where each letter came from.
  let plain = '';
  const from: number[] = [];
  let at = 0;
  for (const letter of text) {
    for (const part of letter.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '')) {
      for (let i = 0; i < part.length; i++) from.push(at);
      plain += part;
    }
    at += letter.length;
  }
  from.push(text.length);
  const hit = new Set<number>();
  for (const term of terms) for (let i = plain.indexOf(term); i >= 0; i = plain.indexOf(term, i + term.length))
    for (let n = from[i]; n < from[i + term.length]; n++) hit.add(n);
  const parts = [''];
  for (let i = 0; i < text.length; i++) {
    if (hit.has(i) !== (parts.length % 2 === 0)) parts.push('');
    parts[parts.length - 1] += text[i];
  }
  return parts;
}

const over = new Set(['Verified', 'Archived', 'Abandoned', 'Skipped', 'merged', 'closed']);
/** Where a task opens: the open space, else a space where work is left. */
export const placeOf = ({ places }: IndexedTask, space: string) =>
  places.find(place => place.space === space) ?? places.find(({ state }) => !over.has(state ?? '')) ?? places[0];

type Words = { id: string; title: string; rows: string[] };
/** An index with everything prepared that does not depend on the query. */
export type Prepared = SearchIndex & { words: Map<string, Words>; byId: Map<string, IndexedTask>; holders: Map<string, IndexedTask[]> };
export function prepare(index: SearchIndex): Prepared {
  const holders = new Map<string, IndexedTask[]>();
  for (const task of index.tasks) for (const key of task.has ?? []) holders.set(key, [...holders.get(key) ?? [], task]);
  return { ...index, holders, byId: new Map(index.tasks.map(task => [task.id, task])),
    words: new Map(index.tasks.map(({ id, title, rows = [] }) => [id, { id: normalize(id), title: normalize(title), rows: rows.map(normalize) }])) };
}

export type TaskHit = { task: IndexedTask; rank: number;
  /** The subtask that matched. */
  row?: string;
  /** The ID matched, not only the title. */
  byId?: true;
  /** The pull request, issue, release or link that was asked for. */
  held?: string };
export type ReferenceHit = IndexedReference & { rank: number; tasks: IndexedTask[] };
export type SpaceHit = { id: string; label: string; rank: number };
export type Found = { tasks: TaskHit[]; spaces: SpaceHit[]; pulls: ReferenceHit[]; issues: ReferenceHit[];
  /** The query is a reference. `held` says whether any task has it. */
  asked?: { type: 'pull' | 'issue' | 'either' | 'package' | 'link'; held: boolean } };

// Exact first, then the start of a title, then words in it. A subtask follows,
// and an ID that only contains the words comes last, since most IDs are random.
function rankTask(phrase: string, terms: string[], { id, title, rows }: Words, labels: string[]): Omit<TaskHit, 'task'> | undefined {
  if (id === phrase) return { rank: 0, byId: true };
  if (title === phrase) return { rank: 0 };
  if (title.startsWith(phrase)) return { rank: 1 };
  const missing = terms.filter(term => !title.includes(term));
  if (!missing.length) return { rank: 2 };
  const rest = missing.filter(term => !id.includes(term));
  if (!rest.length) return { rank: 6, byId: true };
  let best: Omit<TaskHit, 'task'> | undefined;
  rows.forEach((label, index) => {
    if (!rest.every(term => label.includes(term))) return;
    const rank = label === phrase ? 3 : label.startsWith(phrase) ? 4 : 5;
    if (rank < (best?.rank ?? Infinity)) best = { rank, row: labels[index], ...(rest.length < missing.length && { byId: true }) };
  });
  return best;
}

/** Everything that matches, best first. Nothing leaves the page. */
export function search({ tasks, pulls, issues, words, byId, holders }: Prepared, query: string, options: {
  space: string; only?: boolean; spaces?: { id: string; label: string }[];
}): Found {
  const { space, only, spaces = [] } = options;
  const text = query.trim();
  const phrase = normalize(text);
  if (!phrase) return { tasks: [], spaces: [], pulls: [], issues: [] };
  const terms = phrase.split(' ');
  const inScope = (task: IndexedTask) => !only || task.places.some(place => place.space === space);
  const away = (task: IndexedTask) => Number(!task.places.some(place => place.space === space));
  const finished = (state?: string) => Number(over.has(state ?? ''));

  const asked = referenceKey(text);
  const number = /^#[1-9]\d*$/.test(text) ? text : undefined;
  // A link to a task on this canvas is that task.
  const linked = asked?.type === 'link' ? /#[^\s?#]+\?task=([^&\s]+)/.exec(text)?.[1] : undefined;
  const held = new Map<string, string>();
  if (asked) for (const task of holders.get(asked.key) ?? []) held.set(task.id, asked.key);
  if (number) for (const [key, some] of holders) if (key.endsWith(number)) for (const task of some) held.set(task.id, key);
  if (linked && byId.has(linked)) held.set(linked, asked!.key);
  // An address is one thing. Its parts are not words.
  const address = !!asked && URL.canParse(text);

  const hits = tasks.filter(inScope).flatMap((task): TaskHit[] => {
    const key = held.get(task.id);
    if (key) return [{ task, rank: -1, held: key }];
    const hit = address ? undefined : rankTask(phrase, terms, words.get(task.id)!, task.rows ?? []);
    return hit ? [{ task, ...hit }] : [];
  }).sort((a, b) => a.rank - b.rank || finished(placeOf(a.task, space).state) - finished(placeOf(b.task, space).state) ||
    away(a.task) - away(b.task) || a.task.title.localeCompare(b.task.title));

  const references = (all: IndexedReference[]) => all.flatMap((one): ReferenceHit[] => {
    const some = (holders.get(one.ref) ?? []).filter(inScope);
    const title = normalize(one.title ?? '');
    const rank = one.ref === asked?.key || one.ref === phrase || (number && one.ref.endsWith(number)) ? 0 : address ? undefined :
      title.startsWith(phrase) ? 1 : terms.every(term => title.includes(term) || one.ref.includes(term)) ? 2 : undefined;
    return some.length && rank !== undefined ? [{ ...one, rank, tasks: some }] : [];
  }).sort((a, b) => a.rank - b.rank || finished(a.state) - finished(b.state) ||
    Math.min(...a.tasks.map(away)) - Math.min(...b.tasks.map(away)) || a.ref.localeCompare(b.ref, undefined, { numeric: true }));

  return {
    tasks: hits, pulls: references(pulls), issues: references(issues),
    spaces: only || address ? [] : spaces.flatMap(({ id, label }): SpaceHit[] => {
      const name = normalize(label.split(' › ').at(-1)!);
      return !matches(terms, label, id) ? [] : [{ id, label, rank: name === phrase || id === text ? 0 : name.startsWith(phrase) ? 1 : matches(terms, name) ? 2 : 3 }];
    }).sort((a, b) => a.rank - b.rank),
    ...(asked ? { asked: { type: asked.type, held: hits.some(hit => hit.held) } } : number && { asked: { type: 'either', held: hits.some(hit => hit.held) } }),
  };
}
