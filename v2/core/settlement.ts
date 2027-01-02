import type { DatabaseSync } from 'node:sqlite';
import type { SpaceView } from './planning.js';
import { hasTable, report, type Report } from './progress.js';
import { reportRoot } from './report-owner.js';

type Automatic = { revision: number; stage: string; proof: string };

// Existing databases remain readable without upgrading them on a read. Keep
// provenance for every transition, including those superseded by manual reports.
export function automaticReports(db: DatabaseSync, spaceId: string) {
  const result = new Map<string, Automatic>();
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='automatic_reports'").get()) return result;
  // SQLite returns the other columns from the unique maximum-revision row.
  for (const row of db.prepare(`SELECT itemId,max(revision) AS revision,stage,proof FROM automatic_reports
    WHERE spaceId=? GROUP BY itemId`).all(spaceId)) {
    result.set(String(row.itemId), { revision: Number(row.revision), stage: String(row.stage), proof: String(row.proof) });
  }
  return result;
}

// Reports by which Ledger ended a card with what it tracks, or opened it again.
// Not automatic_reports: those cards are computed again from their requirements.
// @ref LLP 0021#merged-and-closed
export function recordGithubReport(db: DatabaseSync, { spaceId, itemId }: Report, revision: number) {
  db.exec(`CREATE TABLE IF NOT EXISTS github_reports (
    spaceId TEXT, itemId TEXT, revision INTEGER, PRIMARY KEY(spaceId,itemId,revision)
  ) STRICT`);
  db.prepare('INSERT OR IGNORE INTO github_reports VALUES (?,?,?)').run(spaceId, itemId, revision);
}

export function githubReports(db: DatabaseSync, spaceId: string) {
  if (!hasTable(db, 'github_reports')) return new Map<string, number>();
  return new Map(db.prepare('SELECT itemId,max(revision) AS revision FROM github_reports WHERE spaceId=? GROUP BY itemId')
    .all(spaceId).map(row => [String(row.itemId), Number(row.revision)]));
}

/** When each card last got a report that Ledger did not write by rule. */
export function manualReportTimes(db: DatabaseSync, spaceId: string) {
  if (!hasTable(db, 'progress')) return new Map<string, number>();
  const byRule = ['automatic_reports', 'github_reports'].filter(name => hasTable(db, name)).map(name =>
    ` AND NOT EXISTS (SELECT 1 FROM ${name} r WHERE r.spaceId=p.spaceId AND r.itemId=p.itemId AND r.revision=p.revision)`);
  return new Map(db.prepare(`SELECT itemId,max(at) AS at FROM progress p WHERE spaceId=?${byRule.join('')} GROUP BY itemId`)
    .all(spaceId).map(row => [String(row.itemId), Number(row.at)]));
}

type Entry = SpaceView['entries'][number];
type Change = { input: Report; proof: string };

function note(entry: Entry, stage: Report['stage']) {
  if (stage !== 'Verified') return stage === 'Blocked' ? 'A required condition is blocked' : 'Requirements are no longer met';
  const names = entry.npmLinks?.filter(link => link.kind === 'delivery').map(link => link.name + '@' + link.version).join(', ');
  return names && names.length <= 220 ? 'Published on npm · ' + names : 'All requirements met';
}

// The full projection has already evaluated the graph. Walk its edges only
// for journal ordering, so a child and its consumers can settle in one tick.
export function prepareCompletions(db: DatabaseSync, view: SpaceView) {
  const entries = new Map(view.entries.map(e => [e.item.id, e]));
  const seen = new Set<string>();
  const changes: Change[] = [];
  function visit(id: string) {
    const entry = entries.get(id);
    if (!entry || seen.has(id)) return;
    seen.add(id);
    for (const row of entry.rows ?? []) if (row.childId) visit(row.childId);
    for (const dep of entry.dependencyIds ?? []) visit(dep);
    const decision = entry.completion;
    if (!decision || decision.stage === 'Skipped' || entry.item.kind !== 'task') return;
    const last = entry.updates?.[0];
    if (!decision.automatic && (!decision.eligible || (last && last.stage !== 'Working' && last.stage !== 'Waiting'))) return;
    const stage = decision.eligible ? 'Verified' : decision.stage === 'Blocked' ? 'Blocked' : 'Waiting';
    if (last?.stage === stage) {
      // The required set can change without changing the outcome. Remember
      // newly confirmed evidence without appending another Verified report.
      if (decision.automatic && decision.eligible && decision.proof) {
        db.prepare(`UPDATE automatic_reports SET proof=? WHERE spaceId=? AND itemId=?
          AND revision=? AND proof<>?`).run(decision.proof, view.space.id, id, last.revision, decision.proof);
      }
      return;
    }
    if (reportRoot(db, id)) return;
    changes.push({ input: { spaceId: view.space.id, itemId: id, revision: last?.revision ?? 0,
      agent: 'Ledger', stage, note: note(entry, stage) }, proof: decision.proof ?? '' });
  }
  for (const id of entries.keys()) visit(id);
  return changes;
}

// Caller holds the planning writer lock from projection through graph attention.
export function writeCompletions(db: DatabaseSync, changes: Change[]) {
  db.exec(`CREATE TABLE IF NOT EXISTS automatic_reports (
    spaceId TEXT, itemId TEXT, revision INTEGER, stage TEXT NOT NULL, proof TEXT NOT NULL,
    PRIMARY KEY(spaceId,itemId,revision)
  ) STRICT`);
  const insert = db.prepare('INSERT INTO automatic_reports VALUES (?,?,?,?,?)');
  for (const { input, proof } of changes) {
    const revision = report(db, input);
    insert.run(input.spaceId, input.itemId, revision, input.stage, proof);
  }
}
