// Disposable D.6 rehearsal. Retain the current head independently of the
// image. The caller must fence the old authority before using a replacement.
import { createHash } from 'node:crypto';
import { lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { backup, DatabaseSync } from 'node:sqlite';
import type { Address } from './signed.js';
import { project, type Event } from './tree.js';

export type OwnershipHead = Readonly<Address & {
  revision: number;
  owner: string;
  generation: number;
  digest: string;
}>;

const digest = (image: Buffer) => createHash('sha256').update(image).digest('hex');

function inspectImage(file: string, address: Address) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const integrity = db.prepare('PRAGMA integrity_check').all();
    if (integrity.length !== 1 || integrity[0].integrity_check !== 'ok') throw Error('Invalid ownership database');
    const rows = db.prepare('SELECT * FROM ledger_events ORDER BY revision').all();
    const events = rows.map((row, i) => {
      const event = JSON.parse(String(row.event)) as Event;
      if (row.revision !== i + 1 || event.revision !== row.revision ||
          row.operation !== (i ? event.operation : 'init')) throw Error('Invalid ownership history');
      return event;
    });
    const view = project(events);
    if (view.root !== address.root || events[0].incarnation !== address.incarnation ||
        rows[0].digest !== address.hub) throw Error('Wrong ownership authority');
    return view;
  } finally { db.close(); }
}

// Use SQLite backup so committed WAL pages and replay receipts travel with
// the snapshot. This produces a candidate pin, never publishes it.
export async function captureOwnership(file: string, address: Address) {
  if (!lstatSync(file).isFile()) throw Error('Expected a private trial database');
  const dir = mkdtempSync(join(tmpdir(), 'owner-snapshot-'));
  try {
    const snapshot = join(dir, 'tree.db');
    const source = new DatabaseSync(file, { readOnly: true });
    try { await backup(source, snapshot); } finally { source.close(); }
    const { revision, owner, generation } = inspectImage(snapshot, address);
    const image = readFileSync(snapshot);
    const head: OwnershipHead = Object.freeze({ ...address, revision, owner, generation, digest: digest(image) });
    return { image, head };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

// Verify bytes before SQLite opens them. A fresh private directory excludes
// stale journals, WAL files and accidental replacement of an existing hub.
// The returned file remains offline. Never infer authority from a restore.
export function restoreOwnership(parent: string, image: Buffer, current: OwnershipHead) {
  const bytes = Buffer.from(image);
  if (digest(bytes) !== current.digest) throw Error('Stale or divergent ownership image');
  const dir = mkdtempSync(join(parent, 'owner-restore-'));
  try {
    const file = join(dir, 'tree.db');
    writeFileSync(file, bytes, { flag: 'wx', mode: 0o600, flush: true });
    const view = inspectImage(file, current);
    if (view.revision !== current.revision || view.owner !== current.owner || view.generation !== current.generation)
      throw Error('Wrong ownership head');
    return { file, view };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}
