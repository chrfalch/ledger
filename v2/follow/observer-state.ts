import { DatabaseSync } from 'node:sqlite';
import { realpathSync } from 'node:fs';
import type { Budget } from './budget.js';
import type { Slot } from './scope.js';

type State = { slots: Record<string, Slot>; budget: Budget };
const empty = (): State => ({ slots: {}, budget: { calls: [], pause: 0, failures: 0 } });

// Keep the lock separate so a crash still leaves a committed cost reservation.
export async function withObserverState<T>(
  inbox: string,
  work: (state: State, persist: () => void) => Promise<T>,
) {
  const prefix = realpathSync(inbox) + '.observer';
  const lock = new DatabaseSync(prefix + '.lock');
  try {
    lock.exec('BEGIN IMMEDIATE');
    const stateDb = new DatabaseSync(prefix + '.sqlite');
    try {
      stateDb.exec('CREATE TABLE IF NOT EXISTS observer (id INTEGER PRIMARY KEY, body TEXT NOT NULL)');
      const row = stateDb.prepare('SELECT body FROM observer WHERE id=1').get();
      const state: State = row ? JSON.parse(String(row.body)) : empty();
      const persist = () =>
        stateDb.prepare('INSERT OR REPLACE INTO observer VALUES (1,?)').run(JSON.stringify(state));
      return await work(state, persist);
    } finally {
      stateDb.close();
    }
  } finally {
    lock.close();
  }
}
