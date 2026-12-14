// LLP 0004 "No mailbox", "Rollout": ledger serve keeps its mailbox field in step with the writers, checked before each pickup.
import assert from 'node:assert/strict';
import test from 'node:test';
import { mailboxSwitch, type ServeMailbox } from '../tools/ledger/serve.js';

/**
 * A mailbox whose writers are on while `state.on` is, that notes each commit note, check, write and removal, and fails
 * the next `failures` writes and removals.
 */
function fakeMailbox() {
  const state = { on: false, failures: 0 };
  const steps: string[] = [];
  const step = (name: string) => (): void => {
    steps.push(name);
    if (state.failures > 0) {
      state.failures -= 1;
      throw new Error('fatal: unable to access the remote');
    }
  };
  const mailbox: ServeMailbox = {
    noteCommit: () => void steps.push('note'),
    writersOn: () => {
      steps.push('check');
      return state.on;
    },
    open: step('open'),
    close: step('close'),
  };
  const printed: string[] = [];
  const check = mailboxSwitch(mailbox, (text) => printed.push(text));
  /** The writes and removals, without the notes and checks. */
  const writes = (): string[] => steps.filter((name) => name === 'open' || name === 'close');
  return { state, steps, writes, printed, check };
}

test('the first check notes the commit this machine runs from before it asks whether the writers are on, and only the first', () => {
  const { steps, check } = fakeMailbox();

  check();
  check();

  assert.deepEqual(steps, ['note', 'check', 'close', 'check']);
});

test('the first check with the writers off removes the field, which a serve that stopped uncleanly may have left', () => {
  const { writes, check } = fakeMailbox();

  assert.equal(check(), false);
  assert.equal(check(), false);

  assert.deepEqual(writes(), ['close']);
});

test('the first check with the writers on writes the field', () => {
  const { state, writes, check } = fakeMailbox();
  state.on = true;

  assert.equal(check(), true);
  assert.equal(check(), true);

  assert.deepEqual(writes(), ['open']);
});

test('the field is written when the writers turn on and removed when they turn off, once each', () => {
  const { state, writes, check } = fakeMailbox();
  check();
  state.on = true;
  check();
  check();
  state.on = false;
  check();
  check();

  assert.deepEqual(writes(), ['close', 'open', 'close']);
});

test('a write of the field that fails is printed and tried again at the next check, until it goes through', () => {
  const { state, writes, printed, check } = fakeMailbox();
  state.on = true;
  state.failures = 1;

  assert.equal(check(), true, 'the writers are on, though the field is not written yet');
  assert.equal(check(), true);
  assert.equal(check(), true);

  assert.deepEqual(writes(), ['open', 'open']);
  assert.deepEqual(printed, ['Could not say in the record of this machine, on the remote, that it takes start requests: fatal: unable to access the remote']);
});

test('a removal of the field that fails is printed and tried again at the next check, until it goes through', () => {
  const { state, writes, printed, check } = fakeMailbox();
  state.on = true;
  check();
  state.on = false;
  state.failures = 1;

  assert.equal(check(), false);
  assert.equal(check(), false);
  assert.equal(check(), false);

  assert.deepEqual(writes(), ['open', 'close', 'close']);
  assert.deepEqual(printed, ['Could not remove the mailbox field from the record of this machine on the remote: fatal: unable to access the remote']);
});

test('after a removal that failed, the field may be on the remote or not, so the writers turning back on write it again', () => {
  const { state, writes, check } = fakeMailbox();
  state.on = true;
  check();
  state.on = false;
  state.failures = 1;
  check();
  state.on = true;

  assert.equal(check(), true);

  assert.deepEqual(writes(), ['open', 'close', 'open']);
});

test('after a write that failed, the writers turning off remove the field', () => {
  const { state, writes, check } = fakeMailbox();
  state.on = true;
  state.failures = 1;
  check();
  state.on = false;

  assert.equal(check(), false);

  assert.deepEqual(writes(), ['open', 'close']);
});
