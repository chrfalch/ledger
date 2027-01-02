import type { DatabaseSync } from 'node:sqlite';
import { minute } from './budget.js';
import { parseReference } from './reference.js';
import type { Ref } from './store.js';

export type IssueSnapshot = {
  title: string;
  state: 'open' | 'closed';
  reason?: string;
  labels: string[];
  assignees: string[];
  comments: string;
  others?: string;
  at: number;
  // The last read that showed it open. It stays when the issue closes.
  openAt?: number;
};
export type IssueLink = Ref & {
  taskId: string;
  revision: number;
  removed: boolean;
  afterCursor: number;
  title: string;
  state: IssueSnapshot['state'] | 'unknown';
  reason?: string;
  labels: string[];
  assignees: string[];
  observedAt?: number;
  openAt?: number;
  fresh: boolean;
};

type Input = {
  operation: string;
  actor?: string;
  spaceId?: string;
  action: 'link-issue' | 'unlink-issue' | 'refresh-issue';
  taskId: string;
  repo: string;
  number: number;
  revision: number;
};
type Result = {
  operation: string;
  status: 'pending' | 'linked' | 'removed' | 'preview';
  unresolved?: boolean;
  revision: number;
  // When the link changed. Absent when it already was as asked.
  at?: number;
};

export function hasIssues(db: DatabaseSync) {
  return !!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='issue_links'").get();
}

// Current links are a projection. The operation log keeps every edit and its
// original result, including detaches. Pending intents never publish a link.
function provision(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS issue_sources (
      repo TEXT, number INTEGER, repoId TEXT, snapshot TEXT, gapAt INTEGER, wrongKind INTEGER DEFAULT 0,
      due INTEGER DEFAULT 0, requestedUntil INTEGER DEFAULT 0, attempts INTEGER DEFAULT 0,
      generation INTEGER DEFAULT 0, PRIMARY KEY(repo,number)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS issue_links (
      taskId TEXT, repo TEXT, number INTEGER, repoId TEXT, revision INTEGER, removed INTEGER,
      afterCursor INTEGER, PRIMARY KEY(taskId,repo,number)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS issue_consumers ON issue_links(repo,number,removed);
    CREATE TABLE IF NOT EXISTS issue_operations (
      operation TEXT PRIMARY KEY, binding TEXT, generation INTEGER, result TEXT
    ) STRICT;
  `);
}

const fresh = (snapshot: IssueSnapshot | null, now: number) =>
  !!snapshot && snapshot.at <= now && now - snapshot.at < 15 * minute;

export function issueLinks(db: DatabaseSync, taskId?: string): IssueLink[] {
  if (!hasIssues(db)) return [];
  const now = Date.now();
  return db
    .prepare(
      `SELECT l.*,s.snapshot,s.gapAt FROM issue_links l
    LEFT JOIN issue_sources s USING(repo,number,repoId)
    ${taskId === undefined ? '' : 'WHERE l.taskId=?'} ORDER BY l.taskId,l.repo,l.number`,
    )
    .all(...(taskId === undefined ? [] : [taskId]))
    .map((row) => {
      const snapshot: IssueSnapshot | null =
        row.snapshot && !row.removed ? JSON.parse(String(row.snapshot)) : null;
      return {
        taskId: String(row.taskId),
        repo: String(row.repo),
        number: Number(row.number),
        repoId: String(row.repoId),
        revision: Number(row.revision),
        removed: !!row.removed,
        afterCursor: Number(row.afterCursor),
        title: snapshot?.title ?? '',
        state: row.gapAt === null && snapshot ? snapshot.state : 'unknown',
        reason: row.gapAt === null ? snapshot?.reason : undefined,
        labels: snapshot?.labels ?? [],
        assignees: snapshot?.assignees ?? [],
        observedAt: snapshot?.at,
        openAt: snapshot?.openAt,
        fresh: row.gapAt === null && fresh(snapshot, now),
      };
    });
}

export const issueLinkKey = (l: { taskId: string; repo: string; number: number }) => [l.taskId, l.repo, l.number].join(' ');

/** When each issue was last linked. Links made before this was recorded are left out. */
export function issueLinkTimes(db: DatabaseSync) {
  if (!hasIssues(db)) return new Map<string, number>();
  return new Map(db.prepare(`SELECT json_extract(binding,'$[2]') AS taskId, json_extract(binding,'$[3]') AS repo,
      json_extract(binding,'$[4]') AS number, MAX(json_extract(result,'$.at')) AS at FROM issue_operations
    WHERE json_extract(result,'$.at') IS NOT NULL GROUP BY 1,2,3`).all()
    .map(row => [issueLinkKey(row as { taskId: string; repo: string; number: number }), Number(row.at)]));
}

// Caller holds the inbox write transaction and reauthorises every retry.
export function issueEdit(db: DatabaseSync, input: Input, dryRun: boolean): Result {
  const { taskId, operation, number, action, revision, actor, spaceId } = input;
  if (
    !taskId ||
    !operation ||
    !Number.isSafeInteger(number) ||
    number < 1 ||
    number > 2147483647 ||
    !Number.isSafeInteger(revision) ||
    revision < 0 ||
    !['link-issue', 'unlink-issue', 'refresh-issue'].includes(action)
  )
    throw Error('Invalid issue edit');
  const { repo } = parseReference(input.repo + '#' + number);
  const binding = JSON.stringify([actor, spaceId, taskId, repo, number, action, revision]);
  if (!dryRun && !hasIssues(db)) provision(db);
  const ready = hasIssues(db);
  const prior = ready
    ? db.prepare('SELECT * FROM issue_operations WHERE operation=?').get(operation)
    : undefined;
  if (prior && prior.binding !== binding) throw Error('Issue operation conflict. Use a new operation ID.');
  if (prior?.result && !dryRun) return JSON.parse(String(prior.result));
  const link = ready
    ? db.prepare('SELECT * FROM issue_links WHERE taskId=? AND repo=? AND number=?').get(taskId, repo, number)
    : undefined;
  if (Number(link?.revision ?? 0) !== revision) throw Error('Stale issue revision. Reload issue links.');
  const active = link && !link.removed;
  if (!active && action !== 'link-issue') throw Error('Issue link missing. Reload issue links.');
  const source = ready
    ? db.prepare('SELECT * FROM issue_sources WHERE repo=? AND number=?').get(repo, number)
    : undefined;
  const now = Date.now();
  const snapshot = source?.snapshot ? JSON.parse(String(source.snapshot)) : null;
  const generation = Number(source?.generation ?? 0);
  const needsRead = action === 'refresh-issue' || (action === 'link-issue' && !active);
  if (needsRead && source?.wrongKind && now - Number(source.gapAt) < 10 * minute)
    throw Error('Expected a GitHub issue. Use link-pr for pull requests.');
  if (needsRead && prior && source?.gapAt && generation > Number(prior.generation))
    throw Error('Issue unavailable. Verify repository access and retry with a new operation ID.');
  // A read made for this request identifies the issue, even when the caller
  // returns after the evidence itself has aged.
  const resolved = action === 'link-issue' && !!prior && !!snapshot && generation > Number(prior.generation);
  const unresolved =
    needsRead &&
    ((!resolved && !fresh(snapshot, now)) ||
      !!source?.gapAt ||
      (action === 'refresh-issue' && (!prior || generation === prior.generation)));
  if (dryRun) return { status: 'preview', operation, revision, unresolved };
  if (!prior)
    db.prepare('INSERT INTO issue_operations VALUES (?,?,?,NULL)').run(operation, binding, generation);
  if (unresolved) {
    db.prepare(
      `INSERT INTO issue_sources(repo,number,requestedUntil,due) VALUES(?,?,?,?)
      ON CONFLICT(repo,number) DO UPDATE SET requestedUntil=excluded.requestedUntil,
        due=CASE WHEN attempts=0 THEN MIN(due,excluded.due) ELSE due END`,
    ).run(repo, number, now + 30 * minute, now);
    return { status: 'pending', operation, revision };
  }
  const removed = action === 'unlink-issue';
  const change = removed || !active;
  if (change) {
    db.prepare(
      `INSERT OR REPLACE INTO issue_links VALUES (?,?,?,?,?,?,
      (SELECT COALESCE(MAX(cursor),0) FROM github_changes))`,
    ).run(taskId, repo, number, removed ? link!.repoId : source!.repoId, revision + 1, Number(removed));
    if (removed)
      db.prepare(
        `UPDATE issue_sources SET requestedUntil=0 WHERE repo=? AND number=?
      AND NOT EXISTS (SELECT 1 FROM issue_links WHERE repo=? AND number=? AND removed=0)`,
      ).run(repo, number, repo, number);
  }
  const result: Result = {
    status: removed ? 'removed' : 'linked',
    operation,
    revision: revision + Number(change),
    ...(change && { at: now }),
  };
  db.prepare('UPDATE issue_operations SET result=? WHERE operation=?').run(JSON.stringify(result), operation);
  return result;
}
