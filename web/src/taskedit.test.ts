import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { deleteAction, draftOf, draftWrites, failureMessage, newTaskBody, noteWrites, type NoteChange, type TaskDraft } from './taskedit.ts';
import type { TaskRecord, TaskWrite } from './writeapi.ts';

const record = (fields: Partial<TaskRecord> = {}): TaskRecord => ({
  goal: 'Fix login.',
  kind: 'code',
  status: 'active',
  labels: ['web', 'ios'],
  requires: ['xcode>=27.3'],
  next: 'Write the failing test.',
  decisions: [],
  constraints: [],
  questions: [],
  notes: [],
  parkedReason: null,
  blockedOn: null,
  ...fields,
});

const edited = (fields: Partial<TaskDraft>, from = record()) => draftWrites(from, { ...draftOf(from), ...fields });

/** The message of a draft or input that is refused; fails when it is not. */
const refusal = (result: unknown): string => (typeof result === 'string' ? result : assert.fail(`expected a refusal, got ${JSON.stringify(result)}`));

describe('draftOf', () => {
  test('takes the editable fields of a record', () => {
    assert.deepEqual(draftOf(record()), {
      goal: 'Fix login.',
      kind: 'code',
      labels: ['web', 'ios'],
      requires: ['xcode>=27.3'],
      next: 'Write the failing test.',
      hold: { state: 'none' },
    });
  });

  test('gives empty text for no goal or next step, and code for no kind, as the CLI reads it', () => {
    const draft = draftOf(record({ goal: null, kind: null, next: null }));
    assert.equal(draft.goal, '');
    assert.equal(draft.kind, 'code');
    assert.equal(draft.next, '');
  });

  test('a parked task holds its reason', () => {
    assert.deepEqual(draftOf(record({ status: 'parked', parkedReason: 'Waiting for design' })).hold, { state: 'parked', reason: 'Waiting for design' });
  });

  test('a blocked task holds what it waits for', () => {
    assert.deepEqual(draftOf(record({ status: 'blocked', blockedOn: 'API keys' })).hold, { state: 'blocked', on: 'API keys' });
  });

  test('a backlog task with a parked line is parked', () => {
    assert.deepEqual(draftOf(record({ status: 'backlog', parkedReason: 'Later' })).hold, { state: 'parked', reason: 'Later' });
  });

  test('a parked task whose line has no reason is parked with an empty reason', () => {
    assert.deepEqual(draftOf(record({ status: 'parked' })).hold, { state: 'parked', reason: '' });
  });

  test('a draft is a copy: changing its lists leaves the record alone', () => {
    const from = record();
    draftOf(from).labels.push('more');
    assert.deepEqual(from.labels, ['web', 'ios']);
  });
});

describe('draftWrites', () => {
  test('an unchanged draft writes nothing', () => assert.deepEqual(edited({}), []));

  test('a held task whose draft is unchanged writes nothing, even with no reason on record', () => {
    assert.deepEqual(edited({}, record({ status: 'parked' })), []);
  });

  test('white space around the text, or a label in capitals, is no change', () => {
    assert.deepEqual(edited({ goal: '  Fix   login. ', next: ' Write the failing test.\n', labels: ['WEB', ' ios'] }), []);
  });

  test('the goal alone writes an edit of the goal', () => {
    assert.deepEqual(edited({ goal: 'Fix the login page.' }), [{ word: 'edit', body: { goal: 'Fix the login page.' } }]);
  });

  test('the goal is sent as one line', () => {
    assert.deepEqual(edited({ goal: 'Fix the\nlogin page. ' }), [{ word: 'edit', body: { goal: 'Fix the login page.' } }]);
  });

  test('the kind alone writes an edit of the kind', () => {
    assert.deepEqual(edited({ kind: 'docs' }), [{ word: 'edit', body: { kind: 'docs' } }]);
  });

  test('goal and kind go in one edit', () => {
    assert.deepEqual(edited({ goal: 'Write it down.', kind: 'docs' }), [{ word: 'edit', body: { goal: 'Write it down.', kind: 'docs' } }]);
  });

  test('code for a record with no kind is no change', () => assert.deepEqual(edited({ kind: 'code' }, record({ kind: null })), []));

  test('labels write the set difference, lowercased and once each', () => {
    assert.deepEqual(edited({ labels: ['ios', 'SDK-59', 'sdk-59', 'android', ''] }), [{ word: 'labels', body: { add: ['sdk-59', 'android'], remove: ['web'] } }]);
  });

  test('only added labels write only an add', () => {
    assert.deepEqual(edited({ labels: ['web', 'ios', 'new'] }), [{ word: 'labels', body: { add: ['new'], remove: [] } }]);
  });

  test('the same labels in another order is no change', () => assert.deepEqual(edited({ labels: ['ios', 'web'] }), []));

  test('requires write the new list when the set changed', () => {
    assert.deepEqual(edited({ requires: ['xcode=28', 'xcode>=27.3', 'xcode=28'] }), [{ word: 'requires', body: { requirements: ['xcode=28', 'xcode>=27.3'] } }]);
  });

  test('an empty requires list clears it', () => {
    assert.deepEqual(edited({ requires: [] }), [{ word: 'requires', body: { requirements: [] } }]);
  });

  test('the same requirements in another order, or repeated, is no change', () => {
    assert.deepEqual(edited({ requires: ['xcode>=27.3', ' xcode>=27.3'] }), []);
  });

  test('the next step writes a notes item that takes the text after --', () => {
    assert.deepEqual(edited({ next: '--json then review' }), [{ word: 'notes', body: { items: [['next', '--', '--json then review']] } }]);
  });

  test('a next step for a record with none is written', () => {
    assert.deepEqual(edited({ next: 'Start.' }, record({ next: null })), [{ word: 'notes', body: { items: [['next', '--', 'Start.']] } }]);
  });

  describe('hold', () => {
    const parked = record({ status: 'parked', parkedReason: 'Waiting for design' });
    const blocked = record({ status: 'blocked', blockedOn: 'API keys' });

    test('parking writes park with its reason', () => {
      assert.deepEqual(edited({ hold: { state: 'parked', reason: ' Later ' } }), [{ word: 'park', body: { reason: 'Later' } }]);
    });

    test('a new reason parks again, which replaces it', () => {
      assert.deepEqual(edited({ hold: { state: 'parked', reason: 'Design is late' } }, parked), [{ word: 'park', body: { reason: 'Design is late' } }]);
    });

    test('releasing a parked task writes unpark', () => {
      assert.deepEqual(edited({ hold: { state: 'none' } }, parked), [{ word: 'unpark', body: {} }]);
    });

    test('blocking writes block with what it waits for', () => {
      assert.deepEqual(edited({ hold: { state: 'blocked', on: 'API keys' } }), [{ word: 'block', body: { on: 'API keys' } }]);
    });

    test('releasing a blocked task writes unblock', () => {
      assert.deepEqual(edited({ hold: { state: 'none' } }, blocked), [{ word: 'unblock', body: {} }]);
    });

    test('a parked task that becomes blocked is unparked first, as a parked task can only become active', () => {
      assert.deepEqual(edited({ hold: { state: 'blocked', on: 'API keys' } }, parked), [
        { word: 'unpark', body: {} },
        { word: 'block', body: { on: 'API keys' } },
      ]);
    });

    test('a blocked task that becomes parked is unblocked first', () => {
      assert.deepEqual(edited({ hold: { state: 'parked', reason: 'Later' } }, blocked), [
        { word: 'unblock', body: {} },
        { word: 'park', body: { reason: 'Later' } },
      ]);
    });
  });

  test('every change at once comes in a fixed order: edit, labels, requires, next, then the hold', () => {
    const writes = edited({ goal: 'New goal.', labels: ['web'], requires: [], next: 'Go.', hold: { state: 'parked', reason: 'Later' } });
    assert.deepEqual(
      (writes as TaskWrite[]).map(({ word }) => word),
      ['edit', 'labels', 'requires', 'notes', 'park'],
    );
  });

  describe('refuses a draft before any request', () => {
    test('an empty goal', () => assert.match(refusal(edited({ goal: '  ' })), /goal/i));

    test('an empty goal for a record with none is no change', () => assert.deepEqual(edited({ goal: '' }, record({ goal: null })), []));

    test('a kind that is none', () => assert.match(refusal(edited({ kind: 'feature' })), /code, docs or investigation/));

    test('a label that is none', () => assert.match(refusal(edited({ labels: ['web', 'ios', 'not a label'] })), /"not a label"/));

    test('a requirement that is none', () => assert.match(refusal(edited({ requires: ['xcode 27'] })), /"xcode 27"/));

    test('an empty next step for a record with one', () => assert.match(refusal(edited({ next: ' ' })), /next step/i));

    test('a park without a reason', () => assert.match(refusal(edited({ hold: { state: 'parked', reason: ' ' } })), /reason/i));

    test('a block without what it waits for', () => assert.match(refusal(edited({ hold: { state: 'blocked', on: '' } })), /blocked/i));

    test('a valid change beside an invalid one writes nothing', () => assert.equal(typeof edited({ goal: 'Fine.', hold: { state: 'parked', reason: '' } }), 'string'));

    for (const status of ['waiting', 'done', 'lost', 'retired'] as const) {
      test(`a park or block of a ${status} task, beside a goal change, as only an active task can be held`, () => {
        assert.match(refusal(edited({ goal: 'New goal.', hold: { state: 'parked', reason: 'Later.' } }, record({ status }))), new RegExp(status));
        assert.match(refusal(edited({ hold: { state: 'blocked', on: 'design' } }, record({ status }))), new RegExp(status));
      });
    }
  });

  test('a backlog task can be parked', () => {
    assert.deepEqual(edited({ hold: { state: 'parked', reason: 'Later.' } }, record({ status: 'backlog' })), [{ word: 'park', body: { reason: 'Later.' } }]);
  });

  test('a stored goal or next step with doubled spaces or line breaks is no change when untouched', () => {
    assert.deepEqual(edited({}, record({ goal: 'Fix  login.\nNow.', next: 'Write\nthe test.' })), []);
  });

  test('a next step over several lines is joined into one', () => {
    assert.deepEqual(edited({ next: 'Write\nthe  test.' }), [{ word: 'notes', body: { items: [['next', '--', 'Write the test.']] } }]);
  });
});

describe('noteWrites', () => {
  const full = record({
    decisions: [
      { text: 'A', reason: 'a', tag: 'observed', number: 1 },
      { text: 'B', reason: 'b', tag: 'observed', number: 2 },
      { text: 'C', reason: 'c', tag: 'observed', number: 3 },
    ],
    constraints: [{ text: 'Keep it', source: 'the operator', number: 1 }],
    questions: [
      { id: 1, text: 'Which port?', number: 1 },
      { id: 2, text: 'Which host?', number: 2 },
    ],
    notes: [
      { text: '## Copied heading', number: 1, removable: false },
      { text: 'First note.', number: 2, removable: true },
    ],
  });
  const items = (changes: NoteChange[]) => {
    const writes = noteWrites(full, changes);
    if (typeof writes === 'string') return assert.fail(writes);
    assert.equal(writes.length, 1);
    const [write] = writes;
    return write.word === 'notes' ? write.body.items : assert.fail(`not a notes write: ${write.word}`);
  };

  test('no change writes nothing', () => assert.deepEqual(noteWrites(full, []), []));

  test('a decision takes its reason and tag as option values and its text after --', () => {
    assert.deepEqual(items([{ add: 'decision', text: ' Keep files ', because: '--they are simple', tag: 'confirmed' }]), [
      ['decide', '--because=--they are simple', '--tag=confirmed', '--', 'Keep files'],
    ]);
  });

  test('a constraint takes its source as an option value', () => {
    assert.deepEqual(items([{ add: 'constraint', text: 'No new dependencies', source: 'the operator' }]), [['constraint', '--source=the operator', '--', 'No new dependencies']]);
  });

  test('a question and a note take their text after --', () => {
    assert.deepEqual(
      items([
        { add: 'question', text: 'Which port?' },
        { add: 'note', text: '--json' },
      ]),
      [
        ['question', '--', 'Which port?'],
        ['note', '--', '--json'],
      ],
    );
  });

  test('a remove names the section and number', () => assert.deepEqual(items([{ remove: 'constraint', number: 1 }]), [['remove', 'constraint', '1']]));

  test('removes of one section go highest first, so each number still names the entry it named', () => {
    assert.deepEqual(
      items([
        { remove: 'decision', number: 1 },
        { remove: 'question', number: 1 },
        { remove: 'decision', number: 3 },
        { remove: 'question', number: 2 },
      ]),
      [
        ['remove', 'decision', '3'],
        ['remove', 'question', '2'],
        ['remove', 'decision', '1'],
        ['remove', 'question', '1'],
      ],
    );
  });

  test('removes go before adds, and a remove asked twice is written once', () => {
    assert.deepEqual(
      items([
        { add: 'note', text: 'Later.' },
        { remove: 'decision', number: 2 },
        { remove: 'decision', number: 2 },
      ]),
      [
        ['remove', 'decision', '2'],
        ['note', '--', 'Later.'],
      ],
    );
  });

  test('takes 50 items in one write', () => {
    const fifty = Array.from({ length: 50 }, (_, i): NoteChange => ({ add: 'note', text: `Note ${i}` }));
    assert.equal(items(fifty).length, 50);
  });

  describe('refuses before any request', () => {
    test('more than 50 items', () => {
      const many = Array.from({ length: 51 }, (_, i): NoteChange => ({ add: 'note', text: `Note ${i}` }));
      assert.match(refusal(noteWrites(full, many)), /50/);
    });

    test('a decision without text, reason or a known tag', () => {
      assert.match(refusal(noteWrites(full, [{ add: 'decision', text: ' ', because: 'x', tag: 'observed' }])), /decision/i);
      assert.match(refusal(noteWrites(full, [{ add: 'decision', text: 'x', because: '', tag: 'observed' }])), /why/i);
      const guessed = { add: 'decision', text: 'x', because: 'y', tag: 'guessed' } as unknown as NoteChange;
      assert.match(refusal(noteWrites(full, [guessed])), /observed, confirmed or inferred/);
    });

    test('a constraint without a source', () => {
      assert.match(refusal(noteWrites(full, [{ add: 'constraint', text: 'x', source: ' ' }])), /comes from/i);
    });

    test('an empty question or note', () => {
      assert.match(refusal(noteWrites(full, [{ add: 'question', text: '' }])), /question/i);
      assert.match(refusal(noteWrites(full, [{ add: 'note', text: '\n' }])), /note/i);
    });

    test('a number the section does not have', () => {
      assert.match(refusal(noteWrites(full, [{ remove: 'decision', number: 4 }])), /decision 4/);
      assert.match(refusal(noteWrites(full, [{ remove: 'constraint', number: 0 }])), /constraint 0/);
      assert.match(refusal(noteWrites(full, [{ remove: 'note', number: 1.5 }])), /note 1.5/);
    });

    test('a note that cannot be removed', () => {
      assert.match(refusal(noteWrites(full, [{ remove: 'note', number: 1 }])), /note 1 cannot be removed/i);
      assert.deepEqual(items([{ remove: 'note', number: 2 }]), [['remove', 'note', '2']]);
    });
  });
});

describe('deleteAction', () => {
  test('a backlog task may be discarded, after a confirmation that says what is lost', () => {
    const action = deleteAction(record({ status: 'backlog' }), 'fix-login');
    assert.equal(action.action, 'discard');
    if (action.action !== 'discard') return;
    assert.deepEqual(action.write, { word: 'discard', body: {} });
    assert.match(action.confirm, /fix-login/);
    assert.match(action.confirm, /archive/);
    assert.match(action.confirm, /goal and notes are lost/);
  });

  for (const status of ['active', 'parked', 'blocked', 'waiting', 'done', 'lost', 'retired'] as const) {
    test(`a ${status} task gets the retire command instead`, () => {
      const action = deleteAction(record({ status }), 'fix-login');
      assert.equal(action.action, 'command');
      if (action.action !== 'command') return;
      assert.equal(action.command, '/ledger:retire fix-login');
      assert.match(action.reason, /backlog/);
    });
  }
});

describe('newTaskBody', () => {
  test('a slug and goal make the body', () => assert.deepEqual(newTaskBody({ slug: 'new-task', goal: ' Do  it. ' }), { slug: 'new-task', goal: 'Do it.' }));

  test('kind, labels and requires go in when given, labels lowered and each once', () => {
    assert.deepEqual(newTaskBody({ slug: 'new-task', goal: 'Do it.', kind: 'docs', labels: ['Web', 'web', ''], requires: ['xcode>=27.3', 'xcode>=27.3'] }), {
      slug: 'new-task',
      goal: 'Do it.',
      kind: 'docs',
      labels: ['web'],
      requires: ['xcode>=27.3'],
    });
  });

  test('an empty kind, labels or requires is left out', () => {
    assert.deepEqual(newTaskBody({ slug: 'new-task', goal: 'Do it.', kind: '', labels: [], requires: [' '] }), { slug: 'new-task', goal: 'Do it.' });
  });

  test('the slug is trimmed', () => assert.deepEqual(newTaskBody({ slug: ' new-task ', goal: 'Do it.' }), { slug: 'new-task', goal: 'Do it.' }));

  for (const slug of ['', 'New-Task', '-task', 'new_task', 'new.task', 'new task']) {
    test(`refuses the slug ${JSON.stringify(slug)}, as task new does`, () => assert.match(refusal(newTaskBody({ slug, goal: 'Do it.' })), /slug|cannot name a new task/));
  }

  test('takes a slug that starts with a digit', () => assert.equal(typeof newTaskBody({ slug: '1-task', goal: 'Do it.' }), 'object'));

  test('refuses an empty goal', () => assert.match(refusal(newTaskBody({ slug: 'new-task', goal: ' ' })), /goal/i));
  test('refuses a kind that is none', () => assert.match(refusal(newTaskBody({ slug: 'new-task', goal: 'Do it.', kind: 'bug' })), /code, docs or investigation/));
  test('refuses a label that is none', () => assert.match(refusal(newTaskBody({ slug: 'new-task', goal: 'Do it.', labels: ['a b'] })), /"a b"/));
  test('refuses a requirement that is none', () => assert.match(refusal(newTaskBody({ slug: 'new-task', goal: 'Do it.', requires: ['swift>=6'] })), /"swift>=6"/));
});

describe('failureMessage', () => {
  test('a refusal is the error of the server', () => {
    assert.equal(failureMessage({ outcome: 'refused', status: 422, error: 'fix-login is done, so it cannot become parked.' }), 'fix-login is done, so it cannot become parked.');
  });

  test('a refusal that needs the operator says the operator must act at the command line', () => {
    const message = failureMessage({ outcome: 'needsOperator', error: 'Two ledgers have the slug.' });
    assert.match(message, /^Two ledgers have the slug\. /);
    assert.match(message, /operator/);
    assert.match(message, /command line/);
  });

  test('a failure to reach the server says so', () => {
    assert.match(failureMessage({ outcome: 'failed', error: 'Could not reach ledger serve: Failed to fetch.' }), /Could not reach ledger serve/);
  });

  test('an unavailable task gives its reason', () => {
    assert.equal(failureMessage({ outcome: 'unavailable', error: 'Old ledger.' }), 'Old ledger.');
  });

  test('each message is one line', () => {
    assert.doesNotMatch(failureMessage({ outcome: 'refused', status: 422, error: 'one\ntwo' }), /\n/);
  });
});
