import { PlanningStore, type Item } from '../core/planning.js';

type Identity = {
  installation: string; environment: string; thread: string; generation: number;
};
type Reference = Pick<Item, 'id' | 'revision'>;
type SelectedItem = Pick<Item, 'id' | 'revision' | 'kind' | 'title'>;
type Grant = {
  selection: Reference[];
  listeners: Set<(item: SelectedItem) => void>;
};
type Session = {
  identity: Identity;
  challenge?: { token: symbol; expires: number };
  pairing?: { token: symbol; expires: number; grants: Map<symbol, Grant> };
};

const challengeLifetimeMs = 30_000;
const pairingLifetimeMs = 300_000;

function threadKey({ installation, environment, thread }: Identity) {
  return JSON.stringify([installation, environment, thread]);
}

function deny(): never { throw Error('Selection unavailable'); }

// Only the harness gets the fixture. Each openSession result models a separate
// trusted adapter channel. Its caller cannot choose an identity on a request.
export function selectionFixture() {
  const store = PlanningStore.memory();
  // One registry per store and authority epoch. Replacing a session or the
  // registry invalidates even closures retaining an old session object.
  const sessions = new Map<string, Session>();
  let now = 0;

  function invalidate(session: Session) {
    session.challenge = undefined;
    for (const grant of session.pairing?.grants.values() ?? []) grant.listeners.clear();
    session.pairing = undefined;
  }

  function advance(ms: number) {
    if (!Number.isSafeInteger(ms) || ms < 0 || !Number.isSafeInteger(now + ms + pairingLifetimeMs)) {
      throw Error('Invalid interval');
    }
    now += ms;
    for (const session of sessions.values()) {
      if (session.challenge && session.challenge.expires <= now) session.challenge = undefined;
      if (session.pairing && session.pairing.expires <= now) invalidate(session);
    }
  }

  function resetAuthority() {
    for (const session of sessions.values()) invalidate(session);
    sessions.clear();
  }

  function snapshot(grant: Grant): SelectedItem[] | undefined {
    const items = [];
    for (const { id, revision } of grant.selection) {
      const item = store.get(id);
      if (!item || item.id !== id || item.revision !== revision) {
        grant.listeners.clear();
        return undefined;
      }
      // Never spread a store result. Even get() can carry a private origin and link.
      items.push({ id, revision, kind: item.kind, title: item.title });
    }
    return items;
  }

  function openSession(identity: Identity) {
    const { installation, environment, thread, generation } = identity;
    if (![installation, environment, thread].every(id => typeof id === 'string' && id.trim()) ||
        !Number.isSafeInteger(generation) || generation < 1) deny();
    const key = threadKey(identity);
    const previous = sessions.get(key);
    if (previous && previous.identity.generation >= generation) deny();
    if (previous) invalidate(previous);
    const session: Session = { identity: { installation, environment, thread, generation } };
    sessions.set(key, session);

    function challenge() {
      if (sessions.get(key) !== session || session.pairing) deny();
      session.challenge = { token: Symbol(), expires: now + challengeLifetimeMs };
      return session.challenge.token;
    }

    function authorize(token: symbol) {
      const grant = session.pairing?.grants.get(token);
      if (!grant || sessions.get(key) !== session) deny();
      return grant;
    }

    function read(token: symbol) {
      return snapshot(authorize(token)) ?? deny();
    }

    function subscribe(token: symbol, receive: (item: SelectedItem) => void) {
      const grant = authorize(token);
      if (!snapshot(grant)) deny();
      const listener = (item: SelectedItem) => receive(item);
      grant.listeners.add(listener);
      return {
        get closed() { return !grant.listeners.has(listener); },
        close() { grant.listeners.delete(listener); },
      };
    }

    return Object.freeze({ challenge, read, subscribe });
  }

  function confirm(token: symbol, expected: Identity) {
    const session = sessions.get(threadKey(expected));
    if (!session || session.identity.generation !== expected.generation ||
        !session.challenge || session.challenge.token !== token) deny();
    session.challenge = undefined;
    session.pairing = { token: Symbol(), expires: now + pairingLifetimeMs, grants: new Map() };
    return session.pairing.token;
  }

  function paired(token: symbol) {
    for (const session of sessions.values()) {
      if (session.pairing && session.pairing.token === token) return { session, pairing: session.pairing };
    }
    return deny();
  }

  function share(pairingToken: symbol, items: readonly Reference[]) {
    const { pairing } = paired(pairingToken);
    const selection = items.map(({ id, revision }) => ({ id, revision }));
    if (!selection.length || new Set(selection.map(item => item.id)).size !== selection.length) deny();
    const grant: Grant = { selection, listeners: new Set() };
    if (!snapshot(grant)) deny();
    const token = Symbol();
    pairing.grants.set(token, grant);
    return token;
  }

  // Synthetic refresh signal only. Neither the payload nor the existence of
  // an unrelated event crosses the channel. A callback may revoke mid-dispatch.
  function publish(id: string) {
    const deliveries: Array<() => void> = [];
    for (const { pairing } of sessions.values()) {
      if (!pairing) continue;
      for (const grant of pairing.grants.values()) {
        const index = grant.selection.findIndex(item => item.id === id);
        if (index < 0) continue;
        for (const listener of grant.listeners) {
          deliveries.push(() => {
            if (!grant.listeners.has(listener)) return;
            const items = snapshot(grant);
            if (items) listener(items[index]);
          });
        }
      }
    }
    for (const deliver of deliveries) deliver();
  }

  return {
    store, openSession, confirm, share, advance, resetAuthority, publish,
    revoke(pairing: symbol) { invalidate(paired(pairing).session); },
  };
}
