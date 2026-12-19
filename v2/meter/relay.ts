import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseUploadBatch } from '../usage-trial/http.js';
import { decodeAttempt } from './decode.js';
import { HubMeterStore, LocalMeterJournal, type MeterUploadBatch } from './store.js';

type Scope = { installation: string; task: string; parent: string | null; run: string };
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const publicId = (key: KeyObject) => createPublicKey(key).export({ format: 'der', type: 'spki' }).toString('base64');

function seal(body: string, key: KeyObject) {
  if (Buffer.byteLength(body) > 1024 * 1024) throw Error('Oversized relay message');
  return JSON.stringify({ body, signature: sign(null, Buffer.from(body), key).toString('base64') });
}

function unseal(text: string, peer: string) {
  if (Buffer.byteLength(text) > 3 * 1024 * 1024) throw Error('Oversized relay envelope');
  const { body, signature } = JSON.parse(text);
  const key = createPublicKey({ key: Buffer.from(peer, 'base64'), format: 'der', type: 'spki' });
  if (typeof body !== 'string' || key.asymmetricKeyType !== 'ed25519' ||
      !verify(null, Buffer.from(body), key, Buffer.from(signature, 'base64'))) throw Error('Invalid relay signature');
  return body as string;
}

function scoped(raw: unknown, scope: Scope) {
  const batch = parseUploadBatch(raw, scope.installation);
  if (!scope.task || !scope.run || !scope.installation ||
      [...batch.usage, ...batch.events].some(row => row.taskId !== scope.task ||
        row.runId !== scope.run || row.parentTaskId !== scope.parent) ||
      Object.keys(batch.pendingRemainingByTask ?? {}).some(id => id !== scope.task) ||
      batch.events.some(e => e.kind !== 'attempt' || e.sourceEventId !==
        JSON.stringify(['provider-attempt', scope.installation, scope.run, e.attemptId])))
    throw Error('Outside approved attempt scope');
  return batch;
}

// A fresh journal upload has a random batchId. Bind the receipt to all
// durable content instead so an identical retry after restart can settle.
function content(batch: MeterUploadBatch, scope: Scope) {
  return JSON.stringify(['ledger-meter-v1', { ...scoped(batch, scope), batchId: 'relay' }]);
}

export async function exchange(journal: LocalMeterJournal, scope: Scope, worker: KeyObject,
  hubId: string, transfer: (packet: string) => string) {
  return journal.uploadPending({ upload(batch) {
    const body = content(batch, scope);
    const reply = unseal(transfer(seal(body, worker)), hubId);
    const [kind, hash, ack] = JSON.parse(reply);
    if (kind !== 'ledger-meter-receipt-v1' || hash !== digest(body) ||
        JSON.stringify(ack.acceptedUsageKeys) !== JSON.stringify(batch.usage.map(u => u.dedupKey)) ||
        JSON.stringify(ack.acceptedEventIds) !== JSON.stringify(batch.events.map(e => e.sourceEventId)))
      throw Error('Mismatched receipt');
    return { ...ack, batchId: batch.batchId };
  } }, { batchSize: 128 });
}

export function receive(hub: HubMeterStore, scope: Scope, hubKey: KeyObject, workerId: string, packet: string) {
  const body = unseal(packet, workerId);
  const [kind, raw] = JSON.parse(body);
  if (kind !== 'ledger-meter-v1') throw Error('Wrong relay message');
  const batch = scoped(raw, scope);
  const hash = digest(body);
  const ack = hub.ingest({ ...batch, batchId: hash });
  return seal(JSON.stringify(['ledger-meter-receipt-v1', hash, ack]), hubKey);
}

async function main([mode, keyPath, db, scopeJson, peer, ...rest]: string[]) {
  if (mode === 'key' && keyPath && !db) {
    const { privateKey } = generateKeyPairSync('ed25519');
    writeFileSync(keyPath, privateKey.export({ format: 'pem', type: 'pkcs8' }), { flag: 'wx', mode: 0o600 });
    return publicId(privateKey);
  }
  if (!db || db === ':memory:' || !scopeJson || rest.length) throw Error();
  const key = createPrivateKey(readFileSync(keyPath));
  if (key.asymmetricKeyType !== 'ed25519') throw Error();
  const scope = JSON.parse(scopeJson) as Scope;
  const stdin = () => readFileSync(0, 'utf8');
  if (mode === 'receive' && peer) {
    const hub = HubMeterStore.open(db);
    try { return receive(hub, scope, key, peer, stdin()); } finally { hub.close(); }
  }
  if (!['queue','send','ack'].includes(mode)) throw Error();
  const journal = LocalMeterJournal.open(db, scope.installation);
  try {
    if (mode === 'queue') {
      const { installation, event, rows } = decodeAttempt(JSON.parse(stdin()));
      scoped({ installation, events: [event], usage: rows, batchId: 'queue' }, scope);
      journal.recordAttempt(event, rows);
      return 'Queued';
    }
    const sent = new Error('Awaiting receipt');
    let packet: string | undefined;
    try {
      const result = await exchange(journal, scope, key, peer, message => {
        if (mode === 'ack') return stdin();
        packet = message;
        throw sent;
      });
      if (mode === 'send') throw Error('Nothing pending');
      return JSON.stringify(result);
    } catch (error) {
      if (error !== sent || !packet) throw error;
      return packet;
    }
  } finally { journal.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main(process.argv.slice(2)).then(console.log).catch(() => {
    console.error('Meter relay failed. Check scope, keys, pending records and receipt. Retry with the same databases.');
    process.exitCode = 1;
  });
