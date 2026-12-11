import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { Failure } from '../../tools/ledger/failure.ts';
import { goalText } from '../../tools/ledger/write.ts';
import {
  canHold,
  deleteAction,
  discardProblem,
  draftOf,
  draftWrites,
  failureMessage,
  goalProblem,
  newTaskBody,
  NOTES_DROPPED,
  noteWrites,
  rebaseDraft,
  saveTask,
  stopLines,
  type NoteChange,
  type SaveWrites,
  type TaskDraft,
} from './taskedit.ts';
import type { ApiFailure, TaskClient, TaskRead, TaskRecord, TaskWrite, WritesRun } from './writeapi.ts';

const record = (fields: Partial<TaskRecord> = {}): TaskRecord => ({
  goal: 'Fix login.',
  kind: 'code',
  status: 'active',
  state: 'active',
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
    assert.deepEqual(draftOf(record({ status: 'parked', state: 'parked', parkedReason: 'Waiting for design' })).hold, { state: 'parked', reason: 'Waiting for design' });
  });

  test('a blocked task holds what it waits for', () => {
    assert.deepEqual(draftOf(record({ status: 'blocked', state: 'blocked', blockedOn: 'API keys' })).hold, { state: 'blocked', on: 'API keys' });
  });

  test('a backlog task with a parked line is parked', () => {
    assert.deepEqual(draftOf(record({ status: 'backlog', state: 'parked', parkedReason: 'Later' })).hold, { state: 'parked', reason: 'Later' });
  });

  test('a backlog task parked without a reason is parked, as its state says, not its place', () => {
    assert.deepEqual(draftOf(record({ status: 'backlog', state: 'parked' })).hold, { state: 'parked', reason: '' });
  });

  test('a parked task whose line has no reason is parked with an empty reason', () => {
    assert.deepEqual(draftOf(record({ status: 'parked', state: 'parked' })).hold, { state: 'parked', reason: '' });
  });

  test('a draft is a copy: changing its lists leaves the record alone', () => {
    const from = record();
    draftOf(from).labels.push('more');
    assert.deepEqual(from.labels, ['web', 'ios']);
  });
});

describe('canHold', () => {
  for (const state of ['active', 'parked', 'blocked'] as const) {
    test(`a ${state} task can be held or released`, () => assert.equal(canHold(record({ status: state, state })), true));
  }

  for (const state of ['waiting', 'done', 'lost'] as const) {
    test(`a ${state} task cannot`, () => assert.equal(canHold(record({ status: state, state })), false));
  }

  test('a backlog task goes by its state', () => {
    assert.equal(canHold(record({ status: 'backlog', state: 'active' })), true);
    assert.equal(canHold(record({ status: 'backlog', state: 'waiting' })), false);
  });
});

describe('draftWrites', () => {
  test('an unchanged draft writes nothing', () => assert.deepEqual(edited({}), []));

  test('a held task whose draft is unchanged writes nothing, even with no reason on record', () => {
    assert.deepEqual(edited({}, record({ status: 'parked', state: 'parked' })), []);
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

  test('white space around a requirement is no change', () => assert.deepEqual(edited({ requires: [' xcode>=27.3 '] }), []));

  test('requirements are compared as a list: another order is a change', () => {
    const from = record({ requires: ['xcode>=27.3', 'xcode=28'] });
    assert.deepEqual(edited({ requires: ['xcode=28', 'xcode>=27.3'] }, from), [{ word: 'requires', body: { requirements: ['xcode=28', 'xcode>=27.3'] } }]);
  });

  test('a stored requirement given twice is no change while both stay', () => {
    assert.deepEqual(edited({}, record({ requires: ['xcode>=27.3', 'xcode>=27.3'] })), []);
  });

  test('removing one of a stored requirement given twice writes the one left', () => {
    assert.deepEqual(edited({ requires: ['xcode>=27.3'] }, record({ requires: ['xcode>=27.3', 'xcode>=27.3'] })), [{ word: 'requires', body: { requirements: ['xcode>=27.3'] } }]);
  });

  test('the next step writes a notes item that takes the text after --', () => {
    assert.deepEqual(edited({ next: '--json then review' }), [{ word: 'notes', body: { items: [['next', '--', '--json then review']] } }]);
  });

  test('a next step for a record with none is written', () => {
    assert.deepEqual(edited({ next: 'Start.' }, record({ next: null })), [{ word: 'notes', body: { items: [['next', '--', 'Start.']] } }]);
  });

  describe('hold', () => {
    const parked = record({ status: 'parked', state: 'parked', parkedReason: 'Waiting for design' });
    const blocked = record({ status: 'blocked', state: 'blocked', blockedOn: 'API keys' });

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

    for (const state of ['waiting', 'done', 'lost'] as const) {
      test(`a park or block of a ${state} task, beside a goal change, as only an active task can be held`, () => {
        assert.match(refusal(edited({ goal: 'New goal.', hold: { state: 'parked', reason: 'Later.' } }, record({ status: state, state }))), new RegExp(state));
        assert.match(refusal(edited({ hold: { state: 'blocked', on: 'design' } }, record({ status: state, state }))), new RegExp(state));
      });
    }

    test('a park of a waiting task kept in the backlog, by its state and not its place', () => {
      assert.match(refusal(edited({ hold: { state: 'parked', reason: 'Later.' } }, record({ status: 'backlog', state: 'waiting' }))), /waiting/);
    });
  });

  test('a backlog task can be parked', () => {
    assert.deepEqual(edited({ hold: { state: 'parked', reason: 'Later.' } }, record({ status: 'backlog' })), [{ word: 'park', body: { reason: 'Later.' } }]);
  });

  test('a stored requirement that does not read can be removed', () => {
    assert.deepEqual(edited({ requires: [] }, record({ requires: ['swift>=6'] })), [{ word: 'requires', body: { requirements: [] } }]);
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

describe('discardProblem', () => {
  test('a refusal is the error of the server', () => {
    assert.equal(discardProblem({ outcome: 'refused', status: 422, error: 'tidy-docs has notes.' }), 'tidy-docs has notes.');
  });

  test('a discard whose answer never came says it is not known whether the task was deleted, and to check the board', () => {
    const problem = discardProblem({ outcome: 'failed', error: 'Could not reach ledger serve: offline.' });
    assert.equal(problem, 'Could not reach ledger serve: offline. It is not known whether the task was deleted. Check the board.');
    assert.doesNotMatch(problem, /not deleted/i);
  });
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

  test('takes an empty goal, as task new does', () => assert.deepEqual(newTaskBody({ slug: 'new-task', goal: ' ' }), { slug: 'new-task', goal: '' }));

  for (const goal of ['# Heading', '```js', '~~~', '<goal>']) {
    test(`refuses the goal ${JSON.stringify(goal)}, as task new does`, () => assert.match(refusal(newTaskBody({ slug: 'new-task', goal })), /goal cannot/));
  }

  test('takes a goal with backticks in a fence that is no fence', () => assert.equal(typeof newTaskBody({ slug: 'new-task', goal: '```a`b' }), 'object'));

  describe('the goal rule copied from goalText in tools/ledger/write.ts', () => {
    const cliRefuses = (goal: string): boolean => {
      try {
        goalText(goal);
        return false;
      } catch (error) {
        if (error instanceof Failure) return true;
        throw error;
      }
    };

    for (const goal of ['', 'Users cannot log in.', 'Fix #12 on the login page.', '#x', '# Heading', '```', '```ts', '~~~', '~~~ md', '```a`b', '<placeholder>', '<a> and <b>', 'Use <b> tags.']) {
      test(`agrees with the CLI on ${JSON.stringify(goal)}`, () => assert.equal(goalProblem(goal) !== undefined, cliRefuses(goal)));
    }
  });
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

describe('rebaseDraft', () => {
  const opened = record();
  const now = record({ goal: 'Fix login on iOS.', labels: ['web', 'ios', 'urgent'], next: 'Ask the operator.', kind: 'docs' });

  test('keeps what the person changed, and takes the rest from the task as it is now', () => {
    const draft = { ...draftOf(opened), goal: 'Fix login everywhere.', requires: [] };
    assert.deepEqual(rebaseDraft(opened, draft, now), { ...draftOf(now), goal: 'Fix login everywhere.', requires: [] });
  });

  test('labels keep the adds and removes of the person on top of the labels now', () => {
    const draft = { ...draftOf(opened), labels: ['ios', 'android'] };
    assert.deepEqual(rebaseDraft(opened, draft, now).labels, ['ios', 'urgent', 'android']);
  });

  test('a hold the task can no longer take is dropped', () => {
    const draft = { ...draftOf(opened), hold: { state: 'parked', reason: 'Later.' } as const };
    const waiting = record({ status: 'waiting', state: 'waiting' });
    assert.deepEqual(rebaseDraft(opened, draft, waiting).hold, { state: 'none' });
    assert.deepEqual(rebaseDraft(opened, draft, now).hold, { state: 'parked', reason: 'Later.' });
  });
});

const ok = (data: TaskRecord): TaskRead => ({ outcome: 'ok', data });
const EDIT: TaskWrite = { word: 'edit', body: { goal: 'New goal.' } };
const NOTES: TaskWrite = { word: 'notes', body: { items: [['remove', 'note', '1']] } };
const LABELS: TaskWrite = { word: 'labels', body: { add: ['android'], remove: ['stale'] } };

/** A client that answers each read with the next of `reads`, and each run of writes with `run`, and keeps the runs. */
function stubClient(reads: TaskRead[], run: (writes: readonly TaskWrite[]) => WritesRun = (writes) => ({ applied: [...writes], stopped: undefined })) {
  const runs: (readonly TaskWrite[])[] = [];
  const client: Pick<TaskClient, 'read' | 'writeAll'> = {
    read: async () => reads.shift() ?? assert.fail('no read left'),
    writeAll: async (_task, writes) => {
      runs.push(writes);
      return run(writes);
    },
  };
  return { client, runs };
}

const TASK = { repo: 'github.com/me/app', slug: 'fix-login' };

describe('saveTask', () => {
  const opened = record({ notes: [{ text: 'Old.', number: 1, removable: true }] });
  const save: SaveWrites = { writes: [EDIT, NOTES], notes: NOTES };

  test('reads the task first: when it changed elsewhere, it writes nothing and gives the task as it is now', async () => {
    const moved = record({ notes: [{ text: 'New from a session.', number: 1, removable: true }, { text: 'Old.', number: 2, removable: true }] });
    const { client, runs } = stubClient([ok(moved)]);
    assert.deepEqual(await saveTask(client, TASK, opened, save), { outcome: 'changed', record: moved });
    assert.deepEqual(runs, []);
  });

  test('an unchanged task is written, then read again', async () => {
    const after = record({ goal: 'New goal.' });
    const { client, runs } = stubClient([ok(opened), ok(after)]);
    assert.deepEqual(await saveTask(client, TASK, opened, save), { outcome: 'saved', record: after });
    assert.deepEqual(runs, [[EDIT, NOTES]]);
  });

  test('a first read that fails writes nothing, and says so', async () => {
    const { client, runs } = stubClient([{ outcome: 'failed', error: 'Could not reach ledger serve: offline.' }]);
    const saved = await saveTask(client, TASK, opened, save);
    assert.equal(saved.outcome, 'unread');
    assert.match(saved.outcome === 'unread' ? saved.message : '', /^Nothing was saved.*offline/);
    assert.deepEqual(runs, []);
  });

  test('a read that fails after the writes says they were saved', async () => {
    const { client } = stubClient([ok(opened), { outcome: 'failed', error: 'offline' }]);
    const saved = await saveTask(client, TASK, opened, save);
    assert.equal(saved.outcome, 'lost');
    assert.match(saved.outcome === 'lost' ? saved.message : '', /^Saved, but the page could not read the task again: offline/);
  });

  test('a stop before the notes write keeps the note changes; one at or after it drops them', async () => {
    const stoppedAt = (write: TaskWrite, failure: ApiFailure) => (writes: readonly TaskWrite[]) => ({ applied: writes.slice(0, writes.indexOf(write)), stopped: { write, failure } });
    const refused: ApiFailure = { outcome: 'refused', status: 422, error: 'No.' };
    const kept = async (write: TaskWrite, failure: ApiFailure) => {
      const saved = await saveTask(stubClient([ok(opened), ok(opened)], stoppedAt(write, failure)).client, TASK, opened, save);
      return saved.outcome === 'stopped' ? saved.notesKept : assert.fail(saved.outcome);
    };
    assert.equal(await kept(EDIT, refused), true);
    assert.equal(await kept(NOTES, refused), true);
    assert.equal(await kept(NOTES, { outcome: 'failed', error: 'offline' }), false, 'a notes write whose outcome is not known may have gone through');
  });

  test('a stop before the notes write drops the note changes, and says so, when the notes read after it differ from those the form opened with', async () => {
    const refused = { outcome: 'refused', status: 422, error: 'No.' } as const;
    const stopsAtEdit = () => ({ applied: [], stopped: { write: EDIT, failure: refused } });
    const sections: Partial<TaskRecord>[] = [
      { notes: [{ text: 'New from a session.', number: 1, removable: true }, ...opened.notes.map((note) => ({ ...note, number: 2 }))] },
      { decisions: [{ text: 'Keep it.', reason: 'it works', tag: 'observed', number: 1 }] },
      { constraints: [{ text: 'No new dependencies.', source: 'the operator', number: 1 }] },
      { questions: [{ id: 1, text: 'Which port?', number: 1 }] },
    ];
    for (const moved of sections) {
      const saved = await saveTask(stubClient([ok(opened), ok({ ...opened, goal: 'Other.', ...moved })], stopsAtEdit).client, TASK, opened, save);
      if (saved.outcome !== 'stopped') return assert.fail(saved.outcome);
      assert.equal(saved.notesKept, false, JSON.stringify(moved));
      assert.equal(saved.lines.at(-1), NOTES_DROPPED);
    }

    const otherFields = await saveTask(stubClient([ok(opened), ok({ ...opened, goal: 'Other.', labels: ['web'] })], stopsAtEdit).client, TASK, opened, save);
    if (otherFields.outcome !== 'stopped') return assert.fail(otherFields.outcome);
    assert.equal(otherFields.notesKept, true, 'a change outside the note sections keeps them');
    assert.ok(!otherFields.lines.includes(NOTES_DROPPED));

    const noNotes = await saveTask(stubClient([ok(opened), ok({ ...opened, ...sections[0] })], stopsAtEdit).client, TASK, opened, { writes: [EDIT], notes: undefined });
    assert.ok(noNotes.outcome === 'stopped' && !noNotes.lines.includes(NOTES_DROPPED), 'with no note changes staged, none are dropped');
  });
});

describe('stopLines', () => {
  const PARK: TaskWrite = { word: 'park', body: { reason: 'Later.' } };

  test('a refused write is named with its error, and the writes before it as saved', () => {
    const run: WritesRun = { applied: [EDIT, LABELS], stopped: { write: PARK, failure: { outcome: 'refused', status: 422, error: 'The task is claimed.' } } };
    assert.deepEqual(stopLines(run), [
      'The ledger refused parking the task: The task is claimed.',
      'It may have changed part of the task before it was refused.',
      'Saved before it: the goal and the labels.',
    ]);
  });

  test('a refusal of the first write says no change was saved before it, and never that nothing was saved, as one command can write part of the task before it is refused', () => {
    const run: WritesRun = { applied: [], stopped: { write: EDIT, failure: { outcome: 'refused', status: 422, error: 'No.' } } };
    const lines = stopLines(run);
    assert.deepEqual(lines, ['The ledger refused the goal: No.', 'It may have changed part of the task before it was refused.', 'No change was saved before it.']);
    assert.ok(lines.every((line) => !/^Nothing was saved/.test(line)));
  });

  test('a refusal that needs the operator is named the same way, with what the operator must do', () => {
    const run: WritesRun = { applied: [], stopped: { write: EDIT, failure: { outcome: 'needsOperator', error: 'Two ledgers have the slug.' } } };
    assert.equal(stopLines(run)[0], 'The ledger refused the goal: Two ledgers have the slug. The operator needs to settle this at the command line.');
  });

  test('a labels write refused after its add went through names the labels it added', () => {
    const run: WritesRun = { applied: [EDIT], stopped: { write: LABELS, failure: { outcome: 'refused', status: 422, error: 'stale is not a label.', added: ['android'] } } };
    assert.deepEqual(stopLines(run), ['The ledger refused the labels: stale is not a label.', 'It saved the new label android before it was refused.', 'Saved before it: the goal.']);
  });

  test('a labels write that added several labels names each', () => {
    const run: WritesRun = { applied: [], stopped: { write: LABELS, failure: { outcome: 'needsOperator', error: 'Settle it.', added: ['android', 'web'] } } };
    assert.equal(stopLines(run)[1], 'It saved the new labels android, web before it was refused.');
  });

  test('a write whose outcome is not known says so, and names the writes before it', () => {
    const run: WritesRun = { applied: [EDIT], stopped: { write: LABELS, failure: { outcome: 'failed', error: 'Could not reach ledger serve: offline.' } } };
    assert.deepEqual(stopLines(run), ['Could not reach ledger serve: offline.', 'It is not known whether this was saved: the labels.', 'Saved before it: the goal.']);
  });
});
