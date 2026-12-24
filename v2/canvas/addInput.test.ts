import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { SpaceView } from '../core/planning.js';
import { validateGraph } from '../graph/validate.js';
import { choices, dependents, recognise } from './addInput.js';

type Entry = SpaceView['entries'][number];
const task = (id: string, title: string, more: Partial<Entry> & { parentId?: string } = {}) => {
  const { parentId = null, ...rest } = more;
  return { item: { id, title, kind: 'task', revision: 1, parentId }, placement: { spaceId: 's', itemId: id, revision: 1 }, rows: [], ...rest } as unknown as Entry;
};
function setup(entries: Entry[], more: Partial<SpaceView> = {}) {
  const view = { space: { id: 's', title: 'Garden', revision: 1, repositories: ['Team/Garden'] }, entries, ...more } as SpaceView;
  return (text: string, options: { references?: { label: string }[]; conditions?: boolean } = {}) =>
    choices(text, { entry: entries[0], view, references: options.references ?? [], conditions: options.conditions, state: () => 'Planned' });
}
const keys = (list: { key: string; blocked?: string }[]) => list.map(choice => (choice.blocked ? '!' : '') + choice.key);

test('recognises what was typed from the text alone', () => {
  const cases: [string, object][] = [
    ['https://github.com/Team/Garden/pull/12', { type: 'pull', repo: 'team/garden', number: 12 }],
    ['https://github.com/team/garden/pull/12/files#diff-1', { type: 'pull', repo: 'team/garden', number: 12 }],
    ['https://github.com/team/garden/issues/7#issuecomment-1', { type: 'issue', repo: 'team/garden', number: 7 }],
    ['team/garden#12', { type: 'either', repo: 'team/garden', number: 12 }],
    ['https://github.com/team/garden', { type: 'link' }],
    ['https://github.com/team/garden/pull/12x', { type: 'link' }],
    ['seed-list@1.2.3', { type: 'package', name: 'seed-list', version: '1.2.3' }],
    ['@team/seed-list@2.0.0-rc.1', { type: 'package', name: '@team/seed-list', version: '2.0.0-rc.1' }],
    ['https://www.npmjs.com/package/@team/seed-list/v/2.0.0', { type: 'package', name: '@team/seed-list', version: '2.0.0' }],
    ['seed-list@^1.2.0', { type: 'package', name: 'seed-list' }],
    ['seed-list@latest', { type: 'package', name: 'seed-list' }],
    ['seed-list@', { type: 'package', name: 'seed-list' }],
    ['@team/seed-list', { type: 'words' }],
    ['ask sam@example.org', { type: 'words' }],
    ['sam@example.org', { type: 'words' }],
    ['t3-thread://abc', { type: 'link' }],
    ['https://example.org/a b', { type: 'words' }],
    ['javascript:alert(1)', { type: 'words' }],
    ['Screenshot 2026-12-23.png', { type: 'image' }],
    ['#12', { type: 'words' }],
    ['Fix team/garden#12 first', { type: 'words' }],
    ['Water the beds', { type: 'words' }],
  ];
  for (const [text, expected] of cases) assert.deepEqual(recognise(text), expected, text);
});

test('a bare reference is only narrowed by what Ledger knows', () => {
  const link = { taskId: 'other', condition: null };
  const find = setup([task('a', 'A')]);
  assert.deepEqual(keys(find('team/garden#12')), ['pull', 'follow', 'conditions', 'issue']);
  assert.deepEqual(keys(find('team/garden#12', { references: [{ label: 'Team/Garden#12' }] })), ['pull', 'follow', 'conditions']);
  const known = setup([task('a', 'A')], { prNodes: [{ repo: 'team/garden', number: 12, title: 'Draw', links: [link] }], issueNodes: [{ repo: 'team/garden', number: 7, title: 'Slugs', taskIds: ['other'] }] } as never);
  assert.deepEqual(keys(known('team/garden#12')), ['pull', 'follow', 'conditions']);
  assert.match(known('team/garden#12')[0].hint!, /^Draw/);
  assert.deepEqual(keys(known('team/garden#7')), ['issue']);
  assert.deepEqual(keys(find('https://github.com/team/garden/pull/12')), ['pull', 'follow', 'conditions', 'link']);
  assert.deepEqual(keys(find('https://github.com/team/garden/issues/7')), ['issue', 'link']);
  assert.deepEqual(find('team/garden#12', { conditions: true }).flatMap(({ add }) => add?.type === 'pull' ? [add.condition] : []), ['review', 'approval', 'checks', 'merge']);
});

test('done when merged leaves other work of an existing task open', () => {
  const [merged, follow] = setup([task('a', 'A')])('https://github.com/team/garden/pull/12');
  assert.deepEqual(merged.add, { type: 'pull', url: 'https://github.com/team/garden/pull/12', kind: 'delivery', condition: 'merge', localWork: 'open' });
  assert.match(merged.hint!, /You still say when the other work is done/);
  assert.deepEqual(follow.add, { type: 'pull', url: 'https://github.com/team/garden/pull/12', kind: 'tracking' });
  const [done] = setup([task('a', 'A', { delivery: { localWorkComplete: true, requirements: [] } })])('team/garden#12');
  assert.doesNotMatch(done.hint!, /You still say/);
});

test('says why something cannot be chosen', () => {
  const linked = setup([task('a', 'A', { npmLinks: [{ name: 'seed-list', version: '1.0.0', status: 'missing' }] } as never)],
    { prNodes: [{ repo: 'team/garden', number: 12, links: [{ taskId: 'a', condition: 'merge' }] }] } as never);
  assert.deepEqual(keys(linked('team/garden#12')), ['!pull', '!follow']);
  assert.deepEqual(keys(linked('seed-list@1.0.0')), ['!npm', '!npm-follow']);
  const other = linked('https://github.com/else/where/pull/1');
  assert.deepEqual(keys(other), ['!pull', '!follow', 'link']);
  assert.equal(other[0].blocked, 'Add else/where to the repositories of this space first.');
  assert.deepEqual(keys(linked('seed-list@latest')), ['!npm', 'subtask']);
});

test('publication is only claimed when it is known', () => {
  const plain = setup([task('a', 'A')])('seed-list@1.0.0');
  assert.deepEqual(plain.map(choice => choice.hint), ['The name is sent to registry.npmjs.org.', 'The name is sent to registry.npmjs.org.']);
  const known = setup([task('a', 'A'), task('b', 'B', { npmLinks: [{ name: 'seed-list', version: '1.0.0', status: 'missing' }] } as never)]);
  assert.match(known('seed-list@1.0.0')[0].hint!, /^Not published yet\. /);
  assert.doesNotMatch(known('seed-list@1.0.1')[0].hint!, /published/);
});

test('words are a subtask, and a whole task name is that task', () => {
  const find = setup([task('a', 'A'), task('b', 'Dig the north bed'), task('c', 'Dig the south bed')]);
  assert.deepEqual(keys(find('Dig')), ['subtask', 'after-b', 'before-b', 'after-c', 'before-c']);
  assert.deepEqual(keys(find('dig the north bed')), ['after-b', 'before-b', 'subtask']);
  assert.deepEqual(find('dig the north bed')[1].add, { type: 'order', task: 'b', after: 'a', title: 'Dig the north bed' });
  assert.deepEqual(keys(find('Buy seeds')), ['subtask']);
  assert.deepEqual(find('  '), []);
  const many = setup([task('a', 'A'), ...['1', '2', '3', '4', '5'].map(n => task('t' + n, 'Bed ' + n))]);
  assert.deepEqual(many('Bed').at(-1), { key: 'rest', icon: 'clock', label: '2 more tasks match', blocked: 'Type more of the name.' });
});

test('an order that would never start cannot be chosen', () => {
  const entries = [task('a', 'A'), task('b', 'Dig', { dependencyIds: ['a'] }), task('c', 'Sow', { dependencyIds: ['b'] })];
  const find = setup(entries);
  assert.deepEqual(keys(find('Sow')), ['!after-c', 'before-c', 'subtask']);
  assert.deepEqual(keys(find('Dig')), ['!after-b', '!before-b', 'subtask']);
  assert.equal(find('Dig')[1].blocked, 'It already does.');
  const family = [task('a', 'A', { parentId: 'p' }), task('p', 'Parent')];
  assert.equal(dependents(family, 'a').has('p'), true);
  assert.equal(dependents(entries, 'a').has('a'), true);
  // A parent outside the space is no reason to refuse anything.
  assert.equal(dependents([task('a', 'A', { parentId: 'gone' }), task('b', 'B')], 'a').has('b'), false);
});

test('an idea only takes links and images', () => {
  const idea = task('a', 'A');
  (idea.item as { kind: string }).kind = 'idea';
  const find = setup([idea]);
  assert.deepEqual(keys(find('Buy seeds')), ['!idea']);
  assert.deepEqual(keys(find('https://github.com/team/garden/pull/12')), ['link']);
  assert.deepEqual(keys(find('a.png')), ['image']);
});

test('a task that already waits is found as the server finds it', () => {
  let seed = 7;
  const random = (below: number) => (seed = seed * 48271 % 2147483647) % below;
  for (let round = 0; round < 60; round++) {
    const tasks = Array.from({ length: 9 }, (_, i) => ({ id: 't' + i, parentId: i && random(3) ? 't' + random(i) : null }));
    const dependencies: { taskId: string; dependsOn: string }[] = [];
    const refused = (taskId: string, dependsOn: string) => taskId === dependsOn || validateGraph({ tasks, dependencies: [...dependencies, { taskId, dependsOn }] }).cycles.length > 0;
    for (let i = 0; i < 8; i++) {
      const edge = ['t' + random(9), 't' + random(9)] as const;
      if (!refused(...edge)) dependencies.push({ taskId: edge[0], dependsOn: edge[1] });
    }
    const entries = tasks.map(({ id, parentId }) => ({ item: { id, kind: 'task', ...(parentId && { parentId }) }, dependencyIds: dependencies.filter(edge => edge.taskId === id).map(edge => edge.dependsOn) })) as never;
    for (const { id } of tasks) assert.deepEqual([...dependents(entries, id)], tasks.map(task => task.id).filter(other => refused(id, other)), JSON.stringify({ round, id, tasks, dependencies }));
  }
});
