import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { preference } from '../preferences/store.js';
import { rules } from '../preferences/rules.js';
import { choices, clean, differences, instruction, nameFor, originOf, reads, rebase, reverse, scopeOf, standing, wrongName, wrongText, type AgentChange, type History, type Place } from './agentText.js';

function yard(run: (use: { read: (place: Place, kind?: AgentChange['kind']) => History; save: (place: Place, change: AgentChange) => void }) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'agent-text-'));
  const ask = (input: object) => preference(join(dir, 'p.sqlite'), 'operator', ['team/garden'], input) as any;
  const read = (place: Place, kind: AgentChange['kind'] = 'words') => ask({ action: 'history', ...scopeOf(place, kind) }) as History;
  const save = (place: Place, change: AgentChange) => {
    assert.equal(standing(read(place, change.kind), change), 'ready');
    const scope = scopeOf(place, change.kind);
    const { ticket } = ask(change.to === undefined ? { action: 'remove', key: change.key, ...scope } : { action: 'propose', key: change.key, value: change.to, ...scope });
    ask({ action: 'decide', ticket, answer: 'OK', ...scope });
    assert.equal(standing(read(place, change.kind), change), 'done');
  };
  try { run({ read, save }); } finally { rmSync(dir, { recursive: true, force: true }); }
}
const garden = { repo: 'team/garden' };
const review = { ...garden, role: 'reviewer', context: 'duty' };

test('every choice has a sentence that agents read, and none is forgotten', () => {
  assert.deepEqual(choices.map(({ key }) => key).sort(), Object.keys(rules).sort());
  for (const { key, options } of choices) {
    assert.deepEqual(options.map(([id]) => id).sort(), Object.keys(rules[key]).sort());
    for (const [id] of options) assert.ok(instruction(key, id));
  }
});

test('a choice for a repository goes over the one for everywhere, and back', () => yard(({ read, save }) => {
  save({}, { kind: 'choice', key: 'questions', to: 'widget' });
  const change: AgentChange = { kind: 'choice', key: 'questions', to: 'text' };
  assert.equal(originOf('questions', garden, read(garden, 'choice')), 'everywhere');
  assert.equal(reads(read(garden, 'choice'), change, false), 'Questions: Buttons (from above)');
  save(garden, change);
  assert.equal(originOf('questions', garden, read(garden, 'choice')), 'here');
  save(garden, reverse(change));
  assert.equal(originOf('questions', garden, read(garden, 'choice')), 'everywhere');
  assert.equal(originOf('answers', garden, read(garden, 'choice')), undefined);
}));

test('a rule names the place it comes from', () => yard(({ read, save }) => {
  save({}, { kind: 'words', key: 'urls', to: 'Show full URLs.' });
  save(garden, { kind: 'words', key: 'tests', to: 'Run the tests.' });
  const origin = (key: string) => originOf(key, review, read(review), read(garden));
  assert.deepEqual([origin('urls'), origin('tests'), origin('none')], ['everywhere', 'repository', undefined]);
  save(review, { kind: 'words', key: 'tests', above: 'Run the tests.', to: 'Skip the tests.' });
  assert.equal(origin('tests'), 'here');
}));

test('a rule that changed above or here is a conflict, and can go on top', () => yard(({ read, save }) => {
  save({}, { kind: 'words', key: 'urls', to: 'Show full URLs.' });
  const mine: AgentChange = { kind: 'words', key: 'urls', above: 'Show full URLs.', to: 'Show short URLs.' };
  save({}, { kind: 'words', key: 'urls', from: 'Show full URLs.', to: 'Never show URLs.' });
  assert.equal(standing(read(garden), mine), 'conflict');
  assert.deepEqual([reads(read(garden), mine, false), reads(read(garden), mine, true)], ['Never show URLs. (from above)', 'Show short URLs.']);
  save(garden, rebase(read(garden), mine));
  assert.equal(standing(read(garden), { ...mine, to: 'Something else.' }), 'conflict');
}));

test('a new rule does not cover one that came from above in the meantime', () => yard(({ read, save }) => {
  const mine: AgentChange = { kind: 'words', key: 'urls', above: '', to: 'Show short URLs.' };
  assert.equal(standing(read(garden), mine), 'ready');
  save({}, { kind: 'words', key: 'urls', to: 'Show full URLs.' });
  assert.equal(standing(read(garden), mine), 'conflict');
  save(garden, rebase(read(garden), mine));
}));

test('only the values that differ are listed', () => {
  assert.deepEqual(differences({ a: '1', b: '2', c: '3' }, { b: '2', c: '4', d: '5' }),
    [{ key: 'a', before: '1', after: undefined }, { key: 'c', before: '3', after: '4' }, { key: 'd', before: undefined, after: '5' }]);
});

test('text and names are checked as the store does', () => {
  assert.equal(clean('  a\tb\r\nc \n'), 'a  b\nc');
  assert.match(wrongText(' ')!, /first/);
  assert.match(wrongText('é'.repeat(601))!, /2 bytes too long/);
  assert.match(wrongText('a\u202eb')!, /hidden/);
  assert.equal(wrongText('Be kind.\nAsk first.'), undefined);
  assert.match(wrongName('Big', {})!, /small letters/);
  assert.match(wrongName('prototype', {})!, /small letters/);
  assert.match(wrongName('urls', { urls: 'x' })!, /already/);
  assert.equal(nameFor('Include the full PR URL in each review question.', {}), 'include-the-full-pr-url');
  assert.equal(nameFor('Include the full PR URL!', { 'include-the-full-pr-url': 'x' }), 'include-the-full-pr-url-2');
  assert.equal(nameFor('Constructor', {}), 'constructor-2');
  for (const text of ['日本語', '26 is the Node version', 'é à la carte', 'x'.repeat(300), 'a '.repeat(90)]) assert.equal(wrongName(nameFor(text, {}), {}), undefined, text);
});
