import { validReviewEvidence, type ReviewEvidence } from './review-gate.js';
import { validChecksEvidence, type ChecksEvidence } from './checks-gate.js';
import { newFeedback, validApprovals, validLogins, validCount, validFailed, validLogin, validFeedback, type Approval, type Failed, type FeedbackRead, type Feedback } from './evidence.js';
import { validTriage, type Triage } from './triage.js';
import type { DatabaseSync } from 'node:sqlite';
import { parseReference } from './reference.js';

// Local GitHub observer. Identity survives repository renames. The caller
// verifies the repository ID and supplies fingerprints, never review bodies.
export type Key = { repoId: string; number: number };
export type Ref = Key & { repo: string };
export const reviewStates = ['PENDING', 'COMMENTED', 'APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'] as const;
export type ReviewState = typeof reviewStates[number];
export type Observation = {
  reviewEvidence?: ReviewEvidence;
  checksEvidence?: ChecksEvidence;
  draft?: boolean;
  base?: string; title?: string; merged?: boolean;
  // Null when GitHub no longer names one. Absent when it was never read.
  author?: string | null;
  approvals?: Approval[];
  changesRequested?: string[];
  reviewStates?: ReviewState[];
  reviewFingerprints?: string[];
  at: number; head: string; state: 'open' | 'closed' | 'merged';
  checks: string; reviews: string; comments: string;
  // Digests without the operator's own items, and the latest time in the
  // remaining comments. Absent when authorship was not read.
  others?: { comments?: string; reviews?: string; at?: number };
  // When the first observation could not read comments, the time it was made.
  commentsSince?: number;
  // Closed without a GitHub merge, but labelled Merged by the repository's bot.
  landed?: true;
  // Failing jobs, and the latest comments and reviews by author and link.
  failed?: Failed;
  // How many checks passed. Never news by itself. Absent in older records.
  passed?: number;
  // How many workflow runs wait for a maintainer's approval. Absent when unknown.
  awaiting?: number;
  triage?: Triage;
  // When Ledger first read this head, and last read another one.
  headSeen?: { at: number; after?: number };
  feedback?: FeedbackRead;
  // A longer discussion changed and its separate read is still to come.
  commentsDue?: true;
  // The earliest time the host observer plans to read this PR again.
  nextCheckAt?: number;
};
export type Followed = Ref & {
  own?: boolean;
  reopened?: boolean;
  changes?: string[];
  changedReviews?: ReviewState[];
  feedback?: Feedback[];
  standalone: boolean; tasks: string[]; active: boolean;
  observation: Observation | null; gapAt: number | null;
};
export type Change = {
  cursor: number; kind: 'follow' | 'unfollow' | 'observe' | 'gap' | 'reconnect'; record: Followed;
};

function natural(value: number) { return Number.isSafeInteger(value) && value >= 0; }
function id(value: string) { return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value); }
function keyOf({ repoId, number }: Key) {
  if (!id(repoId) || !natural(number) || !number) throw Error('Invalid PR identity');
  return repoId + '#' + number;
}
function decode(body: unknown): Followed { return JSON.parse(String(body)); }

// The first complete comment read is the baseline for a PR whose comments were
// never read, unless someone else commented after it was first observed.
// GitHub times have whole seconds. A tie stays news.
function baseline(old: Observation, next: Observation) {
  return old.comments === 'unknown' && old.commentsSince !== undefined && next.others?.comments !== undefined &&
    (next.others.at ?? -1) < Math.floor(old.commentsSince / 1000) * 1000;
}

// Only comments and reviews by the operator changed. A changed decision without
// a changed review, such as a dismissal policy, was not caused by them.
function ownActivity(old: Observation, next: Observation, changes: string[]) {
  return changes.length > 0 && changes.every(key => (key === 'comments' || key === 'reviews') &&
    old[key] !== next[key] && old.others?.[key] !== undefined && old.others[key] === next.others?.[key]);
}

// Earlier versions stored a cancelled run as a failure without naming a job.
function relabelled(old: Observation, next: Observation) {
  return old.head === next.head && ((!old.failed && ['FAILURE', 'ERROR'].includes(old.checks) && next.checks === 'CANCELLED') ||
    // and left out the runs that wait for approval.
    (old.awaiting === undefined && ['SUCCESS', 'unknown', 'EXPECTED'].includes(old.checks) && next.checks === 'ACTION_REQUIRED'));
}

// Enrich a pre-upgrade snapshot silently. Only compare draft flags known on both reads.
function differences(old: Observation, next: Observation) {
  const changes: string[] = (['head', 'state', 'checks', 'reviews', 'comments'] as const).filter(key =>
    old[key] !== next[key] || (key === 'state' && old.draft !== undefined && next.draft !== undefined &&
      old.draft !== next.draft)).filter(key =>
    key === 'comments' ? !baseline(old, next) : key !== 'checks' || !relabelled(old, next));
  if (old.base !== undefined && next.base !== undefined && old.base !== next.base) changes.push('base');
  if (!changes.includes('checks') &&
      JSON.stringify(old.checksEvidence?.required) !== JSON.stringify(next.checksEvidence?.required)) changes.push('checks');
  if (!changes.includes('reviews') &&
      JSON.stringify(old.reviewEvidence) !== JSON.stringify(next.reviewEvidence)) changes.push('reviews');
  return changes;
}

// A batch without a complete comment page keeps the comments from the last
// detail read. Their author digest and latest time stay with them.
export function mergeOthers(old: Observation | null | undefined, next: Observation['others']): Observation['others'] {
  return next?.comments === undefined
    ? { ...old?.others, ...(next?.reviews !== undefined && { reviews: next.reviews }) }
    : { reviews: old?.others?.reviews, ...next };
}

// A batch reads only the lists it could complete. Keep the others.
export function mergeFeedback(old: Observation | null | undefined, next: FeedbackRead = {}): FeedbackRead {
  return { ...old?.feedback, ...(next.comments && { comments: next.comments }), ...(next.reviews && { reviews: next.reviews }) };
}

// The change cursor is also the inbox identity, even for a PR linked to multiple tasks.
const inboxSource = `FROM github_changes c
  LEFT JOIN github_reads r ON r.reader=? AND r.cursor=c.cursor
  WHERE c.kind IN ('observe','gap','reconnect')`;

export class FollowStore {
  constructor(private readonly db: DatabaseSync, provision = true) {
    if (!provision) return;
    db.exec(`
      CREATE TABLE IF NOT EXISTS github_follows (id TEXT PRIMARY KEY, body TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS github_changes (
        cursor INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, body TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS github_reads (
        reader TEXT NOT NULL, cursor INTEGER NOT NULL REFERENCES github_changes(cursor),
        PRIMARY KEY(reader, cursor)
      ) STRICT;
    `);
  }

  get(key: Key): Followed | undefined {
    const row = this.db.prepare('SELECT body FROM github_follows WHERE id=?').get(keyOf(key));
    return row && decode(row.body);
  }

  // When Ledger saw a pull request or issue end. Undefined when it had already
  // ended at the first read, because the real time is then unknown.
  endedAt({ repoId, number }: Key): number | undefined {
    const row = this.db.prepare(`SELECT coalesce(json_extract(body,'$.observation.at'), json_extract(body,'$.at')) AS at
      FROM github_changes WHERE json_extract(body,'$.number')=? AND json_extract(body,'$.repoId')=? AND CASE kind
        WHEN 'issue' THEN EXISTS (SELECT 1 FROM json_each(body,'$.changes') WHERE value='closed')
        ELSE json_extract(body,'$.observation.state')<>'open' AND EXISTS (SELECT 1 FROM json_each(body,'$.changes') WHERE value='state')
        END ORDER BY cursor DESC LIMIT 1`).get(number, repoId);
    return row && Number(row.at);
  }

  cursor() {
    return Number(this.db.prepare('SELECT COALESCE(MAX(cursor),0) AS last FROM github_changes').get()!.last);
  }

  list() {
    return this.db.prepare('SELECT body FROM github_follows ORDER BY id').all()
      .map(row => decode(row.body)).filter(record => record.active);
  }

  changes(after = 0, limit = 100) {
    if (!natural(after) || !natural(limit) || limit < 1 || limit > 1000) throw Error('Invalid change window');
    const events: Change[] = this.db.prepare(
      "SELECT * FROM github_changes WHERE kind!='issue' AND cursor>? ORDER BY cursor LIMIT ?"
    ).all(after, limit).map(row => ({
      cursor: Number(row.cursor), kind: row.kind as Change['kind'], record: decode(row.body),
    }));
    return { cursor: events.at(-1)?.cursor ?? after, events };
  }

  unread(reader: string) {
    if (!id(reader)) throw Error('Invalid reader');
    const row = this.db.prepare(`SELECT count(*) AS unread ${inboxSource} AND r.cursor IS NULL`).get(reader)!;
    return { unread: Number(row.unread) };
  }

  inbox(reader: string, after = 0, limit = 100) {
    if (!id(reader) || !natural(after) || !natural(limit) || limit < 1 || limit > 100)
      throw Error('Invalid inbox window');
    const items = this.db.prepare(`SELECT c.cursor,c.kind,c.body ${inboxSource}
      AND r.cursor IS NULL AND c.cursor>? ORDER BY c.cursor LIMIT ?`).all(reader, after, limit).map(row => {
      const { repo, number, tasks, standalone, observation, gapAt } = decode(row.body);
      const { url } = parseReference(repo + '#' + number);
      return { cursor: Number(row.cursor), kind: String(row.kind), url, standalone, tasks,
        at: gapAt ?? observation?.at };
    });
    return { cursor: items.at(-1)?.cursor ?? after, items };
  }

  item(reader: string, cursor: number) {
    if (!id(reader) || !natural(cursor) || !cursor) throw Error('Invalid inbox item');
    const row = this.db.prepare(`SELECT c.kind,c.body,r.cursor AS seen ${inboxSource} AND c.cursor=?`)
      .get(reader, cursor);
    if (!row) throw Error('Unknown inbox item');
    const record = decode(row.body);
    const { url } = parseReference(record.repo + '#' + record.number);
    return { cursor, kind: String(row.kind), read: row.seen !== null, url, record };
  }

  markRead(reader: string, cursor: number) {
    this.item(reader, cursor);
    this.db.prepare('INSERT INTO github_reads VALUES (?,?) ON CONFLICT DO NOTHING').run(reader, cursor);
    return { cursor, read: true };
  }

  // Serialize read/modify/write across CLI processes. A freshness update
  // changes the projection without creating a new inbox item.
  private update(key: Key, edit: (current: Followed) => Change['kind'] | undefined, initial?: Followed) {
    const identity = keyOf(key);
    const nested = this.db.isTransaction;
    this.db.exec(nested ? 'SAVEPOINT follow_update' : 'BEGIN IMMEDIATE');
    try {
      const record = this.get(key) ?? initial;
      if (!record) throw Error('Unknown PR');
      const before = JSON.stringify(record);
      const kind = edit(record);
      const body = JSON.stringify(record);
      if (body !== before) {
        this.db.prepare('INSERT INTO github_follows VALUES (?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body')
          .run(identity, body);
        if (kind) {
          const old = decode(before).observation;
          const next = record.observation;
          const changes = (kind === 'observe' || kind === 'reconnect') && old && next
            ? differences(old, next) : undefined;
          const previous = old?.reviewFingerprints;
          const current = next?.reviewFingerprints;
          const changedReviews = changes?.includes('reviews') && previous && current
            ? next?.reviewStates?.filter((_, i) => !previous.includes(current[i])) : undefined;
          // Name what this event added. The rolling lists stay on the PR itself.
          const added = old && next && changes?.some(key => key === 'comments' || key === 'reviews')
            ? newFeedback(old.feedback, next.feedback, old.at) : [];
          const observation = next && { ...next, feedback: undefined, triage: undefined, headSeen: undefined, commentsDue: undefined, nextCheckAt: undefined };
          this.db.prepare('INSERT INTO github_changes(kind,body) VALUES (?,?)')
            .run(kind, JSON.stringify({ ...record, observation, changes, changedReviews, ...(added.length && { feedback: added }),
              ...(kind === 'observe' && old && next && changes && ownActivity(old, next, changes) && { own: true }),
              ...(old?.state === 'closed' && next?.state === 'open' && { reopened: true }) }));
        }
      }
      this.db.exec(nested ? 'RELEASE follow_update' : 'COMMIT');
      return record;
    } catch (error) {
      this.db.exec(nested ? 'ROLLBACK TO follow_update; RELEASE follow_update' : 'ROLLBACK');
      throw error;
    }
  }

  // Registration has no independent subscription. The planning links alone
  // determine eligibility, including after interrupted cross-store writes.
  register(ref: Ref, observation: Observation) {
    this.update(ref, record => {
      if (record.active) return;
      record.active = true;
      return 'follow';
    }, { ...ref, standalone:false, tasks:[], active:false, observation:null, gapAt:null });
    return this.observe(ref,observation);
  }

  follow({ repoId, number, repo }: Ref, task?: string) {
    if (typeof repo !== 'string' || (task !== undefined && !id(task))) throw Error('Invalid follow');
    const canonical = parseReference(repo + '#' + number);
    if (canonical.repo !== repo.toLowerCase()) throw Error('Invalid repository slug');
    const key = { repoId, number };
    return this.update(key, record => {
      record.repo = repo.toLowerCase();
      if (task === undefined) record.standalone = true;
      else if (!record.tasks.includes(task)) record.tasks.push(task);
      record.active = true;
      return 'follow';
    }, { ...key, repo, standalone: false, tasks: [], active: false, observation: null, gapAt: null });
  }

  unfollow(key: Key, task?: string) {
    if (task !== undefined && !id(task)) throw Error('Invalid task');
    return this.update(key, record => {
      if (task === undefined) record.standalone = false;
      record.tasks = task === undefined ? [] : record.tasks.filter(t => t !== task);
      record.active = record.standalone || record.tasks.length > 0;
      return 'unfollow';
    });
  }

  gap(key: Key, at: number) {
    if (!natural(at)) throw Error('Invalid timestamp');
    return this.update(key, record => {
      if (!record.active) throw Error('Inactive PR');
      if (at <= (record.observation?.at ?? -1)) return;
      const newGap = record.gapAt === null;
      record.gapAt = Math.max(at, record.gapAt ?? -1);
      return newGap ? 'gap' : undefined;
    });
  }

  observe(key: Key & { repo?: string }, input: Observation) {
    const { at, head, state, checks, reviews, comments, draft, merged, title, base, reviewStates: states, reviewFingerprints: prints, others } = input;
    if ((input.reviewEvidence !== undefined && !validReviewEvidence(input.reviewEvidence)) ||
        (input.checksEvidence !== undefined && !validChecksEvidence(input.checksEvidence)) ||
        (merged !== undefined && merged !== (state === 'merged')) ||
        (base !== undefined && (typeof base !== 'string' || !base || /[\x00-\x20\x7f]/.test(base))) ||
        (title !== undefined && typeof title !== 'string') ||
        (input.author !== undefined && input.author !== null && !validLogin(input.author)) ||
        (input.approvals !== undefined && !validApprovals(input.approvals)) ||
        (input.changesRequested !== undefined && !validLogins(input.changesRequested)) ||
        (draft !== undefined && typeof draft !== 'boolean') ||
        (states !== undefined && (!Array.isArray(states) || states.length > 100 ||
          !Array.from(states).every(state => reviewStates.includes(state)))) ||
        (prints !== undefined && (!Array.isArray(prints) || prints.length !== states?.length ||
          !Array.from(prints).every(p => typeof p === 'string' && /^[a-f0-9]{64}$/.test(p)))))
      throw Error('Invalid PR metadata');
    if (others !== undefined && (!others || typeof others !== 'object' || Object.entries(others).some(([key, value]) =>
        value !== undefined && (key === 'at' ? !natural(value as number) :
          !['comments', 'reviews'].includes(key) || typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)))))
      throw Error('Invalid PR metadata');
    if ((input.failed !== undefined && !validFailed(input.failed)) ||
        (input.passed !== undefined && !validCount(input.passed)) ||
        (input.awaiting !== undefined && !validCount(input.awaiting)) ||
        (input.triage !== undefined && !validTriage(input.triage)) ||
        (input.feedback !== undefined && !validFeedback(input.feedback)) ||
        (input.nextCheckAt !== undefined && !natural(input.nextCheckAt)))
      throw Error('Invalid PR metadata');
    if (!natural(at) || !['open', 'closed', 'merged'].includes(state) ||
        ![head, checks, reviews, comments].every(s => typeof s === 'string' && /^[!-~]{1,256}$/.test(s)))
      throw Error('Invalid PR observation');
    return this.update(key, record => {
      if (!record.active) throw Error('Inactive PR');
      const old = record.observation;
      if (at <= (record.gapAt ?? -1) || (old && at < old.at)) return;
      // An authenticated refresh can resolve an old repository slug to a
      // new one. Advance the display/lookup name with the same snapshot.
      if (key.repo !== undefined && (!old || at > old.at)) {
        if (typeof key.repo !== 'string') throw Error('Invalid repository slug');
        record.repo = parseReference(key.repo + '#' + key.number).repo;
      }
      const next: Observation = { at, head, state, checks, reviews, comments };
      if (input.reviewEvidence) next.reviewEvidence = input.reviewEvidence;
      if (input.checksEvidence) next.checksEvidence = input.checksEvidence;
      if (draft !== undefined) next.draft = draft;
      if (base !== undefined) next.base = base;
      if (title !== undefined) next.title = title;
      const author = input.author === undefined ? old?.author : input.author;
      if (author !== undefined) next.author = author;
      if (input.approvals) next.approvals = input.approvals;
      if (input.changesRequested) next.changesRequested = input.changesRequested;
      if (merged !== undefined) next.merged = merged;
      if (input.landed && state === 'closed') next.landed = true;
      if (states) next.reviewStates = states;
      if (prints) next.reviewFingerprints = prints;
      if (others) next.others = others;
      if (input.failed) next.failed = input.failed;
      if (input.passed !== undefined) next.passed = input.passed;
      if (input.awaiting !== undefined) next.awaiting = input.awaiting;
      const triage = input.triage ?? old?.triage;
      if (triage) next.triage = triage;
      if (triage || old?.headSeen) next.headSeen = !old ? { at } : old.head === head ? old.headSeen ?? { at } : { at, after: old.at };
      if (input.feedback) next.feedback = input.feedback;
      if (input.commentsDue) next.commentsDue = true;
      if (input.nextCheckAt !== undefined) next.nextCheckAt = input.nextCheckAt;
      if (comments === 'unknown') {
        const since = old ? old.commentsSince : at;
        if (since !== undefined) next.commentsSince = since;
      }
      const changed = !old || differences(old, next).length > 0;
      if (old && old.at === at && changed) throw Error('Conflicting observations at the same time');
      if (old?.state === 'merged' && state !== 'merged') throw Error('Cannot reopen a merged PR');
      record.observation = next;
      if (record.gapAt !== null) {
        record.gapAt = null;
        return 'reconnect';
      }
      return changed ? 'observe' : undefined;
    });
  }
}
