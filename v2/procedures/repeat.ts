import { nextSteps } from './next-steps.js';
import { roundHistory } from '../rounds/journal.js';
import { parseReference } from '../follow/reference.js';
import { prSnapshot } from '../follow/merge.js';
import type { Subject } from './types.js';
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

type Entry = SpaceView['entries'][number];

// Call this before the view drops folded details, so a listed run can always
// show its steps and approvals.
export function markRuns(store: PlanningStore, operator: string, view: SpaceView) {
  const roots = new Map(
    store
      .runIndex()
      .roots(operator, view.space.id)
      .map((r) => [r.taskId, r]),
  );
  const sources = store.workflowSources(operator, view.space.id);
  const byId = new Map(view.entries.map((e) => [e.item.id, e]));
  const sourceOf = new Map<string, string>();
  for (const entry of view.entries) {
    const id = sources.get(entry.item.id);
    if (!id) continue;
    entry.repeatableId = id;
    sourceOf.set(id, entry.item.id);
  }
  const trees = new Map<string, Set<string>>();
  for (const [taskId, review] of roots) {
    const entry = byId.get(taskId);
    if (!entry) continue;
    const { trackingTaskId, runId, head, terminal, superseded, startedAt, machine, repo, number } = review;
    if (trackingTaskId && head) entry.reviewSubject = { trackingTaskId, runId, head, terminal, superseded };
    entry.run = { startedAt, ...(machine && { machine }), ...(repo && { repo, number }) };
    const tree = new Set([taskId]);
    for (const id of tree)
      for (const row of byId.get(id)?.rows ?? []) if (row.childId) tree.add(row.childId);
    trees.set(taskId, tree);
  }
  // List each run on the task it belongs to. Without that task on the board,
  // or once the operator files the run elsewhere, it stays an ordinary card.
  // @ref LLP 0020#runs-as-rows
  const members = new Set([...trees.values()].flatMap((tree) => [...tree]));
  for (const [taskId, tree] of trees) {
    const { trackingTaskId, definitionId } = roots.get(taskId)!;
    const owner = trackingTaskId ?? sourceOf.get(definitionId);
    const entry = byId.get(taskId)!;
    if (!owner || entry.item.parentId || members.has(owner) || byId.get(owner)?.item.kind !== 'task') continue;
    entry.run!.owner = owner;
    // A row has no branch to fold. Saved placements stay as they are.
    for (const id of tree) {
      const step = byId.get(id);
      if (step) step.placement.folded = false;
    }
  }
}

const recorded = (e: Entry) =>
  !!e.updates?.length ||
  !!e.rows?.some((row) => !row.promoted && row.completed) ||
  !!e.delivery?.requirements.length ||
  !!e.npmLinks?.length;

// A source stays ordinary work once anything is recorded on it. Until then the
// board shows it as the template. Reports, completion and settlement never read this.
// @ref LLP 0020#templates-and-runs-on-the-board
export function markTemplates(store: PlanningStore, view: SpaceView) {
  const roots = view.entries.filter((e) => e.repeatableId && !e.run && !e.workflowRun);
  if (!roots.length) return;
  // A folded branch hides its reports from the canvas view. Check the whole tree.
  const all = new Map(
    store.workflowEntries(view.space.id, roots.map((e) => e.item.id)).map((e) => [e.item.id, e]),
  );
  const shown = new Map(view.entries.map((e) => [e.item.id, e]));
  for (const root of roots) {
    const tree = new Set([root.item.id]);
    for (const id of tree)
      for (const row of all.get(id)?.rows ?? []) if (row.childId) tree.add(row.childId);
    if ([...tree].some((id) => !all.has(id) || recorded(all.get(id)!))) continue;
    for (const id of tree) shown.get(id)!.template ??= 'step';
    root.template = 'root';
    // Start folded until the operator first changes this card.
    if (root.placement.revision === 1) root.placement.folded = true;
  }
  for (const entry of view.entries) {
    if (!entry.childrenProgress || entry.template) continue;
    const templates = entry.rows?.filter((row) => row.childId && shown.get(row.childId)?.template).length;
    if (!templates) continue;
    entry.childrenProgress.templates = templates;
    entry.childrenProgress.total -= templates;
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

export function lookupAttempt(
  store: PlanningStore,
  operator: string,
  space: string,
  key: { repoId: string; number: number; head: string },
) {
  return store.runIndex().match(operator, space, key.repoId, key.number, key.head);
}

function launch(
  store: PlanningStore,
  operator: string,
  space: string,
  d: Definition,
  inputs: Binding,
  operation: string,
  subject?: Subject,
) {
  const plan = bind(d, inputs);
  if (d.reviewer) {
    check(
      subject && subject.repoId && subject.number === parseReference(inputs.pr!).number,
      'Resolve PR identity first',
    );
    store.runIndex().assertResolved(operator, space, d.reviewer.repo, subject.repoId, subject.number);
    const prior = lookupAttempt(store, operator, space, { ...subject, head: inputs.head! });
    check(!prior?.superseded || prior.terminal, 'Reconcile superseded review before resuming');
    if (prior && !prior.terminal) return store.runIndex().run(operator, space, prior.runId);
  }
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
    ...(subject && { subject }),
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
  subject?: Subject,
) {
  const d = reviewerDefinition(store, operator, space, inputs.repo);
  check(d && !d.retired && d.id === id && d.version === version, 'Workflow changed. Cancel and reopen.');
  return launch(store, operator, space, d, inputs, operation, subject);
}

const revisionKeys = ['id', 'version', 'plan', 'fields', 'rationale', 'evidence', 'expected'];
const allowed = {
  revise: revisionKeys,
  propose: revisionKeys,
  dismiss: ['id', 'version', 'expected'],
  catalog: [],
  runs: ['id'],
  history: ['id', 'pr', 'issue', 'machine', 'open', 'cursor', 'limit'],
  run: ['id'],
  versions: ['id', 'cursor', 'limit'],
  insights: ['id', 'cursor', 'limit', 'evidence'],
  'round-history': ['repo', 'pr', 'issue', 'roundId', 'cursor', 'limit'],
  save: ['taskId', 'id', 'fields', 'includes', 'reviewerRepo'],
  start: ['id', 'inputs', 'resumeAware'],
  copy: ['id'],
  retire: ['id'],
};
function request(raw: unknown): RepeatRequest {
  check(raw && typeof raw === 'object' && !Array.isArray(raw));
  const r = raw as RepeatRequest;
  check(typeof r.action === 'string' && Object.hasOwn(allowed, r.action));
  const keys: string[] = ['action', ...allowed[r.action]];
  if (['save', 'revise', 'copy', 'retire', 'start'].includes(r.action)) keys.push('confirm');
  check(Object.keys(r).every((k) => keys.includes(k)));
  if ('confirm' in r) check(typeof r.confirm === 'string' && /^[a-f0-9]{64}$/.test(r.confirm));
  if (r.action === 'start') check(r.resumeAware === undefined || r.resumeAware === true);
  if (
    r.action !== 'catalog' &&
    r.action !== 'round-history' &&
    ((r.action !== 'save' && r.action !== 'history') || 'id' in r)
  )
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
  const action = (raw as { action?: unknown } | null)?.action;
  if (action === 'decide' || action === 'request-approval') {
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
      const hidden = new Set(
        store
          .workflowRecords(operator, 'dismissed', d.id + '/' + d.version)
          .flatMap((body) => JSON.parse(body) as string[]),
      );
      return insights(d, runs, entries).filter((finding) => !hidden.has(hash(finding)));
    }
    const index = store.runIndex();
    if (r.action === 'round-history') {
      const { action, ...query } = r;
      return roundHistory(store, operator, space, query);
    }
    if (r.action === 'history') return index.history(operator, space, r, repos);
    if (r.action === 'run') {
      const run = index.run(operator, space, r.id);
      const report = run.inputs.machine && store.trackingContext(space, run.taskId)?.reports[0];
      return { run, nextSteps: nextSteps(store, space, run.taskId, observe), ...(report && { report }) };
    }
    if (r.action === 'versions') {
      check(selected, 'Unknown workflow');
      const draft = pending();
      return { ...index.versions(operator, space, selected, r), draft, proposals: draft ? [draft] : [] };
    }
    if (r.action === 'insights') {
      check(selected, 'Unknown workflow');
      if (selected.spaceId !== space) return { insights: [] };
      const hidden = new Set(
        store
          .workflowRecords(operator, 'dismissed', selected.id + '/' + selected.version)
          .flatMap((b) => JSON.parse(b) as string[]),
      );
      return index.findings(operator, selected, r, hidden);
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
      return {
        runs,
        ...(selected?.spaceId === space && {
          insights: findings(selected, runs, [...live.values()]),
          proposals: draft ? [draft] : [],
        }),
        versions: selected ? records<Definition>(store, operator, 'version', r.id).reverse() : [],
      };
    }
    if (r.action === 'propose' || r.action === 'dismiss') {
      check(selected && !selected.retired, 'Unknown workflow');
      check(selected.spaceId === space, 'Copy inherited workflow first');
      const draft = pending();
      checkBase(selected, r, draft);
      if (r.action === 'dismiss') {
        check(draft, 'Workflow draft changed. Reload history.');
        const changed = editedKeys(selected.plan, draft.plan);
        const results = findings(
          selected,
          history(selected.id).reverse(),
          store.planningSnapshot(space, observe)!.entries,
        );
        const hidden = results.filter((i) => changed.has(i.key)).map(hash);
        if (hidden.length)
          store.appendWorkflow(
            operator,
            'dismissed',
            selected.id + '/' + selected.version,
            draft.digest,
            hidden,
          );
        store.setWorkflowDraft(operator, selected.id);
        return { proposals: [], insights: results.filter((i) => !changed.has(i.key)) };
      }
      const d = revised(store, selected, r);
      const candidate: Proposal = {
        id: d.id,
        version: selected.version,
        plan: d.plan,
        fields: d.fields,
        ...d.improvement!,
        digest: hash([randomUUID(), d]),
      };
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
          run: receipt.run ? index.run(operator, space, receipt.run) : undefined,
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
        check(
          !items.some((d) => d.spaceId === space && same(d.reviewer, scope)),
          'Local reviewer already exists',
        );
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
    let shown = start ? { ...d, plan: bind(d, r.inputs) } : d;
    let subject: Subject | undefined;
    let resume: ReturnType<typeof lookupAttempt>;
    const machine = start && !d.reviewer && d.fields.length === 1 && d.fields[0] === 'machine' ? r.inputs.machine : undefined;
    if (start && machine) {
      // Preview and confirmation both repeat this lookup under the store's write lock.
      const { runs } = index.history(operator, space, {
        action: 'history', id: d.id, machine, open: true, limit: 2,
      }, repos);
      check(runs.length <= 1 && runs[0]?.stage !== 'Removed', 'Reconcile conflicting or missing machine runs');
      if (runs.length) {
        resume = runs[0];
        check(r.resumeAware, 'Resume existing run ' + resume.runId + ' with an updated client');
        const original = index.run(operator, space, resume.runId);
        check(Object.keys(original.inputs).length === 1, 'Reconcile conflicting or missing machine runs');
        shown = { ...d, version: original.version, plan: original.plan };
      }
    }
    if (start && d.reviewer) {
      const { repo, number } = parseReference(r.inputs.pr!);
      const links = store
        .readPrRequirements(space)
        .links.filter((l) => !l.removed && l.pr.repo.toLowerCase() === repo && l.pr.number === number);
      const alias = JSON.parse(store.roundCheckpoint(JSON.stringify([operator, space, repo])) ?? '{}').repoId;
      const repoId = links[0]?.pr.repoId ?? alias;
      check(
        repoId && links.length <= 1 && (!alias || alias === repoId),
        'Reconcile tracking link and repository identity first',
      );
      index.assertResolved(operator, space, repo, repoId, number);
      const prior = lookupAttempt(store, operator, space, { repoId, number, head: r.inputs.head! });
      check(!prior?.superseded || prior.terminal, 'Reconcile superseded review before resuming');
      if (prior && !prior.terminal) {
        check(r.resumeAware, 'Resume existing review ' + prior.runId + ' with an updated client');
        resume = prior;
        const original = index.run(operator, space, prior.runId);
        shown = { ...d, id: original.definitionId, version: original.version, plan: original.plan };
      } else {
        const record = observe?.(links)?.find((rec) => rec.repoId === repoId && rec.number === number);
        const snap = prSnapshot(record);
        check(
          snap.fresh && snap.state === 'open' && snap.head === r.inputs.head,
          'Refresh the tracked PR and confirm its current head first',
        );
      }
      subject = { repoId, number, trackingTaskId: links[0]?.taskId };
    }
    const last = start
      ? index.history(operator, space, { action: 'history', id: d.id, machine, limit: 1 }, repos).runs[0]?.runId
      : undefined;
    const digest = hash([intent, current.revision, shown, previous, last, subject, resume?.runId]);
    if (!confirm) {
      if (start && !resume) store.preview(() => instantiate(store, space, shown.plan, 'preview-' + digest));
      const notice = resume
        ? (resume.machine ? 'Resume existing run on ' + resume.machine + ' · ' : 'Resume existing review ') +
          resume.runId +
          ' at version ' +
          resume.version +
          '. No new tasks or approvals.'
        : start
          ? 'Creates fresh ordinary tasks in ' +
            current.title +
            '. Anyone with board access can read them. No execution or external actions are authorised.'
          : 'Changes the private workflow library only. Existing tasks and runs stay unchanged. Live links, reports and permissions are never copied.';
      return {
        digest,
        definition: shown,
        previous,
        notice,
        ...(resume && { resume }),
        ...(start && { inputs: r.inputs }),
      } satisfies Preview;
    }
    check(confirm === digest, 'Workflow changed. Preview again.');
    const run = resume?.machine ? index.run(operator, space, resume.runId)
      : start ? launch(store, operator, space, d, r.inputs, digest, subject) : undefined;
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
