import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { OrderCommand } from '../core/delivery-order.js';
import { PlanningStore } from '../core/planning.js';
import { applyFixtureCommand, type FixtureCommand } from '../server/commands.js';
import { addMenu, branchWrite, command, meaning, obstacle, plain, reads, rebase, repositoryMenu, reverse, rules, standing, summary, type Change, type Menu, type Option, type RuleContext, type Word, type Write } from './ruleText.js';

let count = 0;
const op = () => 'op-' + ++count;
function garden() {
  const store = PlanningStore.memory();
  store.apply({ action: 'create-space', operation: op(), spaceId: 's', title: 'Garden' });
  for (const [id, title] of [['beds', 'Plan the beds'], ['shed', 'Empty the shed'], ['soil', 'Buy soil'], ['peas', 'Sow the peas']])
    store.createAndPlace({ action: 'create', operation: op(), id, kind: 'task', title }, 's', op());
  store.apply({ action: 'add-dependency', operation: op(), taskId: 'peas', dependsOn: 'beds', revision: 0 });
  const context = (id = 'beds'): RuleContext => {
    const view = store.canvasSnapshot('s', () => [])!;
    return { view, entry: view.entries.find(entry => entry.item.id === id)!, state: () => 'Planned' };
  };
  const save = (change: Change, id?: string) => {
    assert.equal(obstacle(context(id), change), undefined);
    const next = command(context(id), change, op());
    if (next.action === 'set-delivery-order') store.applyDeliveryOrder(next as OrderCommand);
    else applyFixtureCommand(store, next as FixtureCommand);
    assert.equal(standing(context(id).entry, change), 'done');
  };
  const pull = (taskId: string, number: number) => store.applyPrRequirement({ action: 'link-pr', operation: op(), spaceId: 's', taskId, revision: 0, kind: 'delivery', base: 'main',
    pr: { forge: 'github.com', repoId: 'R1', repo: 'team/garden', number } });
  const said = (id?: string) => rules(context(id)).map(plain);
  return { store, context, save, pull, said };
}
const choose = (open: Menu | Write | undefined, label: string | RegExp, capabilities: string[] = []): Option => {
  assert.ok(open && 'options' in open);
  const found = open.options(capabilities).find(option => typeof label === 'string' ? option.label === label : label.test(option.label));
  assert.ok(found, String(label) + ' in ' + open.options(capabilities).map(option => option.label));
  return found;
};
const word = (context: RuleContext, id: string) => rules(context).flatMap(rule => rule.sentence).find((part): part is Word => typeof part !== 'string' && part.id.includes(id))!;
const typed = (open: Menu | Write | undefined, text: string) => { assert.ok(open && 'change' in open); return open.change(text); };

test('a prerequisite reads as a sentence, and its word replaces it in one step', () => {
  const { context, save, said } = garden();
  save(choose(choose(addMenu(context()), /^Start when/).open, 'Empty the shed').change!);
  assert.deepEqual(said(), ['Start when Empty the shed is done.']);
  const change = choose(word(context(), 'after-shed').open, 'Buy soil').change!;
  save(change);
  assert.deepEqual(said(), ['Start when Buy soil is done.']);
  save(reverse(change)!);
  assert.deepEqual(said(), ['Start when Empty the shed is done.']);
  assert.match(choose(word(context(), 'after-shed').open, 'Sow the peas').blocked!, /wait for each other/);
  save(rules(context())[0].remove!);
  assert.deepEqual(said(), []);
});

test('replacing a prerequisite is all or nothing and safe to send twice', () => {
  const { store, context, save } = garden();
  save({ type: 'after', to: 'shed' });
  const swap = command(context(), { type: 'after', from: 'shed', to: 'soil' }, 'swap') as FixtureCommand;
  const first = applyFixtureCommand(store, swap);
  assert.deepEqual(applyFixtureCommand(store, swap), first);
  assert.deepEqual(context().entry.dependencyIds, ['soil']);
  assert.throws(() => applyFixtureCommand(store, { ...swap, operation: 'again' } as FixtureCommand), /Stale revision/);
  assert.throws(() => applyFixtureCommand(store, command(context(), { type: 'after', from: 'soil', to: 'peas' }, 'cycle') as FixtureCommand));
  assert.deepEqual(context().entry.dependencyIds, ['soil']);
  assert.throws(() => applyFixtureCommand(store, { action: 'replace-dependency', operation: 'half', taskId: 'beds',
    from: { dependsOn: 'soil', revision: 1 }, to: { dependsOn: 'shed', revision: 7 } }), /Stale revision/);
  assert.deepEqual(context().entry.dependencyIds, ['soil']);
});

test('delivery order: what comes first and who does it', () => {
  const { context, save, pull, said } = garden();
  pull('beds', 9);
  pull('shed', 12);
  pull('peas', 15);
  assert.deepEqual(said(), []);
  save(choose(choose(addMenu(context()), 'Merge #9 after…').open, '#12 is merged').change!);
  assert.deepEqual(said(), ['Merge #9 after #12 is merged. Who does it is not decided.']);
  for (const [label, sentence] of [['I do it', 'I do it.'], ['An agent does it', 'An agent does it.'], ['An agent does it, after asking me', 'An agent, after asking me, does it.'],
    ['It happens by itself', 'It happens by itself.'], ['Not decided', 'Who does it is not decided.']]) {
    save(choose(word(context(), 'who').open, label).change!);
    assert.deepEqual(said(), ['Merge #9 after #12 is merged. ' + sentence]);
  }
  save(choose(word(context(), 'add').open, '“Buy soil” is done').change!);
  assert.deepEqual(said(), ['Merge #9 after #12 is merged and Buy soil is done. Who does it is not decided.']);
  save(choose(word(context(), 'R1:12').open, 'Do not wait for this').change!);
  // A task that waits for this one, and its own pull request, cannot come first.
  const options = word(context(), 'add').open as Menu;
  assert.match(choose(options, '“Sow the peas” is done').blocked!, /already waits/);
  assert.equal(choose(options, '#15 is merged').blocked, undefined);
  assert.ok(!options.options([]).some(option => /Plan the beds|#9 /.test(option.label)));
  const gone = rules(context())[0].remove!;
  save(gone);
  assert.deepEqual(said(), []);
  save(reverse(gone)!);
  assert.deepEqual(said(), ['Merge #9 after Buy soil is done. Who does it is not decided.']);
});

test('folded and removed prerequisites are never dropped by accident', () => {
  const { store, context, save, pull } = garden();
  pull('beds', 9);
  pull('shed', 12);
  const source = { type: 'pr', taskId: 'beds', repoId: 'R1', number: 9 } as const;
  const shed = { type: 'task', taskId: 'shed' } as const;
  store.apply({ action: 'create-row', operation: op(), parentId: 'soil', rowId: 'row', revision: 0, title: 'Mix it' });
  store.promoteAndPlace({ action: 'promote-row', operation: op(), parentId: 'soil', rowId: 'row', revision: 1, childId: 'mix' }, 's', op());
  save({ type: 'order', source, from: { prerequisites: [] }, to: { prerequisites: [shed, { type: 'task', taskId: 'mix' }], fulfilment: 'operator' } });
  const placement = store.view('s')!.entries.find(entry => entry.item.id === 'soil')!.placement;
  store.apply({ action: 'update-placement', operation: op(), ...placement, folded: true });
  const [folded] = rules(context());
  assert.match(plain(folded), /something in a folded task/);
  assert.equal(folded.remove, undefined);
  assert.ok(folded.sentence.every(part => typeof part === 'string' || !part.open));
  assert.match(obstacle(context(), { type: 'order', source, from: { prerequisites: [shed] }, to: { prerequisites: [] } })!, /folded/);

  store.apply({ action: 'update-placement', operation: op(), ...placement, revision: placement.revision + 1 });
  const mix = store.view('s')!.entries.find(entry => entry.item.id === 'mix')!.placement;
  store.apply({ action: 'remove-placement', operation: op(), spaceId: 's', itemId: 'mix', revision: mix.revision });
  const [gone] = rules(context());
  assert.match(plain(gone), /something that is gone/);
  assert.ok(gone.sentence.every(part => typeof part === 'string' || !part.open));
  save(gone.repair!.change);
  assert.equal(reverse(gone.repair!.change), undefined);
  assert.equal(plain(rules(context())[0]), 'Merge #9 after Empty the shed is done. I do it.');
});

test('the step rule and the approval are two sentences in one stored rule', () => {
  const { store, context, save, said } = garden();
  save(choose(addMenu(context()), 'Ask me before the work starts').change!);
  const write = choose(addMenu(context()), /unless something/).open;
  assert.equal(typeof typed(write, ''), 'string');
  save(typed(write, 'there are weeds') as Change);
  assert.deepEqual(said(), ['Ask me before the work starts.', 'Skip this step unless there are weeds. I decide.']);
  save(choose(word(context(), 'decider').open, 'An agent decides').change!);
  save(typed(word(context(), 'when').open, 'the bed is dry') as Change);
  assert.deepEqual(store.get('beds')!.step, { when: 'the bed is dry', decider: 'agent', approvalRequired: true });
  save(choose(word(context(), 'decider').open, 'Ledger decides, when the PR is merged').change!);
  assert.deepEqual(store.get('beds')!.step, { when: 'PR merged', decider: 'ledger', signal: 'pr-merged', approvalRequired: true });
  save(choose(word(context(), 'when').open, 'the release is on npm').change!);
  assert.equal(said()[1], 'Skip this step unless the release is on npm. Ledger decides.');
  save(choose(word(context(), 'decider').open, 'I decide').change!);
  assert.equal(said()[1], 'Skip this step unless the release is on npm. I decide.');
  save(rules(context())[0].remove!);
  save(rules(context())[0].remove!);
  assert.equal(store.get('beds')!.step, undefined);
  // A stored text of its own stays when only the same signal is chosen.
  store.apply({ action: 'set-step', operation: op(), id: 'beds', revision: store.get('beds')!.revision, step: { decider: 'ledger', signal: 'pr-merged', when: 'The fence is up.' } });
  assert.deepEqual(said(), ['Skip this step unless the fence is up (the PR is merged). Ledger decides.']);
  assert.equal(standing(context().entry, choose(word(context(), 'when').open, 'the PR is merged').change!), 'done');
});

test('requirements: one of each kind, and only checked versions', () => {
  const { store, context, save, said } = garden();
  const machine = ['repo.team.garden', 'runtime.node26', 'codex.quota'];
  save(choose(choose(addMenu(context()), /checkout/).open, 'team/garden', machine).change!);
  save(choose(choose(addMenu(context()), /Node/).open, 'Node 26', machine).change!);
  const xcode = choose(addMenu(context()), /Xcode/).open;
  assert.equal(typed(choose(xcode, /newer/).open, '27.'), 'Type a version like 27.3.');
  save(typed(choose(xcode, /newer/).open, '27.3') as Change);
  assert.deepEqual(said(), ['Needs team/garden on the machine.', 'Needs Node 26.', 'Needs Xcode 27.3 or newer.']);
  save(typed(choose(word(context(), 'needs-tool').open, /Exactly/).open, '27.4') as Change);
  assert.equal(said()[2], 'Needs exactly Xcode 27.4.');
  save(choose(word(context(), 'needs-tool').open, 'Any version').change!);
  assert.deepEqual(store.get('beds')!.requirements, ['repo.team.garden', 'runtime.node26', 'tool.xcode']);
  assert.ok(!(addMenu(context()).options([])).some(option => option.label.startsWith('Needs')));
  save(rules(context())[1].remove!);
  assert.deepEqual(said(), ['Needs team/garden on the machine.', 'Needs any Xcode.']);
  // An older choice of this browser is shown apart until it is saved.
  const [local] = rules(context('soil'), ['runtime.node26', 'tool.xcode>=27.3']);
  assert.equal(plain(local), 'Needs Node 26 and Xcode 27.3 or newer.');
  save(local.repair!.change, 'soil');
  assert.deepEqual(said('soil'), ['Needs Node 26.', 'Needs Xcode 27.3 or newer.']);
});

test('a change stands against what someone else saved', () => {
  const { context, save } = garden();
  save({ type: 'after', to: 'shed' });
  const swap: Change = { type: 'after', from: 'shed', to: 'soil' };
  assert.equal(standing(context().entry, swap), 'ready');
  save({ type: 'after', from: 'shed' });
  assert.equal(standing(context().entry, swap), 'conflict');
  save(rebase(context().entry, swap));
  assert.deepEqual(context().entry.dependencyIds, ['soil']);
  save({ type: 'after', to: 'shed' });
  assert.equal(standing(context().entry, swap), 'conflict');
  save(rebase(context().entry, swap));
  assert.deepEqual(context().entry.dependencyIds, ['soil']);

  save({ type: 'needs', from: {}, to: { runtime: 'runtime.node26' } });
  const newer: Change = { type: 'needs', from: { runtime: 'runtime.node26' }, to: { runtime: 'runtime.node24' } };
  // Another kind of requirement is another rule.
  save({ type: 'needs', from: { tool: undefined }, to: { tool: 'tool.xcode' } });
  assert.equal(standing(context().entry, newer), 'ready');
  save({ type: 'needs', from: { runtime: 'runtime.node26' }, to: { runtime: 'runtime.node22' } });
  assert.equal(standing(context().entry, newer), 'conflict');
  save(rebase(context().entry, newer));
  assert.deepEqual(context().entry.item.requirements, ['runtime.node24', 'tool.xcode']);
  // The approval and the condition do not stand in each other's way.
  save({ type: 'approval', from: false, to: true });
  assert.equal(standing(context().entry, { type: 'condition', to: { decider: 'operator', when: 'it rains' } }), 'ready');
});

test('what the rules mean now, without a promise', () => {
  const { store, context, save, pull } = garden();
  assert.equal(meaning(context()), 'No other task has to come first.');
  save({ type: 'after', to: 'shed' });
  save({ type: 'after', to: 'soil' });
  assert.equal(meaning(context()), 'This task can start when “Empty the shed” and “Buy soil” are done.');
  assert.deepEqual(summary(context()), ['Starts after 2 tasks.']);
  store.report({ spaceId: 's', itemId: 'shed', revision: 0, stage: 'Verified', note: 'Done', agent: 'Test' });
  assert.equal(meaning(context()), 'This task can start when “Buy soil” is done.');
  const { view, entry, state } = context();
  const at = (change: object) => meaning({ view, state, entry: { ...entry, ...change } as typeof entry });
  assert.equal(at({ completion: undefined, dependencyIds: [] }), 'Ledger does not know yet if this task can start.');
  assert.match(at({ completion: { stage: 'Waiting', reasons: ['3 unmet prerequisites'] } }), /“Buy soil” is done and 2 tasks you cannot see here are done\./);
  assert.match(at({ completion: { stage: 'Working', reasons: [] } }), /^Work has started, but/);
  assert.match(at({ dependencyIds: [], completion: { stage: 'Waiting', reasons: [] }, stepState: { status: 'waiting' } }), /Now the work waits for your approval\.$/);

  pull('beds', 9);
  save({ type: 'order', source: { type: 'pr', taskId: 'beds', repoId: 'R1', number: 9 }, from: { prerequisites: [] }, to: { prerequisites: [{ type: 'task', taskId: 'soil' }], fulfilment: 'agent' } });
  const step = context().entry.deliverySteps![0];
  const delivery = (change: object) => { const now = context(); return meaning({ ...now, entry: { ...now.entry, deliverySteps: [{ ...step, ...change }] } }).split('. ').slice(1).join('. '); };
  assert.equal(delivery({}), '#9 waits until “Buy soil” is done.');
  assert.equal(delivery({ state: 'unknown' }), 'Ledger does not know how #9 stands now. What it last read is missing or old.');
  assert.equal(delivery({ state: 'ready', reasons: [] }), 'Nothing else has to come before #9. An agent does it, if it has permission.');
});

test('the repository and the branch are saved one at a time and keep the text', () => {
  const { store, context, save } = garden();
  store.apply({ action: 'set-description', operation: op(), id: 'beds', revision: 1, description: { goal: 'Plan them', context: '', acceptanceCriteria: '', links: [], repository: 'else/where' } });
  store.apply({ action: 'rename-space', operation: op(), spaceId: 's', revision: 1, title: 'Garden', repositories: ['team/garden'] });
  const menu = repositoryMenu(context());
  assert.deepEqual(menu.options([]).map(option => [option.label, option.hint]), [['team/garden', undefined], ['else/where', 'Not a repository of this space.'], ['No repository', undefined]]);
  assert.equal(menu.typed!.option('no name'), undefined);
  const change = choose(menu, 'team/garden').change!;
  const branch = typed(branchWrite(context()), 'spring/beds') as Change;
  save(change);
  save(branch);
  const { description } = store.get('beds')!;
  assert.deepEqual([description?.goal, description?.repository, description?.branch], ['Plan them', 'team/garden', 'spring/beds']);
  assert.match(typed(branchWrite(context()), 'spring beds') as string, /Type a branch name/);
  store.apply({ action: 'set-description', operation: op(), id: 'beds', revision: store.get('beds')!.revision, description: { ...description!, branch: 'autumn' } });
  assert.equal(standing(context().entry, reverse(branch)!), 'conflict');
  assert.deepEqual([reads(context(), branch, false), reads(context(), reverse(branch)!, true)], ['autumn', 'No branch']);
  save(rebase(context().entry, typed(branchWrite(context()), '') as Change));
  assert.equal(store.get('beds')!.description?.branch, undefined);
});
