import type { DatabaseSync } from 'node:sqlite';
import type { Followed, Key } from './store.js';
import { readPrRequirements } from '../core/pr-requirements.js';
import { hour, minute } from './budget.js';

export const key = (r: Key) => r.repoId + '#' + r.number;
export type Target = { record: Followed; checks: boolean; live: boolean; linked: boolean };
export function targets(db: DatabaseSync, records: Followed[]): Target[] {
  db.exec('BEGIN');
  try {
    const progress = db.prepare("SELECT 1 FROM sqlite_schema WHERE name='progress'").get();
    const removed = db.prepare("SELECT 1 FROM sqlite_schema WHERE name='removed_spaces'").get();
    const live = new Set<string>();
    const links = new Map<string, { checks: boolean; live: boolean }>();
    for (const { id } of db
      .prepare('SELECT id FROM spaces' + (removed ? ' WHERE id NOT IN (SELECT id FROM removed_spaces)' : ''))
      .all()) {
      const active = new Set(
        db
          .prepare(
            `SELECT itemId FROM placements p WHERE spaceId=? AND removed=0` +
              (progress
                ? `
        AND COALESCE((SELECT stage FROM progress WHERE itemId=p.itemId AND spaceId=p.spaceId
          ORDER BY revision DESC LIMIT 1),'') NOT IN ('Verified','Archived','Abandoned','Deferred')`
                : ''),
          )
          .all(id)
          .map((r) => String(r.itemId)),
      );
      for (const task of active) live.add(task);
      for (const link of readPrRequirements(db, String(id)).links) {
        if (link.removed) continue;
        const k = key(link.pr);
        const prev = links.get(k);
        links.set(k, {
          checks: !!prev?.checks || (active.has(link.taskId) && link.condition === 'checks'),
          live: !!prev?.live || active.has(link.taskId),
        });
      }
    }
    return records
      .filter((r) => r.active)
      .map((record) => {
        const link = links.get(key(record));
        return {
          record,
          checks: !!link?.checks,
          linked: !!link,
          live: !!link?.live || record.tasks.some((t) => live.has(t)),
        };
      });
  } finally {
    db.exec('ROLLBACK');
  }
}

export type Slot = {
  next: number;
  fingerprint?: string;
  detailed?: number;
  failures?: number;
  detailDue?: number;
  supplemented?: number;
  lastChecks?: number;
};
export function delay(target: Target, observation = target.record.observation) {
  // Read a finished PR once more if its author was never stored.
  if (target.linked && observation && observation.author === undefined) return 10 * minute;
  if (!target.live && !target.record.standalone) return Infinity;
  if (!target.live && observation?.state === 'merged') return Infinity;
  if (!target.live && observation?.state === 'closed') return 6 * hour;
  if (observation?.state === 'open' && ['PENDING', 'EXPECTED'].includes(observation.checks)) return 3 * minute;
  return 10 * minute;
}

// At most five manual requests can jump the queue each tick. Oldest deadlines
// win the rest, so a busy repository cannot indefinitely starve quiet ones.
export function selectDue(all: Target[], slots: Record<string, Slot>, manual: Set<string>, now: number) {
  const due = (t: Target) => {
    const s = slots[key(t.record)];
    if (!Number.isFinite(delay(t))) return Infinity;
    return s?.next ?? 0;
  };
  const rush = all
    .filter(
      (t) =>
        manual.has(key(t.record)) &&
        t.linked &&
        (!slots[key(t.record)]?.failures || slots[key(t.record)].next <= now),
    )
    .slice(0, 5);
  const scheduled = all
    .filter((t) => !rush.includes(t) && due(t) <= now)
    .sort((a, b) => due(a) - due(b) || Number(b.live) - Number(a.live));
  return [...rush, ...scheduled].slice(0, 50);
}
