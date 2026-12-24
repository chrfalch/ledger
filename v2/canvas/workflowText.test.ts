import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PlanningStore } from '../core/planning.js';
import { repeat } from '../procedures/repeat.js';
import type { Blueprint, Definition, Field, Preview, Proposal, Revision } from '../procedures/types.js';
import { addMenu, plain, rules, type Change, type Menu } from './ruleText.js';
import { applyRule, draftOf, draftStanding, edited, includedIn, keptBy, moved, onTop, outline, problem, removed, stepContext, tidy, unchanged } from './workflowText.js';

const plan: Blueprint = { key: 'root', title: 'Spring on {{machine}}', children: [
  { key: 'soil', title: 'Test the soil', step: { approvalRequired: true } },
  { key: 'beds', title: 'Dig the beds', dependsOn: ['soil'], children: [{ key: 'edge', title: 'Cut the edges' }, { key: 'turn', title: 'Turn the soil', dependsOn: ['edge'] }] },
  { key: 'sow', title: 'Sow', dependsOn: ['beds', 'soil'] },
] };
const names = { machine: 'Target machine', repo: 'Repository', pr: 'PR', head: 'Head', package: 'Package', version: 'Version', branch: 'Branch' } satisfies Record<Field, string>;
const said = (from: Blueprint, key: string) => rules(stepContext(from, key)).map(plain);
const draft = (from = plan): Revision => ({ id: 'w', version: 1, plan: from, fields: ['machine'], rationale: 'It was unclear' });

/** The same server code that the canvas talks to. */
function yard() {
  const store = PlanningStore.memory();
  store.apply({ action: 'create-space', operation: 'make', spaceId: 's', title: 'Garden' });
  const id = 'a'.repeat(64);
  store.writeBatch(() => store.appendWorkflow('operator', 'version', id, '1', { id, spaceId: 's', spaceTitle: 'Garden', version: 1, includes: [], fields: ['machine'], plan }));
  const ask = <T>(input: object) => repeat(store, 'operator', 's', input, 'operator') as unknown as T;
  const now = () => {
    const { versions, proposals } = ask<{ versions: Definition[]; proposals: Proposal[] }>({ action: 'versions', id, limit: 1 });
    return [versions[0], proposals[0] as Proposal | undefined] as const;
  };
  const publish = (revision: Revision) => {
    const change = { action: 'revise', ...revision };
    return ask<{ definition: Definition }>({ ...change, confirm: ask<Preview>(change).digest }).definition;
  };
  return { ask, now, publish };
}

test('the rules of a step read like those of a task', () => {
  assert.deepEqual(said(plan, 'sow'), ['Start when Dig the beds is done.', 'Start when Test the soil is done.']);
  assert.deepEqual(said(plan, 'soil'), ['Ask me before the work starts.']);
  assert.equal(rules(stepContext(plan, 'soil'))[0].note, undefined);
});

test('a changed word makes a new plan and leaves the old one as it was', () => {
  const before = structuredClone(plan);
  const change = (from: Blueprint, key: string, next: Change) => applyRule(from, key, next);
  let next = change(plan, 'sow', { type: 'after', from: 'beds', to: 'edge' });
  assert.deepEqual(outline(next).get('sow')!.step.dependsOn, ['edge', 'soil']);
  next = change(next, 'sow', { type: 'after', from: 'soil' });
  next = change(next, 'sow', { type: 'after', from: 'edge' });
  assert.equal('dependsOn' in outline(next).get('sow')!.step, false);
  next = change(next, 'soil', { type: 'condition', to: { decider: 'agent', when: 'the beds are new' } });
  assert.deepEqual(outline(next).get('soil')!.step.step, { decider: 'agent', when: 'the beds are new', approvalRequired: true });
  next = change(next, 'soil', { type: 'approval', from: true, to: false });
  next = change(next, 'soil', { type: 'condition', from: { decider: 'agent', when: 'the beds are new' } });
  assert.equal('step' in outline(next).get('soil')!.step, false);
  next = change(next, 'sow', { type: 'needs', from: {}, to: { runtime: 'runtime.node24' } });
  next = change(next, 'sow', { type: 'repository', to: 'team/garden' });
  assert.deepEqual([outline(next).get('sow')!.step.requirements, outline(next).get('sow')!.step.description?.repository], [['runtime.node24'], 'team/garden']);
  assert.deepEqual(plan, before);
});

test('a step cannot wait for itself in a circle, and the workflow itself waits for nothing', () => {
  const options = (key: string) => addMenu(stepContext(plan, key)).options([]);
  const after = (key: string) => (options(key).find(option => option.key === 'after')!.open as Menu).options([]);
  assert.equal(options('root').some(option => option.key === 'after'), false);
  assert.deepEqual(after('soil').map(({ label, hint, blocked }) => [label, hint, !!blocked]), [
    ['Spring on {{machine}}', 'The whole workflow', true], ['Dig the beds', 'Step 2', true], ['Cut the edges', 'Step 2.1', true], ['Turn the soil', 'Step 2.2', true], ['Sow', 'Step 3', true]]);
  assert.deepEqual(after('edge').filter(option => !option.blocked).map(option => option.key), ['soil']);
  assert.deepEqual(after('beds').filter(option => !option.blocked), []);
});

test('steps move, and a removed step takes its steps and every wait for them along', () => {
  assert.deepEqual(moved(plan, 'sow', -1).children!.map(step => step.key), ['soil', 'sow', 'beds']);
  const next = removed(plan, 'beds');
  assert.deepEqual([...outline(next).keys()], ['root', 'soil', 'sow']);
  assert.deepEqual(outline(next).get('sow')!.step.dependsOn, ['soil']);
  assert.equal('children' in removed(removed(next, 'soil'), 'sow'), false);
  const includes = [{ id: 'x', version: 2, title: 'Water' }];
  const mixed: Blueprint = { ...plan, children: [...plan.children!, { key: 'nested-0-0', title: 'Water', dependsOn: ['edge'] }] };
  assert.equal(includedIn({ includes }, 'nested-0-3')?.title, 'Water');
  assert.equal(includedIn({ includes }, 'soil'), undefined);
  assert.match(keptBy(draft(mixed), { includes }, 'beds')!, /“Water” waits/);
  assert.equal(keptBy(draft(mixed), { includes }, 'sow'), undefined);
});

test('empty lines are left out and never count as a change', () => {
  const messy = edited(plan, 'soil', step => { step.rows = [{ title: ' ' }]; step.description = { goal: '', context: '', acceptanceCriteria: '', links: [''] }; });
  assert.deepEqual(tidy(draft(messy)).plan, plan);
  assert.equal(unchanged(draft(messy), { plan, fields: ['machine'] }), true);
  assert.equal(unchanged({ ...draft(), fields: [] }, { plan, fields: ['machine'] }), false);
  assert.deepEqual(tidy({ ...draft(), evidence: [' a ', ''] }).evidence, ['a']);
  assert.equal('evidence' in tidy({ ...draft(), evidence: [''] }), false);
});

test('the first problem is told in plain words, before Ledger refuses it', () => {
  const at = (from: Revision) => { const found = problem(from, names); return found && [found.key, found.at]; };
  const link = (url: string) => draft(edited(plan, 'sow', step => { step.description = { goal: '', context: '', acceptanceCriteria: '', links: [url] }; }));
  assert.equal(at(draft()), undefined);
  assert.deepEqual(at(draft(edited(plan, 'edge', step => { step.title = ' '; }))), ['edge', 'title']);
  assert.deepEqual(at(link('example.com')), ['sow', 'links']);
  assert.match(problem(link('https://github.com/team/garden/pull/3'), names)!.text, /belongs to one run/);
  assert.equal(at(link('https://example.com/a')), undefined);
  assert.match(problem({ ...draft(), fields: [] }, names)!.text, /Turn on the input Target machine/);
  assert.match(problem(draft(edited(plan, 'sow', step => { step.title = 'Sow {{seeds}}'; })), names)!.text, /not an input/);
  assert.deepEqual(at({ ...draft(), rationale: ' ' }), [undefined, 'rationale']);
  assert.deepEqual(at({ ...draft(), evidence: ['x'.repeat(241)] }), [undefined, 'evidence']);
});

test('edits are compared with what Ledger has, so a repeat never saves twice', () => {
  const { ask, now, publish } = yard();
  const mine = { ...draftOf(...now()), rationale: 'Clearer', plan: edited(plan, 'sow', step => { step.title = 'Sow the peas'; }) };
  assert.equal(draftStanding(mine, ...now()), 'ready');
  ask({ action: 'propose', ...tidy(mine) });
  assert.equal(draftStanding(mine, ...now()), 'saved');
  const more = { ...mine, rationale: 'Clearer still' };
  assert.equal(draftStanding(more, ...now()), 'conflict');
  assert.throws(() => ask({ action: 'propose', ...tidy(more) }), /draft changed/);
  const top = onTop(more, ...now());
  assert.equal(draftStanding(top, ...now()), 'ready');
  assert.equal(publish(tidy(top)).version, 2);
  assert.equal(draftStanding(top, ...now()), 'published');
  assert.equal(draftStanding(mine, ...now()), 'conflict');
});
