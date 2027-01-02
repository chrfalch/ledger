import { createHash } from 'node:crypto';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { effectiveStage, isFinished } from '../core/completion.js';
import type { PlanningStore, SpaceView } from '../core/planning.js';
import { parseReference } from '../follow/reference.js';
import { validMachine } from './bind.js';
import { patterns } from './insights.js';
import type { Definition, HistoryRequest, Page, Run, RunSummary } from './types.js';

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function check(ok: unknown, message = 'Invalid history page'): asserts ok {
  if (!ok) throw Error(message);
}
type Row = {
  machine: string | null;
  seq: number;
  operator: string;
  space: string;
  run: string;
  root: string;
  def: string;
  version: number;
  started: number;
  updated: number;
  stage: string;
  terminal: number;
  superseded: number;
  repo: string | null;
  repoId: string | null;
  num: number | null;
  head: string | null;
  tracking: string | null;
  round: string | null;
  title: string;
};
export type Membership = Pick<Row, 'root' | 'title' | 'repo' | 'repoId'> & { number: number | null };
function summary(r: Row): RunSummary {
  return {
    ...(r.machine && { machine: r.machine }),
    runId: r.run,
    taskId: r.root,
    definitionId: r.def,
    version: r.version,
    startedAt: new Date(r.started).toISOString(),
    updatedAt: new Date(r.updated).toISOString(),
    title: r.title,
    stage: r.stage,
    terminal: !!r.terminal,
    superseded: !!r.superseded,
    ...(r.repo && { repo: r.repo, number: r.num!, head: r.head ?? undefined, unverified: !r.repoId }),
    ...(r.tracking && { trackingTaskId: r.tracking }),
    ...(r.round && { roundId: r.round }),
  };
}
export function page(p: Page, scope: unknown, high: number) {
  const limit = p.limit ?? 20;
  check(Number.isInteger(limit) && limit > 0 && limit <= 100);
  const fingerprint = hash(scope);
  let last = Number.MAX_SAFE_INTEGER,
    tie = Number.MAX_SAFE_INTEGER;
  if (p.cursor !== undefined) {
    check(typeof p.cursor === 'string' && p.cursor.length < 512);
    const [key, h, a, b] = JSON.parse(Buffer.from(p.cursor, 'base64url').toString());
    check(key === fingerprint && [h, a, b].every((v) => Number.isSafeInteger(v) && v >= 0) && h <= high);
    high = h;
    last = a;
    tie = b;
  }
  return {
    limit,
    high,
    last,
    tie,
    next: (a: number, b = 0) => Buffer.from(JSON.stringify([fingerprint, high, a, b])).toString('base64url'),
  };
}
export class RunIndex {
  constructor(private db: DatabaseSync) {}
  exists(table = 'run_summary') {
    return !!this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table);
  }
  needsMachineIndex() {
    return this.exists() && !this.db.prepare("SELECT 1 FROM pragma_table_info('run_summary') WHERE name='machine'").get();
  }
  migrateMachines() {
    if (!this.needsMachineIndex()) return;
    this.db.exec(`ALTER TABLE run_summary ADD COLUMN machine TEXT COLLATE NOCASE;
      UPDATE run_summary AS s SET machine=trim((SELECT json_extract(b.body,'$.inputs.machine')
        FROM repeatable_records b WHERE b.operator=s.operator AND b.owner=s.def AND b.kind='run' AND b.id=s.run));
      CREATE INDEX run_machine ON run_summary(operator,space,machine,started DESC,seq DESC);`);
  }
  install() {
    if (this.exists()) return;
    this.db.exec(`CREATE TABLE run_summary(
      seq INTEGER PRIMARY KEY, operator TEXT NOT NULL,space TEXT NOT NULL,run TEXT UNIQUE NOT NULL,root TEXT UNIQUE NOT NULL,
      def TEXT NOT NULL,version INTEGER NOT NULL,started INTEGER NOT NULL,updated INTEGER NOT NULL,
      stage TEXT DEFAULT 'Planned',terminal INTEGER DEFAULT 0,superseded INTEGER DEFAULT 0,
      repo TEXT,repoId TEXT,num INTEGER,head TEXT,tracking TEXT,round TEXT,title TEXT NOT NULL,machine TEXT COLLATE NOCASE,
      claimed INTEGER NOT NULL DEFAULT 0) STRICT;
      CREATE INDEX run_machine ON run_summary(operator,space,machine,started DESC,seq DESC);
      CREATE INDEX run_page ON run_summary(operator,space,started DESC,seq DESC);
      CREATE INDEX run_def ON run_summary(operator,space,def,started DESC,seq DESC);
      CREATE INDEX run_subject ON run_summary(operator,space,repoId,num,head);
      CREATE INDEX run_search ON run_summary(operator,space,num,repo,started DESC,seq DESC);
      CREATE UNIQUE INDEX reviewer_claim ON run_summary(operator,space,repoId,num,head) WHERE claimed=1;
      CREATE TABLE review_membership(operator TEXT,space TEXT,revision INTEGER,PRIMARY KEY(operator,space)) STRICT;
      CREATE TRIGGER review_membership_changed AFTER UPDATE OF superseded,terminal ON run_summary
      WHEN OLD.superseded<>NEW.superseded OR OLD.terminal<>NEW.terminal BEGIN
        INSERT INTO review_membership VALUES(NEW.operator,NEW.space,1)
        ON CONFLICT(operator,space) DO UPDATE SET revision=revision+1;
      END;
      CREATE TABLE run_dirty(run TEXT PRIMARY KEY) STRICT;
      CREATE TABLE run_patterns(run TEXT,signature TEXT,k TEXT,label TEXT,PRIMARY KEY(run,signature)) STRICT;
      CREATE TRIGGER run_pending AFTER INSERT ON events BEGIN
        INSERT OR IGNORE INTO run_dirty SELECT run FROM workflow_run_tasks WHERE task=NEW.item OR task IN
        (SELECT parentId FROM inline_rows WHERE childId=NEW.item);
      END;
      CREATE TRIGGER decision_pending AFTER INSERT ON workflow_decisions BEGIN
        INSERT OR IGNORE INTO run_dirty SELECT run FROM workflow_run_tasks WHERE task=NEW.task;
      END;
      CREATE TRIGGER guard_review_writer BEFORE INSERT ON repeatable_records WHEN NEW.kind='run'
        BEGIN SELECT ledger_review_writer(); END;`);
  }
  migrate() {
    if (this.exists() || !this.exists('workflow_run_tasks')) return;
    this.install();
    for (const r of this.db
      .prepare(
        `SELECT r.operator,r.body,a.body AS adoption FROM repeatable_records r
        LEFT JOIN repeatable_records a ON a.kind='adoption' AND a.operator=r.operator AND a.owner=r.owner AND a.id=r.id
        WHERE r.kind='run' ORDER BY r.rowid`,
      )
      .all()) {
      const run = JSON.parse(String(r.body));
      if (r.adoption) run.subject = JSON.parse(String(r.adoption));
      this.insert(String(r.operator), run, true);
    }
  }
  insert(operator: string, r: Run, legacy = false) {
    this.install();
    const s = r.subject;
    const ref = r.inputs.pr ? parseReference(r.inputs.pr) : undefined;
    // The only reviewer binding in the schema is GitHub PR / reviewer / sdk-duty.
    // Unbound runs with a PR input are searchable but never acquire a claim.
    this.db
      .prepare(
        `INSERT INTO run_summary(operator,space,run,root,def,version,started,updated,repo,repoId,num,head,tracking,round,title,claimed,machine)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        operator,
        r.spaceId,
        r.id,
        r.taskId,
        r.definitionId,
        r.version,
        r.startedAt,
        r.startedAt,
        ref?.repo ?? null,
        s?.repoId ?? null,
        ref?.number ?? null,
        r.inputs.head ?? null,
        s?.trackingTaskId ?? null,
        s?.roundId ?? null,
        r.plan.title,
        Number(!!s && !legacy),
        r.inputs.machine?.trim() ?? null,
      );
    if (s)
      this.db
        .prepare(
          'UPDATE run_summary SET superseded=1 WHERE operator=? AND space=? AND repoId=? AND num=? AND head<>? AND terminal=0',
        )
        .run(operator, r.spaceId, s.repoId, s.number, r.inputs.head!);
    if (legacy || r.plan.step || r.plan.containerOnly)
      this.db.prepare('INSERT OR IGNORE INTO run_dirty VALUES(?)').run(r.id);
  }
  dirty(task: string) {
    if (this.exists())
      this.db
        .prepare(
          `INSERT OR IGNORE INTO run_dirty SELECT run FROM workflow_run_tasks WHERE task IN (
      WITH RECURSIVE affected(id) AS (SELECT ? UNION SELECT taskId FROM dependencies JOIN affected ON dependsOn=affected.id WHERE removed=0
        UNION SELECT parentId FROM inline_rows JOIN affected ON childId=affected.id) SELECT id FROM affected)`,
        )
        .run(task);
  }
  flush(store: PlanningStore) {
    if (!this.exists()) return;
    const rows = this.db
      .prepare('SELECT s.* FROM run_summary s JOIN run_dirty d ON s.run=d.run')
      .all() as Row[];
    for (const row of rows) {
      const run = this.run(row.operator, row.space, row.run);
      const entries = store.workflowEntries(row.space, [row.root]);
      this.status(row, entries);
      this.db.prepare('DELETE FROM run_patterns WHERE run=?').run(row.run);
      const add = this.db.prepare('INSERT OR IGNORE INTO run_patterns VALUES(?,?,?,?)');
      for (const [key, v] of patterns([run], entries)) add.run(row.run, hash(key), v.key, v.summary);
    }
    if (rows.length) this.db.exec('DELETE FROM run_dirty');
  }
  status(r: Row, entries: SpaceView['entries']) {
    const root = entries.find((e) => e.item.id === r.root);
    const stage = root ? effectiveStage(root) : 'Removed';
    const terminal = isFinished(stage);
    const conflict =
      !terminal &&
      r.repoId &&
      this.db
        .prepare(
          'SELECT 1 FROM run_summary WHERE operator=? AND space=? AND repoId=? AND num=? AND head=? AND claimed=1 AND run<>?',
        )
        .get(r.operator, r.space, r.repoId, r.num, r.head, r.run);
    Object.assign(r, {
      stage,
      terminal: Number(terminal),
      updated: Date.now(),
      title: root?.item.title ?? r.title,
    });
    this.db
      .prepare('UPDATE run_summary SET stage=?,terminal=?,updated=?,title=?,claimed=? WHERE run=?')
      .run(stage, r.terminal, r.updated, r.title, Number(!!r.repoId && !terminal && !conflict), r.run);
  }
  inspect(operator: string, space: string, repoId: string, num: number, head: string) {
    if (!this.exists()) return {};
    const rows = this.db
      .prepare(
        `SELECT * FROM run_summary WHERE operator=? AND space=? AND repoId=? AND num=? AND head=?
      ORDER BY terminal,started DESC,seq DESC LIMIT 2`,
      )
      .all(operator, space, repoId, num, head) as Row[];
    return {
      prior: rows[0] && summary(rows[0]),
      conflict: rows[0]?.stage === 'Removed' || rows[1]?.terminal === 0,
    };
  }
  /** Unfinished reviews of one repository's pull requests, on any head. `round` marks one that a round made, not a person. */
  openReviews(operator: string, space: string, repoId: string, num?: number) {
    if (!this.exists()) return [];
    return this.db.prepare(`SELECT run, root, num, head, round FROM run_summary WHERE operator=? AND space=? AND repoId=? AND terminal=0
      AND stage<>'Removed'${num === undefined ? '' : ' AND num=?'} ORDER BY seq`)
      .all(operator, space, repoId, ...(num === undefined ? [] : [num]))
      .map(r => ({ runId: String(r.run), taskId: String(r.root), number: Number(r.num), head: String(r.head), round: r.round !== null }));
  }
  match(operator: string, space: string, repoId: string, num: number, head: string) {
    const { prior, conflict } = this.inspect(operator, space, repoId, num, head);
    check(!conflict, 'Reconcile conflicting or missing review tasks');
    return prior;
  }
  unresolved(operator: string, space: string, repo: string, repoId: string, num: number) {
    if (!this.exists()) return [];
    return (
      this.db
        .prepare(
          `SELECT * FROM run_summary s WHERE operator=? AND space=? AND repo=? AND num=?
      AND (repoId<>? OR (repoId IS NULL AND terminal=0 AND EXISTS
      (SELECT 1 FROM repeatable_records d WHERE d.operator=s.operator AND d.kind='version' AND d.owner=s.def
       AND d.id=cast(s.version AS TEXT) AND coalesce(json_extract(d.body,'$.reviewer'),json_extract(d.body,'$.legacy')) IS NOT NULL)))
      LIMIT 2`,
        )
        .all(operator, space, repo, num, repoId) as Row[]
    ).map(summary);
  }
  assertResolved(operator: string, space: string, repo: string, repoId: string, num: number) {
    check(
      !this.unresolved(operator, space, repo, repoId, num).length,
      'Reconcile previous repository identity before starting this review',
    );
  }
  run(operator: string, space: string, id: string): Run {
    check(this.exists(), 'Unknown run');
    const row = this.db
      .prepare(
        `SELECT b.body,s.repoId,s.num,s.tracking FROM run_summary s JOIN repeatable_records b ON b.operator=s.operator AND b.owner=s.def
      AND b.kind='run' AND b.id=s.run WHERE s.operator=? AND s.space=? AND s.run=?`,
      )
      .get(operator, space, id);
    check(row, 'Unknown run');
    const run = JSON.parse(String(row.body));
    if (!run.subject && row.repoId)
      run.subject = { repoId: row.repoId, number: row.num, trackingTaskId: row.tracking ?? undefined };
    return run;
  }
  /** The run that each of these tasks belongs to, with the pull request it was started for. */
  membership(tasks: string[]): Map<string, Membership> {
    if (!this.exists()) return new Map();
    return new Map(this.db.prepare(`SELECT t.task, s.root, s.title, s.repo, s.repoId, s.num AS number
      FROM workflow_run_tasks t JOIN run_summary s ON s.run=t.run WHERE t.task IN (SELECT value FROM json_each(?))`)
      .all(JSON.stringify(tasks)).map(row => [String(row.task), row as unknown as Membership]));
  }
  roots(operator: string, space: string) {
    if (!this.exists()) return [];
    return (
      this.db
        .prepare('SELECT * FROM run_summary WHERE operator=? AND space=? ORDER BY seq DESC')
        .all(operator, space) as Row[]
    ).map(summary);
  }
  history(operator: string, space: string, q: HistoryRequest, repos: string[]) {
    check(q.open === undefined || typeof q.open === 'boolean');
    check(q.issue === undefined || q.pr === undefined);
    if (q.machine !== undefined) check(validMachine(q.machine) && q.pr === undefined && q.issue === undefined);
    const ref = q.pr ?? q.issue;
    let repo: string | undefined, num: number | undefined;
    if (ref !== undefined) {
      check(typeof ref === 'string');
      if (/^#?[1-9]\d*$/.test(ref)) {
        num = Number(ref.replace(/^#/, ''));
        check(Number.isSafeInteger(num));
      } else {
        check(!q.issue || !ref.includes('/pull/'));
        const parsed = parseReference(q.issue ? ref.replace('/issues/', '/pull/') : ref);
        repo = parsed.repo;
        num = parsed.number;
      }
    }
    const revision =
      q.open && this.exists()
        ? this.db
            .prepare('SELECT revision FROM review_membership WHERE operator=? AND space=?')
            .get(operator, space)?.revision
        : undefined;
    const filters = [q.id, q.pr, q.issue, q.open, revision, q.machine];
    const p = page(
      q,
      [operator, space, filters, repos],
      this.exists() ? Number(this.db.prepare('SELECT max(seq) n FROM run_summary').get()?.n) : 0,
    );
    if (!this.exists() || q.issue !== undefined) return { runs: [] };
    let where = 'operator=? AND space=? AND seq<=?';
    const args: SQLInputValue[] = [operator, space, p.high];
    if (q.id) {
      where += ' AND def=?';
      args.push(q.id);
    }
    if (q.machine) {
      where += ' AND machine=?';
      args.push(q.machine.trim());
    }
    if (num) {
      where += ' AND num=?';
      args.push(num);
      if (repo) {
        const alias = this.exists('on_call_rounds')
          ? this.db
              .prepare("SELECT json_extract(body,'$.repoId') AS id FROM on_call_rounds WHERE scope=?")
              .get(JSON.stringify([operator, space, repo]))
          : undefined;
        if (alias?.id && repos.some((r) => r.toLowerCase() === repo)) {
          where += ' AND (repo=? OR repoId=?)';
          args.push(repo, alias.id);
        } else {
          where += ' AND repo=?';
          args.push(repo);
        }
      }
      // A name-only historical record may accompany a verified identity for
      // that same name. Never collapse different stable IDs or unrelated names.
      const scopes = this.db
        .prepare(
          `WITH hits AS (SELECT DISTINCT repo,repoId FROM run_summary WHERE ${where})
        SELECT DISTINCT coalesce(h.repoId,(SELECT v.repoId FROM hits v WHERE v.repo=h.repo AND v.repoId IS NOT NULL LIMIT 1),h.repo)
        FROM hits h LIMIT 2`,
        )
        .all(...args);
      check(scopes.length <= 1, 'Ambiguous reference. Specify repository or reconcile identity.');
    }
    if (q.open) where += ' AND terminal=0 AND superseded=0';
    const rows = this.db
      .prepare(
        'SELECT * FROM run_summary WHERE ' +
          where +
          ' AND (started,seq)<(?,?) ORDER BY started DESC,seq DESC LIMIT ?',
      )
      .all(...args, p.last, p.tie, p.limit + 1) as Row[];
    const last = rows[p.limit - 1];
    return {
      runs: rows.slice(0, p.limit).map(summary),
      ...(rows.length > p.limit && { next: p.next(last.started, last.seq) }),
    };
  }
  versions(operator: string, space: string, d: Definition, q: Page) {
    const p = page(q, [operator, space, d.id, 'versions'], d.version);
    const rows = this.db
      .prepare(
        "SELECT body FROM repeatable_records WHERE operator=? AND kind='version' AND owner=? AND CAST(id AS INTEGER)<=? ORDER BY rowid DESC LIMIT ?",
      )
      .all(operator, d.id, Math.min(p.high, p.last - 1), p.limit + 1);
    const versions = rows.slice(0, p.limit).map((r) => {
      const version = JSON.parse(String(r.body));
      if (version.legacy) {
        version.reviewer = version.legacy;
        delete version.legacy;
      }
      return version as Definition;
    });
    return { versions, ...(rows.length > p.limit && { next: p.next(versions.at(-1)!.version) }) };
  }
  findings(operator: string, d: Definition, q: Page & { evidence?: string }, hidden: Set<string>) {
    const p = page(
      q,
      [operator, d.spaceId, d.id, d.version, 'insights', q.evidence],
      this.exists() ? Number(this.db.prepare('SELECT max(seq) n FROM run_summary').get()?.n) : 0,
    );
    if (!this.exists() || d.retired) return { insights: [] };
    check(q.evidence === undefined || (typeof q.evidence === 'string' && /^[a-f0-9]{64}$/.test(q.evidence)));
    const args = [operator, d.spaceId, d.id, d.version, p.high];
    const source = ` FROM run_patterns i JOIN run_summary s ON s.run=i.run WHERE operator=? AND space=? AND def=? AND version=? AND seq<=? AND stage<>'Removed'`;
    const rows = this.db
      .prepare(
        `SELECT k,label,signature,count(*) n,max(i.rowid) tie` +
          source +
          (q.evidence ? ' AND signature=?' : '') +
          ` GROUP BY signature HAVING count(*)>=2 AND (count(*),max(i.rowid)) < (?,?) ORDER BY n DESC,tie DESC`,
      )
      .iterate(
        ...args,
        ...(q.evidence ? [q.evidence] : []),
        q.evidence ? Number.MAX_SAFE_INTEGER : p.last,
        p.tie,
      );
    const examples = this.db.prepare(
      'SELECT s.run,s.seq' + source + ' AND signature=? AND seq<? ORDER BY s.seq DESC LIMIT ?',
    );
    const insights = [];
    let lastCount = 0,
      lastTie = 0;
    for (const row of rows) {
      const key = String(row.k),
        summary = row.label + ' in ' + row.n + ' runs';
      const matches = (before: number, limit: number) => examples.all(...args, row.signature, before, limit);
      // Legacy dismissals hash the exact ordered evidence. Only pay this
      // compatibility cost for a workflow with existing dismissals.
      if (
        hidden.size &&
        hidden.has(hash({ key, summary, runIds: matches(Number.MAX_SAFE_INTEGER, -1).map((e) => e.run) }))
      )
        continue;
      if (insights.length === p.limit) return { insights, next: p.next(lastCount, lastTie) };
      lastCount = Number(row.n);
      lastTie = Number(row.tie);
      const limit: number = q.evidence ? p.limit : 3;
      const selected = matches(q.evidence ? p.last : Number.MAX_SAFE_INTEGER, limit + 1);
      insights.push({
        key,
        summary,
        evidence: String(row.signature),
        count: lastCount,
        runIds: selected.slice(0, limit).map((e) => String(e.run)),
      });
      if (q.evidence && selected.length > limit)
        return { insights, next: p.next(Number(selected[limit - 1].seq), Number.MAX_SAFE_INTEGER) };
    }
    return { insights };
  }
}
