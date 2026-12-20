import { lstatSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { readRecordJson, type TaskRecord } from '../../tools/ledger/record.js';
import { classifyArchivedOutcome } from './inventory.js';
import { PlanningStore } from '../core/planning.js';
import { importHistory, hash, type History, type HistoricalTask } from './history.js';
import { parseReference } from '../follow/reference.js';
import { description } from '../core/description.js';
import { requirements } from '../core/requirements.js';

type Selection = {
  space: string; stores: string[]; roots: { repo: string; slug: string }[];
  archives?: Record<string,string>; external?: string[]; aliases?: Record<string,string>; checkouts?: Record<string,string>;
};
type Candidate = { repo: string; slug: string; place: string; name: string; record: TaskRecord; fingerprint: string };
const repository = (repo: string) => parseReference(repo.replace(/^github\.com\//,'') + '#1').repo;
const stages = { done:'Verified', waiting:'Waiting', parked:'Deferred', blocked:'Blocked' } as const;

export function stageHistory(input: Selection): History {
  const aliases = new Map(Object.entries(input.aliases ?? {}).map(([a,b]) => [repository(a),repository(b)]));
  const canonical = (repo: string) => aliases.get(repository(repo)) ?? repository(repo);
  const repos = new Set(input.roots.map(root => canonical(root.repo)));
  if (!input.roots.length || !input.stores.length || !/^[\w-]{1,128}$/.test(input.space)) throw Error('Select a space, stores and roots');
  for (const [alias, repo] of aliases) {
    if (aliases.has(repo)) throw Error('Use direct repository aliases');
    if (repos.has(repo)) repos.add(alias);
  }
  const index = new Map<string,Candidate[]>();
  const gaps = new Set<string>();
  for (const store of input.stores) for (const place of ['active','backlog','archive']) {
    const base = join(store,place);
    if (!lstatSync(base,{throwIfNoEntry:false})?.isDirectory()) continue;
    for (const raw of repos) {
      const repo = canonical(raw);
      const dir = join(base, encodeURIComponent('github.com/' + raw));
      const stat = lstatSync(dir,{throwIfNoEntry:false});
      if (!stat) continue;
      if (!stat.isDirectory()) throw Error('Expected a regular repository directory');
      for (const name of readdirSync(dir).filter(n => n.endsWith('.json')).sort()) {
        const file = join(dir,name);
        if (!lstatSync(file).isFile()) throw Error('Expected a regular task file');
        const record = readRecordJson(readFileSync(file,'utf8'),name);
        const slug = place === 'archive' ? name.slice(0,-5).replace(/^\d{4}-\d\d-\d\d-/,'') : record.slug || name.slice(0,-5);
        const ref = repo + ':' + slug;
        const options = index.get(ref) ?? [];
        const fingerprint = hash(record);
        if (!options.some(o => o.fingerprint === fingerprint && o.place === place && o.name === name))
          options.push({ repo, slug, name, place, record, fingerprint });
        index.set(ref,options);
      }
    }
  }
  // Some v1 children only record the relationship on their own side.
  const reverse = new Map<string, Set<string>>();
  for (const [child, candidates] of index) for (const {repo, record, name, place} of candidates) {
    const parent = record.parent;
    if (!parent) continue;
    const mapped = parent.main && Object.hasOwn(input.checkouts ?? {},parent.main) ? input.checkouts![parent.main] : undefined;
    const target = mapped ?? (parent.main && [...repos].find(r => parent.main!.endsWith('/' + r)));
    if (parent.main && !target) continue;
    const key = (target ? canonical(target) : repo) + ':' + parent.slug;
    const list = reverse.get(key) ?? new Set<string>();
    const alias = place === 'archive' && Object.entries(input.archives ?? {}).find(([key, file]) =>
      file === name && key === repo + ':' + record.slug);
    list.add(alias ? alias[0] : child);
    reverse.set(key,list);
  }
  const tasks: HistoricalTask[] = [];
  const seen = new Map<string,{ parent?:string; retired?:string }>();
  const used = new Set<Candidate>();
  const refFor = (repo: string, ref: { slug:string; main?:string }) => {
    const mapped = ref.main && Object.hasOwn(input.checkouts ?? {},ref.main) ? input.checkouts![ref.main] : undefined;
    if (ref.main && !mapped && !ref.main.endsWith('/' + repo)) {
      const matches = [...repos].filter(r => ref.main!.endsWith('/' + r));
      if (matches.length === 1) return canonical(matches[0]) + ':' + ref.slug;
      gaps.add('Unmapped checkout for ' + repo + ':' + ref.slug);
    }
    return (mapped ? canonical(mapped) : repo) + ':' + ref.slug;
  };
  function visit(ref: string, parent?: string, retired?: string) {
    if (seen.has(ref)) {
      const previous = seen.get(ref)!;
      if (previous.parent !== parent || previous.retired !== retired) gaps.add('Conflicting parents, dates or cycle: ' + ref);
      return;
    }
    seen.set(ref,{parent,retired});
    const archive = input.archives?.[ref];
    const options = archive ? [...index.values()].flat().filter(o => o.place === 'archive' && o.name === archive &&
      (o.repo + ':' + o.slug === ref || o.repo + ':' + o.record.slug === ref)) : index.get(ref);
    if (!options) { gaps.add('Missing record: ' + ref); return; }
    const candidates = retired && !archive ? options.filter(o => o.place === 'archive' && o.name === retired + '-' + o.slug + '.json') : options;
    if (candidates.length !== 1) { gaps.add('Ambiguous or missing incarnation: ' + ref); return; }
    if (used.has(candidates[0])) { gaps.add('Record selected twice: ' + ref); return; }
    used.add(candidates[0]);
    const { record:r, repo, place, name, fingerprint } = candidates[0];
    const slug = ref.slice(repo.length + 1);
    if (r.parent && refFor(repo,r.parent) !== parent) gaps.add('Parent mismatch: ' + ref);
    const outcome = place === 'archive' ? classifyArchivedOutcome(r) : undefined;
    const stage = outcome ? (outcome.outcome === 'completed' ? 'Verified' : outcome.outcome === 'abandoned' ? 'Abandoned' : 'Archived')
      : r.lost ? 'Deferred' : r.status ? stages[r.status.value] : undefined;
    const provenance = 'Ledger v1 · ' + place + ' · ' + (outcome?.outcome ?? (r.lost ? 'lost' : r.status?.value ?? 'unreported')) +
      (r.status?.date ? ' · ' + r.status.date : '');
    const dependencies = (r.dependencies ?? []).map(d => (d.repo ? canonical(d.repo) : repo) + ':' + d.slug);
    let pullRequest;
    if (r.pr) {
      const pr = parseReference(r.pr);
      if (canonical(pr.repo) !== repo) gaps.add('PR repository mismatch: ' + ref);
      else pullRequest = parseReference(repo + '#' + pr.number).url;
    }
    if (r.badRequires || r.requires?.some(v => !/^xcode(?:>=|=)/.test(v))) gaps.add('Unsupported requirements: ' + ref);
    const external: string[] = [];
    const children = r.children.flatMap(c => {
      const child = refFor(repo,c);
      if (input.external?.includes(child) && !repos.has(child.split(':')[0])) {
        external.push(child);
        return [];
      }
      return [{ child, retired:c.mark?.kind === 'retired' ? c.mark.date : undefined }];
    });
    for (const child of reverse.get(ref) ?? []) {
      if (!children.some(c => c.child === child)) children.push({child, retired:undefined});
    }
    tasks.push({ key:ref, parent, title:r.title || slug, dependencies, provenance, stage,
      requirements: requirements((r.requires ?? []).filter(v => /^xcode(?:>=|=)/.test(v)).map(v => 'tool.' + v)),
      description:description({ context:'Ledger v1 slug: ' + slug + '; ' + provenance, goal:r.goal,
        acceptanceCriteria:'', links:[], repository:repo, branch:r.branch && !/\s|`/.test(r.branch) ? r.branch : undefined, pullRequest }),
      history:{ name, originalSlug:r.slug, external, fingerprint, outcome, status:r.status, plan:r.plan, decisions:r.decisions,
        constraints:r.constraints, questions:r.questions, stepReports:r.stepReports, report:r.report,
        next:r.next, order:r.order, originalBranch:r.branch, originalPR:r.pr, designRefs:r.designRefs } });

    const order = (k:string) => index.get(k)?.[0]?.record.order ?? Infinity;
    for (const c of children.sort((a,b) => order(a.child)-order(b.child))) visit(c.child,ref,c.retired);
  }
  for (const root of input.roots) visit(canonical(root.repo) + ':' + root.slug);
  for (const task of tasks) for (const dep of task.dependencies)
    if (!seen.has(dep)) gaps.add('Unselected prerequisite: ' + dep);
  return { version:1, space:input.space, tasks, gaps:[...gaps] };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values:{ selection, output, rehearsal } } = parseArgs({ options:{ rehearsal:{type:'string'}, selection:{type:'string'}, output:{type:'string'} } });
  if (!selection || !output) throw Error('Expected --selection FILE --output NEW_FILE');
  const source = stageHistory(JSON.parse(readFileSync(selection,'utf8')));
  writeFileSync(output,JSON.stringify(source,null,2),{flag:'wx',mode:0o600});
  if (rehearsal) {
    const store = PlanningStore.open(rehearsal);
    try { console.log(JSON.stringify(importHistory(store,source.space,source),null,2)); }
    finally { store.close(); }
  } else console.log(JSON.stringify({space:source.space, tasks:source.tasks.length, gaps:source.gaps},null,2));
}
