import { insights, editedKeys } from './insights.js';
import { revised, checkBase } from './revision.js';
import type { Proposal } from './types.js';
import { createHash, randomUUID } from 'node:crypto';
import type { PlanningStore, Space, SpaceView } from '../core/planning.js';
import { bind, restoreInputs, compose, fields, validateTemplate } from './bind.js';
import { instantiate, snapshot } from './tree.js';
import type { Binding, Catalog, Definition, Preview, RepeatRequest, Run, Scope } from './types.js';

const hash = (data: unknown) => createHash('sha256').update(JSON.stringify(data)).digest('hex');
function check(ok: unknown, message = 'Invalid workflow arguments'): asserts ok {
  if (!ok) throw Error(message);
}
function records<T>(store: PlanningStore, operator: string, kind: 'version' | 'run', id?: string): T[] {
  return store.workflowRecords(operator, kind, id).map((s) => {
    const value = JSON.parse(s);
    // Preserve the reviewer binding on immutable 0.29.0 snapshots.
    if (kind === 'version' && value.legacy) {
      value.reviewer = value.legacy;
      delete value.legacy;
    }
    return value;
  });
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
  const matches = items.filter((d) =>
    same(d.reviewer, { repo: repo.toLowerCase(), role: 'reviewer', context: 'sdk-duty' }),
  );
  return matches.find((d) => d.spaceId === matches[0].spaceId && !d.retired) ?? matches[0];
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

const revisionKeys = ['id','version','plan','fields','rationale','evidence','expected'];
const allowed = {
  revise: revisionKeys,
  propose: revisionKeys,
  dismiss: ['id','version','expected'],
  catalog: [],
  runs: ['id'],
  save: ['taskId', 'id', 'fields', 'includes', 'reviewerRepo'],
  start: ['id', 'inputs'],
  copy: ['id'],
  retire: ['id'],
};
function request(raw: unknown): RepeatRequest {
  check(raw && typeof raw === 'object' && !Array.isArray(raw));
  const r = raw as RepeatRequest;
  check(typeof r.action === 'string' && Object.hasOwn(allowed, r.action));
  const keys: string[] = ['action', ...allowed[r.action]];
  if (['save','revise','copy','retire','start'].includes(r.action)) keys.push('confirm');
  check(Object.keys(r).every((k) => keys.includes(k)));
  if ('confirm' in r) check(typeof r.confirm === 'string' && /^[a-f0-9]{64}$/.test(r.confirm));
  if (r.action !== 'catalog' && (r.action !== 'save' || 'id' in r))
    check(typeof r.id === 'string' && /^[a-f0-9]{64}$/.test(r.id));
  return r;
}

export function repeat(
  store: PlanningStore,
  operator: string,
  space: string,
  raw: unknown,
  channel: 'agent' | 'operator' = 'agent',
  observe?: Parameters<PlanningStore['decideStep']>[4],
) {
  if ((raw as { action?: unknown } | null)?.action === 'decide') {
    check(typeof operator === 'string' && operator);
    return store.decideStep(operator, space, raw, channel, observe);
  }
  const r = request(raw);
  check(operator && typeof operator === 'string');
  return store.writeBatch(() => {
    const { items, current } = discover(store, operator, space);
    const repos = current.repositories ?? [];
    if (r.action === 'catalog') return { items } satisfies Catalog;
    const selected = 'id' in r ? items.find((d) => d.id === r.id) : undefined;
    const history = (id: string) =>
      records<Run>(store, operator, 'run', id).filter((run) => run.spaceId === space);
    function pending(): Proposal | undefined {
      if (!selected || selected.retired || selected.spaceId !== space) return;
      const raw = store.workflowRecords(operator, 'draft', selected.id)[0];
      if (raw) return JSON.parse(raw);
    }
    function findings(d: Definition, runs: Run[], entries: SpaceView['entries']) {
      const hidden = new Set(store.workflowRecords(operator, 'dismissed', d.id + '/' + d.version)
        .flatMap(body => JSON.parse(body) as string[]));
      return insights(d, runs, entries).filter(finding => !hidden.has(hash(finding)));
    }
    if (r.action === 'runs') {
      const local = history(r.id);
      check(selected || local.length, 'Unknown workflow');
      const live = new Map(store.planningSnapshot(space, observe)!.entries.map((e) => [e.item.id, e]));
      const runs = local.reverse().map((run) => {
        const entry = live.get(run.taskId);
        return {
          ...run,
          stage: entry ? (entry.completion?.stage ?? entry.updates?.[0]?.stage ?? 'Planned') : 'Removed',
        };
      });
      const draft = pending();
      return { runs, ...(selected?.spaceId === space && {
        insights: findings(selected, runs, [...live.values()]), proposals: draft ? [draft] : [],
      }), versions: selected ? records<Definition>(store, operator, 'version', r.id).reverse() : [] };
    }
    if (r.action === 'propose' || r.action === 'dismiss') {
      check(selected && !selected.retired, 'Unknown workflow');
      check(selected.spaceId === space, 'Copy inherited workflow first');
      const draft = pending();
      checkBase(selected, r, draft);
      if (r.action === 'dismiss') {
        check(draft, 'Workflow draft changed. Reload history.');
        const changed = editedKeys(selected.plan, draft.plan);
        const results = findings(selected, history(selected.id).reverse(), store.planningSnapshot(space, observe)!.entries);
        const hidden = results.filter(i => changed.has(i.key)).map(hash);
        if (hidden.length) store.appendWorkflow(operator, 'dismissed', selected.id + '/' + selected.version, draft.digest, hidden);
        store.setWorkflowDraft(operator, selected.id);
        return { proposals: [], insights: results.filter(i => !changed.has(i.key)) };
      }
      const d = revised(store, selected, r);
      const candidate: Proposal = { id: d.id, version: selected.version, plan: d.plan,
        fields: d.fields, ...d.improvement!, digest: hash([randomUUID(), d]) };
      store.setWorkflowDraft(operator, selected.id, candidate);
      return { proposals: [candidate] };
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
    if (r.action === 'revise') {
      check(selected && selected.spaceId === space, 'Copy inherited workflow first');
      checkBase(selected, r, pending());
      previous = selected;
      d = revised(store, selected, r);
    } else if (r.action === 'save') {
      check(!pending(), 'Workflow draft changed. Reload history.');
      check(typeof r.taskId === 'string');
      previous = selected;
      check(!selected || selected.spaceId === space, 'Copy inherited workflow first');
      const source = items.find((a) => a.spaceId === space && !a.retired && a.sourceId === r.taskId);
      check(!source || source.id === selected?.id, 'Task already has a workflow');
      const plan = snapshot(store, space, r.taskId);
      const includes = r.includes ?? [];
      check(Array.isArray(includes) && includes.length <= 16 && new Set(includes).size === includes.length);
      d = { ...base, plan, fields: fields(r.fields ?? selected?.fields ?? []), sourceId: r.taskId };
      if (r.reviewerRepo !== undefined) {
        check(!previous && typeof r.reviewerRepo === 'string', 'Bind a new reviewer tree only');
        const repo = r.reviewerRepo.toLowerCase();
        check(
          repos.some((name) => name.toLowerCase() === repo),
          'Expected a registered repository',
        );
        const scope = { repo, role: 'reviewer', context: 'sdk-duty' };
        check(
          !items.some((item) => item.spaceId === space && !item.retired && same(item.reviewer, scope)),
          'Local reviewer already exists',
        );
        check(!includes.length && d.fields.join(',') === 'repo,pr,head', 'Keep review inputs');
        d.reviewer = scope;
      }
      if (previous) {
        d.id = previous.id;
        d.version = previous.version + 1;
        const run = history(previous.id).find((x) => x.taskId === r.taskId);
        if (run) {
          check(run.version === previous.version, 'Update from the current version only');
          restoreInputs(plan, previous, run);
          d.sourceId = previous.sourceId;
        }
        if (previous.reviewer) {
          check(run, 'Update reviews from a current run');
          check(!includes.length && d.fields.join(',') === 'repo,pr,head', 'Keep review inputs');
          d.reviewer = previous.reviewer;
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
      if (selected.reviewer) {
        const scope = selected.reviewer;
        check(!items.some((d) => d.spaceId === space && same(d.reviewer, scope)), 'Local reviewer already exists');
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
      if (d.reviewer)
        check(
          repos.some((repo) => repo.toLowerCase() === d.reviewer!.repo),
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
    if (!start) {
      store.appendWorkflow(operator, 'version', d.id, String(d.version), d);
      if (previous) store.setWorkflowDraft(operator, d.id);
    }
    store.appendWorkflow(operator, 'receipt', digest, digest, {
      intent,
      id: d.id,
      version: d.version,
      run: run?.id,
    });
    return { definition: d, run };
  });
}
