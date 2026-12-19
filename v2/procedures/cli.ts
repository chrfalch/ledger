import { createHash, randomUUID } from 'node:crypto';
import { closeSync, lstatSync, openSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { parseReference } from '../follow/reference.js';

// Only short, closed-vocabulary plans are stored. No free-form prompts or executable commands.
const steps = {
  'expo-bot': 'Ask before requesting @expo-bot as reviewer',
  'wait-review': 'Check for review updates on request',
  triage: 'Summarize checks and outstanding feedback',
  review: 'Draft a review for the operator',
  rereview: 'Revisit earlier findings against the new head',
  approvals: 'Check required approvals',
  reply: 'Draft replies for separate sign-off',
} as const;
type Step = keyof typeof steps;
type Plan = { version: number; steps: Step[]; restoredFrom?: number };
type Offer = {
  id: string; scope: string[]; base: number; action: 'save' | 'restore' | 'suggest';
  plan: Plan; target?: { url: string; head: string }; effect: string;
};
const hash = (body: string) => createHash('sha256').update(body).digest('hex');
function check(ok: unknown, message = 'Invalid procedure arguments'): asserts ok {
  if (!ok) throw Error(message);
}

function command(db: DatabaseSync, [action, operator, repository, role, context, ...args]: string[]) {
  check([operator, role, context].every(s => s && /^[a-zA-Z0-9_-]{1,64}$/.test(s)));
  const { repo } = parseReference(repository + '#1');
  const scope = [operator, repo, role, context];
  const key = JSON.stringify(scope);
  const history = db.prepare('SELECT plan FROM versions WHERE scope=? ORDER BY version').all(key)
    .map(row => JSON.parse(String(row.plan)) as Plan);
  const current = history.at(-1) ?? { version: 0, steps: [] };
  const base = current.version;
  if (action === 'history') {
    check(!args.length);
    return { scope, current, history };
  }
  if (action === 'decide') {
    const [ticket, answer] = args;
    check(args.length === 2 && (answer === 'OK' || answer === 'Cancel'));
    const row = db.prepare('SELECT body,answer FROM offers WHERE scope=? AND ticket=?').get(key, ticket);
    check(row && hash(String(row.body)) === ticket, 'Unknown or altered suggestion');
    const { offer, preview, notice }: { offer: Offer; preview: string[]; notice: string } = JSON.parse(String(row.body));
    const replay = row.answer !== null;
    if (replay) check(row.answer === answer, 'Decision already recorded');
    else {
      if (answer === 'OK') {
        check(JSON.stringify(preview) === JSON.stringify(offer.plan.steps.map(step => steps[step])), 'Procedure wording changed');
        check(base === offer.base, 'Procedure changed. Request a fresh suggestion.');
        if (offer.action !== 'suggest') {
          db.prepare('INSERT INTO versions VALUES (?,?,?)').run(key, offer.plan.version, JSON.stringify(offer.plan));
        }
      }
      db.prepare('UPDATE offers SET answer=? WHERE ticket=?').run(answer, ticket);
    }
    return { ticket, answer, replay, authority: 'none', ...(answer === 'OK' && { offer, preview, notice }) };
  }

  let offer: Offer;
  const common = { id: randomUUID(), scope, base };
  if (action === 'propose') {
    check(args.length && args.length <= 6 && args.every(s => Object.hasOwn(steps, s)) && new Set(args).size === args.length);
    offer = { ...common, action: 'save', plan: { version: base + 1, steps: args as Step[] },
      effect: 'Save this procedure for future suggestions only.' };
  } else if (action === 'rollback') {
    check(args.length === 1 && /^(0|[1-9][0-9]*)$/.test(args[0]));
    const version = Number(args[0]);
    check(version < base, 'Expected an earlier version');
    offer = { ...common, action: 'restore',
      plan: { version: base + 1, steps: version ? history[version - 1].steps : [], restoredFrom: version },
      effect: version ? 'Restore these steps for future suggestions only.' : 'Disable future suggestions for this scope.' };
  } else {
    check(action === 'suggest' && args.length === 2 && /^[a-f0-9]{40}$/.test(args[1]));
    const ref = parseReference(args[0]);
    check(ref.repo === repo, 'Different repository');
    if (!current.steps.length) return { scope, suggestion: null };
    offer = { ...common, action, plan: current, target: { url: ref.url, head: args[1] },
      effect: 'Record this plan for this PR and head only.' };
  }
  const preview = offer.plan.steps.map(step => steps[step]);
  const notice = 'Cancel declines this suggestion. Neither choice authorizes execution, publication, approval or merge.';
  const body = JSON.stringify({ offer, preview, notice });
  const ticket = hash(body);
  db.prepare('INSERT INTO offers(ticket,scope,body) VALUES (?,?,?)').run(ticket, key, body);
  return { ticket, offer, preview, choices: ['OK', 'Cancel'], notice };
}

export function run([file, ...args]: string[]) {
  check(file && args.length);
  const init = args.length === 1 && args[0] === 'init';
  if (init) closeSync(openSync(file, 'wx', 0o600));
  check(lstatSync(file).isFile(), 'Expected a regular file');
  const db = new DatabaseSync(file, { readOnly: args[0] === 'history' });
  try {
    db.exec('PRAGMA busy_timeout=1000');
    if (init) {
      db.exec(`BEGIN;
        CREATE TABLE versions(scope TEXT, version INTEGER, plan TEXT NOT NULL, PRIMARY KEY(scope,version)) STRICT;
        CREATE TABLE offers(ticket TEXT PRIMARY KEY, scope TEXT NOT NULL, body TEXT NOT NULL, answer TEXT) STRICT;
        COMMIT;`);
      return { initialized: true };
    }
    db.exec(args[0] === 'history' ? 'BEGIN' : 'BEGIN IMMEDIATE');
    const result = command(db, args);
    db.exec('COMMIT');
    return result;
  } finally { db.close(); } // Closing rolls back a failed decision.
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { console.log(JSON.stringify(run(process.argv.slice(2)), null, 2)); }
  catch (error) {
    console.error(error instanceof Error ? error.message : 'Procedure failed');
    process.exitCode = 1;
  }
}
