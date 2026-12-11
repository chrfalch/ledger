import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { BoardTask } from '../../tools/ledger/board.ts';
import {
  addChildRequest,
  addNewChild,
  canEditTree,
  canReorder,
  childChoices,
  dependencyChoices,
  dependsAfterAdding,
  dependsAfterRemoving,
  dependsRequest,
  moveChild,
  newTaskRequest,
  orderChildrenRequest,
  postWrite,
  reflects,
  removeChildRequest,
  type Fetch,
} from './treewrite.ts';

const REPO = 'github.com/me/app';
const OTHER = 'github.com/acme/api';
const TASK_PATH = `tasks/${encodeURIComponent(REPO)}/fix-login`;

type TaskSpec = Partial<Pick<BoardTask, 'status' | 'parent' | 'children' | 'dependsOn' | 'onOtherMachine'>>;
type ChoiceTask = Pick<BoardTask, 'slug' | 'status' | 'parent' | 'children' | 'dependsOn' | 'onOtherMachine'>;

const task = (slug: string, { status = 'backlog', parent = null, children = [], dependsOn = [], onOtherMachine = false }: TaskSpec = {}): ChoiceTask => ({
  slug,
  status,
  parent,
  children,
  dependsOn,
  onOtherMachine,
});
const child = (slug: string, status = 'active', repo: string | null = null) => ({ slug, status, repo });
const dep = (slug: string, repo: string | null = null, done = false) => ({ slug, repo, done });
const parentIs = (slug: string) => ({ slug, elsewhere: false, repo: null });

type Sent = { url: string; method: string; headers: Record<string, string>; body: unknown };

/** A fetch that records each request and answers with the next of `answers`; an Error answer is thrown as a network failure. */
function fakeFetch(...answers: ({ status: number; body: string } | Error)[]) {
  const sent: Sent[] = [];
  const send: Fetch = async (url, init) => {
    sent.push({ url, method: init.method, headers: init.headers, body: JSON.parse(init.body) });
    const answer = answers.shift();
    if (answer === undefined) throw new Error(`no answer left for ${url}`);
    if (answer instanceof Error) throw answer;
    return { status: answer.status, text: async () => answer.body };
  };
  return Object.assign(send, { sent });
}

const json = (status: number, body: unknown) => ({ status, body: JSON.stringify(body) });
const OK = json(200, { ok: true });

describe('write requests', () => {
  test('tree/add names the child by its bare slug, at a path relative to the page', () => {
    assert.deepEqual(addChildRequest(REPO, 'fix-login', 'add-tests'), { path: `${TASK_PATH}/tree/add`, body: { child: 'add-tests' } });
  });

  test('the repo key is one encoded path segment', () => {
    assert.equal(addChildRequest(REPO, 'fix-login', 'x').path.split('/')[1], 'github.com%2Fme%2Fapp');
  });

  test('tree/remove', () => {
    assert.deepEqual(removeChildRequest(REPO, 'fix-login', 'add-tests'), { path: `${TASK_PATH}/tree/remove`, body: { child: 'add-tests' } });
  });

  test('tree/order', () => {
    assert.deepEqual(orderChildrenRequest(REPO, 'fix-login', ['b', 'a']), { path: `${TASK_PATH}/tree/order`, body: { children: ['b', 'a'] } });
  });

  test('tree/depends, and an empty list that clears it', () => {
    assert.deepEqual(dependsRequest(REPO, 'fix-login', ['api', `auth@${OTHER}`]), { path: `${TASK_PATH}/tree/depends`, body: { on: ['api', `auth@${OTHER}`] } });
    assert.deepEqual(dependsRequest(REPO, 'fix-login', []).body, { on: [] });
  });

  test('a new task goes to the repo key alone', () => {
    assert.deepEqual(newTaskRequest(REPO, { slug: 'add-tests', goal: 'Cover login.' }), {
      path: `tasks/${encodeURIComponent(REPO)}`,
      body: { slug: 'add-tests', goal: 'Cover login.' },
    });
  });
});

describe('postWrite', () => {
  test('posts JSON with the write header and gives ok for a 200', async () => {
    const send = fakeFetch(OK);
    assert.deepEqual(await postWrite(addChildRequest(REPO, 'fix-login', 'a'), send), { ok: true });
    assert.deepEqual(send.sent, [
      { url: `${TASK_PATH}/tree/add`, method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Ledger-Request': '1' }, body: { child: 'a' } },
    ]);
  });

  test('409 with needsOperator keeps the error text and says a person must act', async () => {
    const send = fakeFetch(json(409, { ok: false, error: 'ledger exited 6: answer the gate.', needsOperator: true }));
    assert.deepEqual(await postWrite(addChildRequest(REPO, 'fix-login', 'a'), send), { ok: false, error: 'ledger exited 6: answer the gate.', needsOperator: true });
  });

  test('422 shows the CLI refusal word for word', async () => {
    const send = fakeFetch(json(422, { ok: false, error: 'a is already a child of b.' }));
    assert.deepEqual(await postWrite(addChildRequest(REPO, 'fix-login', 'a'), send), { ok: false, error: 'a is already a child of b.', needsOperator: false });
  });

  test('another refusal gives its status with the error', async () => {
    const send = fakeFetch(json(409, { ok: false, error: 'fix-login has no checkout on this machine.' }));
    assert.deepEqual(await postWrite(addChildRequest(REPO, 'fix-login', 'a'), send), {
      ok: false,
      error: 'ledger serve refused the change (409): fix-login has no checkout on this machine.',
      needsOperator: false,
    });
  });

  test('a network failure is an error, not a throw', async () => {
    const send = fakeFetch(new TypeError('Failed to fetch'));
    assert.deepEqual(await postWrite(addChildRequest(REPO, 'fix-login', 'a'), send), { ok: false, error: 'Could not reach ledger serve: Failed to fetch', needsOperator: false });
  });

  test('a body that is not JSON is an error with the status', async () => {
    const send = fakeFetch({ status: 502, body: '<html>Bad gateway</html>' });
    assert.deepEqual(await postWrite(addChildRequest(REPO, 'fix-login', 'a'), send), { ok: false, error: 'ledger serve answered 502 with a body that is not JSON.', needsOperator: false });
  });

  test('a 200 whose body is not JSON is an error too', async () => {
    const send = fakeFetch({ status: 200, body: 'ok' });
    assert.equal((await postWrite(addChildRequest(REPO, 'fix-login', 'a'), send)).ok, false);
  });

  test('a JSON refusal without error text gives the status', async () => {
    const send = fakeFetch(json(500, { ok: false }));
    assert.deepEqual(await postWrite(addChildRequest(REPO, 'fix-login', 'a'), send), { ok: false, error: 'ledger serve refused the change (500) and gave no reason.', needsOperator: false });
  });
});

describe('addNewChild', () => {
  test('makes the task, then adds it as a child, in that order', async () => {
    const send = fakeFetch(OK, OK);
    assert.deepEqual(await addNewChild(REPO, 'fix-login', { slug: ' add-tests ', goal: ' Cover login. ' }, send), { ok: true });
    assert.deepEqual(
      send.sent.map(({ url, body }) => ({ url, body })),
      [
        { url: `tasks/${encodeURIComponent(REPO)}`, body: { slug: 'add-tests', goal: 'Cover login.' } },
        { url: `${TASK_PATH}/tree/add`, body: { child: 'add-tests' } },
      ],
    );
  });

  test('a refused new task adds nothing', async () => {
    const send = fakeFetch(json(422, { ok: false, error: 'Bad slug.' }));
    assert.deepEqual(await addNewChild(REPO, 'fix-login', { slug: 'Bad', goal: 'g' }, send), { ok: false, error: 'Bad slug.', needsOperator: false });
    assert.equal(send.sent.length, 1);
  });

  test('when the add fails, it says the task was made but not added', async () => {
    const send = fakeFetch(OK, json(422, { ok: false, error: 'fix-login is retired.' }));
    assert.deepEqual(await addNewChild(REPO, 'fix-login', { slug: 'add-tests', goal: 'g' }, send), {
      ok: false,
      error: 'add-tests was made in the backlog, but it was not added as a child of fix-login: fix-login is retired.',
      needsOperator: false,
    });
  });

  test('a partial failure that waits for a person still says so', async () => {
    const send = fakeFetch(OK, json(409, { ok: false, error: 'Exit 6.', needsOperator: true }));
    const result = await addNewChild(REPO, 'fix-login', { slug: 'add-tests', goal: 'g' }, send);
    assert.equal(result.ok, false);
    assert.equal(!result.ok && result.needsOperator, true);
    assert.match(!result.ok ? result.error : '', /^add-tests was made in the backlog, but it was not added as a child of fix-login: Exit 6\.$/);
  });
});

describe('moveChild', () => {
  const children = [child('a'), child('b'), child('c')];

  test('moves a child up or down past its neighbour', () => {
    assert.deepEqual(moveChild(children, 'b', 'up'), ['b', 'a', 'c']);
    assert.deepEqual(moveChild(children, 'b', 'down'), ['a', 'c', 'b']);
  });

  test('the first cannot move up, the last cannot move down', () => {
    assert.equal(moveChild(children, 'a', 'up'), undefined);
    assert.equal(moveChild(children, 'c', 'down'), undefined);
    assert.deepEqual(moveChild(children, 'a', 'down'), ['b', 'a', 'c']);
    assert.deepEqual(moveChild(children, 'c', 'up'), ['a', 'c', 'b']);
  });

  test('retired children are skipped and not named', () => {
    const mixed = [child('a'), child('old', 'retired'), child('b')];
    assert.deepEqual(moveChild(mixed, 'b', 'up'), ['b', 'a']);
    assert.deepEqual(moveChild(mixed, 'a', 'down'), ['b', 'a']);
    assert.equal(moveChild(mixed, 'old', 'up'), undefined);
  });

  test('a retired first child does not count as an edge', () => {
    assert.equal(moveChild([child('old', 'retired'), child('a'), child('b')], 'a', 'up'), undefined);
  });

  test('nothing moves while a live child is in another repo, which the page cannot name', () => {
    assert.equal(moveChild([child('a'), child('b', 'active', OTHER)], 'a', 'down'), undefined);
  });

  test('an unknown child does not move', () => {
    assert.equal(moveChild(children, 'zzz', 'up'), undefined);
  });
});

describe('dependencies', () => {
  const waiting = task('fix-login', { dependsOn: [dep('api'), dep('auth', OTHER, true)] });

  test('adding one in this repo names it by slug, and keeps the others in key form', () => {
    assert.deepEqual(dependsAfterAdding(waiting, REPO, { slug: 'db', repo: null }), ['api', `auth@${OTHER}`, 'db']);
  });

  test('adding one of another repo names it in key form', () => {
    assert.deepEqual(dependsAfterAdding(waiting, REPO, { slug: 'billing', repo: OTHER }), ['api', `auth@${OTHER}`, `billing@${OTHER}`]);
  });

  test('a task of this repo given by its key is named by slug', () => {
    assert.deepEqual(dependsAfterAdding(waiting, REPO, { slug: 'db', repo: 'GitHub.com/Me/App' }), ['api', `auth@${OTHER}`, 'db']);
  });

  test('a task already waited for is not added twice', () => {
    assert.equal(dependsAfterAdding(waiting, REPO, { slug: 'api', repo: null }), undefined);
    assert.equal(dependsAfterAdding(waiting, REPO, { slug: 'auth', repo: OTHER }), undefined);
  });

  test('a task cannot wait for itself', () => {
    assert.equal(dependsAfterAdding(waiting, REPO, { slug: 'fix-login', repo: null }), undefined);
    assert.equal(dependsAfterAdding(waiting, REPO, { slug: 'fix-login', repo: REPO }), undefined);
  });

  test('a slug of another repo that matches this task is no self', () => {
    assert.deepEqual(dependsAfterAdding(task('fix-login'), REPO, { slug: 'fix-login', repo: OTHER }), [`fix-login@${OTHER}`]);
  });

  test('removing one keeps the rest, a done one too', () => {
    assert.deepEqual(dependsAfterRemoving(waiting, REPO, { slug: 'api', repo: null }), [`auth@${OTHER}`]);
    assert.deepEqual(dependsAfterRemoving(waiting, REPO, { slug: 'auth', repo: OTHER }), ['api']);
  });

  test('a self-dependency the board holds is dropped, since tree depends refuses any list that names the task', () => {
    const selfish = task('fix-login', { dependsOn: [dep('fix-login'), dep('api')] });
    assert.deepEqual(dependsAfterRemoving(selfish, REPO, { slug: 'api', repo: null }), []);
    assert.deepEqual(dependsAfterAdding(selfish, REPO, { slug: 'db', repo: null }), ['api', 'db']);
  });

  test('a task of another repo already waited for is not added again when its key differs in case', () => {
    assert.equal(dependsAfterAdding(waiting, REPO, { slug: 'auth', repo: OTHER.toUpperCase() }), undefined);
  });

  test('removing the last gives an empty list, which clears it', () => {
    assert.deepEqual(dependsAfterRemoving(task('x', { dependsOn: [dep('api')] }), REPO, { slug: 'api', repo: null }), []);
  });
});

describe('canReorder', () => {
  test('children can be reordered when every live one is of this repo and on this machine', () => {
    const children = [child('a'), child('b'), child('old', 'retired')];
    assert.equal(canReorder(children, [task('a'), task('b'), task('old', { status: 'retired' })]), true);
  });

  test('not while a live child is active on another machine, which the CLI refuses in an order', () => {
    assert.equal(canReorder([child('a'), child('b')], [task('a'), task('b', { status: 'active', onOtherMachine: true })]), false);
  });

  test('not while a live child is of another repo', () => {
    assert.equal(canReorder([child('a'), child('b', 'active', OTHER)], [task('a')]), false);
  });

  test('a child with no card on the board does not stop it', () => {
    assert.equal(canReorder([child('a'), child('b')], [task('a')]), true);
  });
});

describe('reflects', () => {
  const shown = task('fix-login', { children: [child('a'), child('old', 'retired'), child('b')], dependsOn: [dep('api'), dep('auth', OTHER)] });

  test('add: once the child is there', () => {
    assert.equal(reflects(shown, REPO, { action: 'add', child: 'b' }), true);
    assert.equal(reflects(shown, REPO, { action: 'add', child: 'c' }), false);
  });

  test('add does not take a child of another repo with the slug', () => {
    assert.equal(reflects(task('p', { children: [child('c', 'active', OTHER)] }), REPO, { action: 'add', child: 'c' }), false);
  });

  test('remove: once the child is gone', () => {
    assert.equal(reflects(shown, REPO, { action: 'remove', child: 'c' }), true);
    assert.equal(reflects(shown, REPO, { action: 'remove', child: 'a' }), false);
  });

  test('order: once the live children are in the order sent', () => {
    assert.equal(reflects(shown, REPO, { action: 'order', children: ['a', 'b'] }), true);
    assert.equal(reflects(shown, REPO, { action: 'order', children: ['b', 'a'] }), false);
  });

  test('depends: once the list holds what was sent, in any order', () => {
    assert.equal(reflects(shown, REPO, { action: 'depends', on: [`auth@${OTHER}`, 'api'] }), true);
    assert.equal(reflects(shown, REPO, { action: 'depends', on: ['api'] }), false, 'a removed one is still there');
    assert.equal(reflects(shown, REPO, { action: 'depends', on: ['api', `auth@${OTHER}`, 'db'] }), false, 'an added one is not there yet');
    assert.equal(reflects(task('x'), REPO, { action: 'depends', on: [] }), true);
  });

  test('depends: the key of another repo matches in any case, as the board compares keys', () => {
    const upper = task('x', { dependsOn: [dep('auth', 'GitHub.com/Acme/API')] });
    assert.equal(reflects(upper, REPO, { action: 'depends', on: [`auth@${OTHER}`] }), true);
  });
});

describe('choices', () => {
  test('a task active on another machine is no child choice', () => {
    const parent = task('epic');
    assert.deepEqual(
      childChoices({ tasks: [parent, task('far', { status: 'active', onOtherMachine: true }), task('near')] }, parent).map((t) => t.slug),
      ['near'],
    );
  });

  test('a child can be a live task of the board with no parent, not itself, a child already, or an ancestor', () => {
    const root = task('root', { children: [child('mid')] });
    const mid = task('mid', { parent: parentIs('root'), children: [child('kid')] });
    const kid = task('kid', { parent: parentIs('mid') });
    const tasks = [root, mid, kid, task('free'), task('done', { status: 'retired' }), task('owned', { parent: parentIs('root') })];
    assert.deepEqual(
      childChoices({ tasks }, mid).map((t) => t.slug),
      ['free'],
    );
  });

  test('a dependency can be a live task of any board, not itself or one already waited for; this repo first', () => {
    const me = task('fix-login', { dependsOn: [dep('api')] });
    const boards = {
      [OTHER]: { tasks: [task('auth'), task('old', { status: 'retired' })] },
      [REPO]: { tasks: [me, task('api'), task('db')] },
    };
    assert.deepEqual(dependencyChoices(boards, REPO, me), [
      { repo: null, choices: [{ slug: 'db', repo: null }] },
      { repo: OTHER, choices: [{ slug: 'auth', repo: OTHER }] },
    ]);
  });

  test('a board with nothing to offer is left out', () => {
    const me = task('fix-login', { dependsOn: [dep('auth', OTHER)] });
    assert.deepEqual(dependencyChoices({ [REPO]: { tasks: [me] }, [OTHER]: { tasks: [task('auth')] } }, REPO, me), []);
  });
});

describe('canEditTree', () => {
  test('a live task on this machine can change; a retired one, or one active on another machine, cannot', () => {
    assert.equal(canEditTree({ status: 'backlog', onOtherMachine: false }), true);
    assert.equal(canEditTree({ status: 'retired', onOtherMachine: false }), false);
    assert.equal(canEditTree({ status: 'active', onOtherMachine: true }), false);
  });
});
