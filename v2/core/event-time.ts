import type { DatabaseSync } from 'node:sqlite';

type Journal = 'events' | 'pr_events';

// Journals written before this column existed have no recorded time. Readers
// must leave those rows undated instead of guessing.
export function hasEventTimes(db: DatabaseSync, table: Journal) {
  return !!db.prepare("SELECT 1 FROM pragma_table_info(?) WHERE name='at'").get(table);
}

// Provision on the first write so opening an older store stays read-only.
// A nullable column keeps earlier installations able to append to it.
export function ensureEventTimes(db: DatabaseSync, table: Journal) {
  if (!hasEventTimes(db, table)) db.exec(`ALTER TABLE ${table} ADD COLUMN at INTEGER`);
}
