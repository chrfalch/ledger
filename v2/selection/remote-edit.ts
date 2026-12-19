// EW.6. Exercise the wire boundary without accepting a database path or a live session.
import { selectionReads } from './remote-read.js';
import { createServer } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { PlanningStore } from '../core/planning.js';
import type { PlanningPairingVerifier, SignedSessionProof } from './pairing.js';

type Intent = { space: string; parent: string; kind: 'row' | 'child'; title: string };
function deny(): never { throw Error('Edit unavailable'); }

// One fresh signature per delivery. A retry signs the same approval with a new salt.
export function editNonce(approval: string, salt: string) {
  return createHash('sha256').update(JSON.stringify(['ledger-edit-v1', approval, salt])).digest('hex');
}

export function remoteEditTrial(verifier: PlanningPairingVerifier) {
  const store = PlanningStore.memory();
  function snapshot({ space, parent }: Intent) {
    const selection = store.agentSelections(space);
    const item = store.get(parent);
    const placement = store.getPlacement(space, parent);
    const destination = store.listSpaces().find(s => s.id === space);
    if (!selection?.itemIds.includes(parent) || item?.kind !== 'task' || !placement ||
        'removed' in placement || !destination) deny();
    return { selection: selection.revision, item: item.revision, placement: placement.revision,
      space: destination.revision };
  }
  // Trusted harness only. Simulate approval of one exact title and destination.
  // The peer gets only the opaque handle. It cannot supply a command or change the intent.
  type Grant = { pairingId: string; intent: Intent; guards: ReturnType<typeof snapshot>; unsubscribe: () => void };
  const grants = new Map<string, Grant>();
  function revoke(approval: string) {
    const grant = grants.get(approval);
    if (!grant) return false;
    grants.delete(approval);
    grant.unsubscribe();
    return true;
  }
  function qualified(pairingId: string) {
    const pairing = verifier.getPairing(pairingId);
    return pairing?.proofStatus === 'synthetic-only' && pairing.allowedActions.includes('edit-scoped');
  }
  function checkGrant(approval: string, grant: Grant) {
    try {
      if (JSON.stringify(snapshot(grant.intent)) !== JSON.stringify(grant.guards) ||
          !qualified(grant.pairingId) || grants.get(approval) !== grant) deny();
    } catch {
      revoke(approval);
      deny();
    }
  }
  function approve(pairingId: string, { space, parent, kind, title }: Intent) {
    if (!['row', 'child'].includes(kind) || typeof title !== 'string' || !title.trim() || title !== title.trim()) deny();
    const intent = { space, parent, kind, title };
    const approval = randomUUID();
    try {
      if (!qualified(pairingId)) deny();
      const guards = snapshot(intent);
      const unsubscribe = verifier.onRevoke(pairingId, () => grants.delete(approval));
      grants.set(approval, { pairingId, intent, guards, unsubscribe });
    } catch { return deny(); }
    return approval;
  }
  function deliver(json: string) {
    try {
      if (Buffer.byteLength(json) > 8192) deny();
      const request = JSON.parse(json);
      if (Object.keys(request).sort().join(',') !== 'approval,proof,salt') deny();
      const { approval, proof, salt } = request as { approval: string; proof: SignedSessionProof; salt: string };
      const grant = grants.get(approval);
      if (!grant || typeof salt !== 'string' || !salt || proof.requestNonce !== editNonce(approval, salt)) deny();
      return store.writeBatch(() => {
        const call = verifier.verifyCall({ pairingId: grant.pairingId, action: 'edit-scoped',
          requestedDataClass: 'synthetic', runtimeProof: proof });
        if (call.proofStatus !== 'synthetic-only') deny();
        checkGrant(approval, grant);
        const { space, parent, kind, title } = grant.intent;
        const rowId = 'row-' + approval;
        const row = store.apply({ action: 'create-row', operation: 'add-' + approval,
          parentId: parent, rowId, title, revision: 0 });
        const result = kind === 'row' ? row : store.promoteAndPlace({
          action: 'promote-row', operation: 'promote-' + approval,
          parentId: parent, rowId, childId: 'child-' + approval, revision: row.revision,
        }, space, 'place-' + approval).child;
        // Check immediately before leaving the writer. Throwing here also
        // rolls back the nested commands and their idempotency receipts.
        checkGrant(approval, grant);
        return { id: 'rowId' in result ? result.rowId : result.id, revision: result.revision };
      });
    } catch { return deny(); }
  }
  function dispose() {
    for (const approval of grants.keys()) revoke(approval);
    store.close();
  }
  return { store, approve, revoke, deliver, dispose };
}

// Deliberately separate from the canvas server. There is no endpoint to issue
// authority or select a database, and only synthetic pairings can be used.
export async function serveRemoteEditTrial(verifier: PlanningPairingVerifier) {
  const trial = remoteEditTrial(verifier);
  const reads = selectionReads(trial.store, verifier);
  let closed = false;
  const server = createServer({ requestTimeout: 5000, headersTimeout: 5000 }, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Connection', 'close');
    const length = Number(req.headers['content-length']);
    if (req.method !== 'POST' || closed || !['/edit', '/read', '/subscribe'].includes(req.url ?? '') ||
        req.headers.origin !== undefined || req.headers.cookie !== undefined || req.headers['sec-fetch-site'] !== undefined ||
        req.headers.host !== '127.0.0.1:' + req.socket.localPort ||
        req.headers['content-type'] !== 'application/json' || !Number.isInteger(length) ||
        length < 1 || length > 8192) {
      res.writeHead(400).end();
      return;
    }
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const packet = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
      if (closed || res.destroyed) return res.end();
      if (req.url === '/subscribe') {
        res.setHeader('Content-Type', 'application/x-ndjson');
        const detach = reads.subscribe(packet, {
          send: line => res.write(line),
          end: () => res.end(),
        });
        res.once('close', detach);
        return;
      }
      const receipt = req.url === '/read' ? reads.read(packet) : trial.deliver(packet);
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(receipt));
    } catch {
      if (res.headersSent) res.destroy();
      else res.writeHead(403).end();
    }
  });
  server.once('close', trial.dispose);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') deny();
  // Reap quiet streams even without an item event. Each delivery also
  // rechecks the grant synchronously, independently of this timer.
  const sweep = setInterval(() => {
    try { reads.refresh(); } catch { reads.closeReads(); }
  }, 250);
  sweep.unref();
  const url = 'http://127.0.0.1:' + address.port + '/edit';
  return { ...trial, ...reads, url, close() {
    if (closed) return;
    closed = true;
    clearInterval(sweep);
    reads.closeReads();
    server.close();
  } };
}
