import { createHash } from 'node:crypto';
import { closeSync, openSync } from 'node:fs';
import { assertPlanTerms, isApprovedPath } from './worker.js';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import type { Command, Event, Plan, Principal, Result, State } from './types.js';

type Snapshot = { plan: Plan; state: State; version: number; checked?: number; until?: number;
  thread?: string; reported?: boolean; evidence?: Record<string, unknown> };
const next: Record<State, string> = {
  approved: 'Request admission', reserved: 'Confirm preflight and consume permit',
  dispatched: 'Await worker claim or reconcile. Do not relaunch.', claimed: 'Await worker report',
  blocked: 'Operator intervention required', review: 'Parent review pending',
  accepted: 'Local delivery accepted', escalated: 'Await operator decision', revoked: 'Stop and reconcile',
};
function check(ok: unknown): asserts ok {
  if (!ok) throw Error('Invalid lab transition');
}
function text(v: unknown, max = 1024): string {
  check(typeof v === 'string' && v.trim() && !v.includes('\0') && Buffer.byteLength(v) <= max && Buffer.from(v).toString() === v);
  return v;
}
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
function delivery(plan: Plan, data: Record<string, unknown>) {
  const { thread, base, commit, paths, test, summary, usage } = data;
  const patch = text(data.patch, 262144);
  check(base === plan.base && /^[a-f0-9]{40}$/.test(text(commit)) && commit !== base && test === plan.test);
  check(patch.startsWith('diff --git ') && !/^(GIT binary patch|Binary files |rename |copy |deleted file mode |.*mode (120000|160000))/m.test(patch));
  const files = patch.split(/^diff --git /m).slice(1).map(section => {
    const file = section.match(/^a\/(\S+) b\/\1\n/)?.[1];
    check(file && isApprovedPath(file, plan.paths));
    check(section.includes('\n@@ '));
    const headers = section.split('\n@@ ')[0].split('\n');
    check(headers.at(-1) === '+++ b/' + file && ['--- a/' + file, '--- /dev/null'].includes(headers.at(-2)!));
    return file;
  });
  check(Array.isArray(paths) && new Set(files).size === files.length && isDeepStrictEqual([...paths].sort(), files.sort()));
  return { thread, base, commit, paths, patch, test, summary: text(summary), usage: text(usage), digest: hash(patch) };
}

// One operator-provisioned database owns one run and one fixed worker slot.
export class Lab {
  private db: DatabaseSync;
  constructor(path: string, plan: Plan, private now = Date.now) {
    for (const key of ['run','operation','task','parent','worker','base','branch','root','test','provider','model','account','mode'] as const) text(plan[key]);
    check(plan.root.startsWith('/') && /^[a-f0-9]{40}$/.test(plan.base) && plan.worker !== plan.parent);
    assertPlanTerms(plan);
    for (const n of [plan.revision, plan.budgetMs, plan.deadline]) check(Number.isSafeInteger(n) && n > 0);
    let fresh = false;
    try { closeSync(openSync(path, 'wx', 0o600)); fresh = true; }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e; }
    this.db = new DatabaseSync(path);
    try {
      this.db.exec('PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL');
      if (fresh) {
        this.db.exec('CREATE TABLE lab_run(id INTEGER PRIMARY KEY, body TEXT NOT NULL); CREATE TABLE lab_log(seq INTEGER PRIMARY KEY, request TEXT UNIQUE, digest TEXT, event TEXT)');
        this.db.prepare('INSERT INTO lab_run VALUES(1,?)').run(JSON.stringify({ plan, state: 'approved', version: 0 }));
      }
      check(isDeepStrictEqual(this.read().plan, plan));
    } catch (error) { this.close(); throw error; }
  }
  close() { this.db.close(); }
  private read(): Snapshot {
    return JSON.parse(String(this.db.prepare('SELECT body FROM lab_run WHERE id=1').get()?.body));
  }
  execute(who: Principal, cmd: Command): Result {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = this.apply(who, cmd);
      this.db.exec('COMMIT');
      return result;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  private apply(who: Principal, cmd: Command): Result {
    const s = this.read();
    const { plan, state } = s;
    const { action, data = {} } = cmd;
    const { role, installation } = who;
    check(cmd.run === plan.run && cmd.operation === plan.operation && cmd.revision === plan.revision);
    check(role === 'reader' || role === 'operator' || ((role === 'worker' || role === 'parent') && installation === plan[role]));
    const now = this.now();
    const expired = now >= (s.until ?? plan.deadline);
    const status = (): Result => ({ plan, state: s.state, version: s.version, expiresAt: s.until ?? plan.deadline, preflightAt: s.checked,
      next: expired && !['accepted','revoked','escalated'].includes(s.state) ? 'Expired. Stop and reconcile.' : next[s.state] });
    if (action === 'run') return status();
    if (action === 'history') {
      const after = cmd.after ?? 0;
      check(Number.isSafeInteger(after) && after >= 0);
      const events = this.db.prepare('SELECT event FROM lab_log WHERE seq>? ORDER BY seq').all(after);
      return { ...status(), events: events.map(row => JSON.parse(String(row.event))) };
    }
    if (action === 'pending' || action === 'review') {
      check(role === 'parent');
      if (action === 'pending') return { ...status(), pending: state === 'review' };
      check(state === 'review' && s.evidence && hash(text(s.evidence.patch, 262144)) === s.evidence.digest);
      return { ...status(), review: s.evidence };
    }

    const request = text(cmd.request);
    const digest = hash(JSON.stringify([role, installation, cmd]));
    const receipt = this.db.prepare('SELECT digest FROM lab_log WHERE request=?').get(request);
    if (receipt) { check(receipt.digest === digest); return status(); }
    check(cmd.expected === s.version && state !== 'revoked' && (!expired || action === 'revoke'));
    let reviewed: Event['reviewed'];
    let reason = action;
    let source: Event['source'] = role;
    switch (action) {
      case 'preflight':
        check(role === 'operator' && ['approved','reserved'].includes(state) && isDeepStrictEqual(data.plan, plan));
        check(typeof data.at === 'number' && Number.isSafeInteger(data.at) && data.at <= now);
        s.checked = data.at;
        break;
      case 'revoke':
        check(role === 'operator');
        reason = text(data.reason);
        s.state = 'revoked';
        break;
      case 'admit':
        check(role === 'parent' && state === 'approved');
        source = 'ledger';
        s.state = 'reserved';
        break;
      case 'consume':
        check(role === 'parent' && state === 'reserved' && s.checked !== undefined && now >= s.checked && now - s.checked <= 300000);
        s.until = Math.min(plan.deadline, now + plan.budgetMs);
        s.state = 'dispatched';
        source = 'ledger';
        reason = 'Dispatch permit consumed';
        break;
      case 'record-dispatch':
      case 'claim': {
        const thread = text(data.thread);
        check(!s.thread || thread === s.thread);
        if (action === 'claim') {
          check(role === 'worker' && state === 'dispatched');
          s.state = 'claimed';
        } else {
          check(role === 'parent' && !!s.until && !s.reported);
          s.reported = true;
        }
        s.thread = thread;
        reason = thread;
        break;
      }
      case 'progress':
      case 'blocked':
      case 'deliver':
        check(role === 'worker' && state === 'claimed' && data.thread === s.thread);
        if (action === 'deliver') {
          const report = delivery(plan, data);
          s.evidence = report;
          reason = report.commit + ' · ' + report.summary + ' · ' + report.usage;
          s.state = 'review';
        } else {
          reason = text(data.reason);
          if (action === 'blocked') s.state = 'blocked';
        }
        break;
      case 'decide': {
        check(role === 'parent' && state === 'review' && s.evidence && data.digest === s.evidence.digest &&
          hash(text(s.evidence.patch, 262144)) === data.digest && ['accept','escalate'].includes(text(data.choice)));
        // Derive the public receipt from the stored delivery, never from parent-supplied refs.
        const evidence = delivery(plan, s.evidence);
        const { tests, openIssues } = data;
        check(tests === undefined || tests === 'passed' || tests === 'failed' || tests === 'not-run');
        check(openIssues === undefined || (typeof openIssues === 'number' && Number.isSafeInteger(openIssues) && openIssues >= 0));
        if (data.choice === 'accept') {
          check((tests === undefined || tests === 'passed') && (openIssues === undefined || openIssues === 0));
        }
        reviewed = { base: plan.base, head: text(evidence.commit), digest: evidence.digest,
          files: evidence.paths.length, bytes: Buffer.byteLength(evidence.patch), tests, openIssues };
        s.state = data.choice === 'accept' ? 'accepted' : 'escalated';
        reason = text(data.reason);
        break;
      }
      default: throw Error('Unknown command');
    }
    const event: Event = { sequence: ++s.version, at: now, source, action, reason, state: s.state, next: next[s.state] };
    if (reviewed) event.reviewed = reviewed;
    if (data.publicNote !== undefined) {
      check(['progress', 'blocked', 'decide'].includes(action));
      event.publicNote = text(data.publicNote, 320);
      check(!/[\u0000-\u001f\u007f]/.test(event.publicNote));
    }
    this.db.prepare('UPDATE lab_run SET body=? WHERE id=1').run(JSON.stringify(s));
    this.db.prepare('INSERT INTO lab_log VALUES(?,?,?,?)').run(s.version, request, digest, JSON.stringify(event));
    return { ...status(), ...(action === 'consume' ? { permit: true } : {}) };
  }
}
