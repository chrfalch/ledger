// @ref LLP 0009#landing-a-child-on-the-integration-branch
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';

type Creation = { run: string; operation: string; baseRef: string; base: string; revision: number };
type Landing = { run: string; operation: string; child: string; sha: string; evidence: string };
type Intent = Landing & { old: string; receipt: string };
type Branch = Creation & { repo: string; ref: string; receipt: string; frozen: number; created: number };

const oid = /^[a-f0-9]{40}$/;
const receipt = () => 'refs/ledger-receipts/' + randomUUID();
const valid = (s: string) => typeof s === 'string' && s.trim() && !s.includes('\0');

// Trusted disposable Git fixture only. The local ref database models a protected
// remote with a sole writer. An atomic receipt ref proves which intent changed
// the branch even if the process dies before SQLite sees the result.
export class LandingJournal {
  private repo: string;
  constructor(private db: DatabaseSync, repo: string) {
    this.repo = realpathSync(repo);
    if (realpathSync(this.git('rev-parse', '--absolute-git-dir')) !== this.repo + '/.git' &&
        this.git('rev-parse', '--absolute-git-dir') !== this.repo) throw Error('Expected a standalone repository');
    db.exec(`
      CREATE TABLE IF NOT EXISTS branches(
        run TEXT PRIMARY KEY, operation TEXT UNIQUE, baseRef TEXT, base TEXT, revision INTEGER,
        repo TEXT, ref TEXT, receipt TEXT, frozen INTEGER DEFAULT 0, created INTEGER DEFAULT 0
      ) STRICT;
      CREATE TABLE IF NOT EXISTS pushes(
        operation TEXT PRIMARY KEY, run TEXT, child TEXT, sha TEXT, evidence TEXT, old TEXT, receipt TEXT,
        UNIQUE(run, child), UNIQUE(run, old)
      ) STRICT;
      -- One append-only row records the landed wait, history and pending wake together.
      CREATE TABLE IF NOT EXISTS landed(
        operation TEXT PRIMARY KEY, run TEXT, revision INTEGER, ref TEXT, child TEXT, sha TEXT,
        evidence TEXT, state TEXT DEFAULT 'waiting', reason TEXT DEFAULT 'landed', wake TEXT DEFAULT 'pending'
      ) STRICT;
    `);
  }

  private git(...args: string[]) {
    return execFileSync('git', ['-C', this.repo, '-c', 'core.hooksPath=/dev/null', ...args], {
      env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_NO_REPLACE_OBJECTS: '1' },
      encoding: 'utf8', stdio: 'pipe',
    }).trim();
  }

  private branch(run: string) {
    const b = this.db.prepare('SELECT * FROM branches WHERE run=?').get(run) as Branch | undefined;
    if (!b || b.repo !== this.repo || b.frozen) throw Error('Unknown or frozen integration run');
    return b;
  }

  private refs(b: Branch) {
    return new Map(this.git('for-each-ref', '--format=%(refname) %(objectname)', b.ref, 'refs/ledger-receipts')
      .split('\n').map(line => line.split(' ') as [string, string]));
  }

  private advance(b: Branch, marker: string, next: string, old?: string) {
    const update = old ? `update ${b.ref} ${next} ${old}` : `create ${b.ref} ${next}`;
    try {
      execFileSync('git', ['-C', this.repo, '-c', 'core.hooksPath=/dev/null', 'update-ref', '--no-deref', '--stdin'], {
        input: `${update}\ncreate ${marker} ${next}\n`, stdio: 'pipe',
        env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
      });
    } catch (err) {
      if (this.refs(b).get(marker) !== next) throw err;
    }
  }

  create(c: Creation, loseReply = false) {
    const { run, operation, baseRef, base, revision } = c;
    if (typeof run !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(run) || !valid(operation) || !Number.isSafeInteger(revision) || revision < 1 ||
        !baseRef.startsWith('refs/heads/') || !oid.test(base)) throw Error('Invalid integration request');
    this.git('check-ref-format', baseRef);
    const ref = 'refs/heads/ledger/' + run;
    this.db.prepare('INSERT INTO branches VALUES (?,?,?,?,?,?,?,?,0,0) ON CONFLICT(run) DO NOTHING')
      .run(run, operation, baseRef, base, revision, this.repo, ref, receipt());
    const b = this.branch(run);
    if (b.operation !== operation || b.base !== base || b.baseRef !== baseRef || b.revision !== revision)
      throw Error('Conflicting creation');
    const refs = this.refs(b);
    if (!refs.has(b.receipt)) {
      if (b.created || refs.has(ref)) this.freeze(run);
      if (this.git('rev-parse', '--verify', baseRef) !== base) throw Error('Base changed');
      this.advance(b, b.receipt, base);
      if (loseReply) throw Error('Lost creation reply');
    }
    const result = this.recover(run);
    this.db.prepare('UPDATE branches SET created=1 WHERE run=?').run(run);
    return result.ref;
  }

  private freeze(run: string): never {
    this.db.prepare('UPDATE branches SET frozen=1 WHERE run=?').run(run);
    throw Error('Unproven integration history, run frozen');
  }

  land(input: Landing, loseReply = false) {
    const { run, operation, child, sha, evidence } = input;
    if (!valid(operation) || !valid(child) || !valid(evidence) || !oid.test(sha)) throw Error('Invalid landing');
    const b = this.branch(run);
    if (!b.created) throw Error('Reconcile creation first');
    const existing = this.db.prepare('SELECT * FROM pushes WHERE operation=?').get(operation) as Intent | undefined;
    if (existing) {
      if (existing.run !== run || existing.child !== child || existing.sha !== sha || existing.evidence !== evidence)
        throw Error('Conflicting landing');
      return this.recover(run);
    }
    const { head } = this.check(b);
    if (sha === head || this.git('cat-file', '-t', sha) !== 'commit') throw Error('Expected new commit');
    this.git('merge-base', '--is-ancestor', head, sha);
    const marker = receipt();
    this.db.prepare('INSERT INTO pushes VALUES (?,?,?,?,?,?,?)').run(operation, run, child, sha, evidence, head, marker);
    this.advance(b, marker, sha, head);
    if (loseReply) throw Error('Lost push reply');
    return this.recover(run);
  }

  private check(b: Branch): { head: string; pushes: Intent[] } {
    const pushes = this.db.prepare('SELECT * FROM pushes WHERE run=? ORDER BY rowid').all(b.run) as Intent[];
    const refs = this.refs(b);
    // Another writer may have committed its intent and advanced Git between
    // these reads. Refresh the chain before treating the new tip as foreign.
    if (this.db.prepare('SELECT count(*) AS n FROM pushes WHERE run=?').get(b.run)!.n !== pushes.length)
      return this.check(b);
    if (refs.get(b.receipt) !== b.base) this.freeze(b.run);
    let head = b.base;
    for (const p of pushes) {
      if (p.old !== head) this.freeze(b.run);
      if (!refs.has(p.receipt) && refs.get(b.ref) === head) {
        if (p !== pushes.at(-1) || this.db.prepare('SELECT 1 FROM landed WHERE operation=?').get(p.operation))
          this.freeze(b.run);
        // A pre-effect interruption may replay only the exact durable intent.
        this.advance(b, p.receipt, p.sha, head);
        return this.check(b);
      }
      if (refs.get(p.receipt) !== p.sha) this.freeze(b.run);
      this.git('merge-base', '--is-ancestor', head, p.sha);
      head = p.sha;
    }
    if (refs.get(b.ref) !== head) this.freeze(b.run);
    return { head, pushes };
  }

  recover(run: string) {
    const b = this.branch(run);
    const { head, pushes } = this.check(b);
    const append = this.db.prepare(`INSERT INTO landed(operation,run,revision,ref,child,sha,evidence)
      VALUES (?,?,?,?,?,?,?) ON CONFLICT(operation) DO NOTHING`);
    const landings = pushes.map(({ operation, child, sha, evidence }) => {
      append.run(operation, run, b.revision, b.ref, child, sha, evidence);
      return { operation, child, sha, evidence };
    });
    return { ref: b.ref, head, landings };
  }
}
