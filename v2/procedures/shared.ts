import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { closeSync, lstatSync, openSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { parseReference } from '../follow/reference.js';
import { maxSteps, steps } from './steps.js';

type Step = keyof typeof steps;
type Plan = { version: number; steps: Step[]; restoredFrom?: number };
type Scope = [string, string, string, string];
type Offer = {
  id: string;
  scope: Scope;
  base: number;
  action: 'save' | 'restore' | 'suggest';
  plan: Plan;
  target?: { url: string; head: string };
  effect: string;
};
type Preview = { offer: Offer; preview: string[]; notice: string };
const notice = 'No choice authorizes execution, posting, approval, a reviewer request or merge.';
const invalid = 'Invalid workflow arguments';
function check(ok: unknown, message = invalid): asserts ok {
  if (!ok) throw Error(message);
}

function open(file: string) {
  // The host chooses a dedicated file inside its private data directory.
  try {
    closeSync(openSync(file, 'wx', 0o600));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  const info = lstatSync(file);
  check(info.isFile() && !(info.mode & 0o077), 'Expected a private workflow store');
  return new DatabaseSync(file);
}

function setup(db: DatabaseSync) {
  db.exec(`PRAGMA busy_timeout=2000;
    BEGIN IMMEDIATE;
    CREATE TABLE IF NOT EXISTS workflow_secret (
      id INTEGER PRIMARY KEY CHECK(id=1), secret BLOB NOT NULL
    ) STRICT;
    INSERT OR IGNORE INTO workflow_secret VALUES(1,randomblob(32));
    CREATE TABLE IF NOT EXISTS workflow_versions (
      operator TEXT, repo TEXT, role TEXT, context TEXT, version INTEGER, plan TEXT NOT NULL,
      PRIMARY KEY(operator, repo, role, context, version)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS workflow_receipts (
      digest TEXT PRIMARY KEY, answer TEXT NOT NULL
    ) STRICT;`);
}

// The ticket carries the preview. Only a digest and decision survive cancellation.
function signature(db: DatabaseSync, body: string) {
  const key = db.prepare('SELECT secret FROM workflow_secret WHERE id=1').get()!.secret as Uint8Array;
  return createHmac('sha256', key).update('workflow-v1.').update(body).digest('base64url');
}

function verify(db: DatabaseSync, ticket: unknown, scope: Scope): Preview {
  const error = 'Unknown or altered workflow ticket';
  check(typeof ticket === 'string' && /^[\w-]{1,8192}\.[\w-]{43}$/.test(ticket), error);
  const [body, mac] = ticket.split('.');
  check(timingSafeEqual(Buffer.from(mac), Buffer.from(signature(db, body))), error);
  const result: Preview = JSON.parse(Buffer.from(body, 'base64url').toString());
  check(JSON.stringify(scope) === JSON.stringify(result.offer.scope), error);
  return result;
}

function target(input: Record<string, unknown>, repo: string) {
  const { ref, head } = input;
  check(
    typeof ref === 'string' && typeof head === 'string' && /^[a-f0-9]{40}$/.test(head),
    'Expected a PR reference and current head',
  );
  const parsed = parseReference(ref);
  check(parsed.repo === repo, 'Different repository');
  return { url: parsed.url, head };
}

function processRequest(
  db: DatabaseSync,
  operator: string,
  repositories: string[],
  input: Record<string, unknown>,
) {
  const allowed = new Set(repositories.map((repo) => repo.toLowerCase()));
  const { action, role, context, repo: raw } = input;
  if (action === 'list') {
    check(Object.keys(input).length === 1);
    const rows = db
      .prepare(
        `SELECT repo,role,context,MAX(version) AS version,plan FROM workflow_versions
      WHERE operator=? GROUP BY repo,role,context ORDER BY repo,role,context`,
      )
      .all(operator);
    return {
      items: rows
        .filter((r) => allowed.has(String(r.repo)))
        .map(({ repo, role, context, version, plan }) => ({
          repo: String(repo),
          role: String(role),
          context: String(context),
          version: Number(version),
          steps: (JSON.parse(String(plan)) as Plan).steps,
        })),
    };
  }
  check(
    typeof role === 'string' &&
      /^[a-zA-Z0-9_-]{1,64}$/.test(role) &&
      typeof context === 'string' &&
      /^[a-zA-Z0-9_-]{1,64}$/.test(context) &&
      typeof raw === 'string',
    'Specify a single repository, role and work context',
  );
  const { repo } = parseReference(raw + '#1');
  check(raw.toLowerCase() === repo && allowed.has(repo), 'Expected a registered repository');
  const scope: Scope = [operator, repo, role, context];
  const only = (...keys: string[]) =>
    check(Object.keys(input).every((k) => ['action', 'repo', 'role', 'context', ...keys].includes(k)));
  const planAt = (version?: number): Plan => {
    const statement = 'SELECT plan FROM workflow_versions WHERE operator=? AND repo=? AND role=? AND context=? ';
    const row =
      version === undefined
        ? db.prepare(statement + 'ORDER BY version DESC LIMIT 1').get(...scope)
        : db.prepare(statement + 'AND version=?').get(...scope, version);
    check(row || !version, 'Missing workflow version');
    return row ? JSON.parse(String(row.plan)) : { version: 0, steps: [] };
  };
  const current = planAt();
  const base = current.version;
  if (action === 'history') {
    only();
    const history = db
      .prepare(
        `SELECT plan FROM workflow_versions
      WHERE operator=? AND repo=? AND role=? AND context=? ORDER BY version`,
      )
      .all(...scope)
      .map((row) => JSON.parse(String(row.plan)) as Plan);
    return { scope, current, history };
  }
  if (action === 'decide') {
    const { ticket, answer } = input;
    check(typeof ticket === 'string' && (answer === 'OK' || answer === 'Cancel'));
    const result = verify(db, ticket, scope);
    const { offer, preview } = result;
    if (answer === 'OK' && offer.target) {
      only('ticket', 'answer', 'ref', 'head');
      const live = target(input, repo);
      check(
        live.url === offer.target.url && live.head === offer.target.head,
        'PR changed. Request a fresh suggestion.',
      );
    } else only('ticket', 'answer');
    const digest = createHash('sha256').update(ticket).digest('hex');
    const previous = db.prepare('SELECT answer FROM workflow_receipts WHERE digest=?').get(digest);
    if (previous) check(previous.answer === answer, 'Decision already recorded');
    else {
      if (answer === 'OK') {
        check(base === offer.base, 'Workflow changed. Request a fresh suggestion.');
        check(
          result.notice === notice &&
            JSON.stringify(preview) === JSON.stringify(offer.plan.steps.map((s) => steps[s])),
          'Workflow wording changed. Request a fresh suggestion.',
        );
        if (offer.action !== 'suggest')
          db.prepare('INSERT INTO workflow_versions VALUES(?,?,?,?,?,?)').run(
            ...scope,
            offer.plan.version,
            JSON.stringify(offer.plan),
          );
      }
      db.prepare('INSERT INTO workflow_receipts VALUES(?,?)').run(digest, answer);
    }
    return { ticket, answer, replay: !!previous, authority: 'none', ...(answer === 'OK' && result) };
  }

  const common = { id: randomUUID(), scope, base };
  let offer: Offer;
  if (action === 'propose') {
    only('steps');
    const next = input.steps;
    check(
      Array.isArray(next) &&
        next.length &&
        next.length <= maxSteps &&
        next.every((s) => typeof s === 'string' && Object.hasOwn(steps, s)) &&
        new Set(next).size === next.length,
      'Expected one to six distinct supported workflow steps',
    );
    offer = {
      ...common,
      action: 'save',
      plan: { version: base + 1, steps: next },
      effect: 'Save these steps for future suggestions only.',
    };
  } else if (action === 'rollback') {
    only('version');
    const v = input.version;
    check(
      typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v < base,
      'Expected an earlier workflow version',
    );
    const restored = planAt(v).steps;
    offer = {
      ...common,
      action: 'restore',
      plan: { version: base + 1, steps: restored, restoredFrom: v },
      effect: restored.length
        ? 'Restore these steps for future suggestions only.'
        : 'Disable suggestions for this scope.',
    };
  } else {
    check(action === 'suggest');
    only('ref', 'head');
    const pr = target(input, repo);
    if (!current.steps.length) return { scope, suggestion: null };
    offer = {
      ...common,
      action: 'suggest',
      plan: current,
      target: pr,
      effect: 'Use this plan for this PR and head once.',
    };
  }
  const preview = offer.plan.steps.map((s) => steps[s]);
  const body = Buffer.from(JSON.stringify({ offer, preview, notice })).toString('base64url');
  return { ticket: body + '.' + signature(db, body), offer, preview, choices: ['OK', 'Cancel'], notice, current };
}

// Operator and repository membership are supplied by the authenticated host on every call.
export function workflow(file: string, operator: string, repositories: string[], input: unknown) {
  check(
    typeof operator === 'string' && operator.trim() && operator.length <= 256 && !/[\x00-\x1f]/.test(operator),
  );
  check(input && typeof input === 'object' && !Array.isArray(input));
  const db = open(file);
  try {
    setup(db);
    const result = processRequest(db, operator, repositories, input as Record<string, unknown>);
    db.exec('COMMIT');
    return result;
  } finally {
    db.close();
  }
}
