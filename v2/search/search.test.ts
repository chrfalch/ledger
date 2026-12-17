import { deepStrictEqual as equal } from 'node:assert'
import { test } from 'node:test'
import { searchEntries } from './search.js'

const card = (id: string, title: string, ...labels: string[]) => ({
  item: { id, title },
  rows: labels.map(title => ({ title, promoted: false })),
})

test('empty and whitespace queries return no cards', () => {
  for (const query of ['', '  \n\t']) equal(searchEntries([card('a', 'A')], query), [])
})

test('exact IDs and titles lead prefixes, then substrings in input order', () => {
  const entries = [
    card('z', 'My café'), card('a', 'A cafe'), card('b', 'Cafe menu'),
    { item: { id: 'CAFE', title: 'Other' } }, card('c', 'Cafe\u0301'),
  ]
  equal(searchEntries(entries, ' café '), ['CAFE', 'c', 'b', 'z', 'a'].map(id => ({ id })))
})

test('all terms must match the card and at most one visible row', () => {
  const entries = [
    card('A-42', 'Travel', 'Résumé draft'),
    card('B-42', 'Travel', 'Resume', 'Draft'),
    card('C-42', 'Travel', 'Draft résumé'),
  ]
  entries[2]!.rows[0]!.promoted = true
  equal(searchEntries(entries, 'draft\t42  RESUME\ntravel'), [
    { id: 'A-42', rowTitle: 'Résumé draft' },
  ])
})

test('keeps the best row once and favors a direct card match', () => {
  const entries = [
    card('a', 'List', 'Buy milk', 'Milk powder', 'MÍLK'),
    card('b', 'List', 'Milk'), card('b', 'Milk', 'Milk'),
  ]
  equal(searchEntries(entries, 'milk'), [{ id: 'b' }, { id: 'a', rowTitle: 'MÍLK' }])
})
