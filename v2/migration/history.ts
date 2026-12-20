import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import type { PlanningStore } from '../core/planning.js';
import type { Report } from '../core/progress.js';
import type { Description } from '../core/description.js';

export type HistoricalTask = {
  key: string; parent?: string; dependencies: string[]; title: string; description: Description;
  requirements: string[]; stage?: Report['stage']; provenance: string;
  history: Record<string, unknown>;
};
export type History = { version: 1; space: string; tasks: HistoricalTask[]; gaps: string[] };
export const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const idFor = (space: string, key: string) => 'v1-' + hash([space,key]).slice(0,32);

export function importHistory(store: PlanningStore, spaceId: string, source: History, commit?: string) {
  if (source.version !== 1 || source.space !== spaceId || !Array.isArray(source.tasks) ||
      !Array.isArray(source.gaps) || (!source.tasks.length && !source.gaps.length) || source.tasks.length > 2000)
    throw Error('Invalid staged history');
  const execute = () => {
    const view = store.view(spaceId);
    if (!view) throw Error('Unknown space');
    const { space, entries } = view;
    const digest = hash([source, space, entries.map(e => [e.item.id, e.item.revision, e.placement, e.rows, e.dependencyIds])]);
    if (commit !== undefined && digest !== commit) throw Error('Stale history preview');
    const ids = new Map<string,string>();
    const changes: string[] = [];
    const gaps = [...source.gaps];
    const repositories = new Set(space.repositories);
    const existing = new Set(entries.map(e => e.item.id));
    const legacy = new Set<string>();
    for (const entry of entries) {
      const item = store.get(entry.item.id)!;
      const context = item.description?.context;
      for (const text of [context, ...(entry.rows?.map(row => row.title) ?? [])]) {
        const slug = /^Ledger v1 slug: (.+?)(?:; |\. |$)/.exec(text ?? '')?.[1];
        if (slug) legacy.add((item.description?.repository ?? '') + ':' + slug);
      }
    }
    const tasks = source.tasks.map(task => {
      const { key, parent, description, dependencies } = task;
      if (!description.repository || !key.startsWith(description.repository + ':') || ids.has(key) ||
          (parent && !ids.has(parent)) || !Array.isArray(dependencies) ||
          (task.history.outcome && task.stage === 'Verified' &&
           (task.history.outcome as {outcome?:string}).outcome !== 'completed')) throw Error('Invalid staged history');
      repositories.add(description.repository);
      const id = idFor(spaceId, key);
      ids.set(key, id);
      const item = store.get(id);
      if (item) {
        if (!existing.has(id) || item.parentId !== (parent ? ids.get(parent) : undefined) ||
            hash(store.importedHistory(spaceId,id)) !== hash(task)) gaps.push('Conflicting existing task: ' + key);
      } else {
        if (legacy.has(key) || legacy.has(key.slice(key.indexOf(':')))) gaps.push('Existing v1 marker: ' + key);
        changes.push(key);
      }
      return { key, id, parent, dependencies, provenance: task.provenance, stage: task.stage,
        title:task.title, description, requirements:task.requirements, external:task.history.external };
    });
    for (const task of tasks) for (const dep of task.dependencies) {
      if (!ids.has(dep)) gaps.push('Missing prerequisite: ' + dep);
      else if (existing.has(task.id)) {
        const edge = store.getDependency(task.id,ids.get(dep)!);
        if (!edge || 'removed' in edge) gaps.push('Changed prerequisite: ' + task.key);
      }
    }
    const result = { digest, selection:hash(source), tasks, changes, gaps, repositories:[...repositories] };
    if (gaps.length) {
      if (commit !== undefined) throw Error('Resolve history gaps before importing');
      return result;
    }
    const op = (...parts: string[]) => 'migrate-' + hash([digest, ...parts]).slice(0,32);
    if (repositories.size !== space.repositories?.length && changes.length)
      store.apply({action:'rename-space', operation:op('repos'), spaceId, title:space.title,
        revision:space.revision, repositories:[...repositories]});
    for (const task of source.tasks) {
      const { key, title, stage, description, requirements } = task;
      const id = ids.get(key)!;
      if (existing.has(id)) continue;
      if (task.parent) {
        const parentId = ids.get(task.parent)!;
        const rowId = op('row', id);
        store.apply({action:'create-row', operation:op('add',id), parentId, rowId, revision:0, title});
        store.promoteAndPlace({action:'promote-row', operation:op(id), parentId, rowId, revision:1, childId:id},
          spaceId,op('place',id));
      } else store.createAndPlace({action:'create', operation:op(id), id, kind:'task', title},spaceId,op('place',id));
      store.apply({action:'set-description', operation:op('description',id), id, revision:store.get(id)!.revision, description});
      if (requirements.length) store.apply({action:'set-requirements', operation:op('requirements',id),
        id, revision:store.get(id)!.revision, requirements});
      if (stage) store.report({spaceId,itemId:id,agent:'Ledger',revision:0,stage,note:task.provenance});
      store.importedHistory(spaceId,id,task);
    }
    for (const {id, dependencies} of tasks) if (!existing.has(id)) for (const dep of dependencies)
      store.apply({action:'add-dependency', operation:op('edge',id,dep), taskId:id, dependsOn:ids.get(dep)!, revision:0});
    return result;
  };
  return commit === undefined ? store.preview(execute) : { dryRun:false, result:store.writeBatch(execute) };
}

export function privateJSON(file: string, limit = 16 * 1024 * 1024): unknown {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.size > limit || (stat.mode & 0o077)) throw Error();
    return JSON.parse(readFileSync(fd,'utf8'));
  } finally { closeSync(fd); }
}

export const historyFile = (grantFile: string, space: string) => grantFile + '.history-' + space + '.json';

export function stagedHistory(store: PlanningStore, grantFile: string, space: string, digest?: string) {
  let source: History;
  try { source = privateJSON(historyFile(grantFile,space)) as History; }
  catch { throw Error('No private history staged for this space'); }
  return importHistory(store,space,source,digest);
}
