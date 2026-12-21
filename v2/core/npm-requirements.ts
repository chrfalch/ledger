import type { DatabaseSync } from 'node:sqlite';
import { normalizePackage, exactVersion } from './npm-release.js';
import { authorizeDelivery } from './pr-requirements.js';
import { readNpmObservation, type NpmObservation } from '../follow/npm-observer.js';

type Scope = { taskId: string; spaceId: string; operation: string; revision: number; name: string; version: string };
type Kind = 'tracking' | 'delivery';
export type NpmCommand = Scope & ({ action: 'link-npm'; kind: Kind } | { action: 'unlink-npm' | 'refresh-npm' });
export type NpmLink = Omit<Scope, 'spaceId' | 'operation'> & { kind: Kind; removed: boolean };
export type NpmEvidence = NpmLink & NpmObservation;

function canonical(input: NpmCommand): NpmCommand {
  const { taskId, spaceId, operation, revision, action } = input;
  for (const id of [taskId, spaceId, operation])
    if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) throw Error('Invalid npm scope or operation');
  if (!Number.isSafeInteger(revision) || revision < 0 || revision >= Number.MAX_SAFE_INTEGER) throw Error('Invalid npm revision');
  const scope = { taskId, spaceId, operation, revision, name: normalizePackage(input.name), version: exactVersion(input.version) };
  const allowed = [...Object.keys(scope), 'action', ...(action === 'link-npm' ? ['kind'] : [])];
  if (Object.keys(input).some(key => !allowed.includes(key))) throw Error('Unexpected npm command fields');
  if (action === 'unlink-npm' || action === 'refresh-npm') return { ...scope, action };
  if (action !== 'link-npm' || (input.kind !== 'delivery' && input.kind !== 'tracking')) throw Error('Invalid npm action or kind');
  return { ...scope, action, kind: input.kind };
}

export function applyNpmRequirement(db: DatabaseSync, input: NpmCommand): NpmLink {
  if (!db.isTransaction) throw Error('Expected a planning transaction');
  const cmd = canonical(input);
  const { taskId, spaceId, name, version, operation, revision } = cmd;
  authorizeDelivery(db, spaceId, taskId);
  db.exec(`CREATE TABLE IF NOT EXISTS npm_links (
    taskId TEXT REFERENCES items(id), name TEXT, version TEXT, revision INTEGER NOT NULL,
    kind TEXT NOT NULL, removed INTEGER NOT NULL, refresh INTEGER NOT NULL,
    PRIMARY KEY(taskId,name,version)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS npm_receipts (operation TEXT PRIMARY KEY, request TEXT NOT NULL, result TEXT NOT NULL) STRICT`);
  const request = JSON.stringify(cmd);
  const prior = db.prepare('SELECT request,result FROM npm_receipts WHERE operation=?').get(operation);
  if (prior) {
    if (prior.request !== request) throw Error('Operation reused with different inputs');
    return JSON.parse(String(prior.result));
  }
  const row = db.prepare('SELECT * FROM npm_links WHERE taskId=? AND name=? AND version=?').get(taskId,name,version);
  if ((row?.revision ?? 0) !== revision) throw Error('Stale revision');
  if (cmd.action !== 'link-npm' && (!row || row.removed)) throw Error('Expected an active npm link');
  const kind = cmd.action === 'link-npm' ? cmd.kind : row!.kind as Kind;
  const removed = cmd.action === 'unlink-npm';
  const result = { taskId, name, version, revision: revision + 1, kind, removed };
  db.prepare(`INSERT INTO npm_links VALUES(?,?,?,?,?,?,?)
    ON CONFLICT(taskId,name,version) DO UPDATE SET revision=excluded.revision,kind=excluded.kind,
    removed=excluded.removed,refresh=excluded.refresh`).run(taskId,name,version,result.revision,kind,+removed,+(cmd.action === 'refresh-npm'));
  db.prepare('INSERT INTO npm_receipts VALUES(?,?,?)').run(operation, request, JSON.stringify(result));
  return result;
}

export function hasNpmLinks(db: DatabaseSync) {
  return !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='npm_links'").get();
}

export function readNpmRequirements(db: DatabaseSync, space: string, task?: string): NpmEvidence[] {
  authorizeDelivery(db, space, task);
  if (!hasNpmLinks(db)) return [];
  const now = Date.now();
  const cache = new Map<string, NpmObservation>();
  return db.prepare(`SELECT n.taskId,n.name,n.version,n.revision,n.kind,n.removed FROM npm_links n
    JOIN placements p ON n.taskId=p.itemId WHERE p.spaceId=? AND p.removed=0
    AND (? IS NULL OR n.taskId=?) ORDER BY n.taskId,n.name,n.version`).all(space, task ?? null, task ?? null).map(row => {
      const { name, version } = row as { name: string; version: string };
      const key = name + '@' + version;
      const info = cache.get(key) ?? readNpmObservation(db, name, version, now, 'delivery');
      cache.set(key, info);
      return { ...row, ...info, removed: !!row.removed } as NpmEvidence;
    });
}
