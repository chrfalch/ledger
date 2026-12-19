import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { PlanningStore } from '../core/planning.js';
import { requirements } from '../core/requirements.js';
import { description } from '../core/description.js';
import { parseReference } from '../follow/reference.js';

const hash = (input: unknown) => createHash('sha256').update(JSON.stringify(input)).digest('hex');
const stages = new Map([['done','Verified'], ['waiting','Waiting'], ['blocked','Blocked'], ['parked','Deferred']] as const);
type Source = {
  slug: string; parent?: { slug: string }; order?: number; goal: string; title?: string;
  requires?: string[]; dependencies?: {slug:string; repo?:string}[]; acceptanceCriteria?:string;
  branch?: string; pr?: string; status?: { value: 'done'|'waiting'|'blocked'|'parked' };
};

// Only an explicitly selected tree. Never transfer notes, credentials, claims or session metadata.
function ordered(records: Source[], repository: string) {
  const slugs = new Set<string>();
  for (const r of records) {
    if (typeof r?.slug !== 'string' || !/^[a-zA-Z0-9._-]+$/.test(r.slug) || slugs.has(r.slug))
      throw Error('Invalid or duplicate slug');
    slugs.add(r.slug);
    if (r.parent != null && !r.parent.slug || r.order != null && !Number.isSafeInteger(r.order) ||
        r.status != null && !stages.has(r.status.value)) throw Error('Invalid parent, order or status for ' + r.slug);
    if (typeof r.goal !== 'string' || (r.requires != null && !Array.isArray(r.requires)) ||
        (r.dependencies != null && !Array.isArray(r.dependencies))) throw Error('Invalid source fields for ' + r.slug);
    if (r.pr && parseReference(r.pr).repo !== repository) throw Error('PR repository mismatch for ' + r.slug);
  }
  const roots = records.filter(r => !r.parent);
  if (roots.length !== 1) throw Error('Select exactly one root');
  const result = [...roots];
  for (const parent of result) result.push(...records.filter(r => r.parent?.slug === parent.slug)
    .sort((a,b) => (a.order ?? Infinity) - (b.order ?? Infinity)));
  if (result.length !== records.length) throw Error('Missing parent or cycle');
  return result;
}

export function importTree(store: PlanningStore, spaceId: string, repo: string, records: Source[], commit?: string) {
  const repository = parseReference(repo + '#1').repo;
  const source = ordered(records, repository);
  const execute = () => {
    const view = store.view(spaceId);
    if (!view) throw Error('Choose an existing space');
    const { space, entries } = view;
    // Folded tasks can lack descriptions in the canvas projection.
    const canonical = new Map(entries.map(({item}) => [item.id, store.get(item.id)!]));
    const ids = new Map<string,string>();
    const changes: string[] = [];
    const plan = source.map(r => {
      const key = 'v1-' + hash([spaceId,repository,r.slug]).slice(0,32);
      const marker = 'Ledger v1 slug: ' + r.slug;
      const matches = entries.filter(e => {
        const context = canonical.get(e.item.id)?.description?.context;
        return e.item.id === key || context === marker || context?.startsWith(marker + '. ') ||
          context?.startsWith(marker + '; ') || e.rows?.some(row => !row.promoted && row.title === marker);
      });
      if (entries.length && matches.length !== 1) throw Error('Missing or ambiguous match for ' + r.slug);
      const id = matches[0]?.item.id ?? key;
      const item = store.get(id);
      const parentId = r.parent && ids.get(r.parent.slug);
      if (item && (!matches.length || item.kind !== 'task' || item.parentId !== parentId) ||
          [...ids.values()].includes(id)) throw Error('Conflicting task or parent for ' + r.slug);
      ids.set(r.slug, id);
      const split = r.acceptanceCriteria === undefined && /(?:^|\s)Done(?: looks like|:)\s+/i.exec(r.goal);
      const fields = description({ context: marker,
        goal: split ? r.goal.slice(0, split.index).trimEnd() : r.goal,
        acceptanceCriteria: split ? r.goal.slice(split.index).trimStart() : r.acceptanceCriteria ?? '',
        links: [], repository, ...(r.branch && { branch: r.branch }), ...(r.pr && { pullRequest: r.pr }) });
      // Keep hand-edited descriptions. A conflicting project or branch is never an implicit match.
      const previous = item?.description;
      if (previous && (previous.repository !== repository || previous.branch !== fields.branch ||
          previous.pullRequest !== fields.pullRequest)) throw Error('Description conflict for ' + r.slug);
      const required = requirements((r.requires ?? []).map(value => {
        if (typeof value !== 'string' || !/^xcode(?:>=|=)/.test(value)) throw Error('Unsupported requirement for ' + r.slug);
        return 'tool.' + value;
      }));
      const current = item?.requirements ?? [];
      const tool = current.find(label => label.startsWith('tool.'));
      if (required.length && tool && tool !== 'tool.xcode' && tool !== required[0])
        throw Error('Requirement conflict for ' + r.slug);
      const next = required.length ? requirements([...current.filter(label => !label.startsWith('tool.')), ...required]) : current;
      const prior = item && store.reportHistory(spaceId,id)[0];
      const stage = r.status && stages.get(r.status.value);
      if (stage && prior && prior.stage !== stage && prior.stage !== 'Working') throw Error('Status conflict for ' + r.slug);
      return { id, parentId, slug: r.slug, title: r.title || r.slug, fields: previous ?? fields, stage, prior, item, next };
    });
    const edges = source.flatMap(r => (r.dependencies ?? []).map(dep => {
      const taskId = ids.get(r.slug)!;
      const dependsOn = ids.get(dep.slug);
      if (!dependsOn || (dep.repo && ![repository,'github.com/' + repository].includes(dep.repo)))
        throw Error('Unresolved dependency for ' + r.slug);
      const existing = store.getDependency(taskId, dependsOn);
      if (existing && 'removed' in existing) throw Error('Previously removed dependency for ' + r.slug);
      return {taskId, dependsOn, existing};
    }));
    const digest = hash([space, plan, edges, entries.map(e => [e.item.id,e.rows,e.placement.revision])]);
    if (commit !== undefined && commit !== digest) throw Error('Stale import preview');
    const op = (id: string) => 'import-' + hash([digest,id]).slice(0,32);
    if (!space.repositories?.includes(repository)) {
      store.apply({ action: 'rename-space', operation: op('repo'), spaceId, title: space.title,
        revision: space.revision, repositories: [...space.repositories ?? [],repository] });
      changes.push('Add repository ' + repository);
    }
    for (const {id,parentId,slug,title,fields,stage,prior,item,next} of plan) {
      if (!item) {
        if (parentId) {
          const rowId = op('row-' + id);
          store.apply({ action:'create-row', operation:op('add-' + id), parentId, rowId, revision:0, title });
          store.promoteAndPlace({ action:'promote-row', operation:op(id), parentId, rowId,
            revision:1, childId:id },spaceId,op('place-' + id));
        } else store.createAndPlace({action:'create', operation:op(id), id, kind:'task', title},spaceId,op('place-' + id));
        changes.push('Create ' + slug);
      }
      if (!item?.description) {
        store.apply({action:'set-description', operation:op('desc-' + id), id,
          revision:store.get(id)!.revision, description:fields});
        changes.push('Describe ' + slug);
      }
      if (next.length && hash(next) !== hash(item?.requirements ?? [])) {
        store.apply({action:'set-requirements', operation:op('requirements-' + id), id,
          revision:store.get(id)!.revision, requirements:next});
        changes.push('Require ' + next.join(', ') + ' for ' + slug);
      }
      if (stage && stage !== prior?.stage) {
        store.report({spaceId,itemId:id,agent:'Ledger',revision:prior?.revision ?? 0,stage,
          note: 'Imported Ledger v1 status · ' + stage + (fields.pullRequest ? ' · ' + fields.pullRequest + ' (historical, not refreshed)' : '')});
        changes.push(stage + ' ' + slug);
      }
    }
    for (const { taskId, dependsOn, existing } of edges) {
      if (existing) continue;
      store.apply({ action:'add-dependency', operation:op(hash([taskId,dependsOn])), taskId, dependsOn, revision:0 });
      changes.push('Add prerequisite ' + dependsOn + ' to ' + taskId);
    }
    return { dryRun: commit === undefined, digest, changes, tasks:plan.map(({id,slug,fields,stage,parentId,next}) =>
      ({id,slug,parentId,stage,requirements:next,description:fields})) };
  };
  return commit === undefined ? store.preview(execute).result : store.writeBatch(execute);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const {values:{db,space,repo,source,commit,'dry-run':preview}} = parseArgs({ options: {
    db:{type:'string'},space:{type:'string'},repo:{type:'string'},source:{type:'string'},commit:{type:'string'},'dry-run':{type:'boolean'},
  }});
  if (preview && commit !== undefined) throw Error('Use either --dry-run or --commit');
  if (!db || !space || !repo || !source || !lstatSync(db).isFile()) throw Error('Expected --db FILE --space ID --repo OWNER/NAME --source DIR [--dry-run | --commit DIGEST]');
  const records = readdirSync(source).filter(name => name.endsWith('.json')).sort().map(name => {
    const path = join(source,name);
    if (!lstatSync(path).isFile()) throw Error('Expected regular JSON file');
    return JSON.parse(readFileSync(path,'utf8'));
  });
  const store = PlanningStore.open(db);
  try { console.log(JSON.stringify(importTree(store,space,repo,records,commit),null,2)); }
  finally { store.close(); }
}
