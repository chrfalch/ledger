import type { BoardTask } from '../../tools/ledger/board.ts';
import { CARD_STATES, isCardState, type StateFilter } from './cardstate.ts';
import { knownLabels, type LabelFilter } from './labelfilter.ts';
import { findTaskRepo } from './live.ts';
import { COLUMNS, isColumn, type StatusFilter } from './statusfilter.ts';

export type TaskTab = 'board' | 'tree' | 'graph' | 'machines';

const DEFAULT_TAB: TaskTab = 'board';

/** What the address needs to know of each repo the page can show. */
export interface AddressRepo {
  name: string;
  /** The tabs the repo shows. */
  tabs: readonly TaskTab[];
  tasks: Pick<BoardTask, 'slug' | 'status' | 'updated' | 'labels'>[];
}

/** Everything that decides what the page shows; the page address carries it. */
export interface Address {
  repo: string | undefined;
  tab: TaskTab;
  task: string | undefined;
  parent: string | undefined;
  collapsed: ReadonlySet<string>;
  status: StatusFilter;
  state: StateFilter;
  labels: LabelFilter;
  /** The search box's text, as typed; the address keeps it trimmed. */
  query: string;
  /** Whether the details panel is shown. The address leaves it out when it matches the default: shown on a task, hidden on none. */
  panel: boolean;
}

/** What a repo shows when it is first picked. */
export function freshAddress(repo: string | undefined): Address {
  return {
    repo,
    tab: DEFAULT_TAB,
    task: undefined,
    parent: undefined,
    collapsed: new Set(),
    status: new Set(),
    state: new Set(),
    labels: new Set(),
    query: '',
    panel: false,
  };
}

const hasTask = (repo: Pick<AddressRepo, 'tasks'> | undefined, slug: string | undefined) => Boolean(slug && repo?.tasks.some((t) => t.slug === slug));

/**
 * The parent for "Only <slug> and its children", if the board has its task. An unknown one would
 * empty the board under a chip naming a task nobody can find; a live update can make it unknown.
 */
export const knownParent = (slug: string | undefined, board: Pick<AddressRepo, 'tasks'> | undefined) => (hasTask(board, slug) ? slug : undefined);

const repoOfTask = (repos: AddressRepo[], task: string | undefined) => (task ? findTaskRepo(repos, task) : undefined);

const list = (value: string | null) =>
  (value ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);

/** The address of a page loaded at `search`, and the `task` it names that the chosen repo does not have. */
export function parseAddress(search: string, repos: AddressRepo[]) {
  const params = new URLSearchParams(search);
  const text = (key: string) => params.get(key) || undefined;
  const named = (name: string | undefined) => repos.find((r) => r.name === name);
  const slug = text('task');
  const repo = named(text('repo')) ?? named(repoOfTask(repos, slug)) ?? repos[0];
  const task = hasTask(repo, slug) ? slug : undefined;
  const address: Address = {
    repo: repo?.name,
    tab: repo?.tabs.find((t) => t === params.get('tab')) ?? DEFAULT_TAB,
    task,
    parent: knownParent(text('parent'), repo),
    collapsed: new Set(list(params.get('collapsed'))),
    status: new Set(list(params.get('status')).filter(isColumn)),
    state: new Set(list(params.get('state')).filter(isCardState)),
    labels: knownLabels(new Set(list(params.get('labels'))), repo?.tasks ?? []),
    query: params.get('q')?.trim() ?? '',
    panel: params.get('panel') === 'open' || (params.get('panel') !== 'closed' && slug !== undefined),
  };
  return { address, unknownTask: task === slug ? undefined : slug };
}

/**
 * `search` with the address written into it: a key at its default is left out, and keys the
 * address does not own stay as they are. When nothing changes, `search` comes back as it was.
 */
export function serializeAddress(address: Address, search: string, repos: AddressRepo[]) {
  const values: Record<string, string | undefined> = {
    repo: address.repo === (repoOfTask(repos, address.task) ?? repos[0]?.name) ? undefined : address.repo,
    tab: address.tab === DEFAULT_TAB ? undefined : address.tab,
    task: address.task,
    parent: address.parent,
    collapsed: [...address.collapsed].join(',') || undefined,
    status: COLUMNS.filter((c) => address.status.has(c)).join(',') || undefined,
    state: CARD_STATES.filter((s) => address.state.has(s)).join(',') || undefined,
    labels: [...address.labels].sort().join(',') || undefined,
    q: address.query.trim() || undefined,
    panel: address.panel === (address.task !== undefined) ? undefined : address.panel ? 'open' : 'closed',
  };
  const params = new URLSearchParams(search);
  const unordered = (list: string) => list.split(',').sort().join();
  // Folded rows keep the order they were folded in, but the same rows in another order already match, so a load rewrites nothing.
  const matches = (key: string, written: string, value: string) => (key === 'collapsed' ? unordered(written) === unordered(value) : written === value);
  const current = (key: string, value: string | undefined) => {
    const all = params.getAll(key);
    return value === undefined ? all.length === 0 : all.length === 1 && matches(key, all[0], value);
  };
  const stale = new Map(Object.entries(values).filter(([key, value]) => !current(key, value)));
  if (!stale.size) return search;

  // Colons, commas and slashes are legal in a query, and `repo=github.com/me/app` reads better than its escaped form.
  const pair = (key: string, value: string) =>
    new URLSearchParams({ [key]: value }).toString().replace(/%3A/g, ':').replace(/%2C/g, ',').replace(/%2F/g, '/');
  // URLSearchParams has one entry per non-empty pair, in order, so `keys[i]` is the decoded key of pair i.
  const keys = [...params.keys()];
  const seen = new Set<string>();
  const pairs = search
    .replace(/^\?/, '')
    .split('&')
    .filter(Boolean)
    .flatMap((text, i) => {
      const key = keys[i];
      if (!stale.has(key)) return [text];
      const value = seen.has(key) ? undefined : stale.get(key);
      seen.add(key);
      return value === undefined ? [] : [pair(key, value)];
    });
  for (const [key, value] of stale) if (value !== undefined && !seen.has(key)) pairs.push(pair(key, value));
  return pairs.length ? `?${pairs.join('&')}` : '';
}
