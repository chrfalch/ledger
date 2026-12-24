import type { Space } from '../core/planning.js';
import type { FixtureCommand } from '../server/commands.js';
import type { Menu, Option, Write } from './choices.js';
import { spaceChoices } from './spaceTree.js';

// The settings of a space, and each change of one as one command. A list changes
// by one name at a time, so two people can add to it at once.
type Name = { type: 'repository' | 'member'; name: string; to: boolean; /** Where it was, so that Undo puts it back there. */ at?: number };
export type SpaceChange = { type: 'title'; from: string; to: string } | { type: 'parent'; from?: string; to?: string } | Name;
export type SpaceDraft = Pick<Space, 'title' | 'parentSpaceId' | 'repositories' | 'logins'>;

const is = (a: string) => (b: string) => a.toLowerCase() === b.toLowerCase();
const team = ({ logins }: SpaceDraft) => [...logins?.own ?? [], ...logins?.internal ?? []];
const listed = (space: SpaceDraft, { type, name }: Name) => (type === 'repository' ? space.repositories ?? [] : team(space)).some(is(name));
const valueOf = (space: SpaceDraft, change: Exclude<SpaceChange, Name>) => change.type === 'title' ? space.title : space.parentSpaceId;
const named = (change: SpaceChange): change is Name => change.type === 'repository' || change.type === 'member';

export function standing(space: SpaceDraft, change: SpaceChange): 'ready' | 'done' | 'conflict' {
  if (named(change)) return listed(space, change) === change.to ? 'done' : 'ready';
  const now = valueOf(space, change);
  return now === change.to ? 'done' : now === change.from ? 'ready' : 'conflict';
}
/** The same wish on top of what Ledger has now. */
export const rebase = (space: SpaceDraft, change: SpaceChange) => named(change) ? change : { ...change, from: valueOf(space, change) } as SpaceChange;
export const reverse = (change: SpaceChange) => named(change) ? { ...change, to: !change.to } : { ...change, from: change.to, to: change.from } as SpaceChange;

export function applied<T extends SpaceDraft>(space: T, change: SpaceChange): T {
  if (change.type === 'title') return { ...space, title: change.to };
  if (change.type === 'parent') return { ...space, parentSpaceId: change.to };
  const { type, name, to, at } = change;
  const list = (type === 'repository' ? space.repositories : space.logins?.internal) ?? [];
  const rest = list.filter(other => !is(name)(other));
  const next = to ? [...rest.slice(0, at ?? rest.length), name, ...rest.slice(at ?? rest.length)] : rest;
  return type === 'repository' ? { ...space, repositories: next } : { ...space, logins: { ...space.logins, internal: next } };
}

/** Only the changed part is sent. The rest stays as Ledger has it. */
export function command(space: Space, change: SpaceChange, operation: string): FixtureCommand {
  const { title, repositories, logins } = applied(space, change);
  return { action: 'rename-space', operation, spaceId: space.id, revision: space.revision, title,
    ...(change.type === 'parent' && { parentSpaceId: change.to ?? null }), ...(change.type === 'repository' && { repositories }),
    ...(change.type === 'member' && { logins: { internal: logins!.internal } }) };
}

const inside = (spaces: Space[], id?: string) => spaceChoices(spaces).filter(row => row.space.id !== id && !(id && row.ancestors.includes(id)));
/** Why a change cannot be saved now, whatever its revision. */
export function obstacle(spaces: Space[], space: SpaceDraft & { id?: string }, change: SpaceChange) {
  if (change.type === 'parent') return change.to && !inside(spaces, space.id).some(row => row.space.id === change.to) ? 'That space is gone, or it is inside this one now.' : undefined;
  if (named(change) && change.to && (change.type === 'repository' ? space.repositories : space.logins?.internal)?.length === 64) return 'A space can have 64 of these.';
}

export const pathOf = (spaces: Space[], id?: string) => id ? spaceChoices(spaces).find(row => row.space.id === id)?.label ?? 'A space that is gone' : 'Top level';
export function parentMenu(spaces: Space[], { id, parentSpaceId: from }: SpaceDraft & { id?: string }): Menu<SpaceChange> {
  return { title: 'Inside', options: () => [
    { key: '', label: 'Top level', hint: 'Not inside another space', selected: !from, change: { type: 'parent', from } },
    ...inside(spaces, id).map(({ space, label }): Option<SpaceChange> => ({ key: space.id, label, icon: 'space', selected: space.id === from, change: { type: 'parent', from, to: space.id } })),
  ] };
}
export const titleWrite = ({ title }: SpaceDraft): Write<SpaceChange> => ({ title: 'Name', label: 'Space name', value: title, placeholder: 'Spring garden', max: 200,
  change: text => text ? { type: 'title', from: title, to: text } : 'A space needs a name.' });

const kinds = {
  repository: { title: 'Add a repository', empty: 'Your other spaces have no more repositories. Type one like owner/name.', placeholder: 'Search, or type owner/name', icon: 'repository',
    valid: /^[a-zA-Z0-9][\w.-]*\/[a-zA-Z0-9][\w.-]*$/, of: (space: SpaceDraft) => space.repositories ?? [] },
  member: { title: 'Add a teammate', empty: 'Your other spaces have no one else. Type a GitHub name.', placeholder: 'Search, or type a GitHub name', icon: undefined,
    valid: /^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}$/, of: team },
} as const;
/** Names from the other spaces first. Any other name can be typed. */
export function nameMenu(spaces: Space[], space: SpaceDraft & { id?: string }, type: Name['type']): Menu<SpaceChange> {
  const { title, empty, placeholder, icon, valid, of } = kinds[type];
  const found = new Map<string, { name: string; used: string[] }>();
  for (const other of spaces) if (other.id !== space.id) for (const name of of(other)) {
    if (listed(space, { type, name, to: true })) continue;
    const known = found.get(name.toLowerCase()) ?? { name, used: [] };
    known.used.push(other.title);
    found.set(name.toLowerCase(), known);
  }
  const option = (name: string, hint: string): Option<SpaceChange> => ({ key: name, label: name, icon, hint, change: { type, name, to: true } });
  return { title, empty, options: () => [...found.values()].sort((a, b) => a.name.localeCompare(b.name))
    .map(({ name, used }) => option(name, 'In ' + used.slice(0, 2).join(' and ') + (used.length > 2 ? ` and ${used.length - 2} more` : ''))),
  typed: { placeholder, option: typed => {
    const name = type === 'member' ? typed.replace(/^@/, '').toLowerCase() : typed;
    return !valid.test(name) ? undefined : listed(space, { type, name, to: true }) ? { ...option(name, ''), blocked: 'Already here.' } : option(name, 'Not in your other spaces.');
  } } };
}

/** How the changed setting reads, with the change or as it is now. */
export function reads(spaces: Space[], space: SpaceDraft, change: SpaceChange, changed: boolean) {
  if (named(change)) return `${change.name} is ${(changed ? change.to : listed(space, change)) ? '' : 'not '}${change.type === 'repository' ? 'a repository of this space' : 'in the team'}`;
  const value = changed ? change.to : valueOf(space, change);
  return change.type === 'title' ? value! : value ? 'Inside ' + pathOf(spaces, value) : 'Top level';
}
