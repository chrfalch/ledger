import { description } from '../core/description.js';
import type { SpaceView } from '../core/planning.js';
import { reusableLink } from '../procedures/reusable-link.js';
import type { Blueprint, Definition, Field, Proposal, Revision } from '../procedures/types.js';
import { command, type Change, type RuleContext } from './ruleText.js';

// The steps of a workflow while they are edited. Nothing here reaches Ledger.
export type Step = { step: Blueprint; parent?: Blueprint; path: string };
export function outline(plan: Blueprint) {
  const steps = new Map<string, Step>();
  function visit(step: Blueprint, path: string, parent?: Blueprint) {
    steps.set(step.key, { step, parent, path });
    step.children?.forEach((child, index) => visit(child, parent ? path + '.' + (index + 1) : String(index + 1), step));
  }
  visit(plan, 'Workflow');
  return steps;
}

/** The included workflow that a step belongs to. Its steps are changed there. */
export const includedIn = ({ includes }: Pick<Definition, 'includes'>, key: string) => includes.find((_, index) => key.startsWith(`nested-${index}-`));

type Entry = SpaceView['entries'][number];
/** A step as a task, so that its rules read and change like those of a task. */
export function stepContext(plan: Blueprint, key: string, repositories: string[] = []): RuleContext {
  const steps = outline(plan);
  const entries = [...steps.values()].map(({ step, parent }) => ({
    item: { id: step.key, title: step.title, kind: 'task', revision: 0, description: step.description, step: step.step, requirements: step.requirements, parentId: parent?.key },
    placement: {}, dependencyIds: step.dependsOn } as unknown as Entry));
  return { plan: true, view: { space: { id: '', title: '', repositories }, entries } as unknown as SpaceView, entry: entries.find(entry => entry.item.id === key)!,
    state: ({ item }) => item.parentId ? 'Step ' + steps.get(item.id)!.path : 'The whole workflow' };
}

const set = <K extends keyof Blueprint>(step: Blueprint, field: K, value?: Blueprint[K] | null) => {
  if (value == null || (Array.isArray(value) && !value.length)) delete step[field]; else step[field] = value;
};
/** A new plan in which one step is different. */
export function edited(plan: Blueprint, key: string, mutate: (step: Blueprint, parent?: Blueprint) => void) {
  const next = structuredClone(plan);
  const { step, parent } = outline(next).get(key)!;
  mutate(step, parent);
  return next;
}
export function applyRule(plan: Blueprint, key: string, change: Change) {
  return edited(plan, key, step => {
    if (change.type === 'after') {
      const { from, to } = change;
      const others = step.dependsOn ?? [];
      return set(step, 'dependsOn', from ? others.flatMap(id => id !== from ? [id] : to ? [to] : []) : [...others, to!]);
    }
    const next = command(stepContext(plan, key), change, '');
    if (next.action === 'set-step') set(step, 'step', next.step);
    if (next.action === 'set-requirements') set(step, 'requirements', next.requirements);
    if (next.action === 'set-description') set(step, 'description', next.description);
  });
}
export function moved(plan: Blueprint, key: string, by: number) {
  return edited(plan, key, (_, parent) => {
    const list = parent!.children!;
    const at = list.findIndex(step => step.key === key);
    list.splice(at + by, 0, ...list.splice(at, 1));
  });
}
/** Without a step, the steps in it, and every wait for one of them. */
export function removed(plan: Blueprint, key: string) {
  const gone = outline(outline(plan).get(key)!.step);
  const next = edited(plan, key, (_, parent) => set(parent!, 'children', parent!.children!.filter(step => step.key !== key)));
  for (const { step } of outline(next).values()) if (step.dependsOn?.some(id => gone.has(id))) set(step, 'dependsOn', step.dependsOn.filter(id => !gone.has(id)));
  return next;
}
/** Why a step cannot be removed. */
export function keptBy({ plan }: Revision, definition: Pick<Definition, 'includes'>, key: string) {
  const gone = outline(outline(plan).get(key)!.step);
  const waits = [...outline(plan).values()].find(({ step }) => !gone.has(step.key) && includedIn(definition, step.key) && step.dependsOn?.some(id => gone.has(id)));
  return waits && `“${waits.step.title}” waits for it, and that step is from another workflow.`;
}

/** What is sent: without empty fields, lines and boxes. */
export function tidy(draft: Revision): Revision {
  const plan = structuredClone(draft.plan);
  for (const { step } of outline(plan).values()) {
    if (step.rows) set(step, 'rows', step.rows.filter(row => row.title.trim()));
    if (!step.description) continue;
    step.description.links = step.description.links.map(link => link.trim()).filter(Boolean);
    const { links, ...text } = step.description;
    if (!links.length && !Object.values(text).some(Boolean)) delete step.description;
  }
  const { evidence, ...rest } = draft;
  const lines = evidence?.map(line => line.trim()).filter(Boolean);
  return { ...rest, plan, rationale: draft.rationale.trim(), ...(lines?.length && { evidence: lines }) };
}

const text = (value: unknown): string => JSON.stringify(value, (_, inner) => inner && typeof inner === 'object' && !Array.isArray(inner) ?
  Object.fromEntries(Object.entries(inner).filter(([, v]) => v !== undefined).sort(([a], [b]) => a < b ? -1 : 1)) : inner);
type Content = Pick<Revision, 'plan' | 'rationale' | 'evidence' | 'fields'>;
const same = (a: Content, b: Content) => {
  const content = (from: Content) => { const { plan, fields, rationale, evidence } = tidy({ id: '', version: 0, ...from }); return text({ plan, fields, rationale, evidence }); };
  return content(a) === content(b);
};
/** Nothing differs from what is published. */
export const unchanged = (draft: Revision, { plan, fields }: Pick<Definition, 'plan' | 'fields'>) => same({ plan: draft.plan, fields: draft.fields ?? fields, rationale: '' }, { plan, fields, rationale: '' });
export const draftOf = ({ id, version, fields, plan }: Definition, proposal?: Proposal): Revision => ({ id, version, fields: proposal?.fields ?? fields, plan: proposal?.plan ?? plan,
  rationale: proposal?.rationale ?? '', evidence: proposal?.evidence, expected: proposal?.digest });

/** Where edits in this browser stand against what Ledger has now. */
export function draftStanding(draft: Revision, definition: Definition, proposal?: Proposal): 'ready' | 'saved' | 'published' | 'conflict' {
  if (proposal && proposal.version === definition.version && same(proposal, draft)) return 'saved';
  if (definition.version > draft.version && definition.improvement && same({ ...definition.improvement, plan: definition.plan, fields: definition.fields }, draft)) return 'published';
  return draft.version === definition.version && draft.expected === proposal?.digest ? 'ready' : 'conflict';
}
/** The same edits on top of what Ledger has now. */
export const onTop = (draft: Revision, { version }: Definition, proposal?: Proposal): Revision => ({ ...draft, version, expected: proposal?.digest });

export type Problem = { key?: string; at: string; text: string };
/** The first thing that keeps a draft from being saved, in plain words. */
export function problem(draft: Revision, names: Record<Field, string>): Problem | undefined {
  const { plan, fields = [], rationale, evidence = [] } = tidy(draft);
  for (const { step } of outline(plan).values()) {
    const { key } = step;
    if (!step.title.trim()) return { key, at: 'title', text: 'This step needs a name.' };
    for (const link of step.description?.links ?? []) {
      let ok = false;
      try { description({ context: '', goal: '', acceptanceCriteria: '', links: [link] }); ok = true; } catch { /* Told below. */ }
      if (!ok) return { key, at: 'links', text: `“${link}” is not a complete link. Start it with https://.` };
      if (!reusableLink(link)) return { key, at: 'links', text: 'A pull request or a chat belongs to one run. Remove its link here.' };
    }
    const { goal, context, acceptanceCriteria } = step.description ?? {};
    for (const words of [step.title, goal, context, acceptanceCriteria, ...(step.rows ?? []).map(row => row.title)])
      for (const [token, name] of words?.matchAll(/{{([a-zA-Z]+)}}/g) ?? [])
        if (!fields.includes(name as Field)) return Object.hasOwn(names, name) ? { at: 'inputs', text: `“${step.title}” uses ${token}. Turn on the input ${names[name as Field]}.` } :
          { key, at: 'title', text: `${token} is not an input that a run can ask for.` };
  }
  if (!rationale) return { at: 'rationale', text: 'Say why you change it. Later versions show this.' };
  if (evidence.length > 10 || evidence.some(line => line.length > 240)) return { at: 'evidence', text: 'Use at most 10 lines of 240 characters.' };
}
