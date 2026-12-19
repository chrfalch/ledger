import { createCipheriv, createDecipheriv, createHash, generateKeyPairSync, randomBytes,
  randomUUID, sign, verify } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ExecutionJournal, FixtureWitness, type Start } from '../execution/journal.js';
import { SubscriptionRegistry } from '../subscriptions/index.js';

function keys() {
  return generateKeyPairSync('ed25519', {
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
}

function signature(key: string, message: string) {
  return sign(null, Buffer.from(message), key).toString('base64');
}

function check(key: string, message: string, proof: string) {
  if (!verify(null, Buffer.from(message), key, Buffer.from(proof, 'base64'))) throw Error('Invalid proof');
}

function sync(path: string) {
  const fd = openSync(path, 'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function save(path: string, data: string | Buffer) {
  writeFileSync(path, data, { flag: 'wx', mode: 0o600 });
  sync(path);
  sync(dirname(path));
}

function fresh(dir: string) {
  mkdirSync(dir, { mode: 0o700 });
  sync(dirname(dir));
}

function read(path: string) { return readFileSync(path, 'utf8'); }
function hash(bytes: Buffer) { return createHash('sha256').update(bytes).digest('hex'); }

type Identity = { installation: string; publicKey: string; proof: string };
type Enrollment = { trial: string; verifier: string; old: Identity; current: Identity };

function identity(trial: string): Identity {
  const installation = randomUUID();
  const pair = keys();
  return { installation, publicKey: pair.publicKey,
    proof: signature(pair.privateKey, JSON.stringify([trial, 'worker', installation])) };
}

export function worker(dir: string) {
  fresh(dir);
  const trial = randomUUID();
  const receipt = keys();
  save(join(dir, 'signer'), receipt.privateKey);
  save(join(dir, 'enrollment'), JSON.stringify({ trial, verifier: receipt.publicKey,
    old: identity(trial), current: identity(trial) }));
}

export function authorize(db: DatabaseSync, trial: string, identity: Identity) {
  const row = db.prepare('SELECT * FROM installations WHERE id=? AND trial=?')
    .get(identity.installation, trial);
  if (!row || row.publicKey !== identity.publicKey) throw Error('Unknown installation');
  check(identity.publicKey, JSON.stringify([trial, 'worker', identity.installation]), identity.proof);
  if (row.revoked) throw Error('Revoked installation');
}

function requireRevoked(db: DatabaseSync, trial: string, old: Identity) {
  try {
    authorize(db, trial, old);
  } catch (error) {
    if (error instanceof Error && error.message === 'Revoked installation') return;
    throw error;
  }
  throw Error('Old worker still authorized');
}

const binding = { machine: 'worker', provider: 'fixture', instance: 'one', subscription: 'pool' };
const files = ['hub.sqlite', 'witness.sqlite'];

// Closed stores in one quiescent fixture. Never take paths from an incoming packet.
const combined = [...files, 'planning.sqlite', 'usage.sqlite', 'evidence.sqlite', 'replica.sqlite'];
function image(dir: string, name: string) {
  const path = join(dir, name);
  if (['-wal', '-journal'].some(suffix => existsSync(path + suffix))) throw Error('Unsettled database');
  return readFileSync(path).toString('base64');
}

function stage(dir: string, enrollment: Enrollment) {
  const { trial, old, current } = enrollment;
  const db = new DatabaseSync(join(dir, files[0]));
  try {
    const journal = ExecutionJournal.create(db, new FixtureWitness(join(dir, files[1])));
    db.exec('CREATE TABLE installations(id TEXT PRIMARY KEY, trial TEXT, publicKey TEXT UNIQUE, revoked INTEGER) STRICT');
    for (const device of [old, current]) {
      db.prepare('INSERT INTO installations VALUES (?,?,?,0)').run(device.installation, trial, device.publicKey);
      authorize(db, trial, device);
    }
    db.prepare('UPDATE installations SET revoked=1 WHERE id=?').run(old.installation);
    requireRevoked(db, trial, old);
    const registry = SubscriptionRegistry.create(db);
    registry.register({ id: binding.subscription, provider: binding.provider, slots: 1 });
    registry.bind(binding);
    registry.report({ ...binding, at: 1, remaining: 90 }, 1);
    const start: Start = { operation: randomUUID(), caller: 'fixture', task: 'task', repo: 'repo',
      host: binding.machine, installation: current.installation, session: randomUUID(),
      parentRun: null, model: null, provider: null, runtime: null };
    journal.register(start, { provider: binding.provider, model: 'test', runtime: 'record', policyRevision: '1' });
    journal.reserve(start, () => {
      authorize(db, trial, current);
      return { kind: 'ready', policyRevision: '1', validUntil: Date.now() + 60000, hostLimit: 1, outside: 0 };
    }, tx => new SubscriptionRegistry(tx).reserveNew({ machine: binding.machine, provider: binding.provider,
      session: start.session!, now: 1, maxAgeMs: 10 }));
    return start;
  } finally { db.close(); }
}

type Trust = { enrollment: Enrollment; key: string; digest: string; complete?: boolean };
const context = (trial: string, complete = false) =>
  Buffer.from(JSON.stringify([complete ? 'ledger-d6-v1' : 'ledger-r2-v1', trial, 2]));

export function prepare(dir: string, enrollmentPath: string, populate?: (start: Start) => void) {
  fresh(dir);
  const enrollment: Enrollment = JSON.parse(read(enrollmentPath));
  const start = stage(dir, enrollment);
  const { operation } = start;
  const complete = !!populate;
  if (populate) populate(start);
  const images = (complete ? combined : files).map(name => image(dir, name));
  const key = randomBytes(32);
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(context(enrollment.trial, complete));
  const packet = Buffer.concat([context(enrollment.trial, complete), nonce, cipher.update(JSON.stringify({ operation, images })),
    cipher.final(), cipher.getAuthTag()]);
  const digest = hash(packet);
  save(join(dir, 'escrow'), JSON.stringify({ enrollment, key: key.toString('hex'), digest, complete }));
  save(join(dir, 'packet'), packet);
  return { status: 'unconfirmed', digest };
}

function receiptMessage(trial: string, digest: string, complete = false) {
  return JSON.stringify(['stored', context(trial, complete).toString(), digest]);
}

// The operator supplies the hub digest over the trusted pairing channel.
export function store(dir: string, packetPath: string, expected: string) {
  const { trial, verifier }: Enrollment = JSON.parse(read(join(dir, 'enrollment')));
  const packet = readFileSync(packetPath);
  const complete = packet.subarray(0, context(trial, true).length).equals(context(trial, true));
  if (hash(packet) !== expected || !packet.subarray(0, context(trial, complete).length).equals(context(trial, complete))) throw Error('Wrong transfer');
  const path = join(dir, 'checkpoint');
  try { save(path, packet); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    sync(path);
    sync(dir);
  }
  if (hash(readFileSync(path)) !== expected) throw Error('Checkpoint conflict');
  const message = receiptMessage(trial, expected, complete);
  const proof = signature(read(join(dir, 'signer')), message);
  check(verifier, message, proof);
  return proof;
}

function verified(escrow: string, packetPath: string, proof: string) {
  const { enrollment, key, digest, complete }: Trust = JSON.parse(read(escrow));
  check(enrollment.verifier, receiptMessage(enrollment.trial, digest, complete), proof);
  const packet = readFileSync(packetPath);
  if (hash(packet) !== digest) throw Error('Checkpoint mismatch');
  const body = packet.subarray(context(enrollment.trial, complete).length);
  const decipher = createDecipheriv('aes-256-gcm', Buffer.from(key, 'hex'), body.subarray(0, 12));
  decipher.setAAD(context(enrollment.trial, complete));
  decipher.setAuthTag(packet.subarray(-16));
  const data = Buffer.concat([decipher.update(body.subarray(12, -16)), decipher.final()]);
  const { operation, images }: { operation: string; images: string[] } = JSON.parse(data.toString());
  const names = complete ? combined : files;
  if (images.length !== names.length) throw Error('Incomplete checkpoint');
  return { operation, images, names, enrollment, receipt: hash(Buffer.from(proof, 'base64')) };
}

function inspect(dir: string, snapshot: ReturnType<typeof verified>) {
  const { operation, enrollment: { trial, old, current }, receipt } = snapshot;
  const db = new DatabaseSync(join(dir, files[0]));
  try {
    const journal = ExecutionJournal.open(db, new FixtureWitness(join(dir, files[1])));
    const op = journal.status(operation, 'fixture');
    authorize(db, trial, current);
    requireRevoked(db, trial, old);
    const pin = op.pin;
    if (op.state !== 'queued' || op.start.installation !== current.installation ||
        !pin || pin.session !== op.start.session ||
        !db.prepare(`SELECT 1 FROM subscription_pins WHERE session=? AND machine=? AND instance=?
          AND subscription=? AND provider=? AND released=0`)
          .get(pin.session, pin.machine, pin.instance, pin.subscription, pin.provider) ||
        db.prepare('SELECT confirmed FROM recovery').get()?.confirmed !== 2) throw Error('Invalid reservation');
    return { trial, operation, installation: current.installation, revoked: old.installation, receipt, pin };
  } finally { db.close(); }
}

export function confirm(dir: string, proof: string) {
  const snapshot = verified(join(dir, 'escrow'), join(dir, 'packet'), proof);
  for (const [i, name] of snapshot.names.entries()) {
    if (image(dir, name) !== snapshot.images[i]) throw Error('Hub changed');
  }
  const evidence = inspect(dir, snapshot);
  const path = join(dir, 'recorded');
  try { save(path, JSON.stringify(evidence)); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || read(path) !== JSON.stringify(evidence)) throw error;
    sync(path);
    sync(dir);
  }
  return evidence;
}

export function restore(dir: string, escrow: string, checkpoint: string, proof: string) {
  const snapshot = verified(escrow, checkpoint, proof);
  fresh(dir);
  snapshot.names.forEach((name, i) => save(join(dir, name), Buffer.from(snapshot.images[i], 'base64')));
  return inspect(dir, snapshot);
}
