import type { DatabaseSync } from 'node:sqlite';
import { ensureEventTimes, hasEventTimes } from './event-time.js';
import { parseReference } from '../follow/reference.js';
import type { Key, Ref } from '../follow/store.js';

export type PrKey = Key & { forge: 'github.com' };
export type PrRef = PrKey & Ref;
export type PrCondition = 'merge' | 'review' | 'approval' | 'checks';
type Scope = { operation: string; spaceId: string; taskId: string; revision: number };
export type PrCommand = Scope &
  (
    | { action: 'link-pr'; pr: PrRef; kind: 'tracking' | 'delivery'; condition?: PrCondition; base?: string; stacked?: true }
    | { action: 'unlink-pr'; pr: PrKey }
    | { action: 'set-pr-handoff'; localWorkComplete: boolean }
  );
export type PrLink = {
  taskId: string;
  revision: number;
  pr: PrRef;
  removed: boolean;
  kind: 'tracking' | 'delivery';
  condition: PrCondition | null;
  base?: string;
  // The PR may target another branch in a stack until it reaches base.
  stacked?: true;
  baseline?: number;
  afterCursor?: number;
};
export type PrHandoff = { taskId: string; revision: number; localWorkComplete: boolean };
export type PrRequirements = { links: PrLink[]; handoffs: PrHandoff[] };

function fields(value: object, allowed: string[]) {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).some((key) => !allowed.includes(key))
  )
    throw Error('Unexpected PR command fields');
}

function id(value: string, field: string) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(value)) throw Error('Invalid ID: ' + field);
  return value;
}

// The trusted caller resolves repoId via the forge. The mutable slug is
// display metadata. A URL alone never creates a requirement.
function canonical(input: PrCommand): PrCommand {
  const { action, revision } = input;
  const scope = {
    operation: id(input.operation, 'operation'),
    spaceId: id(input.spaceId, 'spaceId'),
    taskId: id(input.taskId, 'taskId'),
    revision,
  };
  if (!Number.isSafeInteger(revision) || revision < 0 || revision >= Number.MAX_SAFE_INTEGER)
    throw Error('Invalid PR revision');
  const keys = [...Object.keys(scope), 'action'];
  if (action === 'set-pr-handoff') {
    fields(input, [...keys, 'localWorkComplete']);
    if (typeof input.localWorkComplete !== 'boolean') throw Error('localWorkComplete must be a boolean');
    return { ...scope, action, localWorkComplete: input.localWorkComplete };
  }
  if (action !== 'link-pr' && action !== 'unlink-pr') throw Error('Invalid PR action');
  fields(input.pr, action === 'link-pr' ? ['forge', 'repoId', 'number', 'repo'] : ['forge', 'repoId', 'number']);
  const { forge, repoId, number } = input.pr;
  if (forge !== 'github.com' || !Number.isSafeInteger(number) || number < 1) throw Error('Invalid PR identity');
  const key = { forge, repoId: id(repoId, 'repoId'), number } as const;
  if (action === 'unlink-pr') {
    fields(input, [...keys, 'pr']);
    return { ...scope, action, pr: key };
  }
  fields(input, [...keys, 'pr', 'kind', 'condition', 'base', 'stacked']);
  const { kind, condition } = input;
  if (typeof input.pr.repo !== 'string') throw Error('Invalid PR repository');
  const { repo } = parseReference(input.pr.repo + '#' + number);
  const pr = { ...key, repo };
  if (kind === 'tracking') {
    if (input.base !== undefined || condition !== undefined || input.stacked !== undefined) throw Error('Tracking links cannot require an outcome');
    return { ...scope, action, pr, kind };
  }
  if (kind !== 'delivery') throw Error('Expected tracking or delivery');
  if (condition !== undefined && !['merge', 'review', 'approval', 'checks'].includes(condition))
    throw Error('Invalid PR condition');
  if (input.base !== undefined && (typeof input.base !== 'string' || !input.base.trim() || input.base.length > 1024))
    throw Error('Invalid PR base');
  if (input.stacked !== undefined && (input.stacked !== true || !input.base || (condition ?? 'merge') !== 'merge'))
    throw Error('A stacked link requires a merge and its final base');
  return { ...scope, action, pr, kind, condition: condition ?? 'merge', ...(input.base && { base: input.base }),
    ...(input.stacked && { stacked: true }) };
}

function exists(db: DatabaseSync, table: string) {
  return !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table);
}

export function authorizeDelivery(db: DatabaseSync, spaceId: string, taskId?: string) {
  if (
    !db.prepare('SELECT 1 FROM spaces WHERE id=?').get(id(spaceId, 'spaceId')) ||
    (exists(db, 'removed_spaces') && db.prepare('SELECT 1 FROM removed_spaces WHERE id=?').get(spaceId))
  )
    throw Error('Unknown or removed space');
  if (
    taskId !== undefined &&
    !db
      .prepare(
        `SELECT 1 FROM placements p JOIN items i ON i.id=p.itemId
      WHERE p.spaceId=? AND p.itemId=? AND p.removed=0 AND i.kind='task'`,
      )
      .get(spaceId, id(taskId, 'taskId'))
  )
    throw Error('Expected a placed task');
}

// PlanningStore owns the transaction and space access. PR commands share
// their own receipt namespace, separate from planning events and tree batches.
// The pair (taskId, edge) is global across placements. Never partition by space.
export function applyPrRequirement(db: DatabaseSync, input: PrCommand, verify?: (link: Extract<PrCommand, { action: 'link-pr' }>) => number | void): PrLink | PrHandoff {
  if (!db.isTransaction) throw Error('Expected a planning transaction');
  const command = canonical(input);
  const { taskId, revision, operation } = command;
  authorizeDelivery(db, command.spaceId, taskId);
  db.exec(`CREATE TABLE IF NOT EXISTS pr_events (
    sequence INTEGER PRIMARY KEY, operation TEXT NOT NULL UNIQUE,
    taskId TEXT NOT NULL REFERENCES items(id), edge TEXT NOT NULL,
    revision INTEGER NOT NULL, request TEXT NOT NULL, result TEXT NOT NULL, at INTEGER,
    UNIQUE(taskId, edge, revision)
  ) STRICT`);
  const request = JSON.stringify(command);
  const retry = db.prepare('SELECT request,result FROM pr_events WHERE operation=?').get(operation);
  if (retry) {
    if (retry.request !== request) throw Error('Operation reused with different inputs');
    return JSON.parse(String(retry.result));
  }
  const edge =
    command.action === 'set-pr-handoff'
      ? 'handoff'
      : command.pr.forge + '/' + command.pr.repoId + '#' + command.pr.number;
  const previous = db
    .prepare(
      `SELECT revision,result FROM pr_events WHERE taskId=? AND edge=?
    ORDER BY revision DESC LIMIT 1`,
    )
    .get(taskId, edge);
  if ((previous?.revision ?? 0) !== revision) throw Error('Stale revision');
  const next = { taskId, revision: revision + 1 };
  let result: PrLink | PrHandoff;
  if (command.action === 'set-pr-handoff') {
    result = { ...next, localWorkComplete: command.localWorkComplete };
  } else if (command.action === 'unlink-pr') {
    const prior: PrLink | undefined = previous && JSON.parse(String(previous.result));
    if (!prior || prior.removed) throw Error('Expected an active PR link');
    result = { ...prior, ...next, removed: true };
  } else {
    // Lost acknowledgements can be replayed after the observation expires.
    const afterCursor = verify?.(command);
    result = { ...next, pr: command.pr, kind: command.kind, condition: command.condition ?? null,
      removed: false, ...(typeof afterCursor === 'number' && { afterCursor }), ...(command.base && { base: command.base }), ...(command.stacked && { stacked: true }),
      ...(command.condition === 'review' && { baseline: Date.now() }) };
  }
  ensureEventTimes(db, 'pr_events');
  db.prepare('INSERT INTO pr_events(operation,taskId,edge,revision,request,result,at) VALUES (?,?,?,?,?,?,?)').run(
    operation,
    taskId,
    edge,
    next.revision,
    request,
    JSON.stringify(result),
    Date.now(),
  );
  return result;
}

// Link edits with a recorded time, for the raw log. Older edits were never
// listed there and have no time to place them by, so leave them out.
export function readPrEvents(db: DatabaseSync, tasks: string) {
  if (!hasEventTimes(db, 'pr_events')) return [];
  return db.prepare(`SELECT sequence,taskId,revision,at,json_extract(request,'$.action') AS action,
      json_extract(result,'$.pr.repo') AS repo, json_extract(result,'$.pr.number') AS number
    FROM pr_events WHERE at IS NOT NULL AND taskId IN (SELECT value FROM json_each(?))
    ORDER BY sequence DESC LIMIT 60`).all(tasks);
}

export const prLinkKey = (taskId: string, { repoId, number }: Key) => [taskId, repoId, number].join(' ');

/** When each pull request was last linked. Links made before times were recorded are left out. */
export function prLinkTimes(db: DatabaseSync, spaceId: string) {
  if (!exists(db, 'pr_events') || !hasEventTimes(db, 'pr_events')) return new Map<string, number>();
  return new Map(db.prepare(`SELECT e.taskId, json_extract(e.result,'$.pr.repoId') AS repoId, json_extract(e.result,'$.pr.number') AS number,
      MAX(e.at) AS at FROM pr_events e JOIN placements p ON p.itemId=e.taskId
    WHERE p.spaceId=? AND p.removed=0 AND e.edge<>'handoff' AND e.at IS NOT NULL GROUP BY e.taskId, e.edge`).all(spaceId)
    .map(row => [prLinkKey(String(row.taskId), { repoId: String(row.repoId), number: Number(row.number) }), Number(row.at)]));
}

// Tombstones supply the revision for reattachment. Consumers must omit
// removed links from graph nodes and readiness. Never expose request scopes.
export function readPrRequirements(db: DatabaseSync, spaceId: string, taskId?: string): PrRequirements {
  authorizeDelivery(db, spaceId, taskId);
  const result: PrRequirements = { links: [], handoffs: [] };
  if (!exists(db, 'pr_events')) return result;
  const rows = db
    .prepare(
      `SELECT e.edge,e.result FROM placements p JOIN pr_events e ON p.itemId=e.taskId
    WHERE p.spaceId=? AND p.removed=0
      AND e.revision=(SELECT MAX(revision) FROM pr_events WHERE taskId=e.taskId AND edge=e.edge)
    ORDER BY e.sequence`,
    )
    .all(spaceId);
  const names = new Map<string, string>();
  for (const row of rows) {
    const record = JSON.parse(String(row.result));
    // Scope repository metadata to this space before narrowing to one task,
    // so a task sheet and the graph agree about renamed repositories.
    if (row.edge !== 'handoff' && !record.removed) names.set(record.pr.repoId, record.pr.repo);
    if (taskId !== undefined && record.taskId !== taskId) continue;
    if (row.edge === 'handoff') result.handoffs.push(record);
    else result.links.push(record);
  }
  // Prefer the latest visible slug after a repository rename.
  for (const link of result.links) if (!link.removed) link.pr.repo = names.get(link.pr.repoId)!;
  return result;
}
