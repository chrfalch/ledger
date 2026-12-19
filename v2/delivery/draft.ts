// @ref LLP 0009#delegating-draft-publication
import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

export type DraftRequest = {
  operation: string; principal: string; account: string; repo: string;
  run: string; task: string; owner: string; branch: string; destination: string;
  base: string; head: string; manifest: string; title: string; body: string;
  action: 'draft';
};

export type DraftAuthority = {
  principal: string; account: string; repo: string; run: string; owner: string;
  namespace: string; tasks: readonly string[]; destinations: readonly string[];
  expires: number; revoked: boolean; allowDraft: boolean;
};

const fields = ['operation', 'principal', 'account', 'repo', 'run', 'task', 'owner', 'branch',
  'destination', 'base', 'head', 'manifest', 'title', 'body', 'action'] as const;
function digest(r: DraftRequest) {
  const values = fields.map(key => r[key]);
  if (Object.keys(r).length !== fields.length || values.some(s => typeof s !== 'string' || !s.trim() || s.includes('\0')) ||
      r.action !== 'draft' || ![r.base, r.head].every(s => /^[a-f0-9]{40}$/.test(s)) ||
      !/^[a-f0-9]{64}$/.test(r.manifest)) throw Error('Invalid draft request');
  return createHash('sha256').update(JSON.stringify(values)).digest('hex');
}

function authorize(r: DraftRequest, a: DraftAuthority) {
  if (a.revoked !== false || a.allowDraft !== true || !Number.isSafeInteger(a.expires) || a.expires <= Date.now() ||
      a.principal !== r.principal || a.account !== r.account || a.repo !== r.repo ||
      a.run !== r.run || a.owner !== r.owner || !a.tasks.includes(r.task) ||
      !a.destinations.includes(r.destination) || !a.namespace || !r.branch.startsWith(a.namespace + '/') ||
      !r.branch.split('/').every(part => /^[a-zA-Z0-9_-]+$/.test(part))) throw Error('Draft outside approval');
}

// Disposable, synchronous credential-helper and forge simulation. The caller
// supplies current trusted authority and re-reads both refs and review bytes.
// The two stores commit independently to exercise the lost-reply boundary.
export class DraftTrial {
  constructor(private hub: DatabaseSync, private forge: DatabaseSync,
    private authority: () => DraftAuthority, private reviewed: (request: DraftRequest) => boolean) {
    if (hub === forge) throw Error('Separate fixture databases required');
    hub.exec(`CREATE TABLE IF NOT EXISTS draft_grants(
      operation TEXT PRIMARY KEY, digest TEXT NOT NULL, consumed INTEGER NOT NULL DEFAULT 0,
      number INTEGER, UNIQUE(digest)) STRICT;
      CREATE TABLE IF NOT EXISTS draft_targets(
      repo TEXT, branch TEXT, operation TEXT NOT NULL, PRIMARY KEY(repo,branch)) STRICT`);
    forge.exec(`CREATE TABLE IF NOT EXISTS drafts(
      number INTEGER PRIMARY KEY, operation TEXT UNIQUE, digest TEXT NOT NULL,
      repo TEXT, run TEXT, branch TEXT, destination TEXT, head TEXT,
      UNIQUE(repo,run,branch)) STRICT`);
  }

  grant(input: DraftRequest) {
    const r = structuredClone(input);
    const hash = digest(r);
    authorize(r, this.authority());
    this.hub.prepare('INSERT INTO draft_grants(operation,digest) VALUES (?,?)').run(r.operation, hash);
  }

  publish(input: DraftRequest, fault?: 'before-create' | 'after-create') {
    const r = structuredClone(input);
    const hash = digest(r);
    // A rollback after dispatch would erase the record that stops a second create.
    if (this.reviewed(structuredClone(r)) !== true) throw Error('Stale or missing review evidence');
    authorize(r, this.authority());
    if (this.hub.isTransaction !== false || this.forge.isTransaction !== false)
      throw Error('Draft attempt must commit before dispatch');
    const consumed = this.hub.prepare(`UPDATE draft_grants SET consumed=1
      WHERE operation=? AND digest=? AND consumed=0`).run(r.operation, hash);
    if (!consumed.changes) throw Error('Missing, changed or consumed grant');
    // Held from before dispatch and never released, so an unanswered attempt
    // keeps its branch across restarts, even under a new operation or run.
    this.hub.prepare('INSERT INTO draft_targets(repo,branch,operation) VALUES (?,?,?)')
      .run(r.repo, r.branch, r.operation);
    if (fault === 'before-create') throw Error('Interrupted before create');
    this.forge.prepare(`INSERT INTO drafts(operation,digest,repo,run,branch,destination,head)
      VALUES (?,?,?,?,?,?,?)`).run(r.operation, hash, r.repo, r.run, r.branch, r.destination, r.head);
    if (fault === 'after-create') throw Error('Lost forge reply');
    return this.reconcile(r);
  }

  // Recovery never consumes another grant or creates a second draft.
  reconcile(input: DraftRequest): number | null {
    const r = structuredClone(input);
    const hash = digest(r);
    const grant = this.hub.prepare('SELECT number FROM draft_grants WHERE operation=? AND digest=? AND consumed=1')
      .get(r.operation, hash);
    if (!grant) throw Error('Unknown draft attempt');
    if (grant.number !== null) return Number(grant.number);
    const receipt = this.forge.prepare('SELECT number FROM drafts WHERE operation=? AND digest=?').get(r.operation, hash);
    if (!receipt) return null;
    this.hub.prepare('UPDATE draft_grants SET number=? WHERE operation=? AND digest=?')
      .run(receipt.number!, r.operation, hash);
    return Number(receipt.number);
  }
}
