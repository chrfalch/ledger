import type { DatabaseSync } from 'node:sqlite';
import type { PlanningStore } from '../core/planning.js';
import { digest } from './preview.js';
import { SetUps } from './setup.js';

type Subject = {
  kind: 'pr' | 'issue';
  number: number;
  taskId?: string;
  runTaskId?: string;
  runId?: string;
  head?: string;
};
type Header = {
  roundId: string;
  repoId: string;
  since: number;
  until: number;
  queue: Subject[];
};
export const stableScope = (operator: string, space: string, id: string) =>
  JSON.stringify([operator, space, 'github.com', id]);
const iso = (at: number) => new Date(at).toISOString();
/** The operator's latest answer for a PR, and the commit it was about. `outcome` says which yes it was: post, bot or close. */
export type Decision = { kind: string; outcome?: string | null; head: string | null; at: number };
type Query = { repo: string; pr?: number; issue?: number; roundId?: string; limit?: number; cursor?: string };

// Call mutators from the same planning transaction as the checkpoint and
// any task writes. Reads also work on unmigrated, read-only stores.
export class RoundLog {
  readonly setUps: SetUps;
  constructor(private db: DatabaseSync) { this.setUps = new SetUps(db); }
  private exists() {
    return !!this.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='round_sessions'").get();
  }
  /** Tables and writer guards. Call after a checkpoint was saved. */
  provision() {
    this.setUps.provision();
    this.db.exec(`
 CREATE TRIGGER IF NOT EXISTS guard_round_writer BEFORE INSERT ON on_call_rounds
 BEGIN SELECT ledger_review_writer(); END;
 CREATE TRIGGER IF NOT EXISTS guard_round_order BEFORE INSERT ON on_call_rounds
 BEGIN SELECT ledger_round_order(); END;
 CREATE TRIGGER IF NOT EXISTS guard_round_order_3 BEFORE INSERT ON on_call_rounds
 WHEN ledger_round_order() < 3 BEGIN SELECT RAISE(ABORT, 'A newer Ledger keeps these rounds'); END;
 CREATE TABLE IF NOT EXISTS round_sessions (
 seq INTEGER PRIMARY KEY, scope TEXT NOT NULL, roundId TEXT UNIQUE NOT NULL, repoId TEXT NOT NULL,
 since INTEGER NOT NULL, until INTEGER NOT NULL, startedAt INTEGER NOT NULL,
 definitionId TEXT, version INTEGER NOT NULL, status TEXT NOT NULL,
 prs INTEGER NOT NULL, issues INTEGER NOT NULL, handoffs INTEGER DEFAULT 0, events INTEGER DEFAULT 0
 ) STRICT;
 CREATE INDEX IF NOT EXISTS round_scope ON round_sessions(scope,startedAt DESC,roundId DESC);
 CREATE UNIQUE INDEX IF NOT EXISTS round_active ON round_sessions(scope) WHERE status='active';
 CREATE TABLE IF NOT EXISTS round_events (
 id INTEGER PRIMARY KEY, roundId TEXT NOT NULL, at INTEGER NOT NULL, kind TEXT NOT NULL,
 subjectKind TEXT, number INTEGER, taskId TEXT, runId TEXT, head TEXT, outcome TEXT
 ) STRICT;
 CREATE INDEX IF NOT EXISTS round_event_page ON round_events(roundId,id);
 CREATE INDEX IF NOT EXISTS round_subject ON round_events(subjectKind,number,roundId);
 `);
  }
  open(scope: string, r: Header, at: number, origin: 'open' | 'import' = 'open') {
    this.provision();
    const prs = r.queue.filter((i) => i.kind === 'pr').length;
    this.db
      .prepare(
        "INSERT INTO round_sessions(scope,roundId,repoId,since,until,startedAt,definitionId,version,status,prs,issues) VALUES(?,?,?,?,?,?,?,?,'active',?,?)",
      )
      .run(
        scope,
        r.roundId,
        r.repoId,
        r.since,
        r.until,
        at,
        // Rounds no longer start a saved workflow. Older ones keep theirs.
        null,
        0,
        prs,
        r.queue.length - prs,
      );
    this.append(r.roundId, at, origin);
    for (const i of r.queue) this.append(r.roundId, at, 'discover', i);
  }
  /** Close whatever round is still open here. Undecided pull requests live on in the checkpoint. */
  close(scope: string, at: number, outcome?: string) {
    const row = this.exists() && this.db.prepare("SELECT roundId FROM round_sessions WHERE scope=? AND status='active'").get(scope);
    if (row) this.append(String(row.roundId), at, 'finish', undefined, outcome);
  }
  /** The operator wants more after the summary. Only the latest round can go on. */
  reopen(roundId: string) {
    this.db.prepare("UPDATE round_sessions SET status='active' WHERE roundId=?").run(roundId);
  }
  append(roundId: string, at: number, kind: string, i?: Subject, outcome?: string) {
    const closure = kind === 'cancel' || kind === 'finish';
    const fields = [
      roundId,
      at,
      kind,
      i?.kind ?? null,
      i?.number ?? null,
      i?.runTaskId ?? i?.taskId ?? null,
      i?.runId ?? null,
      i?.head ?? null,
      outcome ?? null,
    ];
    if (Buffer.byteLength(JSON.stringify(fields)) > 1900) throw Error('Round event too large');
    const result = this.db
      .prepare(
        "UPDATE round_sessions SET events=events+1,status=?,handoffs=handoffs+? WHERE roundId=? AND status='active' AND events<?",
      )
      .run(
        closure ? (kind === 'cancel' ? 'cancelled' : 'finished') : 'active',
        Number(kind === 'done' && outcome === 'handoff'),
        roundId,
        closure ? 10000 : 9999,
      );
    if (!result.changes) throw Error('Round event limit reached. Start it again without a token.');
    this.db
      .prepare(
        'INSERT INTO round_events(roundId,at,kind,subjectKind,number,taskId,runId,head,outcome) VALUES(?,?,?,?,?,?,?,?,?)',
      )
      .run(...fields);
  }
  // Every repository that has had a round, by space.
  repositories(): { operator: string; space: string; repoId: string; repo: string }[] {
    if (!this.exists()) return [];
    return this.db.prepare("SELECT scope, body FROM on_call_rounds WHERE scope LIKE '%:alias'").all().map((row) => {
      const [operator, space, , repoId] = JSON.parse(String(row.scope).slice(0, -':alias'.length));
      return { operator, space, repoId, repo: JSON.parse(String(row.body)) };
    });
  }
  /** When a round first found each pull request after its latest answer. */
  waitingSince(space: string, repoId: string): Map<number, number> {
    const since = new Map<number, number>();
    if (!this.exists()) return since;
    const answered = this.decisions(space, repoId);
    for (const row of this.db.prepare(`SELECT e.number, e.at FROM round_events e JOIN round_sessions s ON s.roundId=e.roundId
      WHERE s.repoId=? AND json_extract(s.scope,'$[1]')=? AND e.subjectKind='pr' AND e.kind='discover' ORDER BY e.id`).all(repoId, space)) {
      const number = Number(row.number), at = Number(row.at);
      if (!since.has(number) && at >= (answered.get(number)?.at ?? 0)) since.set(number, at);
    }
    return since;
  }
  /** The card that a round made for each subject, as recorded when it was made. */
  made(scope: string): { kind: 'pr' | 'issue'; number: number; taskId: string }[] {
    if (!this.exists()) return [];
    return this.db.prepare(`SELECT DISTINCT e.subjectKind AS kind, e.number, e.taskId FROM round_events e
      JOIN round_sessions s ON s.roundId=e.roundId WHERE s.scope=? AND e.kind='add' AND e.taskId IS NOT NULL`)
      .all(scope) as ReturnType<RoundLog['made']>;
  }
  /** The last report on each card that Ledger wrote because its subject ended or reopened. */
  reports(space: string): Map<string, number> {
    if (!this.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='round_reports'").get()) return new Map();
    return new Map(this.db.prepare('SELECT taskId, max(revision) AS revision FROM round_reports WHERE space=? GROUP BY taskId')
      .all(space).map(row => [String(row.taskId), Number(row.revision)]));
  }
  reported(space: string, taskId: string, revision: number) {
    this.db.exec(`CREATE TABLE IF NOT EXISTS round_reports (
      space TEXT, taskId TEXT, revision INTEGER, PRIMARY KEY(space,taskId,revision)) STRICT`);
    this.db.prepare('INSERT INTO round_reports VALUES(?,?,?)').run(space, taskId, revision);
  }
  decisions(space: string, repoId: string): Map<number, Decision> {
    if (!this.exists()) return new Map();
    return new Map(this.db.prepare(`SELECT e.number, e.kind, e.outcome, e.head, e.at FROM round_events e
      JOIN round_sessions s ON s.roundId=e.roundId WHERE s.repoId=? AND json_extract(s.scope,'$[1]')=? AND e.subjectKind='pr'
      AND e.kind IN ('setup','workflow','resume','adopt','rereview','skip') ORDER BY e.id`).all(repoId, space)
      .map(({ number, ...decision }) => [Number(number), decision as Decision]));
  }
  history(scope: string, q: Query) {
    const { limit = 20, pr, issue, roundId, cursor } = q;
    if (
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 100 ||
      (pr !== undefined && issue !== undefined) ||
      [pr, issue].some((n) => n !== undefined && (!Number.isSafeInteger(n) || n < 1)) ||
      (roundId !== undefined && (typeof roundId !== 'string' || !roundId)) ||
      (cursor !== undefined && (typeof cursor !== 'string' || !cursor || cursor.length > 1024))
    )
      throw Error('Invalid round history query');
    if (!this.exists()) return { rounds: [] };
    const binding = digest([scope, q.repo, pr, issue, roundId]);
    let high = Number(
      this.db
        .prepare(roundId ? 'SELECT max(id) n FROM round_events' : 'SELECT max(seq) n FROM round_sessions')
        .get()?.n,
    );
    let time = Number.MAX_SAFE_INTEGER,
      key = '';
    if (cursor) {
      const page = JSON.parse(Buffer.from(cursor, 'base64url').toString());
      if (
        page.binding !== binding ||
        !Number.isSafeInteger(page.high) ||
        !Number.isSafeInteger(page.time) ||
        typeof page.key !== 'string' ||
        page.high > high
      )
        throw Error('Invalid history cursor');
      ({ high, time, key } = page);
    }
    const encode = (time: number, key: string) =>
      Buffer.from(JSON.stringify({ binding, high, time, key })).toString('base64url');
    const kind = pr ? 'pr' : issue ? 'issue' : null;
    const runs = this.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='run_summary'").get();
    const outstanding = runs
      ? `(SELECT count(*) FROM round_events h LEFT JOIN run_summary r ON h.runId=r.run
      WHERE h.roundId=s.roundId AND (h.kind='setup' AND h.runId IS NOT NULL OR h.kind='done' AND h.outcome='handoff')
      AND coalesce(r.terminal,0)=0)`
      : 'handoffs';
    const decision =
      kind && !roundId
        ? `(SELECT json_object('kind',e.kind,'outcome',e.outcome,'head',e.head,'taskId',e.taskId,'runId',e.runId)
          FROM round_events e WHERE e.roundId=s.roundId AND e.subjectKind=? AND e.number=?
          AND e.kind IN ('setup','workflow','resume','adopt','rereview','skip','done','handoff','decline','carry','park')
          ORDER BY e.id DESC LIMIT 1)`
        : 'NULL';
    const rows = this.db
      .prepare(
        `SELECT ${decision} AS decision,
 EXISTS(SELECT 1 FROM round_events e WHERE e.roundId=s.roundId AND e.kind='import') AS imported,
 (SELECT count(*) FROM round_events e WHERE e.roundId=s.roundId AND e.kind='handoff' AND e.subjectKind='issue') AS issueHandoffs,
 roundId,repoId,since,until,startedAt,status,prs,issues,${outstanding} AS handoffs,definitionId,version
 FROM round_sessions s WHERE scope=? AND ${roundId ? 'roundId=?' : 'seq<=? AND (startedAt,roundId)<(?,?)'}
 ${kind ? 'AND EXISTS(SELECT 1 FROM round_events e WHERE e.roundId=s.roundId AND subjectKind=? AND number=?)' : ''}
 ORDER BY startedAt DESC,roundId DESC LIMIT ?`,
      )
      .all(
        ...(kind && !roundId ? [kind, (pr ?? issue)!] : []),
        scope,
        ...(roundId ? [roundId] : [high, time, key]),
        ...(kind ? [kind, (pr ?? issue)!] : []),
        limit + 1,
      );
    const rounds = rows.slice(0, limit).map((r) => ({
      id: String(r.roundId),
      roundId: String(r.roundId),
      repoId: String(r.repoId),
      status: String(r.status),
      prs: Number(r.prs),
      issues: Number(r.issues),
      handoffs: Number(r.handoffs),
      issueHandoffs: Number(r.issueHandoffs),
      ...(r.decision ? { decision: JSON.parse(String(r.decision)) } : {}),
      definitionId: r.definitionId,
      version: Number(r.version),
      since: iso(Number(r.since)),
      until: iso(Number(r.until)),
      ...(r.imported ? { importedAt: iso(Number(r.startedAt)) } : { startedAt: iso(Number(r.startedAt)) }),
    }));
    if (roundId && rows.length) {
      const events = this.db
        .prepare(
          `SELECT id,at,kind,subjectKind,number,taskId,runId,head,outcome FROM round_events WHERE roundId=? AND id<=? AND id<? ${kind ? 'AND subjectKind=? AND number=?' : ''} ORDER BY id DESC LIMIT ?`,
        )
        .all(roundId, high, time, ...(kind ? [kind, (pr ?? issue)!] : []), limit + 1);
      return {
        rounds,
        events: events.slice(0, limit).map((e) => ({
          id: e.id,
          kind: e.kind,
          subjectKind: e.subjectKind,
          number: e.number,
          taskId: e.taskId,
          runId: e.runId,
          head: e.head,
          outcome: e.outcome,
          at: iso(Number(e.at)),
        })),
        next: events.length > limit ? encode(Number(events[limit - 1].id), '') : undefined,
      };
    }
    return {
      rounds,
      next:
        rows.length > limit
          ? encode(Number(rows[limit - 1].startedAt), String(rows[limit - 1].roundId))
          : undefined,
    };
  }
}
export function roundHistory(store: PlanningStore, operator: string, space: string, q: Query) {
  if (
    !operator ||
    !q ||
    !store
      .listSpaces()
      .find((s) => s.id === space)
      ?.repositories?.some((r) => r.toLowerCase() === q.repo) ||
    Object.keys(q).some((k) => !['repo', 'pr', 'issue', 'roundId', 'limit', 'cursor'].includes(k))
  )
    throw Error('Invalid round scope');
  const alias = JSON.parse(store.roundCheckpoint(JSON.stringify([operator, space, q.repo])) ?? '{}');
  if (!alias.repoId) return { rounds: [] };
  const scope = stableScope(operator, space, alias.repoId);
  const registered = store.roundCheckpoint(scope + ':alias');
  // A pre-journal checkpoint has no indexed history until its first writable open.
  // Never migrate it, rotate a token or accept a conflicting alias on a read.
  if (registered === undefined && (alias.active || alias.through !== undefined || alias.last)
    && store.roundCheckpoint(scope) === undefined) return { rounds: [] };
  if (registered !== JSON.stringify(q.repo))
    throw Error('Repository identity changed. Reconcile registration.');
  const page = store.roundLog().history(scope, q);
  if (!('events' in page) || !page.events) return page;
  return {
    ...page,
    events: page.events.map((e) => {
      const id = e.taskId;
      if (typeof id !== 'string') return e;
      const placement = store.getPlacement(space, id);
      return placement && !('removed' in placement) ? { ...e, title: store.get(id)?.title.slice(0, 200) } : e;
    }),
  };
}
