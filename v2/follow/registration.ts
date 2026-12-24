import type { DatabaseSync } from 'node:sqlite';
import { noLogins, type Logins } from './triage.js';
import { readBatch } from './batch.js';
import { hour, minute } from './budget.js';
import { readChecksEvidence } from './checks-gate.js';
import { mergeFreshnessMs } from './merge.js';
import { mergeFeedback, mergeOthers, type FollowStore, type Observation, type Ref } from './store.js';

type Lookup = Pick<Ref, 'repo' | 'number'>;
type Evidence = { ref: Ref; observation: Observation };

// Cache first observations separately. A preview, abandoned dialog or expired
// planning grant must never create a standalone follow or an unread event.
// Tracking only needs the PR's identity, which does not expire. Pass the time of
// a known gap so an earlier result cannot stand in for the lost PR.
export function lookup(db: DatabaseSync, ref: Lookup, checks: boolean, dry: boolean,
  tracking?: { after: number }): Evidence | undefined {
  if (!dry)
    db.exec(`CREATE TABLE IF NOT EXISTS pr_lookups(
    repo TEXT, number INTEGER, requested INTEGER NOT NULL, checks INTEGER NOT NULL,
    result TEXT, failed INTEGER, PRIMARY KEY(repo,number)) STRICT`);
  else if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='pr_lookups'").get()) return;
  const row = db.prepare('SELECT * FROM pr_lookups WHERE repo=? AND number=?').get(ref.repo, ref.number);
  const now = Date.now();
  if (row?.failed && now - Number(row.failed) < 5 * minute)
    throw Error('PR unavailable. Check repository access and reference before retrying.');
  if (row?.result) {
    const seen: Evidence = JSON.parse(String(row.result));
    if (
      now >= seen.observation.at &&
      (tracking ? seen.observation.at > tracking.after && !!seen.observation.base
        : now - seen.observation.at < mergeFreshnessMs) &&
      (!checks || seen.observation.checksEvidence)
    )
      return seen;
    if (checks && row.checks && now - seen.observation.at < minute)
      throw Error('Required check evidence unavailable. Retry later.');
  }
  if (!dry)
    db.prepare(
      `INSERT INTO pr_lookups VALUES(?,?,?,?,NULL,NULL)
    ON CONFLICT(repo,number) DO UPDATE SET checks=max(excluded.checks,checks),
    requested=CASE WHEN result IS NULL AND failed IS NULL THEN requested ELSE excluded.requested END,
    result=NULL, failed=NULL`,
    ).run(ref.repo, ref.number, now, Number(checks));
}

export async function acquireBatch(
  db: DatabaseSync,
  store: FollowStore,
  run: (args: string[]) => Promise<string>,
  allowCheck: boolean,
  logins: Logins = noLogins,
) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='pr_lookups'").get()) return false;
  // Keep a resolved identity for a tracking link that is finished later.
  db.prepare('DELETE FROM pr_lookups WHERE requested<? OR (result IS NULL AND requested<?)')
    .run(Date.now() - 24 * hour, Date.now() - hour);
  const rows = db
    .prepare(
      `SELECT * FROM pr_lookups WHERE result IS NULL AND failed IS NULL AND
    (checks=0 OR (? AND rowid=(SELECT rowid FROM pr_lookups WHERE checks=1 AND result IS NULL AND failed IS NULL ORDER BY requested,rowid LIMIT 1)))
    ORDER BY requested,rowid LIMIT 25`,
    )
    .all(Number(allowCheck));
  if (!rows.length) return false;
  const refs = rows.map((r) => ({ repo: String(r.repo), number: Number(r.number), repoId: 'unresolved' }));
  const batch = await readBatch(refs, run, (i, id) => {
    refs[i].repoId = id;
  }, logins);
  let checked = false;
  for (const [i, ref] of refs.entries()) {
    const hint = batch.items[i];
    let result: Evidence | undefined;
    if (hint) {
      const { comments, summary, updatedAt, fingerprint, others, feedback, unread, ...fields } = hint;
      const old = store.get(ref)?.observation;
      const observation: Observation = {
        ...fields,
        comments: comments ?? old?.comments ?? 'unknown',
        reviews: old?.reviews ?? 'unknown',
        ...summary,
        ...((old?.others || others) && { others: mergeOthers(old, others) }),
        feedback: mergeFeedback(old, feedback),
      };
      // The observer reads the bot's text on its next pass.
      if (observation.triage && unread) observation.triage.unread = true;
      if (rows[i].checks) {
        if (!allowCheck || checked) continue;
        checked = true;
        observation.checksEvidence = await readChecksEvidence(run, {
          ...ref,
          head: hint.head,
          base: hint.base,
          at: hint.at,
        });
      }
      result = { ref, observation };
    }
    db.prepare(
      'UPDATE pr_lookups SET result=?,failed=? WHERE repo=? AND number=? AND requested=? AND checks=?',
    ).run(
      result ? JSON.stringify(result) : null,
      result ? null : Date.now(),
      ref.repo,
      ref.number,
      rows[i].requested,
      rows[i].checks,
    );
  }
  return checked;
}
