import { createPublicKey, sign, verify, type KeyObject } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { nextWork, project, type Event } from '../ownership/tree.js';
import type { Address } from '../ownership/signed.js';
import type { Report } from './progress.js';

type Binding = Address & { journal: string; roster: string };
type Proof = { generation: number; expires: number; signature: string };

function payload(address: Address, report: Report, generation: number, expires: number) {
  const { spaceId, itemId, revision, agent, stage, note, review, needs } = report;
  return Buffer.from(JSON.stringify(['ledger-progress-v1', address.root, address.incarnation, address.hub,
    generation, expires, spaceId, itemId, revision, agent, stage, note, review ?? null,
    ...(report.hideRevisions === undefined ? [] : [report.hideRevisions]),
    // Signatures without a request keep their original form.
    ...(needs === undefined ? [] : [{ needs }])]));
}

export function signReport(address: Address, report: Report, generation: number, key: KeyObject) {
  const expires = Date.now() + 120_000;
  const signature = sign(null, payload(address, report, generation, expires), key).toString('base64');
  return { ...report, ownerProof: { generation, expires, signature } };
}

function current(db: DatabaseSync, binding: Binding) {
  const rows = db.prepare('SELECT digest,event FROM ledger_events ORDER BY revision').all();
  const events = rows.map(row => JSON.parse(String(row.event)) as Event);
  const view = project(events);
  if (view.root !== binding.root || events[0].incarnation !== binding.incarnation ||
      rows[0].digest !== binding.hub || view.lost) throw Error('Inactive ownership');
  const enrolled = db.prepare('SELECT public FROM principals WHERE actor=?').get(view.owner)?.public;
  const members = JSON.parse(readFileSync(binding.roster, 'utf8')).members;
  if (typeof enrolled !== 'string' || !Object.hasOwn(members, view.owner) || members[view.owner] !== enrolled)
    throw Error('Inactive session');
  return { view, generation: view.generation, key: createPublicKey({ key: Buffer.from(enrolled, 'base64'), format: 'der', type: 'spki' }) };
}

// Trusted local enrollment only. Never accept a DB path from a planning command.
export function bindReports(db: DatabaseSync, address: Address, journal: string, roster: string) {
  if (!db.isTransaction || !db.prepare("SELECT 1 FROM items WHERE id=? AND kind='task'").get(address.root))
    throw Error('Expected a planning transaction and existing root task');
  const binding = { ...address, journal: realpathSync(journal), roster: realpathSync(roster) };
  const source = new DatabaseSync(binding.journal, { readOnly: true });
  try { current(source, binding); } finally { source.close(); }
  db.exec('CREATE TABLE IF NOT EXISTS report_owners(root TEXT PRIMARY KEY REFERENCES items(id), binding TEXT NOT NULL) STRICT');
  if (reportRoot(db, address.root) || db.prepare(`WITH RECURSIVE children(id) AS (
    SELECT ? UNION SELECT childId FROM inline_rows JOIN children ON parentId=children.id WHERE childId IS NOT NULL
  ) SELECT 1 FROM children JOIN report_owners ON root=children.id`).get(address.root))
    throw Error('Overlapping report ownership');
  db.prepare('INSERT INTO report_owners VALUES(?,?)').run(address.root, JSON.stringify(binding));
}

export function reportRoot(db: DatabaseSync, item: string) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='report_owners'").get()) return;
  return db.prepare(`WITH RECURSIVE ancestry(id) AS (
    SELECT ? UNION SELECT parentId FROM inline_rows JOIN ancestry ON childId=ancestry.id
  ) SELECT root FROM report_owners JOIN ancestry ON root=ancestry.id`).get(item)?.root as string | undefined;
}

// Keep a writer lock on the ownership journal until the outer planning transaction
// has committed or rolled back. A concurrent transfer must serialize with reports.
export function guardReport(db: DatabaseSync, locks: Map<string, DatabaseSync>, input: Report & { ownerProof?: Proof }) {
  const root = reportRoot(db, input.itemId);
  if (!root && input.ownerProof === undefined) return;
  try {
    if (!root || !input.ownerProof) throw Error();
    const binding: Binding = JSON.parse(String(db.prepare('SELECT binding FROM report_owners WHERE root=?').get(root)?.binding));
    if (binding.root !== root || !lstatSync(binding.journal).isFile()) throw Error();
    let source = locks.get(root);
    if (!source) {
      source = new DatabaseSync(binding.journal);
      try { source.exec('PRAGMA busy_timeout=500; BEGIN IMMEDIATE'); }
      catch (error) { source.close(); throw error; }
      locks.set(root, source);
    }
    const { key, generation } = current(source, binding);
    const { expires, signature } = input.ownerProof;
    const now = Date.now();
    if (key.asymmetricKeyType !== 'ed25519' || input.ownerProof.generation !== generation ||
        !Number.isSafeInteger(expires) || expires <= now || expires > now + 120_000 ||
        !verify(null, payload(binding, input, generation, expires), key, Buffer.from(signature, 'base64'))) throw Error();
  } catch { throw Error('Current coordinator signature required'); }
}

export type CoordinatorSnapshot = {
  owner: string; generation: number; revision: number; observedAt: number;
  deadline: number | null;
  mandate: { revision: number; used: number; limit: number | null; remaining: number | null } | null;
  hold: string | null; lastStop: string | null;
  workers: { running: number; uncertain: number; reported: number };
};

// Caller must authorise the full tree. Never project a root's private status
// via a child shared into another space. observedAt is read time, not a heartbeat.
export function coordinatorSnapshot(db: DatabaseSync, root: string, now = Date.now()): CoordinatorSnapshot | undefined {
  try {
    if (!Number.isSafeInteger(now) || now < 0 || reportRoot(db, root) !== root) return;
    const row = db.prepare('SELECT binding FROM report_owners WHERE root=?').get(root);
    const binding: Binding = JSON.parse(String(row?.binding));
    if (binding.root !== root || !lstatSync(binding.journal).isFile() || !lstatSync(binding.roster).isFile()) return;
    const source = new DatabaseSync(binding.journal, { readOnly: true });
    try {
      source.exec('BEGIN');
      const { view, key, generation } = current(source, binding);
      if (key.asymmetricKeyType !== 'ed25519') return;
      const work = nextWork(view, now);
      const deadline = view.deadline?.deadline ?? null;
      const expired = view.deadline && (now < view.deadline.firstExecutionAt || now >= view.deadline.deadline);
      const hold = work?.hold ?? (view.paused ? 'paused' : expired ? 'deadline' :
        work?.remaining === 0 ? 'limit' : null);
      const workers = { running: 0, uncertain: 0, reported: 0 };
      for (const h of view.handoffs) {
        if (h.intent.action === 'self' || h.resolution) continue;
        const assessment = h.supervision?.at(-1);
        // Preserve older unresolved work without importing an old owner's
        // assessment as the successor's. A worker report alone never settles it.
        if (h.report && h.report.generation === generation && h.report.revision > (assessment?.revision ?? 0))
          workers.reported++;
        else if (assessment?.generation === generation && assessment.args[4] === 'running') workers.running++;
        else workers.uncertain++;
      }
      return {
        owner: view.owner, generation, revision: view.revision, observedAt: now, deadline, hold,
        mandate: work ? { revision: work.mandate.revision, used: work.mandate.used.length,
          limit: work.mandate.limit, remaining: work.remaining } : null,
        lastStop: view.lastStop?.generation === generation ? view.lastStop.args[0] : null,
        workers,
      };
    } finally { source.close(); }
  } catch {
    // Ownership is optional. Never return a stale value or a filesystem error.
    return undefined;
  }
}
