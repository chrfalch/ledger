// Opt-in planning only. The caller supplies enrolled, locally verified bindings.
export interface Binding {
  machine: string;
  instance: string;
  subscription: string;
  provider: string;
}
export interface Reservation extends Binding { session: string }
export type Subscription = { id: string; provider: string; slots: number };
export interface Pool {
  subscriptions: readonly Subscription[];
  bindings: readonly Binding[];
  reservations: readonly Reservation[];
  // Effective remaining percentage after the provider's window and hold rules.
  reports: readonly { subscription: string; at: number; remaining: number }[];
}

export type SubscriptionRequest = {
  machine: string; provider: string; session: string; now: number; maxAgeMs: number;
};

export function validatePool(pool: Pool) {
  const accounts = new Map(pool.subscriptions.map(s => [s.id, s]));
  if (accounts.size !== pool.subscriptions.length || pool.subscriptions.some(s =>
    !s.id || !s.provider || !Number.isSafeInteger(s.slots) || s.slots < 1))
    throw Error('Invalid subscription registry');

  const local = new Set<string>();
  for (const b of pool.bindings) {
    const key = JSON.stringify([b.machine, b.instance]);
    if (!b.machine || !b.instance || accounts.get(b.subscription)?.provider !== b.provider || local.has(key))
      throw Error('Invalid or ambiguous local binding');
    local.add(key);
  }

  const sessions = new Set<string>();
  const used = new Map<string, number>();
  for (const r of pool.reservations) {
    if (!r.session || sessions.has(r.session) || accounts.get(r.subscription)?.provider !== r.provider)
      throw Error('Invalid subscription reservation');
    sessions.add(r.session);
    used.set(r.subscription, (used.get(r.subscription) ?? 0) + 1);
  }
  return used;
}

export function pickSubscription(pool: Pool, request: SubscriptionRequest) {
  const { machine, provider, session, now, maxAgeMs } = request;
  if (![machine, provider, session].every(Boolean) || !Number.isSafeInteger(now) ||
      !Number.isSafeInteger(maxAgeMs) || maxAgeMs < 0) throw Error('Invalid subscription request');
  const used = validatePool(pool);
  const bindings = pool.bindings.filter(b => b.machine === machine && b.provider === provider);
  const pin = pool.reservations.find(r => r.session === session);
  if (pin) {
    if (pin.machine !== machine || pin.provider !== provider || !bindings.some(b =>
      b.subscription === pin.subscription && b.instance === pin.instance))
      return { kind: 'blocked', reason: 'Session binding changed' } as const;
    // Identification only. Never use a pin to authorise a new launch.
    return { kind: 'pinned', subscription: pin.subscription, instance: pin.instance } as const;
  }

  const quota = new Map<string, number>();
  for (const r of pool.reports) {
    if (!Number.isSafeInteger(r.at) || r.at > now || now - r.at > maxAgeMs) continue;
    const remaining = Number.isFinite(r.remaining) && r.remaining >= 0 && r.remaining <= 100
      ? r.remaining : 0;
    quota.set(r.subscription, Math.min(remaining, quota.get(r.subscription) ?? 100));
  }
  // Registry order breaks ties. Multiple bindings never give a subscription extra votes.
  let best: { subscription: string; instance: string; remaining: number; free: number; score: number } | undefined;
  for (const { id, slots } of pool.subscriptions) {
    const binding = bindings.find(b => b.subscription === id);
    const remaining = quota.get(id) ?? 0;
    const free = slots - (used.get(id) ?? 0);
    if (!binding || !remaining || free <= 0) continue;
    const score = remaining * free;
    if (!best || score > best.score) best = { subscription: id, instance: binding.instance, remaining, free, score };
  }
  return best ? { kind: 'proposed', ...best } as const
    : { kind: 'blocked', reason: 'No local binding with fresh quota and available slots' } as const;
}
