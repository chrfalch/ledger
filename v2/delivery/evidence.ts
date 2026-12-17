// Disposable, synthetic evidence only. Two local SQLite files model independent
// storage and journal acknowledgement. No network, encryption or file uploads.
import { createHash } from 'node:crypto';
import { closeSync, lstatSync, openSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

export type EvidenceRevision = Readonly<{
  run: string; task: string; attempt: string; installation: string; base: string; head: string;
}>;
type Authorize = (principal: string, action: 'upload' | 'read', revision: EvidenceRevision) => boolean;
type Review = { diff: string; tests: string };

function hash(text: string) {
  return createHash('sha256').update(text).digest('hex');
}

function revisionOf({ run, task, attempt, installation, base, head }: EvidenceRevision) {
  if (![run, task, attempt, installation].every(id) ||
      ![base, head].every(value => typeof value === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value)) ||
      base.length !== head.length) throw Error('Invalid evidence revision');
  return Object.freeze({ run, task, attempt, installation, base, head });
}

function id(value: string) {
  return typeof value === 'string' && /^[a-zA-Z0-9_.:-]{1,128}$/.test(value);
}

function bundle(upload: string, revision: EvidenceRevision, data: Review) {
  const { diff, tests } = data;
  if (!id(upload) || Object.keys(data).sort().join(',') !== 'diff,tests') throw Error('Invalid evidence fields');
  const files = [diff, tests].map((text, i) => {
    if (typeof text !== 'string' || !text.trim() || Buffer.byteLength(text) > 256 * 1024 ||
        /[\0\ud800-\udfff]/u.test(text) ||
        /BEGIN .*PRIVATE KEY|Authorization:\s*Bearer|(?:password|token|secret)\s*[:=]|gh[pousr]_[\w]{15,}/i.test(text))
      throw Error('Unsafe evidence');
    return { type: i ? 'tests' : 'diff', size: Buffer.byteLength(text), sha256: hash(text) };
  });
  const body = JSON.stringify({ diff, tests });
  // Content-addressed object versions remain stable after a lost reply.
  const manifest = { upload, ...revision, files, version: hash(body) };
  const record = JSON.stringify(manifest);
  return { body, record, manifest: { ...manifest, digest: hash(record) } };
}

function open(file: string) {
  if (!file || file === ':memory:' || file.startsWith('file:')) throw Error('Expected disposable file');
  const info = lstatSync(file, { throwIfNoEntry: false });
  if (!info) closeSync(openSync(file, 'wx', 0o600));
  else if (!info.isFile() || info.nlink !== 1) throw Error('Invalid evidence file');
  const db = new DatabaseSync(file);
  try {
    if (info && db.prepare('PRAGMA application_id').get()?.application_id !== 0x45564431)
      throw Error('Not an evidence fixture');
    db.exec('PRAGMA synchronous=FULL; PRAGMA busy_timeout=3000');
    if (!info) db.exec(`BEGIN;
      PRAGMA application_id=0x45564431;
      CREATE TABLE objects(upload TEXT PRIMARY KEY, body TEXT, commitment TEXT) STRICT;
      CREATE TABLE manifests(upload TEXT PRIMARY KEY, record TEXT) STRICT;
      COMMIT;`);
    return db;
  } catch (err) { db.close(); throw err; }
}

type Bundle = ReturnType<typeof bundle>;
function put(db: DatabaseSync, { manifest: { upload, digest }, body }: Bundle) {
  db.prepare('INSERT INTO objects VALUES(?,?,?) ON CONFLICT DO NOTHING').run(upload, body, digest);
  const row = db.prepare('SELECT body, commitment FROM objects WHERE upload=?').get(upload);
  if (row?.body !== body || row.commitment !== digest) throw Error('Conflicting or damaged upload');
}

function commit(db: DatabaseSync, { manifest: { upload }, record }: Bundle) {
  db.prepare('INSERT INTO manifests VALUES(?,?) ON CONFLICT DO NOTHING').run(upload, record);
  if (db.prepare('SELECT record FROM manifests WHERE upload=?').get(upload)?.record !== record)
    throw Error('Conflicting manifest');
}

function verify(db: DatabaseSync, upload: string, rev: EvidenceRevision, digest: string) {
  const row = db.prepare('SELECT * FROM objects JOIN manifests USING(upload) WHERE upload=?').get(upload);
  if (!row || typeof row.body !== 'string' || row.commitment !== digest) throw Error('Missing or damaged evidence');
  const checked = bundle(upload, rev, JSON.parse(row.body));
  if (checked.manifest.digest !== digest || checked.record !== row.record || checked.body !== row.body)
    throw Error('Stale or damaged evidence');
  return checked;
}

export class EvidenceStore {
  private hub: DatabaseSync;
  private replica: DatabaseSync;

  constructor(hubPath: string, replicaPath: string, private authorize: Authorize) {
    this.hub = open(hubPath);
    try {
      const a = lstatSync(hubPath), b = lstatSync(replicaPath, { throwIfNoEntry: false });
      if (a.dev === b?.dev && a.ino === b.ino) throw Error('Separate evidence stores required');
      this.replica = open(replicaPath);
    } catch (err) { this.hub.close(); throw err; }
  }

  publish(principal: string, upload: string, revision: EvidenceRevision, data: Review) {
    const rev = revisionOf(revision);
    if (!this.authorize(principal, 'upload', rev)) throw Error('Upload denied');
    const result = bundle(upload, rev, data);
    put(this.replica, result);
    put(this.hub, result);
    commit(this.hub, result);
    commit(this.replica, result);
    return result.manifest;
  }

  read(principal: string, upload: string, revision: EvidenceRevision, digest: string): Review {
    const rev = revisionOf(revision);
    if (!this.authorize(principal, 'read', rev)) throw Error('Read denied');
    verify(this.replica, upload, rev, digest);
    return JSON.parse(verify(this.hub, upload, rev, digest).body);
  }

  // Trusted recovery after fencing the old hub. Never overwrite a conflict.
  restore(upload: string, revision: EvidenceRevision, digest: string) {
    const checked = verify(this.replica, upload, revisionOf(revision), digest);
    put(this.hub, checked);
    commit(this.hub, checked);
  }

  close() { this.hub.close(); this.replica.close(); }
}
