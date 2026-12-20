import type { DatabaseSync } from 'node:sqlite';
import { exactVersion, normalizePackage } from './npm-release.js';
import { hasNpmLinks } from './npm-requirements.js';
import { authorizeDelivery, readPrRequirements } from './pr-requirements.js';

export type Target =
  | { type: 'task'; taskId: string }
  | { type: 'pr'; taskId: string; repoId: string; number: number }
  | { type: 'npm'; taskId: string; name: string; version: string };
export type Source = Exclude<Target, { type: 'task' }>;
export type Fulfilment = 'automatic' | 'agent' | 'agent-with-approval' | 'operator';
export type Rule = { source: Source; prerequisites: Target[]; fulfilment?: Fulfilment; revision: number };
export type OrderCommand = Rule & { action: 'set-delivery-order'; operation: string; spaceId: string };
export type DeliveryStep = Rule & {
  state: 'waiting' | 'ready' | 'satisfied' | 'blocked' | 'unknown';
  reasons: string[];
  nextAction: string;
  hiddenPrerequisites?: number;
  missingPrerequisites?: number;
};

export function targetKey(t: Target) {
  return JSON.stringify(t.type === 'task' ? [t.taskId] : t.type === 'pr'
    ? [t.taskId, t.repoId, t.number] : [t.taskId, t.name, t.version, 'npm']);
}

function fields(value: object, allowed: string[]) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(k => !allowed.includes(k)))
    throw Error('Unexpected delivery order fields');
}

function id(value: string, key: string) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(value)) throw Error('Invalid ID: ' + key);
  return value;
}

function target(input: Target): Target {
  const taskId = id(input?.taskId, 'taskId');
  const { type } = input;
  if (type === 'task') {
    fields(input, ['type', 'taskId']);
    return { type, taskId };
  }
  if (type === 'pr') {
    fields(input, ['type', 'taskId', 'repoId', 'number']);
    if (!Number.isSafeInteger(input.number) || input.number < 1) throw Error('Invalid PR number');
    return { type, taskId, repoId: id(input.repoId, 'repoId'), number: input.number };
  }
  if (type === 'npm') {
    fields(input, ['type', 'taskId', 'name', 'version']);
    return { type, taskId, name: normalizePackage(input.name), version: exactVersion(input.version) };
  }
  throw Error('Invalid delivery order target');
}

function canonical(input: OrderCommand): OrderCommand {
  fields(input, ['action', 'operation', 'spaceId', 'source', 'prerequisites', 'revision', 'fulfilment']);
  const { action, revision, fulfilment } = input;
  if (action !== 'set-delivery-order') throw Error('Invalid delivery order action');
  if (!Number.isSafeInteger(revision) || revision < 0 || revision >= Number.MAX_SAFE_INTEGER)
    throw Error('Invalid delivery order revision');
  if (fulfilment !== undefined && !['automatic', 'agent', 'agent-with-approval', 'operator'].includes(fulfilment))
    throw Error('Invalid delivery order fulfilment');
  const source = target(input.source);
  if (source.type === 'task') throw Error('Expected a PR or npm delivery source');
  if (!Array.isArray(input.prerequisites)) throw Error('Expected delivery prerequisites array');
  const prerequisites = Array.from(input.prerequisites, target);
  if (new Set(prerequisites.map(targetKey)).size !== prerequisites.length) throw Error('Duplicate delivery prerequisite');
  return { action, operation: id(input.operation, 'operation'), spaceId: id(input.spaceId, 'spaceId'),
    source, prerequisites, fulfilment, revision };
}

function exists(db: DatabaseSync, name: string) {
  return !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name);
}

// Internal projection only. Retain missing targets for unresolved gates and
// cleared rules for revision checks. Filter hidden identities before display.
export function readOrders(db: DatabaseSync, spaceId: string): Rule[] {
  if (!exists(db, 'delivery_orders')) return [];
  authorizeDelivery(db, spaceId);
  return db.prepare(`SELECT result FROM delivery_orders WHERE spaceId=? ORDER BY source`)
    .all(spaceId).map(row => JSON.parse(String(row.result)));
}

function taskKey(taskId: string) {
  return targetKey({ type: 'task', taskId });
}

// Every active delivery is an implicit prerequisite of its owning task.
// Build from link identities alone. Validation must not require a forge or registry read.
function graph(db: DatabaseSync, spaceId: string) {
  const edges = new Map<string, string[]>();
  for (const row of db.prepare(`SELECT p.itemId FROM placements p JOIN items i ON i.id=p.itemId
    WHERE p.spaceId=? AND p.removed=0 AND i.kind='task'`).all(spaceId)) edges.set(taskKey(String(row.itemId)), []);
  const addSource = (source: Source) => {
    const key = targetKey(source);
    edges.get(taskKey(source.taskId))!.push(key);
    edges.set(key, []);
  };
  for (const { taskId, pr, kind, removed } of readPrRequirements(db, spaceId).links) {
    if (kind === 'delivery' && !removed) addSource({ type: 'pr', taskId, repoId: pr.repoId, number: pr.number });
  }
  if (hasNpmLinks(db)) {
    for (const row of db.prepare(`SELECT taskId,name,version FROM npm_links n JOIN placements p ON p.itemId=n.taskId
      WHERE p.spaceId=? AND p.removed=0 AND n.kind='delivery' AND n.removed=0`).all(spaceId)) {
      addSource({ type: 'npm', taskId: String(row.taskId), name: String(row.name), version: String(row.version) });
    }
  }
  for (const row of db.prepare(`SELECT taskId,dependsOn FROM dependencies d JOIN placements p ON p.itemId=d.taskId
    WHERE p.spaceId=? AND p.removed=0 AND d.removed=0
    UNION ALL SELECT parentId,childId FROM inline_rows r JOIN placements p ON p.itemId=r.parentId
    WHERE p.spaceId=? AND p.removed=0 AND childId IS NOT NULL`).all(spaceId, spaceId)) {
    const key = taskKey(String(row.dependsOn));
    if (edges.has(key)) edges.get(taskKey(String(row.taskId)))!.push(key);
  }
  return edges;
}

function validate(edges: Map<string, string[]>, rules: Rule[]) {
  for (const rule of rules) {
    const out = edges.get(targetKey(rule.source));
    if (!out) continue;
    for (const key of rule.prerequisites.map(targetKey)) if (edges.has(key)) out.push(key);
  }
  // Iterative topological sort handles deep chains. Never reveal task names
  // or IDs from another space on a global graph edit.
  const incoming = new Map<string, number>();
  for (const targets of edges.values()) for (const key of targets) incoming.set(key, (incoming.get(key) ?? 0) + 1);
  const queue = [...edges.keys()].filter(key => !incoming.has(key));
  for (const source of queue) for (const key of edges.get(source)!) {
    const remaining = incoming.get(key)! - 1;
    incoming.set(key, remaining);
    if (!remaining) queue.push(key);
  }
  if (queue.length !== edges.size) throw Error('Delivery prerequisite cycle');
}

// Recheck task moves, relinks, dependency changes and placement restores in
// the transaction that changed them, including tasks shared across spaces.
export function validateOrders(db: DatabaseSync) {
  if (!exists(db, 'delivery_orders')) return;
  const active = exists(db, 'removed_spaces') ? ' WHERE spaceId NOT IN (SELECT id FROM removed_spaces)' : '';
  for (const row of db.prepare('SELECT DISTINCT spaceId FROM delivery_orders' + active).all()) {
    const space = String(row.spaceId);
    const rules = readOrders(db, space);
    if (rules.some(r => r.prerequisites.length)) validate(graph(db, space), rules);
  }
}

export function applyOrder(db: DatabaseSync, input: OrderCommand): Rule {
  if (!db.isTransaction) throw Error('Expected a planning transaction');
  const cmd = canonical(input);
  const { source, spaceId, operation, revision, prerequisites, fulfilment } = cmd;
  authorizeDelivery(db, spaceId, source.taskId);
  db.exec(`CREATE TABLE IF NOT EXISTS delivery_orders (
    spaceId TEXT REFERENCES spaces(id), source TEXT, result TEXT NOT NULL,
    PRIMARY KEY(spaceId,source)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS delivery_order_receipts (
    operation TEXT PRIMARY KEY, request TEXT NOT NULL, result TEXT NOT NULL
  ) STRICT`);
  const request = JSON.stringify(cmd);
  const prior = db.prepare('SELECT request,result FROM delivery_order_receipts WHERE operation=?').get(operation);
  if (prior) {
    if (prior.request !== request) throw Error('Operation reused with different inputs');
    return JSON.parse(String(prior.result));
  }
  const key = targetKey(source);
  const rules = readOrders(db, spaceId);
  const current = rules.find(r => targetKey(r.source) === key);
  if ((current?.revision ?? 0) !== revision) throw Error('Stale revision');
  const edges = graph(db, spaceId);
  if (!edges.has(key)) throw Error('Expected an active delivery source in this space');
  if (prerequisites.some(p => !edges.has(targetKey(p)))) throw Error('Expected a task or active delivery prerequisite in this space');
  const result = { source, prerequisites, ...(fulfilment && { fulfilment }), revision: revision + 1 };
  validate(edges, [...rules.filter(r => r !== current), result]);
  const json = JSON.stringify(result);
  db.prepare(`INSERT INTO delivery_orders VALUES (?,?,?)
    ON CONFLICT(spaceId,source) DO UPDATE SET result=excluded.result`).run(spaceId, key, json);
  db.prepare('INSERT INTO delivery_order_receipts VALUES(?,?,?)').run(operation, request, json);
  return result;
}
