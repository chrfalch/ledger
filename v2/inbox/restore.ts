import type { DatabaseSync } from 'node:sqlite';
import { hubIsFrozen, hubOwner, restoreMarker, type Message } from './hub.js';
import type { Mailbox, ReceiverEvidence } from './mailbox.js';
import { checkLabel, day, encode, transaction, type Address, type Note, type Status } from './note.js';

// Mark a disposable copy while it is offline, before handing it to any Hub.
export function freezeHubForRestore(db: DatabaseSync) {
  transaction(db, () => {
    if (db.prepare('SELECT owner FROM inbox_fixture').get()?.owner !== hubOwner) {
      throw new Error('Wrong hub fixture');
    }
    db.exec(`CREATE TABLE IF NOT EXISTS ${restoreMarker} (frozen INTEGER) STRICT`);
  });
}

type Sent = { sender: string; note: Note; acceptance: Status | null };

// The caller has stopped the old hub and workers and verified that these are
// the current enrollment set and the original, intact mailbox files.
export function reconcileHubRestore(db: DatabaseSync, enrollments: readonly Address[], mailboxes: readonly Mailbox[]) {
  const evidence = mailboxes.map(mailbox => mailbox.restoreEvidence());
  transaction(db, () => {
    if (!hubIsFrozen(db)) throw new Error('Hub is not frozen for restore');
    const active = db.prepare('SELECT installation, host FROM directory WHERE active = 1').all();
    const roster = new Map(enrollments.map(({ installation, host }) => [installation, host]));
    if (roster.size !== enrollments.length || roster.size !== active.length ||
        active.some(row => roster.get(String(row.installation)) !== row.host)) {
      throw new Error('Enrollment differs from the snapshot');
    }

    const sent = new Map<string, Sent>();
    const received = new Map<string, ReceiverEvidence>();
    const seen = new Set<string>();
    for (const { address, outbox, journal } of evidence) {
      const { installation, host } = address;
      if (roster.get(installation) !== host || seen.has(installation)) {
        throw new Error(`Conflicting mailbox evidence for ${installation}`);
      }
      seen.add(installation);
      for (const { note, acceptance } of outbox) {
        if (note.from.host !== host || sent.has(note.id)) {
          throw new Error(`Conflicting sender evidence for ${note.id}`);
        }
        sent.set(note.id, { sender: installation, note, acceptance });
      }
      for (const entry of journal) {
        if (entry.installation !== installation || received.has(entry.id)) {
          throw new Error(`Conflicting receiver evidence for ${entry.id}`);
        }
        received.set(entry.id, entry);
      }
    }
    if (seen.size !== roster.size) throw new Error('Missing mailbox evidence');

    const snapshot = new Map((db.prepare('SELECT * FROM messages').all() as Message[])
      .map(row => [row.id, row]));
    for (const id of [...snapshot.keys(), ...received.keys()]) {
      if (!sent.has(id)) throw new Error(`Missing sender evidence for ${id}`);
    }

    const save = db.prepare(`INSERT INTO messages
      (id, digest, body, sender, installation, acceptedAt, expiresAt, state, token)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET state = excluded.state, body = excluded.body, token = excluded.token`);
    for (const [id, request] of sent) {
      const address = request.note.to;
      if (roster.get(address.installation) !== address.host) {
        throw new Error(`Recipient enrollment changed for ${id}`);
      }
      const row = reconcileMessage(request, snapshot.get(id), received.get(id));
      save.run(id, row.digest, row.body, row.sender, row.installation, row.acceptedAt, row.expiresAt, row.state, row.token);
    }
    db.exec(`DROP TABLE ${restoreMarker}`);
  });
}

function reconcileMessage({ sender, note, acceptance }: Sent, snapshot?: Message, entry?: ReceiverEvidence): Message {
  const { id, to: { installation } } = note;
  const { body, digest } = encode(note);
  const accepted = acceptance ?? snapshot;
  if (!accepted) throw new Error(`Uncertain acceptance for ${id}`);
  const { acceptedAt, expiresAt } = accepted;
  if (!Number.isSafeInteger(acceptedAt) || !Number.isSafeInteger(expiresAt) || expiresAt !== acceptedAt + day) {
    throw new Error(`Invalid acceptance timestamps for ${id}`);
  }
  for (const status of [acceptance, snapshot]) {
    if (status && (status.id !== id || status.digest !== digest ||
        status.acceptedAt !== acceptedAt || status.expiresAt !== expiresAt)) {
      throw new Error(`Conflicting acceptance for ${id}`);
    }
  }
  if (snapshot && (snapshot.sender !== sender || snapshot.installation !== installation ||
      (snapshot.body !== null && snapshot.body !== body))) {
    throw new Error(`Conflicting snapshot binding for ${id}`);
  }

  const snapshotToken = snapshot?.token ?? null;
  const token = entry?.token ?? snapshotToken;
  if (entry && (entry.body !== body || entry.digest !== digest || entry.installation !== installation ||
      (entry.token !== null && (entry.expiresAt !== expiresAt ||
        (snapshotToken !== null && entry.token !== snapshotToken))) ||
      entry.inboxBody !== (entry.outcome === 'delivered' ? body : null))) {
    throw new Error(`Conflicting receiver evidence for ${id}`);
  }
  if (token !== null && !entry) throw new Error(`Missing receiver journal for ${id}`);
  if (entry && !token) throw new Error(`Uncertain grant for ${id}`);
  if (token !== null) checkLabel(token);

  const expired = acceptance?.state === 'expired' || snapshot?.state === 'expired';
  const state = entry?.outcome ?? (token ? 'unknown' : expired ? 'expired' : 'queued');
  for (const status of [acceptance, snapshot]) {
    if (!status || status.state === 'queued' || status.state === state) continue;
    if ((status.state === 'attempting' || status.state === 'unknown') && token) continue;
    throw new Error(`Conflicting or incomplete outcome evidence for ${id}`);
  }

  return {
    id, digest, sender, installation, acceptedAt, expiresAt, state, token,
    body: state === 'queued' || state === 'unknown' ? body : null,
  };
}
