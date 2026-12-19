// Disposable selection-only channel. Only the harness can issue a grant.
// Never accept a store path, session name or list of targets on the wire.
import { createHash, randomUUID } from 'node:crypto';
import type { PlanningStore } from '../core/planning.js';
import type { PlanningPairingVerifier } from './pairing.js';

type Action = 'read' | 'subscribe';
type Sink = { send(line: string): boolean; end(): void };
type Grant = {
  pairingId: string; space: string; snapshot: string; ids: string[];
  streams: Set<Sink>; detach(): void;
};

export function selectionNonce(action: Action, grant: string, salt: string) {
  return createHash('sha256').update(JSON.stringify(['ledger-selection-v1', action, grant, salt])).digest('hex');
}

function deny(): never { throw Error('Selection unavailable'); }

export function selectionReads(store: PlanningStore, verifier: PlanningPairingVerifier) {
  const grants = new Map<string, Grant>();
  function snapshot(space: string) {
    const selected = store.agentSelections(space);
    if (!selected?.itemIds.length) deny();
    const items = selected.itemIds.map(id => {
      const placement = store.getPlacement(space, id);
      const item = store.get(id);
      if (!placement || 'removed' in placement || !item) deny();
      return { placement: placement.revision, item: { id, revision: item.revision, kind: item.kind, title: item.title } };
    });
    return { revision: selected.revision, items };
  }
  function revokeRead(id: string) {
    const grant = grants.get(id);
    if (!grant) return;
    grants.delete(id);
    grant.detach();
    for (const stream of grant.streams) {
      try { stream.end(); } catch { /* A disconnected peer cannot block other closures. */ }
    }
    grant.streams.clear();
  }
  function share(pairingId: string, space: string) {
    const pairing = verifier.getPairing(pairingId);
    if (pairing?.accessClass !== 'synthetic' || !pairing.allowedActions.includes('read')) deny();
    const view = store.writeBatch(() => snapshot(space));
    const id = randomUUID();
    const detach = verifier.onRevoke(pairingId, () => revokeRead(id));
    grants.set(id, { pairingId, space, snapshot: JSON.stringify(view),
      ids: view.items.map(entry => entry.item.id), streams: new Set(), detach });
    return id;
  }
  function current(id: string, grant: Grant) {
    try {
      const view = store.writeBatch(() => snapshot(grant.space));
      if (JSON.stringify(view) !== grant.snapshot || !verifier.getPairing(grant.pairingId) ||
          grants.get(id) !== grant) deny();
      return view.items.map(entry => entry.item);
    } catch {
      revokeRead(id);
      return deny();
    }
  }
  function authenticate(packet: string, action: Action) {
    try {
      if (Buffer.byteLength(packet) > 8192) deny();
      const request = JSON.parse(packet);
      if (Object.keys(request).sort().join(',') !== 'grant,proof,salt') deny();
      const { grant: id, proof, salt } = request;
      const grant = grants.get(id);
      if (!grant || typeof salt !== 'string' || !salt || proof.requestNonce !== selectionNonce(action, id, salt)) deny();
      const call = verifier.verifyCall({ pairingId: grant.pairingId, action,
        requestedDataClass: 'synthetic', runtimeProof: proof });
      if (call.accessClass !== 'synthetic') deny();
      return { grant, items: current(id, grant) };
    } catch { return deny(); }
  }
  function subscribe(packet: string, stream: Sink) {
    const { grant, items } = authenticate(packet, 'subscribe');
    grant.streams.add(stream);
    const close = () => grant.streams.delete(stream);
    try {
      if (!stream.send(JSON.stringify(items) + '\n')) { close(); stream.end(); }
    } catch { close(); throw Error('Stream unavailable'); }
    return close;
  }
  function refresh(changed?: string) {
    verifier.sweepExpired();
    for (const [id, grant] of grants) {
      try { current(id, grant); } catch { continue; }
      if (!changed || !grant.ids.includes(changed)) continue;
      for (const stream of grant.streams) {
        try {
          const items = current(id, grant);
          if (stream.send(JSON.stringify(items) + '\n')) continue;
        } catch { /* Drop a slow or disconnected subscriber. */ }
        if (grant.streams.delete(stream)) {
          try { stream.end(); } catch { /* Already disconnected. */ }
        }
      }
    }
  }
  return { share, revokeRead, read: (packet: string) => authenticate(packet, 'read').items,
    subscribe, refresh, closeReads() { for (const id of grants.keys()) revokeRead(id); } };
}
