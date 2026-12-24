import { validateLink } from '../core/description.js';
import { exactVersion, normalizePackage } from '../core/npm-release.js';
import type { SpaceView } from '../core/planning.js';
import type { PrNode } from '../core/pr-graph.js';
import type { PrCondition } from '../core/pr-requirements.js';
import { visibleTaskIds } from '../core/visibility.js';
import { parseReference } from '../follow/reference.js';

type Entry = SpaceView['entries'][number];
export type Add =
  | { type: 'pull'; url: string; kind: 'delivery' | 'tracking'; condition?: PrCondition; localWork?: 'open' }
  | { type: 'issue'; ref: string }
  | { type: 'npm'; name: string; version: string; kind: 'delivery' | 'tracking' }
  | { type: 'link'; url: string }
  | { type: 'subtask'; title: string }
  | { type: 'order'; task: string; after: string; title: string };
export type Choice = {
  key: string; label: string; hint?: string;
  icon: 'pull' | 'follow' | 'issue' | 'package' | 'link' | 'task' | 'clock' | 'unfold' | 'image' | 'more';
  /** What Ledger knows about the pull request. */
  pull?: { state?: PrNode['state'] };
  /** Why this cannot be chosen now. */
  blocked?: string;
  add?: Add; act?: 'image' | 'conditions';
};

type Reference = { type: 'pull' | 'issue' | 'either'; repo: string; number: number };
export type Recognised = Reference
  | { type: 'package'; name: string; version?: string }
  | { type: 'link' } | { type: 'image' } | { type: 'words' };

const github = /^https:\/\/github\.com\/([^/\s]+\/[^/\s]+)\/(pull|issues)\/([1-9]\d*)(?:[/?#]\S*)?$/;
const registry = /^https:\/\/(?:www\.)?npmjs\.com\/package\/((?:@[^/\s]+\/)?[^/\s]+)\/v\/([^/?#\s]+)\/?$/;

/** What the text is, from the text alone. Nothing is looked up. */
export function recognise(text: string): Recognised {
  const address = github.exec(text);
  try {
    const { repo, number } = parseReference(address ? address[1] + '#' + address[3] : text);
    return { type: address ? address[2] === 'pull' ? 'pull' : 'issue' : 'either', repo, number };
  } catch { /* Not a pull request or an issue. */ }
  const at = text.lastIndexOf('@');
  const [, name, version = ''] = registry.exec(text) ?? (at > 0 ? [text, text.slice(0, at), text.slice(at + 1)] : []);
  if (name) try {
    normalizePackage(name);
    try { return { type: 'package', name, version: exactVersion(version) }; } catch {
      if (/^(?:[\^~<>=v]*\d[\w.+-]*|latest|next|beta|canary)?$/.test(version)) return { type: 'package', name };
    }
  } catch { /* Not a package. */ }
  try { validateLink(text); return { type: 'link' }; } catch { /* Not an address. */ }
  return /^[^/]+\.(?:png|jpe?g|webp|gif|avif|hei[cf]|svg)$/i.test(text) ? { type: 'image' } : { type: 'words' };
}

/** The tasks that cannot come before this one, because they already wait for it. The server also sees other spaces. */
export function dependents(entries: Entry[], task: string) {
  const waits = new Map<string, string[]>();
  const add = (waiter: string, on: string) => { waits.get(on)?.push(waiter) ?? waits.set(on, [waiter]); };
  for (const { item: { id, parentId }, dependencyIds } of entries) {
    add('done ' + id, 'start ' + id);
    for (const other of dependencyIds ?? []) add('start ' + id, 'done ' + other);
    // A subtask starts after its parent can start, and the parent is done after it.
    if (parentId) {
      add('start ' + id, 'start ' + parentId);
      add('done ' + parentId, 'done ' + id);
    }
  }
  const found = new Set(['start ' + task]);
  for (const on of found) waits.get(on)?.forEach(waiter => found.add(waiter));
  return new Set(entries.map(entry => entry.item.id).filter(id => found.has('done ' + id)));
}

export type AddContext = {
  entry: Entry; view: SpaceView; state: (entry: Entry) => string;
  /** Pull requests that Ledger already follows, in any space. */
  references: { label: string }[];
  /** The operator asked for the other ways a pull request can finish the task. */
  conditions?: boolean;
};

const endings: [PrCondition, string][] = [['review', 'is reviewed'], ['approval', 'is approved'], ['checks', 'passes its checks'], ['merge', 'is merged']];

export function choices(input: string, context: AddContext): Choice[] {
  const text = input.trim();
  if (!text) return [];
  const { entry, view, references, conditions } = context;
  const { item } = entry;
  const found = recognise(text);
  const here = [...item.description?.links ?? [], item.description?.pullRequest];
  const link = (url = text): Choice => ({ key: 'link', icon: 'link', label: 'Add as a link', hint: url, add: { type: 'link', url },
    ...(here.includes(url) && { blocked: 'This link is already on the task.' }) });
  const image: Choice = { key: 'image', icon: 'image', label: 'Choose an image…', hint: 'Or paste or drop it here. It shows in the task for you and every agent.', act: 'image' };
  if (item.kind === 'idea') return found.type === 'image' ? [image] : URL.canParse(text) && found.type !== 'words' ? [link()] :
    [{ key: 'idea', icon: 'task', label: 'An idea holds text, links and images', blocked: 'Promote it to a task to add anything else.' }];

  const subtask: Choice = { key: 'subtask', icon: 'task', label: `Add subtask “${text}”`, add: { type: 'subtask', title: text } };
  if (found.type === 'image') return [image, subtask];
  if (found.type === 'link') return [link()];
  if (found.type === 'package') {
    const { name, version } = found;
    if (!version) return [{ key: 'npm', icon: 'package', label: `Follow a release of ${name}`, blocked: 'Type the exact version, such as 1.2.3.' }, URL.canParse(text) ? link() : subtask];
    const known = view.entries.flatMap(other => other.npmLinks ?? []).find(other => other.name === name && other.version === version);
    const blocked = entry.npmLinks?.some(other => other.name === name && other.version === version) && { blocked: 'This release is already on the task. Change it in the list above.' };
    const status = known?.status === 'missing' ? 'Not published yet. ' : known?.status === 'published' ? 'Already published. ' : '';
    return [
      { key: 'npm', icon: 'package', label: `Done when ${name} ${version} is on npm`, hint: status + 'The name is sent to registry.npmjs.org.', add: { type: 'npm', name, version, kind: 'delivery' }, ...blocked },
      { key: 'npm-follow', icon: 'package', label: 'Just follow this release', hint: 'The name is sent to registry.npmjs.org.', add: { type: 'npm', name, version, kind: 'tracking' }, ...blocked },
      ...(URL.canParse(text) ? [link()] : []),
    ];
  }
  if (found.type !== 'words') return [...tracked(found), ...(text.startsWith('https:') ? [link()] : [])];

  // Pull requests and issues share their numbers, so knowing one rules out the other.
  function tracked({ type, repo, number }: Reference): Choice[] {
    const label = repo + '#' + number;
    const same = (other: { repo: string; number: number }) => other.number === number && other.repo.toLowerCase() === repo;
    const pull = view.prNodes?.find(same);
    const issue = view.issueNodes?.find(same);
    const followed = !!pull || references.some(other => other.label.toLowerCase() === label);
    const registered = view.space.repositories?.some(name => name.toLowerCase() === repo);
    const unknown = `Add ${repo} to the repositories of this space first.`;
    const result: Choice[] = [];
    if (type === 'pull' || (type === 'either' && !issue)) {
      const url = 'https://github.com/' + repo + '/pull/' + number;
      const blocked = pull?.links.some(other => other.taskId === item.id) ? { blocked: `#${number} is already on the task. Change it in the list above.` } :
        !registered && !followed && { blocked: unknown };
      const about = (pull?.title || label) + (entry.delivery?.localWorkComplete ? '' : ' · You still say when the other work is done.');
      const known = pull?.fresh ? { pull: { state: pull.state } } : {};
      const wait = (condition: PrCondition): Add => ({ type: 'pull', url, kind: 'delivery', condition, localWork: 'open' });
      result.push(...(conditions ? endings.map(([condition, words]): Choice => ({ key: 'pull-' + condition, icon: 'pull',
        label: `This task is done when #${number} ${words}`, hint: about, add: wait(condition), ...known, ...blocked })) : [
        { key: 'pull', icon: 'pull', label: `This task is done when #${number} is merged`, hint: about, add: wait('merge'), ...known, ...blocked },
        { key: 'follow', icon: 'follow', label: `Just follow #${number}`, hint: 'Shows its status. The task does not wait for it.', add: { type: 'pull', url, kind: 'tracking' }, ...known, ...blocked },
        ...(blocked ? [] : [{ key: 'conditions', icon: 'more', label: 'Done at review, approval or passing checks instead', act: 'conditions' } as const]),
      ] satisfies Choice[]));
    }
    if (type === 'issue' || (type === 'either' && !followed)) result.push({ key: 'issue', icon: 'issue', label: `Follow issue #${number}`,
      hint: issue?.title || label + ' · Closing it never finishes the task.', add: { type: 'issue', ref: label },
      ...(issue?.taskIds.includes(item.id) ? { blocked: `#${number} is already on the task.` } : !registered && { blocked: unknown }) });
    return result;
  }

  const words = text.toLowerCase();
  const shown = visibleTaskIds(view.entries);
  const matches = view.entries.filter(({ item: other }) => other.id !== item.id && shown.has(other.id) && (other.title.toLowerCase().includes(words) || other.id === text));
  if (!shown.has(item.id) || text.length < 2 || !matches.length) return [subtask];
  // The whole name of a task means that task. Anything less stays a subtask, so that Enter never surprises.
  const exact = (other: Entry) => other.item.title.toLowerCase() === words || other.item.id === text;
  matches.sort((a, b) => Number(exact(b)) - Number(exact(a)));
  const listed = matches.slice(0, 3);
  const twice = (title: string) => matches.filter(other => other.item.title === title).length > 1;
  const orders = listed.flatMap((other): Choice[] => {
    const { id, title } = other.item;
    const state = (twice(title) ? id + ' · ' : '') + context.state(other);
    const order = (task: Entry, after: Entry): Pick<Choice, 'add' | 'blocked'> => ({ add: { type: 'order', task: task.item.id, after: after.item.id, title },
      ...(task.dependencyIds?.includes(after.item.id) ? { blocked: 'It already does.' } :
        dependents(view.entries, task.item.id).has(after.item.id) && { blocked: 'Not possible. The two tasks would wait for each other.' }) });
    return [
      { key: 'after-' + id, icon: 'clock', label: `Start after “${title}”`, hint: state, ...order(entry, other) },
      { key: 'before-' + id, icon: 'unfold', label: listed.length > 1 ? `Start before “${title}”` : 'Start before it', hint: 'That task then waits for this one.', ...order(other, entry) },
    ];
  });
  const rest = matches.length - listed.length;
  return [...(exact(listed[0]) ? [...orders, subtask] : [subtask, ...orders]),
    ...(rest ? [{ key: 'rest', icon: 'clock', label: `${rest} more ${rest === 1 ? 'task matches' : 'tasks match'}`, blocked: 'Type more of the name.' } as const] : [])];
}
