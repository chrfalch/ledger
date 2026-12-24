import { deepStrictEqual as equal, ok } from 'node:assert'
import { test } from 'node:test'
import { mergeIndexes, linkKey, referenceKey, type IndexedTask, type SearchIndex } from './index.js'
import { placeOf, prepare, search, split } from './search.js'

const task = (id: string, title: string, rest: Partial<IndexedTask> & { state?: string; space?: string } = {}): IndexedTask => {
  const { state = 'Planned', space = 'here', ...more } = rest
  return { id, kind: 'task', title, revision: 1, places: [{ space, state }], ...more }
}
const index = (tasks: IndexedTask[], rest: Partial<SearchIndex> = {}) => prepare({ tasks, pulls: [], issues: [], ...rest })
const find = (tasks: IndexedTask[], query: string, only = false) => search(index(tasks), query, { space: 'here', only }).tasks
  .map(({ task, row, byId, held }) => [task.id, ...(row ? [row] : []), ...(byId ? ['by ID'] : []), ...(held ? [held] : [])].join(' · '))

test('empty and whitespace queries find nothing', () => {
  for (const query of ['', '  \n\t']) equal(find([task('a', 'A')], query), [])
})

test('exact IDs and titles lead, then the start of a title, then words in it', () => {
  const tasks = [task('z', 'My café'), task('a', 'A cafe'), task('b', 'Cafe menu'), task('CAFE', 'Other'), task('c', 'Cafe\u0301')]
  equal(find(tasks, ' café '), ['c', 'CAFE · by ID', 'b', 'a', 'z'])
})

test('all words must match, in any order, in the title, the ID and one subtask', () => {
  const tasks = [
    task('A-42', 'Travel', { rows: ['Résumé draft'] }), task('B-42', 'Travel', { rows: ['Resume', 'Draft'] }),
    task('c', 'Build from source'),
  ]
  equal(find(tasks, 'draft\t42  RESUME\ntravel'), ['A-42 · Résumé draft · by ID'])
  equal(find(tasks, 'source build'), ['c'])
  equal(find(tasks, 'source ship'), [])
})

test('a direct match leads the best subtask, and a part of an ID comes last', () => {
  const tasks = [task('x-milk', 'Shop'), task('a', 'List', { rows: ['Buy milk', 'Milk powder', 'MÍLK'] }), task('b', 'Drink Milk', { rows: ['Milk'] })]
  equal(find(tasks, 'milk'), ['b', 'a · MÍLK', 'x-milk · by ID'])
})

test('open work leads finished work, then the open space leads, then the title decides', () => {
  const tasks = [
    task('done', 'Fix A', { state: 'Verified' }), task('away', 'Fix B', { space: 'there' }), task('two', 'Fix D'), task('one', 'Fix C'),
    task('exact', 'fix', { state: 'Archived', space: 'there' }),
  ]
  equal(find(tasks, 'fix'), ['exact', 'one', 'two', 'away', 'done'])
  equal(find(tasks, 'fix', true), ['one', 'two', 'done'])
})

test('a shared task is one result with every space, and opens where work is left', () => {
  const part = (space: string, state: string, has?: string[]): SearchIndex => ({ tasks: [task('s', 'Shared', { space, state, has })], pulls: [], issues: [] })
  const merged = mergeIndexes([part('a', 'Verified', ['x/y#1']), part('b', 'Working', ['x/y#2'])])
  equal(merged.tasks.map(({ places, has }) => ({ places, has })), [
    { places: [{ space: 'a', state: 'Verified' }, { space: 'b', state: 'Working' }], has: ['x/y#1', 'x/y#2'] }])
  equal(placeOf(merged.tasks[0], 'a').space, 'a')
  equal(placeOf(merged.tasks[0], 'other').space, 'b')
  equal(search(prepare(merged), 'shared', { space: 'b', only: true }).tasks.length, 1)
})

test('a reference finds the tasks that have it, and says when none has', () => {
  const link = 'https://example.com/notes?token=secret'
  const tasks = [
    task('pr', 'Ship it', { has: ['team/app#12', linkKey(link)] }), task('more', 'Later', { has: ['team/app#123'] }),
    task('npm', 'Release', { has: ['npm:demo@1.2.3'] }), task('named', 'About #12'),
  ]
  const ready = index(tasks, { pulls: [{ ref: 'team/app#12', title: 'Add widgets', state: 'merged' }, { ref: 'team/app#123', title: 'Next', state: 'open' }] })
  const ids = (query: string) => { const { tasks, pulls, asked } = search(ready, query, { space: 'here' }); return [tasks.map(hit => hit.task.id), pulls.map(hit => hit.ref), asked?.held] }
  equal(ids('https://github.com/Team/App/pull/12/files#diff'), [['pr'], ['team/app#12'], true])
  // While typing a number, longer ones stay in the list.
  equal(ids('team/app#12'), [['pr'], ['team/app#12', 'team/app#123'], true])
  equal(ids('#12'), [['pr', 'named'], ['team/app#12', 'team/app#123'], true])
  equal(ids('https://github.com/team/app/pull/1'), [[], [], false])
  equal(ids('widgets add'), [[], ['team/app#12'], undefined])
  equal(ids(link), [['pr'], [], true])
  equal(ids(link + '&x'), [[], [], false])
  equal(ids('demo@1.2.3'), [['npm'], [], true])
  equal(ids('https://www.npmjs.com/package/demo/v/1.2.3'), [['npm'], [], true])
  equal(ids('https://ledger.example/#here?task=more'), [['more'], [], true])
  ok(!JSON.stringify(ready.tasks).includes('secret'))
  equal(referenceKey('plain words'), undefined)
})

test('spaces match by their path, own names first', () => {
  const spaces = [{ id: 'a', label: 'Mobile › Release' }, { id: 'b', label: 'Release' }, { id: 'c', label: 'Release › Notes' }, { id: 'd', label: 'Other' }]
  equal(search(index([]), 'release', { space: 'd', spaces }).spaces.map(({ id }) => id), ['a', 'b', 'c'])
  equal(search(index([]), 'notes release', { space: 'd', spaces }).spaces.map(({ id }) => id), ['c'])
  equal(search(index([]), 'release', { space: 'd', spaces, only: true }).spaces, [])
})

test('the matching letters are marked in the text as it is written', () => {
  equal(split('Build from Source', ['source', 'bu']), ['', 'Bu', 'ild from ', 'Source'])
  equal(split('Un café, une CAFÉ', ['cafe']), ['Un ', 'café', ', une ', 'CAFÉ'])
  equal(split('İstanbul 🙂 x', ['x']), ['İstanbul 🙂 ', 'x'])
  equal(split('Nothing', []), ['Nothing'])
})
