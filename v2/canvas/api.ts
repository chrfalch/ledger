import type { Command, InlineRow, Item, Layout, Placement, Space, SpaceView } from '../core/planning.js';
import type { FixtureCommand } from '../server/commands.js';

export class Rejected extends Error {}
export type ItemHistoryEntry = Pick<Item, 'revision' | 'kind' | 'title'>;

async function request<T>(path: string, command?: FixtureCommand, signal?: AbortSignal): Promise<T> {
  const timeout = AbortSignal.timeout(15000);
  const response = await fetch(path, {
    cache: 'no-store',
    signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
    ...(command && {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Ledger-Fixture': '1' },
      body: JSON.stringify(command),
    }),
  });
  const data = await response.json();
  // A server error can arrive after a write committed. Only a definite
  // rejection should allow a new operation instead of replaying the old one.
  if (response.status >= 500) throw new Error(data.error || 'Fixture unavailable');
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

export function loadHistory(spaceId: string, itemId: string, signal?: AbortSignal) {
  return request<ItemHistoryEntry[]>(
    `/api/spaces/${encodeURIComponent(spaceId)}/items/${encodeURIComponent(itemId)}/history`,
    undefined,
    signal,
  );
}

export const send = (command: FixtureCommand) => request<unknown>('/api/commands', command);
export const uuid = () => crypto.randomUUID();

function place(spaceId: string, itemId: string): Command {
  return { action: 'add-placement', operation: uuid(), spaceId, itemId, revision: 0 };
}

export function promoteRow(spaceId: string, { parentId, rowId, revision }: InlineRow): FixtureCommand {
  return {
    action: 'promote-and-place', operation: uuid(), parentId, rowId, revision, childId: uuid(),
    spaceId, placementOperation: uuid(),
  };
}

export function newItem(spaceId: string, kind: Item['kind'], title: string): Command[] {
  const id = uuid();
  return [
    { action: 'create', operation: uuid(), id, kind, title },
    place(spaceId, id),
  ];
}

export function update(placement: Placement, changes: Partial<Layout>): Command {
  return { action: 'update-placement', operation: uuid(), ...placement, ...changes };
}

export function prerequisite(action: 'add-dependency' | 'remove-dependency',
  task: SpaceView['entries'][number], dependsOn: string): Command {
  const revisions = task.dependencyRevisions;
  const revision = revisions && Object.hasOwn(revisions, dependsOn) ? revisions[dependsOn] : 0;
  return { action, operation: uuid(), taskId: task.item.id, dependsOn, revision };
}
