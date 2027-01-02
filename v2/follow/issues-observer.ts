import type { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { hasIssues, type IssueSnapshot } from './issues.js';
import { minute, type limitedRunner } from './budget.js';
import { authorFields } from './evidence.js';
import { isOwn, type gh } from './github.js';

type Source = {
  repo: string;
  repoId: string | null;
  number: number;
  snapshot: string | null;
  gapAt: number | null;
  attempts: number;
};
type Evidence = { repoId: string; snapshot: IssueSnapshot } | 'pull' | null;

function decode(ref: Source, raw: unknown, at: number, own: ReadonlySet<string>): Evidence {
  type Connection = { totalCount: number; nodes: Record<string, string>[] };
  const data = raw as {
    id: string;
    databaseId?:number;
    nameWithOwner: string;
    issueOrPullRequest: {
      __typename: string;
      number: number;
      title: string;
      state: string;
      stateReason: string | null;
      comments: Connection;
      labels: Connection;
      assignees: Connection;
    };
  };
  const repoId=Number.isSafeInteger(data?.databaseId) && data.databaseId!>0 ? String(data.databaseId) : data?.id;
  if (
    typeof data?.id !== 'string' ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(repoId) ||
    (ref.repoId && repoId !== ref.repoId) ||
    typeof data.nameWithOwner !== 'string' ||
    data.nameWithOwner.toLowerCase() !== ref.repo
  )
    return null;
  const item = data.issueOrPullRequest;
  if (item?.number !== ref.number) return null;
  if (item.__typename === 'PullRequest') return 'pull';
  if (
    item.__typename !== 'Issue' ||
    !['OPEN', 'CLOSED'].includes(item.state) ||
    typeof item.title !== 'string' ||
    (item.stateReason !== null &&
      !['REOPENED', 'COMPLETED', 'NOT_PLANNED', 'DUPLICATE'].includes(item.stateReason))
  )
    return null;
  function values(connection: Connection, key: string) {
    if (
      !Array.isArray(connection?.nodes) ||
      connection.nodes.length !== connection.totalCount ||
      !connection.nodes.every((node) => typeof node?.[key] === 'string')
    )
      throw Error('Incomplete issue');
    return connection.nodes.map((node) => node[key]).sort();
  }
  const { totalCount, nodes } = item.comments;
  if (
    !Number.isSafeInteger(totalCount) ||
    totalCount < 0 ||
    !Array.isArray(nodes) ||
    nodes.length !== Math.min(totalCount, 100) ||
    !nodes.every(
      (node) =>
        typeof node?.id === 'string' &&
        typeof node.updatedAt === 'string' &&
        Number.isFinite(Date.parse(node.updatedAt)),
    )
  )
    return null;
  return {
    repoId,
    snapshot: {
      title: item.title,
      state: item.state === 'OPEN' ? 'open' : 'closed',
      reason: item.state === 'CLOSED' ? item.stateReason?.toLowerCase() : undefined,
      labels: values(item.labels, 'name'),
      assignees: values(item.assignees, 'login'),
      comments: createHash('sha256')
        .update(JSON.stringify([totalCount, nodes.map((n) => [n.id, n.updatedAt])]))
        .digest('hex'),
      // An own comment on a longer issue moves the window, so authorship is unknown.
      ...(totalCount === nodes.length && {
        others: createHash('sha256')
          .update(JSON.stringify(nodes.filter((n) => !isOwn(n, own)).map((n) => [n.id, n.updatedAt])))
          .digest('hex'),
      }),
      at,
    },
  };
}

// LedgerBatch is the primary batch operation recognised by limitedRunner.
// Keep only counts and a fingerprint of the latest 100 comment timestamps.
async function readIssues(group: Source[], run: typeof gh, at: number, own: ReadonlySet<string>) {
  const vars: string[] = [],
    bindings: string[] = [];
  const fields = group.map(({ repo, number }, i) => {
    const [owner, name] = repo.split('/');
    vars.push(`$owner${i}:String!,$name${i}:String!,$number${i}:Int!`);
    bindings.push('-f', `owner${i}=${owner}`, '-f', `name${i}=${name}`, '-F', `number${i}=${number}`);
    return `r${i}:repository(owner:$owner${i},name:$name${i}) {
      id databaseId nameWithOwner issueOrPullRequest(number:$number${i}) {
        __typename ... on PullRequest { number }
        ... on Issue {
          number title state stateReason
          labels(first:100) { totalCount nodes { name } }
          assignees(first:100) { totalCount nodes { login } }
          comments(last:100) { totalCount nodes { id updatedAt ${authorFields} } }
        }
      }
    }`;
  });
  const query = `query LedgerBatch(${vars.join(',')}) { ${fields.join('\n')} }`;
  const result = JSON.parse(
    await run(['api', 'graphql', '--hostname', 'github.com', '-f', 'query=' + query, ...bindings]),
  );
  if (!result?.data || (result.errors !== undefined && !Array.isArray(result.errors)))
    throw Error('Issue batch failed');
  const invalid = new Set<string>();
  for (const error of result.errors ?? []) {
    const alias = error?.path?.[0];
    if (!group.some((_, i) => alias === 'r' + i)) throw Error('Issue batch failed');
    invalid.add(alias);
  }
  return group.map((source, i) => {
    if (invalid.has('r' + i)) return null;
    try {
      return decode(source, result.data['r' + i], at, own);
    } catch {
      return null;
    }
  });
}

function record(db: DatabaseSync, source: Source, evidence: Evidence, at: number) {
  const { repo, number, gapAt } = source;
  const old: IssueSnapshot | null = source.snapshot ? JSON.parse(source.snapshot) : null;
  // The observer lock serialises network reads, but the system clock can
  // still move backwards. Never replace newer evidence or clear a later gap.
  if ((old && at < old.at) || (gapAt !== null && at < gapAt)) return;
  const valid = evidence && evidence !== 'pull' ? evidence : null;
  const next = valid?.snapshot;
  const attempts = next ? 0 : Math.min(6, source.attempts + 1);
  db.prepare(
    `UPDATE issue_sources SET repoId=?,snapshot=?,gapAt=?,wrongKind=?,due=?,attempts=?,
    generation=generation+1,requestedUntil=0 WHERE repo=? AND number=?`,
  ).run(
    valid?.repoId ?? source.repoId,
    next ? JSON.stringify({ ...next, openAt: next.state === 'open' ? at : old?.openAt }) : source.snapshot,
    next ? null : at,
    Number(evidence === 'pull'),
    at + (next ? 10 : 2 ** attempts) * minute,
    attempts,
    repo,
    number,
  );
  if (!old) return;
  const changes: string[] = [];
  if (!next) {
    if (gapAt !== null) return;
    changes.push('gap');
  } else {
    if (gapAt !== null) changes.push('reconnect');
    if (old.state !== next.state) changes.push(next.state === 'open' ? 'reopened' : 'closed');
    for (const key of ['reason', 'title', 'labels', 'assignees', 'comments'] as const)
      if (JSON.stringify(old[key]) !== JSON.stringify(next[key])) changes.push(key);
  }
  if (!changes.length) return;
  const tasks = db
    .prepare('SELECT taskId FROM issue_links WHERE repo=? AND number=? AND repoId=? AND removed=0')
    .all(repo, number, source.repoId)
    .map((row) => row.taskId);
  if (!tasks.length) return;
  db.prepare("INSERT INTO github_changes(kind,body) VALUES('issue',?)").run(
    JSON.stringify({
      repo,
      repoId: source.repoId,
      number,
      tasks,
      changes,
      ...(changes.join() === 'comments' && old.others !== undefined && old.others === next?.others && { own: true }),
      at,
      title: next?.title ?? old.title,
      state: next?.state ?? 'unknown',
      reason: next?.reason,
      gapAt: next ? null : at,
    }),
  );
}

export async function observeIssues(
  db: DatabaseSync,
  plan: DatabaseSync,
  runner: ReturnType<typeof limitedRunner>,
  own: ReadonlySet<string> = new Set(),
) {
  const idle = { tracked: 0, due: 0, failed: false };
  if (!hasIssues(db)) return idle;
  const removed = plan.prepare("SELECT 1 FROM sqlite_schema WHERE name='removed_spaces'").get();
  const placed = new Set(
    plan
      .prepare(
        `SELECT DISTINCT itemId FROM placements WHERE removed=0` +
          (removed ? ' AND spaceId NOT IN (SELECT id FROM removed_spaces)' : ''),
      )
      .all()
      .map((r) => r.itemId),
  );
  const subscribed = new Set(
    db
      .prepare('SELECT * FROM issue_links WHERE removed=0')
      .all()
      .filter((row) => placed.has(row.taskId))
      .map((row) => row.repo + '#' + row.number),
  );
  const at = Date.now();
  const all = db
    .prepare('SELECT * FROM issue_sources ORDER BY due,repo,number')
    .all()
    .filter((row) => Number(row.requestedUntil) > at || subscribed.has(row.repo + '#' + row.number));
  const group = all.filter((row) => Number(row.due) <= at).slice(0, 25) as unknown as Source[];
  const stats = { tracked: all.length, due: group.length, failed: false };
  if (!group.length || !runner.available()) return stats;
  let results;
  try {
    results = await readIssues(group, runner.run, at, own);
  } catch {
    // A transport outage is shared by every target. Keep pending requests.
    return { ...stats, failed: true };
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    group.forEach((source, i) => record(db, source, results[i], at));
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return { ...stats, failed: results.includes(null) };
}
