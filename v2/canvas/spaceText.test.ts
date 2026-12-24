import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Space } from '../core/planning.js';
import { PlanningStore } from '../core/planning.js';
import { applyFixtureCommand, type FixtureCommand } from '../server/commands.js';
import type { Menu } from './choices.js';
import { command, nameMenu, obstacle, parentMenu, reads, rebase, reverse, standing, titleWrite, type SpaceChange } from './spaceText.js';

let count = 0;
const op = () => 'op-' + ++count;
function yard() {
  const store = PlanningStore.memory();
  const create = (spaceId: string, title: string, rest: Partial<Space> = {}) => store.apply({ action: 'create-space', operation: op(), spaceId, title, ...rest });
  create('garden', 'Garden', { repositories: ['team/beds', 'team/pond', 'team/path'], logins: { own: ['robin'], internal: ['kim'] } });
  create('kitchen', 'Kitchen', { repositories: ['Team/Beds', 'team/oven'], logins: { own: ['robin'], internal: ['alex'] } });
  create('herbs', 'Herbs', { parentSpaceId: 'garden', repositories: ['team/oven'] });
  create('mint', 'Mint', { parentSpaceId: 'herbs' });
  const spaces = () => store.listSpaces();
  const space = (id = 'garden') => spaces().find(other => other.id === id)!;
  const save = (change: SpaceChange) => {
    assert.equal(obstacle(spaces(), space(), change), undefined);
    applyFixtureCommand(store, command(space(), change, op()) as FixtureCommand);
    assert.equal(standing(space(), change), 'done');
  };
  return { store, spaces, space, save };
}
const labels = (menu: Menu<SpaceChange>) => menu.options([]).map(option => option.label);

test('a list changes by one name, keeps the rest and returns to its place', () => {
  const { store, space, save } = yard();
  const removal: SpaceChange = { type: 'repository', name: 'team/pond', to: false, at: 1 };
  save(removal);
  assert.deepEqual(space().repositories, ['team/beds', 'team/path']);
  save(reverse(removal));
  assert.deepEqual(space().repositories, ['team/beds', 'team/pond', 'team/path']);
  assert.equal(standing(space(), { type: 'repository', name: 'TEAM/pond', to: true }), 'done');
  // Someone else added one meanwhile. Nothing is lost and nothing conflicts.
  store.apply({ action: 'rename-space', operation: op(), spaceId: 'garden', revision: space().revision, title: 'Garden', repositories: [...space().repositories!, 'team/shed'] });
  save({ type: 'repository', name: 'team/oven', to: true });
  assert.deepEqual(space().repositories, ['team/beds', 'team/pond', 'team/path', 'team/shed', 'team/oven']);
});

test('the operator stays in the team, whatever changes', () => {
  const { space, save } = yard();
  save({ type: 'member', name: 'kim', to: false, at: 0 });
  assert.deepEqual(space().logins, { own: ['robin'] });
  save({ type: 'member', name: 'alex', to: true });
  assert.deepEqual(space().logins, { own: ['robin'], internal: ['alex'] });
  assert.equal(standing(space(), { type: 'member', name: 'Robin', to: true }), 'done');
  assert.deepEqual(space().repositories?.length, 3);
});

test('a name and a parent can conflict, and the same wish can go on top', () => {
  const { store, spaces, space, save } = yard();
  const change: SpaceChange = { type: 'title', from: 'Garden', to: 'Yard' };
  store.apply({ action: 'rename-space', operation: op(), spaceId: 'garden', revision: 1, title: 'Orchard' });
  assert.equal(standing(space(), change), 'conflict');
  assert.deepEqual([reads(spaces(), space(), change, false), reads(spaces(), space(), change, true)], ['Orchard', 'Yard']);
  save(rebase(space(), change));
  const move: SpaceChange = { type: 'parent', to: 'kitchen' };
  save(move);
  assert.equal(reads(spaces(), space(), move, true), 'Inside Kitchen');
  save(reverse(move));
  assert.equal(space().parentSpaceId, undefined);
  const write = titleWrite(space());
  assert.equal(write.change(''), 'A space needs a name.');
});

test('a space is never offered itself or a space below it', () => {
  const { spaces, space } = yard();
  assert.deepEqual(labels(parentMenu(spaces(), space())), ['Top level', 'Kitchen']);
  assert.ok(obstacle(spaces(), space(), { type: 'parent', to: 'mint' }));
  assert.equal(obstacle(spaces(), space('mint'), { type: 'parent', from: 'herbs', to: 'garden' }), undefined);
});

test('suggestions come from the other spaces, and any valid name can be typed', () => {
  const { spaces, space } = yard();
  const repositories = nameMenu(spaces(), space(), 'repository');
  assert.deepEqual(repositories.options([]).map(({ label, hint }) => [label, hint]), [['team/oven', 'In Herbs and Kitchen']]);
  assert.equal(repositories.typed!.option('no slash'), undefined);
  assert.equal(repositories.typed!.option('TEAM/beds')?.blocked, 'Already here.');
  const team = nameMenu(spaces(), space(), 'member');
  assert.deepEqual(labels(team), ['alex']);
  assert.deepEqual(team.typed!.option('@Jo-Rakes')?.change, { type: 'member', name: 'jo-rakes', to: true });
  assert.equal(team.typed!.option('robin')?.blocked, 'Already here.');
  assert.equal(team.typed!.option('jo rakes'), undefined);
});

test('a full list says so before anything is sent', () => {
  const { spaces, space } = yard();
  const full = { ...space(), repositories: Array.from({ length: 64 }, (_, index) => 'team/r' + index) };
  assert.match(obstacle(spaces(), full, { type: 'repository', name: 'team/more', to: true })!, /64/);
  assert.equal(obstacle(spaces(), full, { type: 'repository', name: 'team/r1', to: false }), undefined);
});
