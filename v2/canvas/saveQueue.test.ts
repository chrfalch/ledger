import assert from 'node:assert/strict';
import { mock, test, type TestContext } from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import type { Item } from '../core/planning.js';
import { createSaveQueue, readField, storedText, type Edit, type Field, type FieldSave } from './saveQueue.js';

class Refused extends Error {}

/** A server with one task and the guarded commands the canvas uses. */
function setup(t: TestContext) {
  mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => mock.timers.reset());
  let item: Item = { id: 't', kind: 'task', title: 'Task', revision: 1, parentId: null, completed: false,
    description: { goal: 'Goal', context: 'Context', acceptanceCriteria: '', links: ['https://example.com/'] } } as unknown as Item;
  const log: FieldSave[] = [];
  const operations = new Map<string, Item>();
  // Runs around each request. Throwing before or after it loses the request or the reply.
  let network = { before: async () => {}, after: async () => {} };
  let kept: readonly Edit[] = [];
  let ids = 0;
  let reads = 0;
  function write(field: Field, text: string) {
    item = field === 'title' ? { ...item, title: text, revision: item.revision + 1 } :
      { ...item, description: { ...item.description!, [field]: text }, revision: item.revision + 1 };
    return item;
  }
  const make = () => createSaveQueue({
    async save(change) {
      log.push(change);
      await network.before();
      if (!operations.has(change.operation)) {
        if (change.item.revision !== item.revision) throw new Refused('Stale revision');
        operations.set(change.operation, write(change.field, change.text));
      }
      await network.after();
      const { description, ...receipt } = operations.get(change.operation)!;
      return change.field === 'title' ? receipt as Item : { ...receipt, description };
    },
    async load() { reads++; await network.before(); return item; },
    refused: error => error instanceof Refused,
    changed: edits => { kept = edits; },
    saved: () => {},
    newId: () => 'session' + ++ids,
  });
  const queue = make();
  return { queue, make, log, write, server: () => item, kept: () => kept, reads: () => reads,
    edit: (field: Field) => queue.edits().find(edit => edit.field === field)!,
    set: (next: Partial<typeof network>) => { network = { before: async () => {}, after: async () => {}, ...next }; },
    async pause(ms = 3000) { mock.timers.tick(ms); await settle(); } };
}
async function settle() { for (let i = 0; i < 10; i++) await tick(); }
const offline = async () => { throw Error('Connection lost.'); };

test('saves after a real pause and keeps typing latest-wins with one request at a time', async t => {
  const { queue, log, pause, server, set, edit } = setup(t);
  queue.start('s', server(), 'context');
  assert.equal(edit('context').status, 'idle');
  queue.type('t', 'context', 'One');
  await pause(2000);
  queue.type('t', 'context', 'One two');
  await pause(2000);
  assert.equal(log.length, 0, 'typing restarts the pause');
  let release!: () => void;
  set({ before: () => new Promise(resolve => { release = resolve; }) });
  await pause(1000);
  assert.equal(edit('context').status, 'saving');
  queue.type('t', 'context', 'One two three');
  queue.type('t', 'context', 'One two three four');
  queue.flush();
  await settle();
  assert.equal(log.length, 1, 'the second request waits for the first');
  set({});
  release();
  await settle();
  assert.deepEqual(log.map(change => change.text), ['One two', 'One two three four']);
  assert.deepEqual(log.map(change => change.operation), ['typing-session1-1', 'typing-session1-2']);
  assert.equal(server().description?.context, 'One two three four');
  assert.deepEqual(server().description?.links, ['https://example.com/'], 'only this field changes');
  assert.equal(edit('context').status, 'saved');
});

test('leaving a field sends at once, in the same task', async t => {
  const { queue, log, server } = setup(t);
  queue.start('s', server(), 'title');
  queue.type('t', 'title', '  New\nname ');
  queue.finish('t', 'title');
  assert.equal(log.length, 1, 'a page that is going away can still send it');
  assert.equal(log[0].text, 'New name');
  await settle();
  queue.start('s', server(), 'title');
  assert.equal(queue.edits()[0].text, 'New name');
  queue.finish('t', 'title');
  await settle();
  assert.equal(log.length, 1, 'opening and leaving saves nothing');
});

test('an empty title is never saved and leaving restores the old one', async t => {
  const { queue, log, server, pause, edit } = setup(t);
  queue.start('s', server(), 'title');
  queue.type('t', 'title', ' ');
  await pause();
  assert.equal(edit('title').error, 'A title is needed.');
  queue.finish('t', 'title');
  await settle();
  assert.equal(edit('title').text, 'Task');
  assert.equal(edit('title').error, undefined);
  assert.equal(log.length, 0);
});

test('opening a field does not tidy what an agent wrote', async t => {
  const { queue, log, write } = setup(t);
  queue.start('s', write('acceptanceCriteria', 'One\n\nTwo  \n'), 'acceptanceCriteria');
  queue.finish('t', 'acceptanceCriteria');
  await settle();
  assert.equal(log.length, 0);
  assert.equal(queue.undoable('t'), undefined);
  assert.equal(storedText('acceptanceCriteria', 'One\n\n  \nTwo  \n'), 'One\nTwo');
});

test('a failed save keeps the text and retries', async t => {
  const { queue, server, pause, set, edit, kept } = setup(t);
  queue.start('s', server(), 'goal');
  queue.type('t', 'goal', 'Written offline');
  set({ before: offline });
  await pause();
  assert.equal(edit('goal').status, 'failed');
  assert.equal(edit('goal').error, 'Connection lost.');
  assert.equal(kept()[0].text, 'Written offline');
  set({});
  queue.retry('t', 'goal');
  await settle();
  assert.equal(edit('goal').status, 'saved');
  assert.equal(server().description?.goal, 'Written offline');
});

test('a lost reply is recognised as our own save', async t => {
  const { queue, server, pause, set, edit, log } = setup(t);
  queue.start('s', server(), 'goal');
  queue.type('t', 'goal', 'First');
  set({ after: offline });
  await pause();
  assert.equal(edit('goal').status, 'failed');
  assert.equal(server().revision, 2);
  set({});
  queue.type('t', 'goal', 'First and second');
  await pause();
  assert.equal(edit('goal').status, 'saved');
  assert.equal(server().description?.goal, 'First and second');
  assert.equal(server().revision, 3);
  assert.equal(log.length, 2);
});

test('a change of another field merges without a question', async t => {
  const { queue, server, pause, edit, write } = setup(t);
  queue.start('s', server(), 'context');
  queue.type('t', 'context', 'Mine');
  write('goal', 'Their goal');
  await pause();
  assert.equal(edit('context').status, 'saved');
  assert.equal(server().description?.goal, 'Their goal');
  assert.equal(server().description?.context, 'Mine');
  queue.type('t', 'context', 'Mine again');
  queue.observe([write('title', 'Their title')]);
  assert.equal(edit('context').text, 'Mine again');
  queue.finish('t', 'context');
  await settle();
  assert.equal(server().title, 'Their title');
  assert.equal(server().description?.context, 'Mine again');
});

for (const [choice, text] of [['theirs', 'Theirs'], ['mine', 'Mine'], ['both', 'Mine\n\nTheirs']] as const) {
  test('a conflict waits for the operator · ' + choice, async t => {
    const { queue, server, pause, edit, write } = setup(t);
    queue.start('s', server(), 'context');
    queue.type('t', 'context', 'Mine');
    write('context', 'Theirs');
    await pause();
    assert.equal(edit('context').status, 'conflict');
    assert.equal(edit('context').theirs, 'Theirs');
    queue.finish('t', 'context');
    queue.flush();
    await settle();
    assert.equal(server().description?.context, 'Theirs', 'nothing is overwritten before a choice');
    queue.resolve('t', 'context', choice);
    assert.equal(edit('context').text, text);
    assert.equal(edit('context').open, choice === 'both');
    await pause();
    assert.equal(server().description?.context, text);
    assert.equal(edit('context').status, 'saved');
    if (choice === 'mine') {
      queue.undo('t');
      await settle();
      assert.equal(server().description?.context, 'Theirs', 'undo returns their text, not an older one');
    }
  });
}

test('criteria combine line by line', async t => {
  const { queue, server, pause, edit, write } = setup(t);
  queue.start('s', write('acceptanceCriteria', 'One'), 'acceptanceCriteria');
  queue.type('t', 'acceptanceCriteria', 'One\nMine\n');
  queue.observe([write('acceptanceCriteria', 'One\nTheirs')]);
  assert.equal(edit('acceptanceCriteria').status, 'conflict');
  queue.resolve('t', 'acceptanceCriteria', 'both');
  await pause();
  assert.equal(server().description?.acceptanceCriteria, 'One\nMine\nTheirs');
});

test('a change seen while our own request runs is not missed', async t => {
  const { queue, server, pause, edit, write, set } = setup(t);
  queue.start('s', server(), 'context');
  queue.type('t', 'context', 'Mine');
  let release!: () => void;
  set({ after: () => new Promise(resolve => { release = resolve; }) });
  await pause();
  queue.observe([write('context', 'Theirs')]);
  assert.equal(edit('context').status, 'saving');
  release();
  await settle();
  assert.equal(edit('context').status, 'conflict');
  assert.equal(edit('context').theirs, 'Theirs');
});

test('undo restores the text from before the session, in a session of its own', async t => {
  const { queue, server, pause, log } = setup(t);
  queue.start('s', server(), 'goal');
  queue.type('t', 'goal', 'Second');
  await pause();
  queue.type('t', 'goal', 'Third');
  queue.finish('t', 'goal');
  await settle();
  queue.start('s', server(), 'context');
  queue.type('t', 'context', 'New context');
  queue.finish('t', 'context');
  await settle();
  queue.undo('t');
  await settle();
  assert.equal(server().description?.context, 'Context');
  queue.undo('t');
  await settle();
  assert.equal(server().description?.goal, 'Goal');
  assert.equal(queue.undoable('t'), undefined);
  assert.equal(log.at(-1)!.operation, 'typing-session4-1');
});

test('undo is withdrawn once someone else changed the field', async t => {
  const { queue, server, write } = setup(t);
  queue.start('s', server(), 'goal');
  queue.type('t', 'goal', 'Mine');
  queue.finish('t', 'goal');
  await settle();
  assert.ok(queue.undoable('t'));
  queue.observe([write('goal', 'Theirs')]);
  assert.equal(queue.undoable('t'), undefined);
});

test('text kept by an earlier page is saved, or asks first', async t => {
  const { queue, make, server, pause, kept, set, write } = setup(t);
  queue.start('s', server(), 'goal');
  queue.type('t', 'goal', 'Kept');
  set({ before: offline });
  await pause();
  const saved = structuredClone(kept()) as Edit[];
  set({});
  const next = make();
  assert.equal(next.restore(saved), true);
  await settle();
  assert.equal(server().description?.goal, 'Kept');
  assert.equal(next.edits()[0].open, false);
  write('goal', 'Theirs');
  const late = make();
  late.restore([{ ...saved[0], text: 'Kept too', sent: [] }]);
  await settle();
  assert.equal(late.edits()[0].status, 'conflict');
  assert.equal(late.restore(saved), false, 'a field in use keeps its text');
  assert.equal(readField(server(), 'goal'), 'Theirs');
});

test('a task that left the space keeps the text', async t => {
  const { server, pause } = setup(t);
  const gone = createSaveQueue({ save: async () => { throw new Refused('Stale revision'); }, load: async () => undefined,
    refused: error => error instanceof Refused, changed: () => {}, saved: () => {}, newId: () => 'x' });
  gone.start('s', server(), 'goal');
  gone.type('t', 'goal', 'Text');
  await pause();
  assert.equal(gone.edits()[0].status, 'failed');
  assert.equal(gone.edits()[0].text, 'Text');
  assert.equal(gone.edits()[0].error, 'This task is no longer in this space.');
});
