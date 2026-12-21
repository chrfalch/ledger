import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import type { PlanningStore, Space, SpaceView } from '../core/planning.js';
import { workflow } from './shared.js';
import { bind, restoreInputs, compose, fields, validateTemplate } from './bind.js';
import { legacyPlan } from './convert.js';
import { instantiate, snapshot } from './tree.js';
import type { Binding, Catalog, Definition, Preview, RepeatRequest, Run, Scope } from './types.js';

const hash = (data: unknown) => createHash('sha256').update(JSON.stringify(data)).digest('hex');
function check(ok: unknown, message = 'Invalid workflow arguments'): asserts ok {
  if (!ok) throw Error(message);
}
function records<T>(store: PlanningStore, operator: string, kind: 'version' | 'run', id?: string): T[] {
  return store.workflowRecords(operator, kind, id).map((s) => JSON.parse(s));
}
function discover(store: PlanningStore, operator: string, space: string) {
  const spaces = new Map(store.listSpaces().map((s) => [s.id, s]));
  const path: Space[] = [];
  for (let at = spaces.get(space); at; at = at.parentSpaceId ? spaces.get(at.parentSpaceId) : undefined) {
    check(!path.includes(at));
    path.push(at);
  }
  check(path.length, 'Unknown space');
  const latest = new Map<string, Definition>();
  for (const d of records<Definition>(store, operator, 'version')) latest.set(d.id, d);
  const items = path.flatMap((s) =>
    [...latest.values()].filter((d) => d.spaceId === s.id).map((d) => ({ ...d, spaceTitle: s.title })),
  );
  return { items, current: path[0] };
}

export function markRepeatable(store: PlanningStore, operator: string, view: SpaceView) {
  const sources = store.workflowSources(operator, view.space.id);
  for (const entry of view.entries) {
    const id = sources.get(entry.item.id);
    if (id) entry.repeatableId = id;
  }
}

const same = (a: Scope | undefined, b: Scope) =>
  a?.repo === b.repo && a.role === b.role && a.context === b.context;
export function reviewerDefinition(store: PlanningStore, operator: string, space: string, repo: string) {
  const { items, current } = discover(store, operator, space);
  if (!current.repositories?.some((r) => r.toLowerCase() === repo.toLowerCase())) return;
  return items.find((d) => same(d.legacy, { repo: repo.toLowerCase(), role: 'reviewer', context: 'sdk-duty' }));
}

function launch(
  store: PlanningStore,
  operator: string,
  space: string,
  d: Definition,
  inputs: Binding,
  operation: string,
) {
  const plan = bind(d, inputs);
  const id = hash([operator, space, d.id, operation]);
  const keys: Record<string, string> = {};
  const taskId = instantiate(store, space, plan, 'run-' + id, keys);
  const run: Run = {
    id,
    definitionId: d.id,
    version: d.version,
    spaceId: space,
    taskId,
    keys,
    inputs,
    startedAt: Date.now(),
    plan,
  };
  store.appendWorkflow(operator, 'run', d.id, id, run);
  return run;
}

// Called only after the round has verified its offer, token and head, inside
// the same transaction as the decision. A retry resumes the saved checkpoint.
export function startReviewer(
  store: PlanningStore,
  operator: string,
  space: string,
  id: string,
  version: number,
  inputs: { repo: string; pr: string; head: string },
  operation: string,
) {
  const d = reviewerDefinition(store, operator, space, inputs.repo);
  check(d && !d.retired && d.id === id && d.version === version, 'Workflow changed. Cancel and reopen.');
  return launch(store, operator, space, d, inputs, operation);
}

const allowed = {
  catalog: [],
  runs: ['id'],
  save: ['taskId', 'id', 'fields', 'includes'],
  convert: ['repo', 'role', 'context'],
  start: ['id', 'inputs'],
  copy: ['id'],
  retire: ['id'],
};
function request(raw: unknown): RepeatRequest {
  check(raw && typeof raw === 'object' && !Array.isArray(raw));
  const r = raw as RepeatRequest;
  check(typeof r.action === 'string' && Object.hasOwn(allowed, r.action));
  const keys: string[] = ['action', ...allowed[r.action]];
  if (r.action !== 'catalog' && r.action !== 'runs') keys.push('confirm');
  check(Object.keys(r).every((k) => keys.includes(k)));
  if ('confirm' in r) check(typeof r.confirm === 'string' && /^[a-f0-9]{64}$/.test(r.confirm));
  if (r.action !== 'catalog' && r.action !== 'convert' && (r.action !== 'save' || 'id' in r))
    check(typeof r.id === 'string' && /^[a-f0-9]{64}$/.test(r.id));
  return r;
}

export function repeat(store: PlanningStore, file: string, operator: string, space: string, raw: unknown) {
  const r = request(raw);
  check(operator && typeof operator === 'string');
  return store.writeBatch(() => {
    const { items, current } = discover(store, operator, space);
    const repos = current.repositories ?? [];
    if (r.action === 'catalog') {
      const legacy = existsSync(file) ? (workflow(file, operator, repos, { action: 'list' }).items ?? []) : [];
      return {
        items,
        legacy: legacy.filter((l) => l.steps.length && !items.some((d) => same(d.legacy, l))),
      } satisfies Catalog;
    }
    const selected = 'id' in r ? items.find((d) => d.id === r.id) : undefined;
    const history = (id: string) =>
      records<Run>(store, operator, 'run', id).filter((run) => run.spaceId === space);
    if (r.action === 'runs') {
      const local = history(r.id);
      check(selected || local.length, 'Unknown workflow');
      const live = new Map(store.planningSnapshot(space)!.entries.map((e) => [e.item.id, e]));
      const runs = local.reverse().map((run) => {
        const entry = live.get(run.taskId);
        return {
          ...run,
          stage: entry ? (entry.completion?.stage ?? entry.updates?.[0]?.stage ?? 'Planned') : 'Removed',
        };
      });
      return { runs, versions: selected ? records<Definition>(store, operator, 'version', r.id).reverse() : [] };
    }
    const { confirm, ...change } = r;
    const intent = hash([operator, space, change]);
    if (confirm) {
      const stored = store.workflowRecords(operator, 'receipt', confirm)[0];
      if (stored) {
        const receipt = JSON.parse(stored);
        check(receipt.intent === intent, 'Workflow changed. Preview again.');
        const definition = records<Definition>(store, operator, 'version', receipt.id).find(
          (d) => d.version === receipt.version,
        );
        check((definition && selected !== undefined) || definition?.spaceId === space, 'Unknown workflow');
        return {
          definition,
          run: receipt.run ? history(receipt.id).find((x) => x.id === receipt.run) : undefined,
        };
      }
    }
    if ('id' in r) check(selected && !selected.retired, 'Unknown workflow');
    const newId = hash([intent, items.filter((d) => d.spaceId === space).map((d) => d.id)]);
    const base = { spaceId: space, spaceTitle: current.title, id: newId, version: 1, includes: [] };
    let d: Definition;
    let previous: Definition | undefined;
    if (r.action === 'convert') {
      const { repo, role, context } = r;
      check(typeof repo === 'string' && typeof role === 'string' && typeof context === 'string');
      const scope = { repo: repo.toLowerCase(), role, context };
      check(!items.some((item) => same(item.legacy, scope)), 'Workflow already converted');
      check(existsSync(file), 'Unknown workflow');
      const plan = workflow(file, operator, repos, { action: 'history', ...scope }).current!;
      check(plan.steps.length, 'Unknown workflow');
      d = {
        ...base,
        fields: ['repo', 'pr', 'head'],
        legacy: { ...scope, version: plan.version },
        plan: legacyPlan(plan.steps),
      };
    } else if (r.action === 'save') {
      check(typeof r.taskId === 'string');
      previous = selected;
      check(!selected || selected.spaceId === space, 'Copy inherited workflow first');
      const source = items.find((a) => a.spaceId === space && !a.retired && a.sourceId === r.taskId);
      check(!source || source.id === selected?.id, 'Task already has a workflow');
      const plan = snapshot(store, space, r.taskId);
      const includes = r.includes ?? [];
      check(Array.isArray(includes) && includes.length <= 16 && new Set(includes).size === includes.length);
      d = { ...base, plan, fields: fields(r.fields ?? selected?.fields ?? []), sourceId: r.taskId };
      if (previous) {
        d.id = previous.id;
        d.version = previous.version + 1;
        const run = history(previous.id).find((x) => x.taskId === r.taskId);
        if (run) {
          check(run.version === previous.version, 'Update from the current version only');
          restoreInputs(plan, previous, run);
          d.sourceId = previous.sourceId;
        }
        if (previous.legacy) {
          check(run, 'Update converted reviews from a current run');
          check(!includes.length && d.fields.join(',') === 'repo,pr,head', 'Keep review inputs');
          d.legacy = previous.legacy;
        }
      }
      compose(
        d,
        includes.map((id) => {
          const child = items.find((a) => a.id === id && !a.retired);
          check(child, 'Unknown workflow');
          return child;
        }),
      );
    } else if (r.action === 'copy') {
      check(selected && selected.spaceId !== space, 'Expected an inherited workflow');
      if (selected.legacy) {
        const scope = selected.legacy;
        check(!items.some((d) => d.spaceId === space && same(d.legacy, scope)), 'Local reviewer already exists');
      }
      d = { ...selected, spaceId: space, spaceTitle: current.title, id: newId, version: 1 };
      delete d.sourceId;
    } else if (r.action === 'retire') {
      check(selected && selected.spaceId === space, 'Copy inherited workflow first');
      previous = selected;
      d = { ...selected, retired: true, version: selected.version + 1 };
    } else {
      check(selected);
      d = selected;
      if (d.legacy)
        check(
          repos.some((repo) => repo.toLowerCase() === d.legacy!.repo),
          'Expected a registered repository',
        );
    }
    validateTemplate(d);
    const start = r.action === 'start';
    const shown = start ? { ...d, plan: bind(d, r.inputs) } : d;
    const last = start ? history(d.id).at(-1)?.id : undefined;
    const digest = hash([intent, current.revision, shown, previous, last]);
    if (!confirm) {
      if (start) store.preview(() => instantiate(store, space, shown.plan, 'preview-' + digest));
      const notice = start
        ? 'Creates fresh ordinary tasks in ' +
          current.title +
          '. Anyone with board access can read them. No execution or external actions are authorised.'
        : 'Changes the private workflow library only. Existing tasks and runs stay unchanged. Live links, reports and permissions are never copied.';
      return { digest, definition: shown, previous, notice, ...(start && { inputs: r.inputs }) } satisfies Preview;
    }
    check(confirm === digest, 'Workflow changed. Preview again.');
    const run = start ? launch(store, operator, space, d, r.inputs, digest) : undefined;
    if (!start) store.appendWorkflow(operator, 'version', d.id, String(d.version), d);
    store.appendWorkflow(operator, 'receipt', digest, digest, {
      intent,
      id: d.id,
      version: d.version,
      run: run?.id,
    });
    return { definition: d, run };
  });
}
