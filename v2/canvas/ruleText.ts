import type { DeliveryStep, Fulfilment, OrderCommand, Source, Target } from '../core/delivery-order.js';
import type { SpaceView } from '../core/planning.js';
import type { PrNode } from '../core/pr-graph.js';
import type { PrCondition } from '../core/pr-requirements.js';
import { description, type Description } from '../core/description.js';
import { requirements, validXcodeVersion } from '../core/requirements.js';
import type { StepRule } from '../core/step.js';
import { visibleTaskIds } from '../core/visibility.js';
import { capabilityName } from '../placement/advice.js';
import type { FixtureCommand } from '../server/commands.js';
import { dependents } from './addInput.js';
import type * as choices from './choices.js';
import { nodeId } from './projection.js';

// The rules of a task as sentences, and each change of a word as one command.
// A change knows the value it started from, so a newer value is never lost.

type Entry = SpaceView['entries'][number];
export type RuleContext = { view: SpaceView; entry: Entry; state: (entry: Entry) => string;
  /** The rules are those of a step in a workflow that is being edited. */
  plan?: boolean };

type Order = { prerequisites: Target[]; fulfilment?: Fulfilment; missing?: number };
type Condition = Pick<StepRule, 'when' | 'decider' | 'signal'>;
type Category = 'repo' | 'runtime' | 'tool';
type Needs = Partial<Record<Category, string>>;
export type Change =
  | { type: 'after'; from?: string; to?: string }
  | { type: 'order'; source: Source; from: Order; to: Order }
  | { type: 'condition'; from?: Condition; to?: Condition }
  | { type: 'approval'; from: boolean; to: boolean }
  | { type: 'needs'; from: Needs; to: Needs }
  /** Where the work happens. Not a rule, but saved and compared in the same way. */
  | { type: 'repository' | 'branch'; from?: string; to?: string };

export type Option = choices.Option<Change>;
export type Menu = choices.Menu<Change>;
export type Write = choices.Write<Change>;
/** A word that opens something can be changed. */
export type Word = { id: string; text: string; icon?: choices.IconName; pull?: PrNode; label?: string; open?: Menu | Write;
  /** An invitation to add. It is not part of the rule. */
  extra?: boolean };
export type Rule = {
  key: string; sentence: (string | Word)[]; note?: string;
  remove?: Change;
  /** Something that needs a decision before the rule can change. */
  repair?: { label: string; change: Change };
  /** An older choice that only this browser has. */
  local?: boolean;
};

export const plain = ({ sentence }: Pick<Rule, 'sentence'>) =>
  sentence.map(part => typeof part === 'string' ? part : part.extra ? '' : part.text).join('').trim();

const targetId = (target: Target) => JSON.stringify([target.taskId, target.type, nodeId(target)]);
export const quoted = (title: string) => `“${title}”`;
const title = (view: SpaceView, id: string) => view.entries.find(entry => entry.item.id === id)?.item.title ?? 'A task that is not here';
const met = (entry?: Entry) => entry?.completion?.stage === 'Verified' || entry?.completion?.stage === 'Skipped';
const list = (items: string[]) => items.length < 2 ? items.join('') : items.slice(0, -1).join(', ') + ' and ' + items.at(-1);

// Deliveries: what can wait, and what it can wait for.
type Known = { target: Target; name: string; ending: string; hint: string; icon?: choices.IconName; pull?: PrNode; condition?: PrCondition };
const endings: Record<PrCondition, string> = { merge: 'is merged', review: 'is reviewed', approval: 'is approved', checks: 'passes its checks' };
function targets({ view, state }: RuleContext): Known[] {
  const visible = visibleTaskIds(view.entries);
  const oneRepo = new Set(view.prNodes?.map(node => node.repo)).size < 2;
  const found: Known[] = [];
  for (const pull of view.prNodes ?? []) for (const { taskId, condition } of pull.links) if (condition && visible.has(taskId)) found.push({
    target: { type: 'pr', taskId, repoId: pull.repoId, number: pull.number }, condition, pull,
    name: (oneRepo ? '' : pull.repo) + '#' + pull.number, ending: endings[condition], hint: [pull.title, title(view, taskId)].filter(Boolean).join(' · ') });
  for (const { item, npmLinks } of view.entries) for (const { name, version, removed, kind } of npmLinks ?? []) {
    if (!removed && kind === 'delivery' && visible.has(item.id)) found.push({ target: { type: 'npm', taskId: item.id, name, version },
      name: name + '@' + version, ending: 'is on npm', hint: item.title, icon: 'package' });
  }
  for (const entry of view.entries) if (visible.has(entry.item.id)) found.push({ target: { type: 'task', taskId: entry.item.id },
    name: entry.item.title, ending: 'is done', hint: state(entry), icon: 'task' });
  return found;
}
const deliveries = (context: RuleContext) => targets(context).filter(({ target }) => target.type !== 'task' && target.taskId === context.entry.item.id);
export const stepOf = (entry: Entry, source: Source) => entry.deliverySteps?.find(step => targetId(step.source) === targetId(source));
const orderOf = (step?: DeliveryStep): Order => ({ prerequisites: step?.prerequisites ?? [], ...(step?.fulfilment && { fulfilment: step.fulfilment }),
  ...(step?.missingPrerequisites && { missing: step.missingPrerequisites }) });
export const isRule = (step?: DeliveryStep) => !!step && !!(step.fulfilment || step.prerequisites.length || step.hiddenPrerequisites || step.missingPrerequisites);

/** Everything that already waits for this delivery. The server checks again. */
function waitingFor(view: SpaceView, source: Source) {
  const waits = new Map<string, string[]>();
  const add = (waiter: string, on: string) => waits.set(on, [...waits.get(on) ?? [], waiter]);
  const task = (taskId: string) => targetId({ type: 'task', taskId });
  for (const { item, dependencyIds, rows, npmLinks, deliverySteps } of view.entries) {
    for (const id of dependencyIds ?? []) add(task(item.id), task(id));
    for (const { childId } of rows ?? []) if (childId) add(task(item.id), task(childId));
    for (const { name, version, removed, kind } of npmLinks ?? []) if (!removed && kind === 'delivery') add(task(item.id), targetId({ type: 'npm', taskId: item.id, name, version }));
    for (const step of deliverySteps ?? []) for (const on of step.prerequisites) add(targetId(step.source), targetId(on));
  }
  for (const { repoId, number, links } of view.prNodes ?? []) for (const { taskId, condition } of links)
    if (condition) add(task(taskId), targetId({ type: 'pr', taskId, repoId, number }));
  const found = new Set([targetId(source)]);
  for (const on of found) waits.get(on)?.forEach(waiter => found.add(waiter));
  return found;
}

// The step rule.
const signals = { 'pr-approved': ['PR approved', 'the PR is approved'], 'pr-merged': ['PR merged', 'the PR is merged'],
  'npm-published': ['npm published', 'the release is on npm'] } as const;
type Signal = keyof typeof signals;
const conditionOf = (step?: StepRule): Condition | undefined => step?.decider && { when: step.when, decider: step.decider, ...(step.signal && { signal: step.signal }) };
const observed = (signal: Signal): Condition => ({ decider: 'ledger', signal, when: signals[signal][0] });
/** Written as a sentence of its own, it still has to read well inside one. Only the display changes. */
function conditionText({ when = '', signal }: Condition) {
  const text = when.replace(/\.$/, '').replace(/^(?:An?|The|At|There|Any|No|It)\b/, word => word.toLowerCase());
  if (!signal) return text;
  const [stored, words] = signals[signal];
  return when === stored ? words : `${text} (${words})`;
}

// Machine and tool requirements, one of each kind.
const categoryOf = (label: string) => label.split('.')[0] as Category;
const needsOf = (labels: string[] = []): Needs => Object.fromEntries(labels.map(label => [categoryOf(label), label]));
function needText(label: string) {
  const [, sign, version] = /^tool\.xcode(>=|=)(.+)$/.exec(label) ?? [];
  if (label === 'tool.xcode') return 'any Xcode';
  return sign ? sign === '=' ? 'exactly Xcode ' + version : `Xcode ${version} or newer` : capabilityName(label);
}

// Comparing and saving.
function current(entry: Entry, change: Exclude<Change, { type: 'after' }>): unknown {
  switch (change.type) {
    case 'order': return orderOf(stepOf(entry, change.source));
    case 'condition': return conditionOf(entry.item.step);
    case 'approval': return !!entry.item.step?.approvalRequired;
    case 'repository': case 'branch': return entry.item.description?.[change.type];
    case 'needs': {
      const needs = needsOf(entry.item.requirements);
      return Object.fromEntries(Object.keys({ ...change.from, ...change.to }).map(key => [key, needs[key as Category]]));
    }
  }
}
function same(a: unknown, b: unknown) {
  const text = (value: unknown): string => JSON.stringify(value, (key, inner) => key === 'prerequisites' ? (inner as Target[]).map(targetId).sort() :
    inner && typeof inner === 'object' && !Array.isArray(inner) ? Object.fromEntries(Object.entries(inner).filter(([, v]) => v !== undefined).sort(([x], [y]) => x < y ? -1 : 1)) : inner) ?? '';
  return text(a) === text(b);
}

/** Where a change stands against what Ledger has now. */
export function standing(entry: Entry, change: Change): 'ready' | 'done' | 'conflict' {
  if (change.type !== 'after') {
    const now = current(entry, change);
    return same(now, change.to) ? 'done' : same(now, change.from) ? 'ready' : 'conflict';
  }
  const has = (id?: string) => !!id && !!entry.dependencyIds?.includes(id);
  const { from, to } = change;
  if (from && to) return has(from) ? has(to) ? 'conflict' : 'ready' : has(to) ? 'done' : 'conflict';
  return has(to) || (!!from && !has(from)) ? 'done' : 'ready';
}

/** The same wish on top of what Ledger has now. */
export function rebase(entry: Entry, change: Change): Change {
  if (change.type !== 'after') return { ...change, from: current(entry, change) } as Change;
  return entry.dependencyIds?.includes(change.from!) ? { type: 'after', from: change.from } : { type: 'after', to: change.to };
}
/** What puts it back. Something that is gone cannot return. */
export const reverse = (change: Change): Change | undefined => change.type === 'order' && change.from.missing ? undefined :
  { ...change, from: change.to, to: change.from } as Change;

/** Why a change cannot be saved now, whatever its revision. */
export function obstacle({ view, entry }: Pick<RuleContext, 'view' | 'entry'>, change: Change): string | undefined {
  const visible = visibleTaskIds(view.entries);
  if (entry.item.kind === 'task' && !visible.has(entry.item.id)) return 'This task is inside a folded task now. Unfold that one first.';
  switch (change.type) {
    case 'after': return [change.from, change.to].some(id => id && !visible.has(id)) ? 'The other task is folded or no longer in this space.' : undefined;
    case 'order': return !deliveries({ view, entry, state: () => '' }).some(({ target }) => targetId(target) === targetId(change.source)) ? 'This task no longer waits for it.' :
      stepOf(entry, change.source)?.hiddenPrerequisites ? 'It also waits for something inside a folded task. Unfold that one first.' : undefined;
    case 'condition': case 'approval': return entry.workflowRun ? 'The rules of a run come from its workflow.' : undefined;
  }
}

const describe = ({ item }: Entry, part: Partial<Description>) =>
  description({ goal: '', context: '', acceptanceCriteria: '', links: [], ...item.description, ...part });

export function command({ view, entry }: Pick<RuleContext, 'view' | 'entry'>, change: Change, operation: string): FixtureCommand | OrderCommand {
  const { id, revision, step } = entry.item;
  switch (change.type) {
    case 'after': {
      const pair = (dependsOn: string) => ({ dependsOn, revision: entry.dependencyRevisions?.[dependsOn] ?? 0 });
      const { from, to } = change;
      if (from && to) return { action: 'replace-dependency', operation, taskId: id, from: pair(from), to: pair(to) };
      return from ? { action: 'remove-dependency', operation, taskId: id, ...pair(from) } : { action: 'add-dependency', operation, taskId: id, ...pair(to!) };
    }
    case 'order': {
      const { prerequisites, fulfilment } = change.to;
      return { action: 'set-delivery-order', operation, spaceId: view.space.id, source: change.source, revision: stepOf(entry, change.source)?.revision ?? 0,
        prerequisites, ...(fulfilment && { fulfilment }) };
    }
    case 'repository': case 'branch':
      return { action: 'set-description', operation, id, revision, description: describe(entry, { [change.type]: change.to }) };
    case 'needs':
      return { action: 'set-requirements', operation, id, revision, requirements: requirements(Object.values({ ...needsOf(entry.item.requirements), ...change.to }).filter(Boolean)) };
    default: {
      // Both rules are stored together. Saving one keeps the other.
      const rule: StepRule = { ...(change.type === 'condition' ? change.to : conditionOf(step)),
        ...((change.type === 'approval' ? change.to : step?.approvalRequired) && { approvalRequired: true }) };
      return { action: 'set-step', operation, id, revision, step: Object.keys(rule).length ? rule : null };
    }
  }
}

// Menus.
function afterMenu({ view, entry, state, plan }: RuleContext, from?: string): Menu {
  return { title: 'Start when this is done', empty: plan ? 'No other step can come first.' : 'No other task here can come first.', options: () => {
    const visible = visibleTaskIds(view.entries);
    const others = view.entries.filter(({ item }) => item.id !== entry.item.id && visible.has(item.id) && (item.id === from || !entry.dependencyIds?.includes(item.id)));
    const waiting = dependents(view.entries, entry.item.id);
    const count = new Map<string, number>();
    for (const { item } of others) count.set(item.title, (count.get(item.title) ?? 0) + 1);
    return others.map((other): Option => {
      const { id, title } = other.item;
      return { key: id, label: title, icon: 'task', hint: (count.get(title)! > 1 && !plan ? id + ' · ' : '') + state(other), selected: id === from,
        change: { type: 'after', from, to: id }, ...(waiting.has(id) && { blocked: `Not possible. The two ${plan ? 'steps' : 'tasks'} would wait for each other.` }) };
    });
  } };
}

const owners: Record<Fulfilment, { label: string; hint?: string; word: string; rest: string }> = {
  operator: { label: 'I do it', word: 'I', rest: ' do it.' },
  agent: { label: 'An agent does it', hint: 'It still needs permission to merge or publish.', word: 'An agent', rest: ' does it.' },
  'agent-with-approval': { label: 'An agent does it, after asking me', word: 'An agent, after asking me,', rest: ' does it.' },
  automatic: { label: 'It happens by itself', hint: 'For example a merge queue or a release job. Ledger does not do it.', word: 'It happens by itself', rest: '.' },
};
function ownerMenu(source: Source, from: Order): Menu {
  const change = (fulfilment?: Fulfilment): Change => ({ type: 'order', source, from, to: { prerequisites: from.prerequisites, ...(fulfilment && { fulfilment }) } });
  return { title: 'Who does it', options: () => [
    ...Object.entries(owners).map(([id, { label, hint }]): Option => ({ key: id, label, hint, selected: id === from.fulfilment, change: change(id as Fulfilment) })),
    ...(from.fulfilment ? [{ key: 'none', label: 'Not decided', change: change() }] : []),
  ] };
}
/** Replaces `old`, or adds to the list without it. */
function orderMenu(context: RuleContext, source: Source, from: Order, old?: Target): Menu {
  return { title: 'After this', empty: 'Nothing here can come first.', options: () => {
    const waiting = waitingFor(context.view, source);
    const change = (next?: Target): Change => ({ type: 'order', source, from, to: { ...from,
      prerequisites: old ? from.prerequisites.flatMap(target => target !== old ? [target] : next ? [next] : []) : [...from.prerequisites, next!] } });
    return [
      ...targets(context).filter(({ target }) => nodeId(target) !== nodeId(source) && !(target.type === 'task' && target.taskId === source.taskId) &&
        ((old && targetId(target) === targetId(old)) || !from.prerequisites.some(other => targetId(other) === targetId(target)))).map(({ target, name, ending, hint, icon, pull }): Option => ({
        key: targetId(target), label: (target.type === 'task' ? quoted(name) : name) + ' ' + ending, hint, icon, pull, selected: !!old && targetId(target) === targetId(old), change: change(target),
        ...(waiting.has(targetId(target)) && { blocked: 'Not possible. It already waits for this one.' }) })),
      ...(old ? [{ key: 'remove', label: 'Do not wait for this', danger: true, change: change() }] : []),
    ];
  } };
}

const signalOptions = (from: Condition | undefined, prefix: string): Option[] => (Object.keys(signals) as Signal[]).map(signal => ({
  key: signal, label: prefix + signals[signal][1], hint: 'Ledger reads it from the one PR or release that is linked to the step.', selected: from?.signal === signal,
  change: { type: 'condition', from, to: from?.signal === signal ? from : observed(signal) } }));
const whenWrite = (from?: Condition): Write => ({ title: 'Skip this step unless', label: 'This is true', value: from?.when ?? '', placeholder: 'there are unused worktrees', max: 240,
  change: text => text ? { type: 'condition', from, to: { decider: from?.decider ?? 'operator', when: text } } : 'Write what must be true.' });
function deciderMenu(from: Condition): Menu {
  const when = from.signal && from.when === signals[from.signal][0] ? signals[from.signal][1] : from.when;
  return { title: 'Who decides', options: () => [
    ...(['operator', 'agent'] as const).map((decider): Option => ({ key: decider, label: decider === 'operator' ? 'I decide' : 'An agent decides', selected: from.decider === decider,
      change: { type: 'condition', from, to: { decider, when } } })),
    ...signalOptions(from, 'Ledger decides, when '),
  ] };
}

const needTitles: Record<Category, string> = { repo: 'A checkout on the machine', runtime: 'A Node version', tool: 'Xcode' };
function needMenu(category: Category, label?: string): Menu {
  const change = (next: string): Change => ({ type: 'needs', from: { [category]: label }, to: { [category]: next } });
  if (category !== 'tool') return { title: needTitles[category], fleet: true, empty: 'No machine reports one.', options: capabilities =>
    [...new Set([...label ? [label] : [], ...capabilities.filter(other => categoryOf(other) === category)])].sort().map(other => ({
      key: other, label: capabilityName(other), selected: other === label, change: change(other) })) };
  const [, sign, version = ''] = /^tool\.xcode(>=|=)(.+)$/.exec(label ?? '') ?? [];
  const write = (title: string, prefix: string): Write => ({ title, label: 'Xcode version', value: version, placeholder: '27.3', max: 11,
    change: text => validXcodeVersion(text) ? change(prefix + text) : 'Type a version like 27.3.' });
  return { title: needTitles.tool, options: () => [
    { key: 'any', label: 'Any version', selected: label === 'tool.xcode', change: change('tool.xcode') },
    { key: 'minimum', label: 'A version or newer…', selected: sign === '>=', open: write('This version of Xcode or newer', 'tool.xcode>=') },
    { key: 'exact', label: 'Exactly one version…', selected: sign === '=', open: write('Exactly this version of Xcode', 'tool.xcode=') },
  ] };
}

/** The kinds of needs that this task does not have yet. */
export function needOptions({ entry }: Pick<RuleContext, 'entry'>): Option[] {
  const needs = needsOf(entry.item.requirements);
  return (['repo', 'runtime', 'tool'] as const).filter(category => !needs[category]).map(category => ({
    key: category, label: { repo: 'Needs a checkout on the machine…', runtime: 'Needs a Node version…', tool: 'Needs Xcode…' }[category], icon: 'machines', open: needMenu(category) }));
}

// Where the work happens.
const placed = (entry: Entry, part: Partial<Description>) => { try { describe(entry, part); return true; } catch { return false; } };
export function repositoryMenu({ view, entry }: Pick<RuleContext, 'view' | 'entry'>): Menu {
  const from = entry.item.description?.repository;
  const known = view.space.repositories ?? [];
  const is = (a?: string, b?: string) => a?.toLowerCase() === b?.toLowerCase();
  const option = (to: string): Option => ({ key: to, label: to, icon: 'repository', selected: is(to, from), change: { type: 'repository', from, to },
    ...(!known.some(other => is(other, to)) && { hint: 'Not a repository of this space.' }) });
  return { title: 'Repository', empty: 'This space has no repositories yet. Type one like owner/name.', options: () => [
    ...known.map(option), ...(from && !known.some(other => is(other, from)) ? [option(from)] : []),
    ...(from ? [{ key: '', label: 'No repository', change: { type: 'repository', from } } satisfies Option] : [])],
  typed: { placeholder: 'Search, or type owner/name', option: text => placed(entry, { repository: text }) ? option(text) : undefined } };
}
export function branchWrite({ entry }: Pick<RuleContext, 'entry'>): Write {
  const from = entry.item.description?.branch;
  return { title: 'Branch', label: 'Branch', value: from ?? '', placeholder: 'feature/login', max: 240,
    change: text => !text && from ? { type: 'branch', from } : text && placed(entry, { branch: text }) ? { type: 'branch', from, to: text } : 'Type a branch name like feature/login.' };
}

const verbs: Record<PrCondition | 'npm', [string, string]> = { merge: ['Merge ', ''], review: ['Get ', ' reviewed'], approval: ['Get ', ' approved'], checks: ['Get the checks of ', ' to pass'], npm: ['Publish ', ''] };
const verb = ({ condition, name }: Known) => verbs[condition ?? 'npm'].join(name);
function orderRule(context: RuleContext, known: Known, step: DeliveryStep): Rule {
  const source = known.target as Source;
  const from = orderOf(step);
  const id = 'order-' + targetId(source);
  const all = targets(context);
  const locked = !!(step.hiddenPrerequisites || step.missingPrerequisites);
  const open = (menu: Menu) => locked ? undefined : menu;
  const [before, after] = verbs[known.condition ?? 'npm'];
  const waits = step.prerequisites.map((target): (string | Word)[] => {
    const found = all.find(other => targetId(other.target) === targetId(target));
    return [{ id: id + targetId(target), text: found?.name ?? 'Something that is not here', icon: found?.icon, pull: found?.pull, label: 'Change what comes first', open: open(orderMenu(context, source, from, target)) },
      ' ' + (found?.ending ?? 'is done')];
  });
  if (step.hiddenPrerequisites) waits.push(['something in a folded task']);
  if (step.missingPrerequisites) waits.push(['something that is gone']);
  const owner = from.fulfilment && owners[from.fulfilment];
  const who: Word = { id: id + 'who', text: owner?.word ?? 'not decided', label: 'Change who does it', open: open(ownerMenu(source, from)) };
  return { key: id, sentence: [before, { id: id + 'source', text: known.name, icon: known.icon, pull: known.pull }, after,
    ...waits.flatMap((parts, index) => [index ? ' and ' : ' after ', ...parts]),
    '. ', ...(owner ? [who, owner.rest] : ['Who does it is ', who, '.']),
    ...(locked ? [] : [' ', { id: id + 'add', text: waits.length ? '+ and after' : '+ after', extra: true, label: 'Add something that comes first', open: orderMenu(context, source, from) } satisfies Word])],
  note: step.hiddenPrerequisites ? 'Unfold the task it waits for to change this.' : step.missingPrerequisites ? 'What it waited for was removed. It stays blocked until you decide.' : step.nextAction,
  ...(!locked && { remove: { type: 'order', source, from, to: { prerequisites: [] } } }),
  ...(step.missingPrerequisites && !step.hiddenPrerequisites && { repair: { label: 'Stop waiting for what is gone',
    change: { type: 'order', source, from, to: { prerequisites: from.prerequisites, ...(from.fulfilment && { fulfilment: from.fulfilment }) } } } }) };
}

const unmet = (entry: Entry) => Number(entry.completion?.reasons.map(reason => /^(\d+) unmet prerequisite/.exec(reason)?.[1]).find(Boolean) ?? 0);
/** Unmet prerequisites that this view cannot name. */
function unseen({ view, entry }: Pick<RuleContext, 'view' | 'entry'>) {
  const open = entry.dependencyIds?.filter(id => !met(view.entries.find(other => other.item.id === id))).length ?? 0;
  return Math.max(0, unmet(entry) - open);
}
export const tasks = (count: number) => count === 1 ? '1 task' : count + ' tasks';

/** Every rule of the task. `local` is an older requirement that only this browser has. */
export function rules(context: RuleContext, local: string[] = []): Rule[] {
  const { view, entry } = context;
  const { step, requirements: labels } = entry.item;
  const found: Rule[] = (entry.dependencyIds ?? []).map(id => ({ key: 'after-' + id, remove: { type: 'after', from: id },
    sentence: ['Start when ', { id: 'after-' + id, text: title(view, id), icon: 'task', label: `Change the ${context.plan ? 'step' : 'task'} that comes first`, open: afterMenu(context, id) }, ' is done.'] }));
  const hidden = unseen(context);
  if (hidden) found.push({ key: 'after-unseen', sentence: [`Start when ${tasks(hidden)} you cannot see here ${hidden === 1 ? 'is' : 'are'} done.`], note: 'Folded or in another space. Change it there.' });
  for (const known of deliveries(context)) {
    const delivery = stepOf(entry, known.target as Source);
    if (isRule(delivery)) found.push(orderRule(context, known, delivery!));
  }
  const run = entry.workflowRun;
  const note = context.plan ? undefined : run ? 'The rules of a run come from its workflow.' : 'For new runs, once the workflow is saved. It does not hold this task back.';
  if (step?.approvalRequired) found.push({ key: 'approval', sentence: ['Ask me before the work starts.'], note, ...(!run && { remove: { type: 'approval', from: true, to: false } }) });
  const condition = conditionOf(step);
  if (condition) found.push({ key: 'condition', note, ...(!run && { remove: { type: 'condition', from: condition } }), sentence: ['Skip this step unless ',
    { id: 'when', text: conditionText(condition), icon: 'branch', label: 'Change what must be true', open: run ? undefined : condition.signal ? { title: 'Skip this step unless', options: () => signalOptions(condition, '') } : whenWrite(condition) }, '. ',
    { id: 'decider', text: { operator: 'I', agent: 'An agent', ledger: 'Ledger' }[condition.decider!], label: 'Change who decides', open: run ? undefined : deciderMenu(condition) },
    condition.decider === 'operator' ? ' decide.' : ' decides.'] });
  labels?.forEach((label, index) => {
    const category = categoryOf(label);
    found.push({ key: 'needs-' + category, remove: { type: 'needs', from: { [category]: label }, to: { [category]: undefined } },
      ...(!index && { note: 'Ledger does not check this. Choose the machine yourself.' }),
      sentence: ['Needs ', { id: 'needs-' + category, text: needText(label), label: 'Change what it needs', open: needMenu(category, label) }, category === 'repo' ? ' on the machine.' : '.'] });
  });
  if (!labels && local.length) found.push({ key: 'local', local: true, sentence: [`Needs ${list(local.map(needText))}.`], note: 'Only this browser knows this. No one else sees it.',
    repair: { label: 'Save it on the task', change: { type: 'needs', from: {}, to: needsOf(local) } } });
  return found;
}

/** How the changed rule reads, with the change or as it is now. */
export function reads(context: RuleContext, change: Change, changed: boolean): string {
  const { entry } = context;
  const { item } = entry;
  if (change.type === 'repository' || change.type === 'branch')
    return (changed ? change.to : item.description?.[change.type]) ?? 'No ' + change.type;
  let next = entry;
  if (changed) switch (change.type) {
    case 'after': next = { ...entry, dependencyIds: change.to ? [change.to] : [] }; break;
    case 'order': {
      const step = stepOf(entry, change.source) ?? { source: change.source, revision: 0, state: 'unknown', reasons: [], nextAction: '' } as Partial<DeliveryStep> as DeliveryStep;
      next = { ...entry, deliverySteps: [{ ...step, prerequisites: change.to.prerequisites, fulfilment: change.to.fulfilment, missingPrerequisites: undefined }] };
      break;
    }
    case 'needs': next = { ...entry, item: { ...item, requirements: requirements(Object.values(change.to).filter(Boolean)) } }; break;
    case 'approval': next = { ...entry, item: { ...item, step: change.to ? { approvalRequired: true } : undefined } }; break;
    case 'condition': next = { ...entry, item: { ...item, step: change.to } };
  }
  const key = change.type === 'order' ? 'order-' + targetId(change.source) : change.type;
  const kinds = change.type === 'needs' ? Object.keys({ ...change.from, ...change.to }).map(kind => 'needs-' + kind) : undefined;
  return rules({ ...context, entry: next }).filter(rule => kinds ? kinds.includes(rule.key) : change.type === 'after' ? rule.key.startsWith('after-') && rule.key !== 'after-unseen' : rule.key === key)
    .map(plain).join(' ') || 'No rule.';
}
/** The word to return to after a change. */
export const wordOf = (change: Change) => change.type === 'after' ? change.to && 'after-' + change.to : change.type === 'order' ? 'order-' + targetId(change.source) + 'who' :
  change.type === 'condition' ? 'decider' : change.type === 'repository' || change.type === 'branch' ? change.type : undefined;

/** Only rules that this task can have and does not have yet. */
export function addMenu(context: RuleContext): Menu {
  const { entry } = context;
  const { step } = entry.item;
  return { title: 'Add a rule', options: () => [
      // A whole workflow has nothing that comes before it.
      ...(context.plan && !entry.item.parentId ? [] : [{ key: 'after', label: `Start when another ${context.plan ? 'step' : 'task'} is done…`, icon: 'clock', open: afterMenu(context) } satisfies Option]),
      ...deliveries(context).filter(({ target }) => !isRule(stepOf(entry, target as Source))).flatMap((known): Option[] => {
        const source = known.target as Source;
        const from = orderOf(stepOf(entry, source));
        const shared = { icon: known.icon, pull: known.pull };
        return [{ key: 'order-' + targetId(source), label: verb(known) + ' after…', ...shared, open: orderMenu(context, source, from) },
          { key: 'who-' + targetId(source), label: 'Who does this: ' + verb(known) + '…', ...shared, open: ownerMenu(source, from) }];
      }),
      ...(entry.workflowRun ? [] : [
        ...(step?.approvalRequired ? [] : [{ key: 'approval', label: 'Ask me before the work starts', hint: context.plan ? undefined : 'For runs of a workflow made from this task.', icon: 'check', change: { type: 'approval', from: false, to: true } } satisfies Option]),
        ...(step?.decider ? [] : [
          { key: 'condition', label: 'Skip this step unless something is true…', hint: 'You or an agent decides in each run.', icon: 'branch', open: whenWrite() },
          { key: 'signal', label: 'Skip this step unless a PR or release is ready…', hint: 'Ledger decides in each run.', icon: 'branch', open: { title: 'Skip this step unless', options: () => signalOptions(undefined, '') } },
        ] satisfies Option[]),
      ]),
      ...needOptions(context),
    ] };
}

/** A few lines for the panel. The tasks it waits for have their own list there. */
export function summary(context: RuleContext, local?: string[]) {
  const all = rules(context, local);
  const first = all.filter(rule => rule.key.startsWith('after-'));
  const count = (context.entry.dependencyIds?.length ?? 0) + unseen(context);
  return [...(first.length ? [`Starts after ${tasks(count)}.`] : []), ...all.filter(rule => !first.includes(rule)).map(plain)];
}

/** The tasks that still have to be done first, and that in words. */
export function before(context: Pick<RuleContext, 'view' | 'entry'>) {
  const { view, entry } = context;
  const open = (entry.dependencyIds ?? []).flatMap(id => view.entries.find(other => other.item.id === id) ?? []).filter(other => !met(other));
  const hidden = unseen(context);
  const names = open.length < 3 ? list(open.map(other => quoted(other.item.title))) : tasks(open.length);
  const waits = open.length ? `${names} ${open.length === 1 ? 'is' : 'are'} done` : '';
  const others = hidden ? `${tasks(hidden)} you cannot see here ${hidden === 1 ? 'is' : 'are'} done` : '';
  return { open, hidden, until: [waits, others].filter(Boolean).join(' and ') };
}

/** The state of one delivery that has a rule. */
export function deliveryText(context: RuleContext, step: DeliveryStep) {
  const all = targets(context);
  const known = deliveries(context).find(({ target }) => targetId(target) === targetId(step.source));
  if (!known) return;
  // The step names what is still open, in the words of the server.
  const names = all.filter(({ target, name, pull, condition }) => step.prerequisites.some(other => targetId(other) === targetId(target)) &&
    step.reasons.some(reason => reason.startsWith((pull ? `${pull.repo}#${pull.number} (${condition})` : name) + ' · ')))
    .map(other => (other.target.type === 'task' ? quoted(other.name) : other.name) + ' ' + other.ending);
  return step.state === 'blocked' ? `${known.name} is blocked. ${step.nextAction}.` :
    step.state === 'unknown' ? `Ledger does not know how ${known.name} stands now. What it last read is missing or old.` :
    step.state === 'waiting' ? `${known.name} waits until ${list(names) || 'something else is done'}.` :
    `Nothing else has to come before ${known.name}. ` + whoDoes[step.fulfilment ?? 'none'];
}
const whoDoes = { operator: 'You do it.', agent: 'An agent does it, if it has permission.', 'agent-with-approval': 'An agent asks you first.',
  automatic: 'It should happen by itself.', none: 'No one is named to do it.' };

/** Why nothing on the task waits any more. */
export function ended(entry: Entry): string | undefined {
  if (entry.template) return 'This belongs to a saved workflow. Nothing here waits to be done.';
  switch (entry.completion?.stage) {
    case 'Verified': return 'This task is done.';
    case 'Skipped': return 'This step was skipped.';
    case 'Abandoned': return 'This task was stopped.';
    case 'Archived': return 'This task was archived.';
  }
}

/** What the rules mean at this moment, only from what Ledger knows. */
export function meaning(context: RuleContext): string {
  const { entry } = context;
  const stage = entry.completion?.stage;
  const over = ended(entry);
  if (over) return over;
  const said: string[] = [];
  const { until } = before(context);
  const started = stage === 'Working' || stage === 'Review';
  if (stage === 'Blocked') said.push('This task is blocked.');
  if (stage === 'Deferred') said.push('This task is put off for now.');
  if (until) said.push(started ? `Work has started, but the rules say to wait until ${until}.` : `This task can start when ${until}.`);
  else if (!entry.completion) said.push('Ledger does not know yet if this task can start.');
  else if (started) said.push('Work has started.');
  else if (!said.length) said.push(entry.dependencyIds?.length ? 'Every task that comes first is done.' : 'No other task has to come first.');

  const state = entry.stepState;
  const then = until ? 'Then ' : 'Now ';
  if (state?.approval === 'declined') said.push('You declined the approval, so it waits.');
  else if (state?.status === 'pending') said.push(entry.item.step?.decider === 'operator' ? then + 'you decide if this step is needed.' :
    entry.item.step?.decider === 'agent' ? then + 'an agent decides if this step is needed.' : `Ledger decides if this step is needed. ${state.reason}.`);
  else if (state?.status === 'waiting') said.push(then + 'the work waits for your approval.');

  const steps = (entry.deliverySteps ?? []).filter(step => isRule(step) && step.state !== 'satisfied');
  const step = steps.find(other => other.state === 'blocked') ?? steps[0];
  const text = step && deliveryText(context, step);
  if (text) said.push(text + (steps.length > 1 ? ` ${steps.length - 1} more ${steps.length === 2 ? 'delivery waits' : 'deliveries wait'} too.` : ''));
  return said.join(' ').replace(/\.\./g, '.');
}
