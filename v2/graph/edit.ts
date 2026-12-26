import type { DatabaseSync } from 'node:sqlite';
import type { TaskId } from './types.js';

/** One graph edit that is already written to the open transaction. */
export type GraphEdit =
  | { readonly kind: 'new-child'; readonly taskId: TaskId; readonly parentId: TaskId }
  | { readonly kind: 'moved'; readonly taskId: TaskId; readonly parentId: TaskId }
  | { readonly kind: 'dependency-added'; readonly taskId: TaskId; readonly dependsOn: TaskId }
  | { readonly kind: 'dependency-removed' };

// Planning tasks have no delivery mode or completion state, so validateGraph
// orders them by two milestones each. Its other milestones only join these two.
//   ready(task)    -> ready(parent), complete(every dependency)
//   complete(task) -> ready(task), complete(every child)
// Each step reads an index: inline_rows.childId, inline_rows.parentId or the
// dependencies primary key. UNION visits each milestone once, so existing
// cycles end too, and LIMIT stops at the first hit.
const REACHES = `
  WITH RECURSIVE reach(id, complete) AS (
    SELECT ?, ?
    UNION SELECT r.parentId, 0 FROM reach JOIN inline_rows r ON r.childId = reach.id WHERE reach.complete = 0
    UNION SELECT d.dependsOn, 1 FROM reach JOIN dependencies d ON d.taskId = reach.id WHERE reach.complete = 0 AND d.removed = 0
    UNION SELECT reach.id, 0 FROM reach WHERE reach.complete = 1
    UNION SELECT r.childId, 1 FROM reach JOIN inline_rows r ON r.parentId = reach.id WHERE reach.complete = 1 AND r.childId IS NOT NULL
  )
  SELECT 1 FROM reach WHERE id = ? AND complete = ? LIMIT 1`;

type Milestone = readonly [id: TaskId, complete: 0 | 1];

function reaches(db: DatabaseSync, from: Milestone, to: Milestone): boolean {
  return db.prepare(REACHES).get(...from, ...to) !== undefined;
}

function areTasks(db: DatabaseSync, a: TaskId, b: TaskId): boolean {
  return db.prepare("SELECT count(*) AS n FROM items WHERE id IN (?, ?) AND kind = 'task'").get(a, b)!.n === 2;
}

/**
 * Proves that one edit adds no problem that validateGraph would report.
 * False means "not proven": run validateGraph, which decides and words the error.
 *
 * A new cycle must use an edge that the edit added, so searching from those
 * edges is enough. This says nothing about problems that were there before, so
 * the caller must know that the graph was valid.
 */
export function provesEditSafe(db: DatabaseSync, edit: GraphEdit): boolean {
  switch (edit.kind) {
    // Fewer edges cannot add a cycle, and both tasks still exist.
    case 'dependency-removed':
      return true;
    // Nothing waits for a new task except its parent, which already waited for
    // its own readiness. The new path complete(parent) -> child -> ready(parent)
    // therefore joins nothing new.
    case 'new-child':
      return areTasks(db, edit.taskId, edit.parentId);
    // Adds ready(task) -> complete(dependsOn).
    case 'dependency-added':
      return areTasks(db, edit.taskId, edit.dependsOn) &&
        !reaches(db, [edit.dependsOn, 1], [edit.taskId, 0]);
    // Adds ready(task) -> ready(parent) and complete(parent) -> complete(task).
    case 'moved':
      return areTasks(db, edit.taskId, edit.parentId) &&
        !reaches(db, [edit.parentId, 0], [edit.taskId, 0]) &&
        !reaches(db, [edit.taskId, 1], [edit.parentId, 1]);
  }
}
