// EW.6. Exercise the wire boundary without accepting a database path or a live session.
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
  const grants = new Map<string, { pairingId: string; intent: Intent; guards: ReturnType<typeof snapshot> }>();
  function approve(pairingId: string, { space, parent, kind, title }: Intent) {
    if (!['row', 'child'].includes(kind) || typeof title !== 'string' || !title.trim() || title !== title.trim()) deny();
    const intent = { space, parent, kind, title };
    const approval = randomUUID();
    grants.set(approval, { pairingId, intent, guards: snapshot(intent) });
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
        if (call.proofStatus !== 'synthetic-only' ||
            JSON.stringify(snapshot(grant.intent)) !== JSON.stringify(grant.guards)) deny();
        const { space, parent, kind, title } = grant.intent;
        const rowId = 'row-' + approval;
        const row = store.apply({ action: 'create-row', operation: 'add-' + approval,
          parentId: parent, rowId, title, revision: 0 });
        if (kind === 'row') return { id: rowId, revision: row.revision };
        const { child } = store.promoteAndPlace({ action: 'promote-row', operation: 'promote-' + approval,
          parentId: parent, rowId, childId: 'child-' + approval, revision: row.revision }, space, 'place-' + approval);
        return { id: child.id, revision: child.revision };
      });
    } catch { return deny(); }
  }
  return { store, approve, revoke: (approval: string) => grants.delete(approval), deliver };
}

// Deliberately separate from the canvas server. There is no endpoint to issue
// authority or select a database, and only synthetic pairings can be used.
export async function serveRemoteEditTrial(verifier: PlanningPairingVerifier) {
  const trial = remoteEditTrial(verifier);
  const server = createServer({ requestTimeout: 5000, headersTimeout: 5000 }, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Connection', 'close');
    const length = Number(req.headers['content-length']);
    if (req.method !== 'POST' || req.url !== '/edit' || req.headers.origin !== undefined ||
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
      const receipt = trial.deliver(packet);
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(receipt));
    } catch {
      res.writeHead(403).end();
    }
  });
  server.once('close', () => trial.store.close());
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') deny();
  return { ...trial, url: 'http://127.0.0.1:' + address.port + '/edit', close: () => server.close() };
}
