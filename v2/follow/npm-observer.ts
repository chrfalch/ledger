import type { DatabaseSync } from 'node:sqlite';
import { exactVersion, normalizePackage } from '../core/npm-release.js';

export const npmCooldown = 60_000;
const minute = npmCooldown;
const hour = 60 * minute;
const interval = 15 * minute;
const maxBytes = 32 * 1024 * 1024;

export type NpmObservation = {
  status: 'unknown' | 'missing' | 'published' | 'withdrawn' | 'changed' | 'unavailable' | 'stale';
  checkedAt: number | null;
  nextCheckAt: number;
  integrity: string | null;
};

type Cached = {
  attempted: number;
  due: number;
  failures: number;
  etag: string | null;
  modified: string | null;
};

// Bound the decoded stream too. Content-Length may describe compressed data.
async function metadata(res: Response, name: string) {
  if (!res.body || Number(res.headers.get('content-length')) > maxBytes) throw Error('Invalid metadata size');
  let size = 0;
  const chunks: Uint8Array[] = [];
  for await (const chunk of res.body) {
    size += chunk.length;
    if (size > maxBytes) throw Error('Oversize metadata');
    chunks.push(chunk);
  }
  const pack = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (pack.name !== name || !pack.versions || typeof pack.versions !== 'object' || Array.isArray(pack.versions))
    throw Error('Invalid registry identity or versions');
  // Store only publication evidence. Never fetch tarballs or follow URLs from metadata.
  const versions = new Map<string, string | null>();
  type Manifest = { version?: unknown; name?: unknown; dist?: { integrity?: unknown; shasum?: unknown } };
  for (const [version, data] of Object.entries<Manifest>(pack.versions)) {
    if (data?.version !== version || (data.name !== undefined && data.name !== name))
      throw Error('Malformed registry version');
    const integrity = data.dist?.integrity ?? data.dist?.shasum ?? null;
    if (integrity !== null && (typeof integrity !== 'string' || !integrity || integrity.length > 1024))
      throw Error('Invalid integrity');
    versions.set(version, integrity);
  }
  return versions;
}

function retryAfter(header: string | null, now: number) {
  if (!header) return 0;
  const until = /^\d+$/.test(header) ? now + Number(header) * 1000 : Date.parse(header);
  return Number.isFinite(until) ? Math.min(until, Number.MAX_SAFE_INTEGER) : 0;
}

// Safe on read-only planning connections, including stores predating this observer.
export function readNpmObservation(db: DatabaseSync, name: string, version: string, now: number,
  mode: 'observation' | 'delivery' = 'observation'): NpmObservation {
  name = normalizePackage(name);
  version = exactVersion(version);
  const initialized = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='npm_cache'").get();
  const row = initialized && db.prepare(`SELECT checkedAt,due,failures,present,original,integrity
    FROM npm_cache c LEFT JOIN npm_versions v ON v.name=c.name AND v.version=? WHERE c.name=?`).get(version, name);
  const checkedAt = row?.checkedAt as number | null | undefined;
  let status: NpmObservation['status'];
  // The observer still reports cache health. Delivery keeps the latest
  // confirmed outcome for this exact version through outages and ageing.
  // An old absence alone never makes publishing safe.
  const confirmed = mode === 'delivery' && checkedAt != null && row?.present != null;
  if (checkedAt != null && (!Number.isSafeInteger(now) || !Number.isSafeInteger(checkedAt) ||
      checkedAt < 0 || checkedAt > now)) status = 'unknown';
  else if (!confirmed && row?.failures) status = 'unavailable';
  else if (checkedAt == null) status = 'unknown';
  else if (!confirmed && now - checkedAt >= hour) status = 'stale';
  else if (row?.present == null) status = 'missing';
  else if (!row.present) status = 'withdrawn';
  else if (row.integrity !== row.original) status = 'changed';
  else status = 'published';
  return { status, checkedAt: checkedAt ?? null, nextCheckAt: Number(row?.due ?? 0),
    integrity: (row?.integrity as string | null) ?? null };
}

// Call refresh once per distinct package on a host tick. Reads never schedule I/O.
export class NpmObserver {
  private now: () => number;
  private request: typeof fetch;
  private pending = new Map<string, Promise<boolean>>();

  constructor(private db: DatabaseSync, options: { fetch?: typeof fetch; now?: () => number } = {}) {
    this.now = options.now ?? Date.now;
    this.request = options.fetch ?? fetch;
    db.exec(`
      CREATE TABLE IF NOT EXISTS npm_cache (
        name TEXT PRIMARY KEY, checkedAt INTEGER, attempted INTEGER NOT NULL, due INTEGER NOT NULL,
        failures INTEGER NOT NULL DEFAULT 0, etag TEXT, modified TEXT
      );
      CREATE TABLE IF NOT EXISTS npm_versions (
        name TEXT, version TEXT, original TEXT, integrity TEXT, present INTEGER NOT NULL,
        PRIMARY KEY(name, version)
      );
      CREATE TABLE IF NOT EXISTS npm_requests (at INTEGER NOT NULL, pause INTEGER NOT NULL DEFAULT 0);
    `);
  }

  private cached(name: string) {
    return this.db.prepare('SELECT * FROM npm_cache WHERE name=?').get(name) as Cached | undefined;
  }

  read(name: string, version: string): NpmObservation {
    return readNpmObservation(this.db, name, version, this.now());
  }

  // True when a request was attempted, including a recorded registry failure.
  refresh(name: string, manual = false): Promise<boolean> {
    name = normalizePackage(name);
    const pending = this.pending.get(name);
    if (pending) return pending;
    const refresh = this.observe(name, manual).finally(() => this.pending.delete(name));
    this.pending.set(name, refresh);
    return refresh;
  }

  private transaction<T>(run: () => T) {
    if (this.db.isTransaction) throw Error('Refresh npm outside a planning transaction');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = run();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private async observe(name: string, manual: boolean) {
    const start = this.now();
    // Reserve before I/O across manual and scheduled calls, including other processes.
    const reservation = this.transaction(() => {
      const cache = this.cached(name);
      if (cache && (start < cache.attempted + minute || (start < cache.due && (!manual || cache.failures)))) return;
      this.db.prepare('DELETE FROM npm_requests WHERE at<=? AND pause<=?').run(start - hour, start);
      if (this.db.prepare(`SELECT count(*) FROM npm_requests
        HAVING max(pause)>? OR count(*)>=300 OR sum(at>?)>=12`).get(start, start - minute)) return;
      const id = this.db.prepare('INSERT INTO npm_requests(at) VALUES (?)').run(start).lastInsertRowid;
      this.db.prepare(`INSERT INTO npm_cache(name,attempted,due) VALUES (?,?,?)
        ON CONFLICT(name) DO UPDATE SET attempted=excluded.attempted,due=excluded.due`)
        .run(name, start, start + minute);
      return { id, cache };
    });
    if (!reservation) return false;
    const { id, cache } = reservation;
    const headers = new Headers({ Accept: 'application/vnd.npm.install-v1+json' });
    if (cache?.etag) headers.set('If-None-Match', cache.etag);
    else if (cache?.modified) headers.set('If-Modified-Since', cache.modified);
    let versions: Map<string, string | null> | undefined;
    let response: Response | undefined;
    try {
      response = await this.request('https://registry.npmjs.org/' + name.replace('/', '%2F'), {
        headers, signal: AbortSignal.timeout(12_000), redirect: 'error', credentials: 'omit',
      });
      if (response.status === 200) versions = await metadata(response, name);
      else if (response.status === 404) versions = new Map();
      else if (response.status !== 304 || !(cache?.etag || cache?.modified)) throw Error('Registry unavailable');
    } catch {
      const now = this.now();
      const failures = (cache?.failures ?? 0) + 1;
      const due = now + Math.min(hour, minute * 2 ** Math.min(failures, 6));
      const pause = Math.max(retryAfter(response?.headers.get('retry-after') ?? null, now),
        response?.status === 429 ? due : 0);
      this.transaction(() => {
        if (pause) this.db.prepare('UPDATE npm_requests SET pause=? WHERE rowid=?').run(pause, id);
        this.db.prepare('UPDATE npm_cache SET failures=?, due=? WHERE name=? AND attempted=?')
          .run(failures, Math.max(due, pause), name, start);
      });
      return true;
    } finally {
      if (response?.body && !response.bodyUsed) await response.body.cancel().catch(() => {});
    }
    const now = this.now();
    this.transaction(() => {
      if (this.cached(name)?.attempted !== start) return;
      if (versions) {
        this.db.prepare('UPDATE npm_versions SET present=0 WHERE name=?').run(name);
        const upsert = this.db.prepare(`INSERT INTO npm_versions VALUES (?,?,?,?,1)
          ON CONFLICT(name,version) DO UPDATE SET present=1,integrity=excluded.integrity,
          original=coalesce(original,excluded.integrity)`);
        for (const [version, integrity] of versions) upsert.run(name, version, integrity, integrity);
      }
      this.db.prepare(`UPDATE npm_cache SET checkedAt=?, due=?, failures=0, etag=?, modified=? WHERE name=?`)
        .run(now, now + interval, versions ? response.headers.get('etag') : cache!.etag,
          versions ? response.headers.get('last-modified') : cache!.modified, name);
    });
    return true;
  }
}
