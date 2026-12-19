// Disposable D.3 verifier. The trusted supervisor signs what it ran and
// observed. No identity or runtime claim from the child is authoritative.
import { createHash, verify, type KeyObject } from 'node:crypto';
import type { Handoff } from './tree.js';
import { inspect, type Address } from './signed.js';

export const program = `
  if (['fs.read','fs.write','child','worker','net'].some(k => process.permission.has(k))) process.exit(1);
  process.stdout.write(process.argv[1]);
`;
export const sha = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');
export type Assignment = {
  incarnation: string; operation: string; actor: string; generation: number;
  task: string; repo: string; worker: string; host: string; cwd: string;
  node: string; version: string; observer: string;
};
export type Proof = { body: string; signature: string };

export function expected(a: Assignment) {
  return JSON.stringify(['ledger-d3-process-v1', a.incarnation, a.operation, a.actor, a.generation,
    a.task, a.repo, a.worker, a.host, a.cwd, a.node, a.version, a.observer,
    '--permission', sha(program), 0, sha(a.operation)]);
}

// Validate the recorded intent against a separately installed hub address.
// This does not grant a launch or establish current ownership after receipt.
export function checkAssignment(address: Address, a: Assignment, original: Parameters<typeof inspect>[0],
  receipt: Parameters<typeof inspect>[1], now = Date.now()) {
  const { replay, view } = inspect(original, receipt, address);
  const [, sent] = JSON.parse(original.body);
  const intent = view.handoffs.find(h => h.intent.operation === a.operation)?.intent;
  if (replay || view.lost || view.owner !== a.actor || view.generation !== a.generation ||
      address.incarnation !== a.incarnation || sent.operation !== a.operation ||
      sent.edit?.action !== 'intent' || sent.expires <= now || sent.expires > now + 120_000 ||
      !intent || intent.actor !== a.actor || intent.generation !== a.generation || intent.revision !== view.revision ||
      JSON.stringify(intent.args) !== JSON.stringify([a.task, a.repo, a.worker, sha(expected(a))]))
    throw Error('Unmatched handoff');
}

export function provesStop(address: Address, held: Handoff, ref: string, a: Assignment,
  observer: KeyObject, proof?: Proof) {
  const { intent } = held;
  const [task, repo, worker, digest] = intent.args;
  if (!proof || typeof proof.signature !== 'string') return false;
  const signature = Buffer.from(proof.signature, 'base64');
  return signature.length === 64 && signature.toString('base64') === proof.signature &&
    !held.resolution && intent.action === 'intent' && observer.type === 'public' && observer.asymmetricKeyType === 'ed25519' &&
    observer.export({ format: 'der', type: 'spki' }).toString('base64') === a.observer &&
    address.incarnation === a.incarnation && intent.operation === a.operation &&
    intent.actor === a.actor && intent.generation === a.generation &&
    task === a.task && repo === a.repo && worker === a.worker &&
    proof.body === expected(a) && digest === sha(proof.body) && ref === sha(proof.signature) &&
    verify(null, Buffer.from(proof.body), observer, signature);
}
