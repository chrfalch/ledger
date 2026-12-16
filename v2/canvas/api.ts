import type { Command, Item, Layout, Placement, Space, SpaceView } from '../core/planning.js';

export class Rejected extends Error {}

async function request<T>(path: string, command?: Command): Promise<T> {
  const response = await fetch(path, {
    cache: 'no-store',
    signal: AbortSignal.timeout(15000),
    ...(command && {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Ledger-Fixture': '1' },
      body: JSON.stringify(command),
    }),
  });
  const data = await response.json();
  if (!response.ok) throw new Rejected(data.error || `Request failed (${response.status})`);
  return data;
}

export async function load(spaceId?: string) {
  const spaces = await request<Space[]>('/api/spaces');
  const remembered = spaces.find(space => space.id === location.hash.slice(1));
  const id = spaceId ?? remembered?.id ?? spaces[0]?.id;
  const view = id ? await request<SpaceView>(`/api/spaces/${encodeURIComponent(id)}`) : undefined;
  return { spaces, view };
}

export const send = (command: Command) => request<unknown>('/api/commands', command);
export const uuid = () => crypto.randomUUID();

export function newItem(spaceId: string, kind: Item['kind'], title: string): Command[] {
  const id = uuid();
  return [
    { action: 'create', operation: uuid(), id, kind, title },
    { action: 'add-placement', operation: uuid(), spaceId, itemId: id, revision: 0 },
  ];
}

export function update(placement: Placement, changes: Partial<Layout>): Command {
  return { action: 'update-placement', operation: uuid(), ...placement, ...changes };
}
