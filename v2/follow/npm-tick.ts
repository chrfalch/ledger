import { setImmediate } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { reconcileNpmIncidents } from '../core/graph-attention.js';
import { hasNpmLinks } from '../core/npm-requirements.js';
import { npmCooldown, NpmObserver } from './npm-observer.js';

type Options = { settle?: (space: string) => void; now?: () => number; fetch?: typeof fetch };

// Run on a separate connection. Never hold a planning transaction over network I/O.
export async function npmTick(db: DatabaseSync, options: Options = {}) {
  if (!hasNpmLinks(db)) return;
  const observer = new NpmObserver(db, options);
  const now = options.now ?? Date.now;
  const removed = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='removed_spaces'").get();
  const active = `n.removed=0 AND EXISTS (
    SELECT 1 FROM placements p WHERE p.itemId=n.taskId AND p.removed=0
    ${removed ? 'AND NOT EXISTS (SELECT 1 FROM removed_spaces WHERE id=p.spaceId)' : ''}
  )`;
  // Oldest attempt first persists the rotation across restarts. Reserve one
  // priority slot for manual refreshes without starving unobserved packages.
  const due = db.prepare(`SELECT n.name, max(n.refresh) AS manual FROM npm_links n
    LEFT JOIN npm_cache c ON c.name=n.name WHERE ${active}
    GROUP BY n.name HAVING c.attempted IS NULL OR c.due<=?
      OR (manual=1 AND c.failures=0 AND c.attempted<=?)
    ORDER BY c.attempted, n.name`);
  const links = db.prepare(`SELECT n.taskId,n.version,n.revision,n.refresh FROM npm_links n
    WHERE n.name=? AND ${active}`);
  const clear = db.prepare(`UPDATE npm_links SET refresh=0 WHERE name=? AND taskId=? AND version=?
    AND revision=? AND removed=0 AND refresh=1`);
  const at = now();
  const targets = due.all(at, at - npmCooldown);
  const priority = targets.findIndex(target => target.manual);
  if (priority > 0) targets.unshift(...targets.splice(priority, 1));
  for (const { name } of targets.slice(0, 3)) {
    const tasks = links.all(name);
    if (!tasks.length || !await observer.refresh(String(name), tasks.some(t => t.refresh))) continue;
    for (const task of tasks) {
      if (task.refresh) clear.run(name, task.taskId, task.version, task.revision);
    }
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    reconcileNpmIncidents(db, now());
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  // Check cached evidence even without a fetch. A PR, handoff or prerequisite
  // can be the final gate. Avoid scanning completed spaces on every tick.
  if (options.settle) {
    const progress = db.prepare("SELECT 1 FROM sqlite_schema WHERE name='progress'").get();
    const spaces = db.prepare(`SELECT DISTINCT p.spaceId FROM npm_links n
      JOIN placements p ON p.itemId=n.taskId AND p.removed=0
      JOIN npm_versions v ON v.name=n.name AND v.version=n.version AND v.present=1
      WHERE n.kind='delivery' AND n.removed=0
      ${removed ? 'AND NOT EXISTS (SELECT 1 FROM removed_spaces WHERE id=p.spaceId)' : ''}
      ${progress ? `AND COALESCE((SELECT stage FROM progress WHERE spaceId=p.spaceId AND itemId=n.taskId
        ORDER BY revision DESC LIMIT 1),'Waiting') IN ('Working','Waiting')` : ''}`).all();
    for (const row of spaces) options.settle(String(row.spaceId));
  }
}

// Only the configured host starts this loop. A slow request delays the next
// tick rather than creating overlapping workers. Shutdown lets in-flight I/O finish.
export function startNpmObserver(path: string, spaces: () => string[], settle: (space: string) => void) {
  let stopped = false;
  const run = async () => {
    try {
      const db = new DatabaseSync(path);
      try {
        db.exec('PRAGMA busy_timeout=1000');
        await npmTick(db);
      } finally {
        db.close();
      }
    } catch {
      console.error('npm observation tick failed. Retrying on the next cycle.');
    }
    // Local settlement is independent of registry availability and runs even
    // without npm links. Yield between spaces so requests can make progress.
    if (!stopped) {
      try {
        for (const space of spaces()) {
          await setImmediate();
          if (stopped) return;
          try { settle(space); }
          catch { console.error('Task settlement failed for %s. Retrying on the next cycle.', space); }
        }
      } catch {
        console.error('Could not list spaces for settlement. Retrying on the next cycle.');
      }
    }
    if (!stopped) timer = setTimeout(run, 15_000).unref();
  };
  let timer = setTimeout(run, 1000).unref();
  return () => { stopped = true; clearTimeout(timer); };
}
