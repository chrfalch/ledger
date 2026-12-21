import { deepStrictEqual as equal } from 'node:assert'
import { test } from 'node:test'
import { findSubjects, subjectUrl } from './reference.js'

const repos = ['expo/expo', 'expo/orbit']

test('exact URLs and qualified numbers resolve one registered subject', () => {
  equal(findSubjects(' https://github.com/Expo/expo/pull/55849 ', repos).subjects,
    [{ repo: 'expo/expo', number: 55849, kind: 'pr' }])
  equal(findSubjects('https://github.com/expo/expo/pull/55849/files#diff-1', repos).subjects,
    [{ repo: 'expo/expo', number: 55849, kind: 'pr' }])
  equal(findSubjects('https://github.com/expo/orbit/issues/7', repos).subjects,
    [{ repo: 'expo/orbit', number: 7, kind: 'issue' }])
  equal(findSubjects('expo/orbit#7', repos).subjects, [{ repo: 'expo/orbit', number: 7 }])
})

test('a bare number offers every registered repository, never a prefix match', () => {
  equal(findSubjects('#4123', repos).subjects.map(s => s.repo + s.number), ['expo/expo4123', 'expo/orbit4123'])
  equal(findSubjects('#4123', []).subjects, [])
  equal(findSubjects('#4123', ['Expo/Expo', 'expo/expo']).subjects.length, 1)
})

test('unregistered repositories are named and ordinary text is left to search', () => {
  equal(findSubjects('other/repo#1', repos), { subjects: [], unregistered: 'other/repo' })
  for (const text of ['', '4123', '#0', '#12a', 'Fix #4123', 'https://example.com/expo/expo/pull/1', '#99999999999999999999'])
    equal(findSubjects(text, repos), { subjects: [] })
})

test('links use the known kind', () => {
  equal(subjectUrl({ repo: 'expo/expo', number: 1, kind: 'pr' }), 'https://github.com/expo/expo/pull/1')
  equal(subjectUrl({ repo: 'expo/expo', number: 1 }), 'https://github.com/expo/expo/issues/1')
})
