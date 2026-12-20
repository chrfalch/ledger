import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readRecordJson, type TaskRecord } from '../../tools/ledger/record.js';
import { classifyArchivedOutcome } from './archive-outcome.js';
import { hash, type History, type HistoricalTask } from './history.js';
import { parseReference } from '../follow/reference.js';
import { description } from '../core/description.js';
import { requirements } from '../core/requirements.js';

export type Selection = {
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
  const tasks: HistoricalTask[] = [];
  const seen = new Map<string,{ parent?:string; retired?:string }>();
  const used = new Set<Candidate>();
  const resolveRef = (repo: string, ref: { slug:string; main?:string }) => {
    const mapped = ref.main && Object.hasOwn(input.checkouts ?? {},ref.main) ? input.checkouts![ref.main] : undefined;
    if (ref.main && !mapped && !ref.main.endsWith('/' + repo)) {
      const matches = [...repos].filter(r => ref.main!.endsWith('/' + r));
      if (matches.length === 1) return canonical(matches[0]) + ':' + ref.slug;
      return undefined;
    }
    return (mapped ? canonical(mapped) : repo) + ':' + ref.slug;
  };
  const refFor = (repo: string, ref: { slug:string; main?:string }) => {
    const resolved = resolveRef(repo,ref);
    if (resolved) return resolved;
    gaps.add('Unmapped checkout for ' + repo + ':' + ref.slug);
    return repo + ':' + ref.slug;
  };
  // A v1 archive filename can describe the checkout branch instead of the
  // task. Use the same identity for forward lookup and reverse discovery.
  const reverse = new Map<string, Set<string>>();
  const byTask = new Map<string,Candidate[]>();
  for (const [fileRef, candidates] of index) for (const candidate of candidates) {
    const {repo, record, name, place, slug} = candidate;
    const parentRef = record.parent && resolveRef(repo,record.parent);
    let child = fileRef;
    if (place === 'archive' && record.slug && record.slug !== slug) {
      const stored = repo + ':' + record.slug;
      // A numbered copy alongside the exact same-day archive is a separate
      // v1 record. Keep its filename identity unless explicitly selected.
      const suffix = slug.slice(record.slug.length);
      const numbered = slug.startsWith(record.slug) && /^-\d+$/.test(suffix) &&
        index.get(stored)?.some(o => o.place === 'archive' && o.name === name.replace(/-\d+\.json$/, '.json'));
      const linked = parentRef && index.get(parentRef)?.some(p => p.record.children.some(c =>
        c.slug === record.slug && resolveRef(p.repo,c) === stored));
      if (input.archives?.[stored] === name ||
          (input.archives?.[fileRef] !== name && linked && !numbered)) child = stored;
    }
    const options = byTask.get(child) ?? [];
    options.push(candidate);
    byTask.set(child,options);
    if (parentRef) {
      const list = reverse.get(parentRef) ?? new Set<string>();
      list.add(child);
      reverse.set(parentRef,list);
    }
  }
  function visit(ref: string, parent?: string, retired?: string) {
    if (seen.has(ref)) {
      const previous = seen.get(ref)!;
      if (previous.parent !== parent || previous.retired !== retired) gaps.add('Conflicting parents, dates or cycle: ' + ref);
      return;
    }
    seen.set(ref,{parent,retired});
    const archive = input.archives?.[ref];
    const options = archive ? [...index.values()].flat().filter(o => o.place === 'archive' && o.name === archive &&
      (o.repo + ':' + o.slug === ref || o.repo + ':' + o.record.slug === ref)) : byTask.get(ref);
    if (!options) { gaps.add('Missing record: ' + ref); return; }
    const candidates = retired && !archive ? options.filter(o => o.place === 'archive' && o.name.startsWith(retired + '-')) : options;
    if (candidates.length !== 1) {
      const names = options.filter(o => o.place === 'archive').map(o => o.name);
      gaps.add('Ambiguous or missing incarnation: ' + ref + (names.length ? ' (archives: ' + names.join(', ') + ')' : ''));
      return;
    }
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

    const order = (k:string) => byTask.get(k)?.[0]?.record.order ?? Infinity;
    for (const c of children.sort((a,b) => order(a.child)-order(b.child))) visit(c.child,ref,c.retired);
  }
  for (const root of input.roots) visit(canonical(root.repo) + ':' + root.slug);
  for (const task of tasks) for (const dep of task.dependencies)
    if (!seen.has(dep)) gaps.add('Unselected prerequisite: ' + dep);
  return { version:1, space:input.space, tasks, gaps:[...gaps] };
}
