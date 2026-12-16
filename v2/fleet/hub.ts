import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Fleet } from '../server/fleet.js';

export class Rejected extends Error {
  constructor(readonly status: number) { super('Heartbeat rejected'); }
}

const fields = new Set(['machine', 'installation', 'sequence', 'sentAt', 'capabilities',
  'runningTasks', 'subscriptionRemaining']);

function isMachine(value: unknown) {
  return value === 'm5-1' || value === 'm5-2';
}

function integer(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function heartbeat(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => !fields.has(key))) throw new Rejected(400);
  const { machine, installation, sequence, sentAt, capabilities = [],
    runningTasks = null, subscriptionRemaining = null } = value as Record<string, unknown>;
  if (!isMachine(machine) || typeof installation !== 'string' ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(installation) ||
      !integer(sequence) || sequence === 0 || !integer(sentAt) ||
      !Array.isArray(capabilities) || capabilities.length > 16 ||
      !capabilities.every(item => typeof item === 'string' && /^[A-Za-z][A-Za-z0-9._ -]{0,47}$/.test(item)) ||
      new Set(capabilities).size !== capabilities.length ||
      !(runningTasks === null || (integer(runningTasks) && runningTasks <= 10000)) ||
      !(subscriptionRemaining === null || (typeof subscriptionRemaining === 'number' &&
        subscriptionRemaining >= 0 && subscriptionRemaining <= 100))) throw new Rejected(400);
  return { machine, installation, sequence, sentAt, capabilities, runningTasks, subscriptionRemaining };
}

function digest(token: string) {
  return createHash('sha256').update(token).digest('hex');
}

// One current installation and one high-water mark per machine. Re-enrollment
// always generates a new identity and credential, even after a lost disk.
export class HeartbeatHub {
  constructor(private db: DatabaseSync, private now = Date.now) {
    db.exec(`PRAGMA busy_timeout = 1000;
      CREATE TABLE IF NOT EXISTS heartbeat_v1 (
        machine TEXT PRIMARY KEY CHECK (machine IN ('m5-1', 'm5-2')),
        installation TEXT UNIQUE NOT NULL, login TEXT NOT NULL, tokenHash TEXT UNIQUE NOT NULL,
        expiresAt INTEGER NOT NULL, sequence INTEGER NOT NULL DEFAULT 0,
        report TEXT, receivedAt INTEGER
      ) STRICT`);
  }

  enroll(machine: string, login: string, ttlSeconds: number) {
    if (!isMachine(machine) || !/^[!-~]{1,254}$/.test(login) ||
        !integer(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > 86400) throw Error('Invalid enrollment');
    const installation = randomUUID();
    const token = randomBytes(32).toString('hex');
    const expiresAt = this.now() + ttlSeconds * 1000;
    this.db.prepare(`INSERT INTO heartbeat_v1 (machine, installation, login, tokenHash, expiresAt)
      VALUES (?, ?, ?, ?, ?)`).run(machine, installation, login, digest(token), expiresAt);
    return { machine, installation, token, expiresAt };
  }

  revoke(installation: string) {
    return this.db.prepare('DELETE FROM heartbeat_v1 WHERE installation = ?').run(installation).changes === 1;
  }

  private authorize(login: string, token: string, now: number) {
    const row = this.db.prepare('SELECT * FROM heartbeat_v1 WHERE tokenHash = ?').get(digest(token));
    if (!row) throw new Rejected(401);
    if (row.login !== login || Number(row.expiresAt) <= now) throw new Rejected(403);
    return row;
  }

  preflight(login: string, token: string) {
    this.authorize(login, token, this.now());
  }

  accept(login: string, token: string, value: unknown) {
    const report = heartbeat(value);
    const { machine, installation, sequence, sentAt } = report;
    const encoded = JSON.stringify(report);
    // Serialize the final authorization and receipt with local revocation.
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const now = this.now();
      const row = this.authorize(login, token, now);
      if (row.machine !== machine || row.installation !== installation) throw new Rejected(403);
      if (Math.abs(sentAt - now) > 30_000 || sequence < Number(row.sequence) ||
          (sequence === row.sequence && row.report !== encoded)) throw new Rejected(409);
      const retry = sequence === row.sequence;
      if (!retry) {
        this.db.prepare(`UPDATE heartbeat_v1 SET sequence = ?, receivedAt = ?, report = ?
          WHERE installation = ?`).run(sequence, now, encoded, installation);
      }
      this.db.exec('COMMIT');
      return { machine, sequence, receivedAt: retry ? Number(row.receivedAt) : now };
    } catch (error) {
      if (this.db.isTransaction !== false) this.db.exec('ROLLBACK');
      throw error;
    }
  }

  machines(): Fleet['machines'] {
    const now = this.now();
    const rows = this.db.prepare(`SELECT machine, receivedAt, report FROM heartbeat_v1
      WHERE expiresAt > ? AND receivedAt IS NOT NULL ORDER BY machine`).all(now);
    return rows.map(row => {
      const lastSeen = Number(row.receivedAt);
      const { capabilities, runningTasks, subscriptionRemaining } = heartbeat(JSON.parse(String(row.report)));
      const stale = now - lastSeen > 60_000;
      return { id: String(row.machine), lastSeen, capabilities: stale ? [] : capabilities,
        runningTasks: stale ? null : runningTasks, subscriptionRemaining: stale ? null : subscriptionRemaining };
    });
  }
}
