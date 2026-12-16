import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

export type Address = { host: string; installation: string };
export type Note = {
  version: 1;
  type: 'machine.note';
  id: string;
  createdAt: string;
  from: { host: string };
  to: Address;
  payload: { text: string };
};

export type Outcome = 'delivered' | 'denied' | 'failed';
export type Status = {
  id: string;
  digest: string;
  acceptedAt: number;
  expiresAt: number;
  state: 'queued' | 'attempting' | 'unknown' | 'expired' | Outcome;
};

export type Grant = Pick<Status, 'id' | 'digest' | 'expiresAt'> & {
  installation: string;
  token: string;
};
export type Receipt = Grant & { outcome: Outcome };

export const day = 86_400_000;
export const maxTextBytes = 16_384;

export class InboxError extends Error {
  constructor(readonly kind: 'invalid' | 'forbidden' | 'missing' | 'conflict' | 'too-large', message: string) {
    super(message);
  }
}

function exact(value: object, keys: string[]) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).length !== keys.length ||
      !keys.every(key => Object.hasOwn(value, key))) {
    throw new InboxError('invalid', 'Invalid note fields');
  }
}

export function checkLabel(value: string) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9._-]{1,128}$/.test(value)) {
    throw new InboxError('invalid', 'Invalid host or ID');
  }
}

// Fixed field order at both ends, independent of the caller's JSON key order.
export function encode(note: Note) {
  exact(note, ['version', 'type', 'id', 'createdAt', 'from', 'to', 'payload']);
  exact(note.from, ['host']);
  exact(note.to, ['host', 'installation']);
  exact(note.payload, ['text']);
  const { version, type, id, createdAt, from, to, payload: { text } } = note;
  if (version !== 1 || type !== 'machine.note') throw new InboxError('invalid', 'Unsupported note');
  for (const value of [id, from.host, to.host, to.installation]) checkLabel(value);
  if (typeof createdAt !== 'string' || !Number.isFinite(Date.parse(createdAt)) ||
      createdAt.replace(/(T\d\d:\d\d:\d\d)Z$/, '$1.000Z') !== new Date(createdAt).toISOString()) {
    throw new InboxError('invalid', 'Invalid timestamp');
  }
  if (typeof text !== 'string') throw new InboxError('invalid', 'Invalid text');
  if (Buffer.byteLength(text) > maxTextBytes) throw new InboxError('too-large', 'Note text too large');
  const body = JSON.stringify({
    version, type, id, createdAt, from: { host: from.host },
    to: { host: to.host, installation: to.installation }, payload: { text },
  });
  return { body, digest: createHash('sha256').update(body).digest('hex') };
}

export function transaction<T>(db: DatabaseSync, work: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    // Earlier node:sqlite versions have no isTransaction property.
    if (db.isTransaction !== false) db.exec('ROLLBACK');
    throw error;
  }
}

// Use only empty fixtures or the exact store previously initialized here.
export function initialize(db: DatabaseSync, owner: string, schema: string) {
  transaction(db, () => {
    if (!db.prepare('SELECT 1 FROM sqlite_schema').get()) {
      db.exec('CREATE TABLE inbox_fixture (owner TEXT PRIMARY KEY) STRICT');
      db.prepare('INSERT INTO inbox_fixture VALUES (?)').run(owner);
      db.exec(schema);
    } else if (db.prepare('SELECT owner FROM inbox_fixture').get()?.owner !== owner) {
      throw new Error('Wrong inbox fixture');
    }
  });
}
