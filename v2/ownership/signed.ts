import { requireTime } from './deadline.js';
import { createHash, createPublicKey, randomUUID, sign, verify, type KeyObject } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { closeSync, lstatSync, openSync } from 'node:fs';
import { checkSetup, project, type Event, type Handoff } from './tree.js';

// Only public keys are enrolled. Each name denotes one session for the
// lifetime of this tree. A replacement gets its own key and name.
type Setup = { root: string; owner: string; repositories: string[]; members: Record<string, string> };
export type Address = { root: string; incarnation: string; hub: string };
type Edit = { revision: number; generation: number; action: string; args: string[] };
type Request = Address & { actor: string; operation: string; expires: number; edit: Edit | null };
type Envelope = { body: string; signature: string };
type Receipt = { request: string; replay: boolean; view: ReturnType<typeof project> };
export type Policy = {
  // Supplied by the hub, never by the submitted packet. Recheck on replay.
  active: (actor: string, key: string) => boolean;
  // The trusted authority checks the exact operation, task, repo, worker, generation
  // and reservation digest. Neither callback may perform an external effect.
  reserved?: (address: Address, intent: Readonly<Event>) => boolean;
  stopped?: (address: Address, held: Readonly<Handoff>, evidence: string) => boolean;
  // A trusted incoming agent attests to the operator's conversational answer.
  conversationalSuccessor?: (address: Address, actor: string, key: string) => boolean;
  // External user-presence verifier must check the exact signed request.
  confirm?: (digest: string, request: Readonly<Request>) => boolean;
};

function check(value: unknown, message: string): asserts value {
  if (!value) throw Error(message);
}
const digest = (s: string) => createHash('sha256').update(s).digest('hex');
export const publicKey = (key: KeyObject) => createPublicKey(key).export({ format: 'der', type: 'spki' }).toString('base64');
function decode(key: string) {
  const parsed = createPublicKey({ key: Buffer.from(key, 'base64'), format: 'der', type: 'spki' });
  check(parsed.asymmetricKeyType === 'ed25519' && parsed.export({ format: 'der', type: 'spki' }).toString('base64') === key,
    'Invalid session key');
  return parsed;
}

function seal(kind: string, data: unknown, key: KeyObject): Envelope {
  const body = JSON.stringify([kind, data]);
  return { body, signature: sign(null, Buffer.from(body), key).toString('base64') };
}
function authenticate(packet: Envelope, key: string) {
  check(typeof packet.signature === 'string' && verify(null, Buffer.from(packet.body), decode(key),
    Buffer.from(packet.signature, 'base64')), 'Invalid signature');
}

export function initialise(file: string, setup: Setup, hub: KeyObject): Address {
  const { root, owner, repositories, members } = setup;
  checkSetup(root, owner, repositories);
  const address = { root, incarnation: randomUUID(), hub: publicKey(hub) };
  decode(address.hub);
  check(Object.hasOwn(members, owner) && Object.hasOwn(members, 'operator'), 'Missing owner or operator');
  const keys = new Set([address.hub]);
  for (const [name, key] of Object.entries(members)) {
    if (name !== 'operator') checkSetup(root, name, repositories);
    decode(key);
    check(!keys.has(key), 'Duplicate signing identity');
    keys.add(key);
  }
  check(file && file !== ':memory:', 'Expected a private database');
  closeSync(openSync(file, 'wx', 0o600));
  const db = new DatabaseSync(file);
  try {
    db.exec(`PRAGMA synchronous=FULL; BEGIN IMMEDIATE;
      CREATE TABLE principals(actor TEXT PRIMARY KEY, public TEXT UNIQUE NOT NULL) STRICT;
      CREATE TABLE ledger_events(revision INTEGER PRIMARY KEY, operation TEXT UNIQUE NOT NULL,
        digest TEXT NOT NULL, event TEXT NOT NULL) STRICT;`);
    const insert = db.prepare('INSERT INTO principals VALUES(?,?)');
    for (const pair of Object.entries(members)) insert.run(...pair);
    const first: Event = { incarnation: address.incarnation, revision: 1, generation: 1,
      actor: 'operator', action: 'init', args: [root, owner, ...repositories] };
    db.prepare('INSERT INTO ledger_events VALUES(1,?,?,?)').run('init', address.hub, JSON.stringify(first));
    db.exec('COMMIT');
    return address;
  } finally { db.close(); }
}

export function request(address: Address, actor: string, key: KeyObject, edit: Edit | null,
  now = Date.now(), operation: string = randomUUID()) {
  return seal('ledger-owner-request-v1', { ...address, actor, operation, expires: now + 120_000, edit }, key);
}

export function inspect(packet: Envelope, reply: Envelope, address: Address): Receipt {
  const [purpose, sent] = JSON.parse(packet.body);
  check(purpose === 'ledger-owner-request-v1' && sent.hub === address.hub &&
    sent.root === address.root && sent.incarnation === address.incarnation, 'Wrong pinned address');
  authenticate(reply, address.hub);
  const [kind, receipt] = JSON.parse(reply.body);
  check(kind === 'ledger-owner-receipt-v1' && receipt.request === digest(packet.body) &&
    receipt.view.root === address.root, 'Unrelated receipt');
  return receipt;
}

// One hub database per parent. No arbitrary actor, path or role is accepted
// from the client. The unsigned rehearsal uses a different schema.
export function apply(file: string, hub: KeyObject, packet: Envelope, policy: Policy, clock = Date.now) {
  check(typeof packet.body === 'string' && Buffer.byteLength(packet.body) <= 16_384, 'Invalid request');
  const [kind, raw] = JSON.parse(packet.body);
  const input: Request = raw;
  check(kind === 'ledger-owner-request-v1' && input && typeof input.actor === 'string' &&
    typeof input.operation === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(input.operation), 'Invalid request');
  check(lstatSync(file).isFile(), 'Invalid authority');
  const db = new DatabaseSync(file, { readOnly: input.edit === null });
  try {
    db.exec('PRAGMA busy_timeout=2000');
    db.exec(input.edit === null ? 'BEGIN' : 'PRAGMA synchronous=FULL; BEGIN IMMEDIATE');
    const keyOf = (actor: string) => {
      const key = db.prepare('SELECT public FROM principals WHERE actor=?').get(actor)?.public;
      check(typeof key === 'string' && policy.active(actor, key) === true, 'Inactive session');
      return key;
    };
    const actorKey = keyOf(input.actor);
    authenticate(packet, actorKey);
    const rows = db.prepare('SELECT * FROM ledger_events ORDER BY revision').all();
    const events = rows.map(r => JSON.parse(String(r.event)) as Event);
    let view = project(events);
    check(input.root === view.root && input.incarnation === events[0].incarnation &&
      input.hub === rows[0].digest && input.hub === publicKey(hub), 'Wrong authority');
    const now = clock();
    check(Number.isSafeInteger(input.expires) && input.expires > now && input.expires <= now + 120_000, 'Expired request');
    const hash = digest(packet.body);
    const prior = rows.find(row => row.operation === input.operation);
    check(!prior || prior.digest === hash, 'Operation conflict');
    const edit = input.edit;
    if (edit !== null) {
      check(edit && Array.isArray(edit.args) && edit.args.every(a => typeof a === 'string' && a.trim() && a.length <= 2000)
        && typeof edit.action === 'string', 'Invalid edit');
      check(!view.transfers.some(e => (e.action === 'lost' || e.action === 'transfer') && e.args[0] === input.actor), 'Fenced session');
      if (!prior) {
        check(edit.revision === view.revision && edit.generation === view.generation, 'Stale snapshot');
        const { action, args, generation } = edit;
        if (action === 'checkpoint') {
          check(!events.some(e => e.action === 'checkpoint' && e.args[0] === args[0]), 'Checkpoint already recorded');
        }
        if (action === 'succeed') {
          keyOf(args[0]);
          check(!view.transfers.some(e => (e.action === 'lost' || e.action === 'transfer') && e.args[0] === args[0]), 'Fenced successor');
        }
        const event = { operation: input.operation, revision: view.revision + 1, generation, actor: input.actor, action, args };
        const address = { root: input.root, incarnation: input.incarnation, hub: input.hub };
        const held = view.handoffs.find(h => String(h.intent.revision) === args[0]);
        view = project([...events, event]);
        if (action === 'transfer') {
          check(policy.conversationalSuccessor?.(address, input.actor, actorKey) === true, 'Untrusted successor');
        }
        if (action === 'intent' || action === 'self') {
          if (view.deadline) requireTime(view.deadline, now);
          keyOf(args[2]);
          check(!view.transfers.some(e => (e.action === 'lost' || e.action === 'transfer') && e.args[0] === args[2]), 'Fenced worker');
          check(policy.reserved?.(address, structuredClone(event)) === true, 'Missing verified reservation');
        }
        if (action === 'reconcile') {
          check(held && policy.stopped?.(address, held, args[1]) === true, 'Independent stop evidence required');
        }
        if (['mandate', 'pause', 'unpause', 'revoke', 'lost', 'succeed', 'decision', 'budget', 'extend'].includes(action)) {
          check(policy.confirm?.(hash, JSON.parse(packet.body)[1]) === true && input.expires > clock(), 'Operator confirmation required');
        }
        const commitTime = clock();
        check(input.expires > commitTime, 'Expired request');
        if (view.deadline && ['resume', 'consume', 'self', 'intent', 'outcome'].includes(action))
          requireTime(view.deadline, commitTime);
        db.prepare('INSERT INTO ledger_events VALUES(?,?,?,?)').run(event.revision, input.operation, hash, JSON.stringify(event));
      }
    }
    const reply = seal('ledger-owner-receipt-v1', { request: hash, replay: !!prior, view }, hub);
    db.exec('COMMIT');
    return reply;
  } finally { db.close(); }
}
