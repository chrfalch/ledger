import { randomUUID } from 'node:crypto';
import { linkSync, lstatSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import type { PlanningStore } from '../core/planning.js';
import { parseReference } from '../follow/reference.js';
import { stageHistory, type Selection } from './collect.js';
import { hash, historyFile, importHistory, privateJSON } from './history.js';

type Request = Pick<Selection,'roots'|'archives'|'external'> & { replace?: string };
type Sources = Pick<Selection,'stores'|'aliases'|'checkouts'>;
const invalid = 'Expected stage-v1 roots with repo and slug. See schema stage-v1.';
const stale = 'Stale selection. Preview the existing stage before replacing it.';
const object = (v: unknown) => v !== null && typeof v === 'object' && !Array.isArray(v);
const slug = (v: unknown) => typeof v === 'string' && /^[\w-][\w.-]{0,255}$/.test(v);
function reference(value: unknown) {
  if (typeof value !== 'string') return false;
  const [repo, name, ...extra] = value.split(':');
  return !extra.length && slug(name) && parseReference(repo + '#1').repo === repo;
}

function request(raw?: string): Request {
  try {
    if (!raw || Buffer.byteLength(raw) > 16384) throw Error();
    const value: Request = JSON.parse(raw);
    if (!object(value) || Object.keys(value).some(k => !['roots','archives','external','replace'].includes(k))) throw Error();
    const { roots, archives, external, replace } = value;
    if (!Array.isArray(roots) || !roots.length || roots.length > 64 || roots.some(r =>
      !object(r) || Object.keys(r).length !== 2 || typeof r.repo !== 'string' ||
      parseReference(r.repo + '#1').repo !== r.repo || !slug(r.slug))) throw Error();
    if (archives !== undefined && (!object(archives) || Object.entries(archives).some(([key,name]) =>
      !reference(key) || !slug(name) || !name.endsWith('.json')))) throw Error();
    if (external !== undefined && (!Array.isArray(external) || !external.every(reference))) throw Error();
    if (replace !== undefined && (typeof replace !== 'string' || !/^[a-f0-9]{64}$/.test(replace))) throw Error();
    return value;
  } catch { throw Error(invalid); }
}

// Only the host chooses snapshot directories and checkout mappings.
function sources(grants: string): Sources {
  try {
    const config = privateJSON(grants + '.sources.json',65536) as Sources;
    if (!Array.isArray(config.stores) || !config.stores.length ||
        config.stores.some(dir => !isAbsolute(dir) || !lstatSync(dir).isDirectory())) throw Error();
    for (const store of config.stores) {
      const folders = ['active','backlog','archive'].map(place =>
        lstatSync(join(store,place),{throwIfNoEntry:false}));
      if (!folders.some(Boolean) || folders.some(folder => folder && !folder.isDirectory())) throw Error();
    }
    return config;
  } catch { throw Error('No accessible private v1 snapshots configured on the host'); }
}

export function stageRequest(store: PlanningStore, grants: string, space: string, raw?: string) {
  const {roots,archives,external,replace} = request(raw);
  // Serialize with local and signed commits. The importer itself runs rollback-only.
  return store.writeBatch(() => {
    const destination = store.listSpaces().find(s => s.id === space);
    if (!destination || roots.some(r => !destination.repositories?.includes(r.repo)))
      throw Error('Register each root repository on the destination space before staging');
    const {stores,aliases,checkouts} = sources(grants);
    let source;
    try { source = stageHistory({space, roots, archives, external, stores, aliases, checkouts}); }
    catch { throw Error('Cannot collect v1 history. Check snapshot records and repository mappings.'); }
    const data = JSON.stringify(source);
    if (Buffer.byteLength(data) > 16 * 1024 * 1024) throw Error('History exceeds 16 MiB. Select fewer roots.');
    const preview = importHistory(store,space,source).result;
    if (preview.gaps.length) return {staged:false, result:preview};
    const file = historyFile(grants,space);
    const exists = lstatSync(file,{throwIfNoEntry:false});
    if (exists) {
      let prior;
      try { prior = hash(privateJSON(file)); } catch { throw Error(stale); }
      if (prior === preview.selection) return {staged:true, unchanged:true, result:preview};
      if (replace !== prior) throw Error(stale);
    } else if (replace) throw Error(stale);
    const temp = file + '.' + randomUUID();
    try {
      writeFileSync(temp,data,{flag:'wx',mode:0o600,flush:true});
      if (exists) renameSync(temp,file);
      else linkSync(temp,file);
    } finally { rmSync(temp,{force:true}); }
    return {staged:true, result:preview};
  });
}
