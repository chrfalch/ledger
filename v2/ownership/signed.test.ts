import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { apply, initialise, inspect, publicKey, request, type Policy } from './signed.js';
import { ownership } from './tree.js';

const key = () => generateKeyPairSync('ed25519').privateKey;
function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'signed-owner-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const file = join(dir, 'hub.db');
  const keys = { parent: key(), helper: key(), operator: key(), hub: key() };
  const members = { parent: publicKey(keys.parent), helper: publicKey(keys.helper), operator: publicKey(keys.operator) };
  const setup = { root: 'mobile', owner: 'parent', repositories: ['expo/expo', 'facebook/react-native'], members };
  const address = initialise(file, setup, keys.hub);
  const policy: Policy = { active: () => true };
  const submit = (p: ReturnType<typeof request>) => inspect(p, apply(file, keys.hub, p, policy), address);
  const show = () => submit(request(address, 'helper', keys.helper, null)).view;
  function edit(actor: keyof typeof members, action: string, ...args: string[]) {
    const { revision, generation } = show();
    return request(address, actor, keys[actor], { revision, generation, action, args });
  }
  // Test-only operator. Each consent covers exactly one immutable request.
  function approve(p: ReturnType<typeof request>) {
    const digest = createHash('sha256').update(p.body).digest('hex');
    policy.confirm = (hash, input) => input.actor === 'operator' && hash === digest;
    try { return submit(p); } finally { delete policy.confirm; }
  }
  return { file, setup, keys, members, address, policy, submit, show, edit, approve };
}

test('signed cross-repo relay, lost reply, explicit succession and unanswered decisions across reopens', t => {
  const { edit, approve, submit, show } = fixture(t);
  const instruction = edit('helper', 'relay', '*', 'Coordinate Expo and React Native');
  assert.equal(submit(instruction).view.revision, 2);
  assert.equal(submit(instruction).replay, true);
  assert.throws(() => submit(edit('helper', 'ack', '2')), /fenced/);
  submit(edit('parent', 'ack', '2'));
  submit(edit('parent', 'ask', '2', 'Which release?'));
  const stale = edit('parent', 'relay', 'expo/expo', 'Do not apply');
  const lost = edit('operator', 'lost', 'parent');
  assert.throws(() => submit(lost), /confirmation/);
  assert.equal(show().lost, false);
  approve(lost);
  assert.throws(() => submit(stale), /Fenced/);
  submit(edit('helper', 'relay', 'facebook/react-native', 'Review the upstream pin'));
  assert.throws(() => submit(edit('helper', 'succeed', 'helper')), /Operator/);
  const successor = edit('operator', 'succeed', 'helper');
  assert.throws(() => submit(successor), /confirmation/);
  approve(successor);
  assert.equal(submit(successor).replay, true);
  assert.equal(show().generation, 2);
  assert.deepEqual(show().unanswered, [4]);
  assert.ok(show().pending.every(i => i.needsAck));
  assert.throws(() => submit(edit('parent', 'ack', '2')), /Fenced/);
  submit(edit('helper', 'ack', '2'));
  assert.throws(() => submit(edit('helper', 'outcome', '2', 'done')), /Review pending/);
  submit(edit('helper', 'ack', '6'));
  assert.throws(() => submit(edit('helper', 'outcome', '2', 'done')), /Unanswered/);
  approve(edit('operator', 'decision', '4', 'release-55'));
  submit(edit('helper', 'outcome', '2', 'Aligned both plans'));
  assert.deepEqual(show().pending, [{ instruction: 6, needsAck: false }]);
  assert.equal(show().instructions[0].outcome?.actor, 'helper');
});

test('tampering, wrong actors, cross-store replay, revoked keys and the unsigned CLI fail closed', t => {
  const { setup, address, keys, edit, policy, file, submit, show } = fixture(t);
  const packet = edit('helper', 'relay', 'expo/expo', 'one');
  assert.throws(() => submit({ ...packet, body: packet.body.replace('one', 'two') }), /signature/);
  assert.throws(() => submit(request(address, 'operator', keys.parent, null)), /signature/);
  assert.throws(() => submit(request(address, 'parent', keys.parent, null, Date.now() - 120001)), /Expired/);
  assert.throws(() => submit(edit('helper', 'relay', 'elsewhere/app', 'two')), /scope/);
  assert.throws(() => ownership(file, setup.root, 'operator', '1', '1', 'lost', 'parent'));
  const other = file + '.second';
  initialise(other, setup, keys.hub);
  assert.throws(() => apply(other, keys.hub, packet, policy), /authority/);
  const stale = edit('parent', 'relay', '*', 'conflict');
  const receipt = apply(file, keys.hub, packet, policy);
  assert.throws(() => inspect(stale, receipt, address), /Unrelated/);
  assert.throws(() => inspect(packet, receipt, { ...address, incarnation: 'new' }), /address/);
  assert.throws(() => inspect(packet, { ...receipt, body: receipt.body + ' ' }, address), /signature/);
  assert.throws(() => submit(stale), /Stale/);
  assert.throws(() => submit(request(address, 'helper', keys.helper, null, Date.now(), JSON.parse(packet.body)[1].operation)), /conflict/);
  assert.equal(show().revision, 2);
  policy.active = actor => actor !== 'helper';
  assert.throws(() => submit(packet), /Inactive/);
  assert.throws(show, /Inactive/);
  assert.throws(() => initialise(file + '.dup', { ...setup, members: { ...setup.members, helper: publicKey(keys.parent) } }, keys.hub), /Duplicate/);
});
