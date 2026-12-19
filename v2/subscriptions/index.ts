import type { DatabaseSync } from 'node:sqlite';
import { pickSubscription, type Binding, type Pool, type Reservation, type Subscription,
  type SubscriptionRequest } from './pick.js';

export type { Binding, Reservation, Subscription, SubscriptionRequest } from './pick.js';

function identifiers(...values: string[]) {
  if (values.some(v => typeof v !== 'string' || !v.trim() || v.includes('\0') ||
      Buffer.from(v).toString() !== v)) throw Error('Invalid subscription identifier');
}

// The execution journal owns the outer transaction during admission. In
// particular, a failed handoff must undo its release even if the caller catches it.
function write<T>(db: DatabaseSync, work: () => T): T {
  const nested = db.isTransaction;
  db.exec(nested ? 'SAVEPOINT subscription_write' : 'BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec(nested ? 'RELEASE subscription_write' : 'COMMIT');
    return result;
  } catch (error) {
    if (db.isTransaction !== false) db.exec(nested
      ? 'ROLLBACK TO subscription_write; RELEASE subscription_write' : 'ROLLBACK');
    throw error;
  }
}

export class SubscriptionRegistry {
  constructor(private readonly db: DatabaseSync) {}

  // Explicit setup only, on the disposable authority's own database.
  static create(db: DatabaseSync) {
    write(db, () => db.exec(`
      CREATE TABLE subscription_accounts (
        ordinal INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, provider TEXT NOT NULL,
        slots INTEGER NOT NULL CHECK(slots > 0), UNIQUE(id, provider)
      ) STRICT;
      CREATE TABLE subscription_bindings (
        ordinal INTEGER PRIMARY KEY, machine TEXT NOT NULL, instance TEXT NOT NULL,
        subscription TEXT NOT NULL, provider TEXT NOT NULL, UNIQUE(machine, instance),
        FOREIGN KEY(subscription, provider) REFERENCES subscription_accounts(id, provider)
      ) STRICT;
      CREATE TABLE subscription_usage (
        at INTEGER NOT NULL, subscription TEXT NOT NULL REFERENCES subscription_accounts(id),
        remaining REAL NOT NULL CHECK(remaining BETWEEN 0 AND 100), PRIMARY KEY(at, subscription)
      ) STRICT;
      CREATE TABLE subscription_pins (
        session TEXT PRIMARY KEY, machine TEXT NOT NULL, instance TEXT NOT NULL,
        subscription TEXT NOT NULL, provider TEXT NOT NULL,
        released INTEGER NOT NULL DEFAULT 0 CHECK(released IN (0,1))
      ) STRICT;
      CREATE INDEX subscription_active ON subscription_pins(session) WHERE released=0;
    `));
    return new SubscriptionRegistry(db);
  }

  register({ id, provider, slots }: Subscription) {
    identifiers(id, provider);
    if (!Number.isSafeInteger(slots) || slots < 1) throw Error('Invalid subscription capacity');
    this.db.prepare('INSERT INTO subscription_accounts(id, provider, slots) VALUES (?, ?, ?)')
      .run(id, provider, slots);
  }

  bind({ machine, instance, subscription, provider }: Binding) {
    identifiers(machine, instance, subscription, provider);
    const result = this.db.prepare(`INSERT INTO subscription_bindings(machine, instance, subscription, provider)
      SELECT ?, ?, id, provider FROM subscription_accounts WHERE id=? AND provider=?`)
      .run(machine, instance, subscription, provider);
    if (!result.changes) throw Error('Unknown subscription or provider');
  }

  report({ machine, instance, subscription, provider, at, remaining }: Binding & {
    at: number; remaining: number;
  }, now: number) {
    identifiers(machine, instance, subscription, provider);
    if (!Number.isSafeInteger(now) || !Number.isSafeInteger(at) || at < 0 || at > now ||
        !Number.isFinite(remaining) || remaining < 0 || remaining > 100)
      throw Error('Invalid subscription report');
    // Merge simultaneous observations. A later increase cannot erase a fresh hold.
    const result = this.db.prepare(`INSERT INTO subscription_usage(at, subscription, remaining)
      SELECT ?, subscription, ? FROM subscription_bindings
      WHERE machine=? AND instance=? AND subscription=? AND provider=?
      ON CONFLICT(at, subscription) DO UPDATE SET remaining=min(remaining, excluded.remaining)`)
      .run(at, remaining, machine, instance, subscription, provider);
    if (!result.changes) throw Error('Unverified subscription binding');
  }

  reserve({ machine, provider, session, now, maxAgeMs }: SubscriptionRequest) {
    identifiers(machine, provider, session);
    if (!Number.isSafeInteger(now) || now < 0 || !Number.isSafeInteger(maxAgeMs) || maxAgeMs < 0)
      throw Error('Invalid subscription clock');
    return write(this.db, () => {
      if (this.db.prepare('SELECT 1 FROM subscription_pins WHERE session=? AND released=1').get(session))
        return { kind: 'blocked', reason: 'Session already released' } as const;
      const snapshot = {
        subscriptions: this.db.prepare('SELECT id, provider, slots FROM subscription_accounts ORDER BY ordinal').all(),
        bindings: this.db.prepare(`SELECT machine, instance, subscription, provider
          FROM subscription_bindings WHERE machine=? AND provider=? ORDER BY ordinal`).all(machine, provider),
        reservations: this.db.prepare(`SELECT session, machine, instance, subscription, provider
          FROM subscription_pins WHERE released=0`).all(),
        reports: this.db.prepare(`SELECT at, subscription, remaining FROM subscription_usage
          WHERE at BETWEEN ? AND ?`).all(now - maxAgeMs, now),
      } as unknown as Pool;
      const pick = pickSubscription(snapshot, { machine, provider, session, now, maxAgeMs });
      if (pick.kind === 'blocked') return pick;
      const { instance, subscription } = pick;
      const pin = { machine, provider, session, instance, subscription };
      if (pick.kind === 'pinned') return { kind: 'pinned', pin } as const;
      this.db.prepare(`INSERT INTO subscription_pins(session, machine, instance, subscription, provider)
        VALUES (?, ?, ?, ?, ?)`).run(session, machine, instance, subscription, provider);
      return { kind: 'reserved', pin } as const;
    });
  }

  // First admission only. Replays must come from the execution journal.
  reserveNew(request: SubscriptionRequest) {
    const result = this.reserve(request);
    if (result.kind === 'blocked') throw Error(result.reason);
    if (result.kind === 'pinned') throw Error('Session already pinned');
    return result.pin;
  }

  // Read-only check for an assignment that the target has independently verified.
  isPinned({ session, machine, instance, subscription, provider }: Reservation) {
    identifiers(session, machine, instance, subscription, provider);
    return !!this.db.prepare(`SELECT 1 FROM subscription_pins
      JOIN subscription_bindings USING(machine, instance, subscription, provider)
      WHERE released=0 AND session=? AND machine=? AND instance=? AND subscription=? AND provider=?`)
      .get(session, machine, instance, subscription, provider);
  }

  // A replay may identify a pin after its quota disappeared. Only a fresh
  // observation of the actual target and a positive quota permit pickup.
  readyForPickup(pin: Reservation, observed: Binding | undefined, now: number, maxAgeMs: number) {
    if (!observed || observed.machine !== pin.machine || observed.provider !== pin.provider ||
        observed.instance !== pin.instance || observed.subscription !== pin.subscription ||
        !Number.isSafeInteger(now) || now < 0 || !Number.isSafeInteger(maxAgeMs) || maxAgeMs < 0 ||
        !this.isPinned(pin)) return false;
    const row = this.db.prepare(`SELECT min(remaining) AS remaining FROM subscription_usage
      WHERE subscription=? AND at BETWEEN ? AND ?`).get(pin.subscription, now - maxAgeMs, now);
    return typeof row?.remaining === 'number' && row.remaining > 0;
  }

  release({ session, machine, instance, subscription, provider }: Reservation) {
    identifiers(session, machine, instance, subscription, provider);
    return !!this.db.prepare(`UPDATE subscription_pins SET released=1 WHERE released=0
      AND session=? AND machine=? AND instance=? AND subscription=? AND provider=?`)
      .run(session, machine, instance, subscription, provider).changes;
  }

  // The trusted caller verifies the stopped session and exact replacement
  // under the same transaction. A missing or asynchronous verdict fails closed.
  rebalance(previous: Reservation, next: SubscriptionRequest,
    verifyHandoff: (from: Readonly<Reservation>, to: Readonly<Reservation>) => boolean) {
    return write(this.db, () => {
      if (!this.release(previous)) throw Error('No matching active subscription pin');
      const replacement = this.reserveNew(next);
      if (typeof verifyHandoff !== 'function' ||
          verifyHandoff(Object.freeze({ ...previous }), Object.freeze({ ...replacement })) !== true)
        throw Error('Handoff not authorised');
      return replacement;
    });
  }
}
