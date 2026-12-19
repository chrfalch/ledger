// Single-checkpoint rehearsal. The independent SQLite witness stands in for
// a trusted coordinator. Every reconciliation in this fixture goes through it.
import { DatabaseSync } from 'node:sqlite';
import { resolve } from 'node:path';
import { reconcileOffline } from './offline.js';

type Saved = Parameters<typeof reconcileOffline>[1];
type Owner = Parameters<typeof reconcileOffline>[2];
type Report = Parameters<typeof reconcileOffline>[3];

export class RecoveryFence {
  constructor(private db: DatabaseSync) {}

  // The primary is frozen at confirmation. No unreplicated effects may
  // advance that checkpoint while the operator is transferring custody.
  seal(dir: string, saved: Saved, owner: Owner) {
    this.db.exec(`CREATE TABLE IF NOT EXISTS fence (
      trial TEXT PRIMARY KEY, receipt TEXT, holder TEXT, generation INTEGER, owner TEXT
    ) STRICT`);
    this.db.prepare('INSERT INTO fence VALUES (?,?,?,1,?)')
      .run(saved.trial, saved.receipt, resolve(dir), owner.export({ type: 'spki', format: 'pem' }));
  }

  activate(primary: string, replacement: string, saved: Saved) {
    if (resolve(primary) === resolve(replacement) ||
        this.db.prepare(`UPDATE fence SET holder=?, generation=2
          WHERE trial=? AND receipt=? AND holder=? AND generation=1`)
          .run(resolve(replacement), saved.trial, saved.receipt, resolve(primary)).changes !== 1)
      throw Error('Stale takeover');
  }

  reconcile(dir: string, generation: number, saved: Saved, owner: Owner, report?: Report) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (!this.db.prepare('SELECT 1 FROM fence WHERE trial=? AND receipt=? AND holder=? AND generation=? AND owner=?')
        .get(saved.trial, saved.receipt, resolve(dir), generation, owner.export({ type: 'spki', format: 'pem' }))) throw Error('Fenced hub');
      if (generation !== 2 && report) throw Error('Frozen checkpoint');
      const result = reconcileOffline(dir, saved, owner, report);
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
}
