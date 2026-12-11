import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { BoardTask } from '../../tools/ledger/board.ts';
import { taskClient, type Fetch } from './writeapi.ts';
import {
  addChildRequest,
  addNewChild,
  canEditTree,
  canReorder,
  canSetParent,
  childChoices,
  dependencyChoices,
  dependsAfterAdding,
  dependsAfterRemoving,
  dependsRequest,
  moveChild,
  orderChildrenRequest,
  parentChoices,
  reflects,
  removeChildRequest,
  setParent,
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
const parentElsewhere = (slug: string) => ({ slug, elsewhere: true, repo: OTHER });

type Sent = { url: string; body: unknown };

/** A client whose fetch records each request and answers with the next of `answers`. */
function fakeClient(...answers: { status: number; body: string }[]) {
  const sent: Sent[] = [];
  const send: Fetch = async (url, init) => {
    sent.push({ url, body: JSON.parse(init?.body ?? 'null') });
    const answer = answers.shift();
    if (answer === undefined) throw new Error(`no answer left for ${url}`);
    return { status: answer.status, text: async () => answer.body };
  };
  return Object.assign(taskClient(send), { sent });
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
});

describe('addNewChild', () => {
  test('makes the task, then adds it as a child, in that order', async () => {
    const client = fakeClient(OK, OK);
    assert.equal((await addNewChild(REPO, 'fix-login', { slug: ' add-tests ', goal: ' Cover login. ' }, client)).outcome, 'ok');
    assert.deepEqual(client.sent, [
      { url: `tasks/${encodeURIComponent(REPO)}`, body: { slug: 'add-tests', goal: 'Cover login.' } },
      { url: `${TASK_PATH}/tree/add`, body: { child: 'add-tests' } },
    ]);
  });

  test('a refused new task adds nothing', async () => {
    const client = fakeClient(json(422, { ok: false, error: 'Bad slug.' }));
    assert.deepEqual(await addNewChild(REPO, 'fix-login', { slug: 'Bad', goal: 'g' }, client), { outcome: 'refused', status: 422, error: 'Bad slug.' });
    assert.equal(client.sent.length, 1);
  });

  test('when the add fails, it says the task was made but not added', async () => {
    const client = fakeClient(OK, json(422, { ok: false, error: 'fix-login is retired.' }));
    assert.deepEqual(await addNewChild(REPO, 'fix-login', { slug: 'add-tests', goal: 'g' }, client), {
      outcome: 'refused',
      status: 422,
      error: 'add-tests was made in the backlog, but it was not added as a child of fix-login: fix-login is retired.',
    });
  });

  test('when the answer to the add is lost, it says it is not known whether the task was added, and to check the board', async () => {
    const client = fakeClient(OK, { status: 502, body: '<html>Bad gateway</html>' });
    assert.deepEqual(await addNewChild(REPO, 'fix-login', { slug: 'add-tests', goal: 'g' }, client), {
      outcome: 'failed',
      error: 'add-tests was made in the backlog, but it is not known whether it was added as a child of fix-login: ledger serve sent an answer the page cannot read (HTTP 502). Check the board.',
    });
  });

  test('a partial failure that waits for a person still says so', async () => {
    const client = fakeClient(OK, json(409, { ok: false, error: 'Exit 6.', needsOperator: true }));
    assert.deepEqual(await addNewChild(REPO, 'fix-login', { slug: 'add-tests', goal: 'g' }, client), {
      outcome: 'needsOperator',
      error: 'add-tests was made in the backlog, but it was not added as a child of fix-login: Exit 6.',
    });
  });
});

describe('setParent', () => {
  const at = (slug: string, write: 'add' | 'remove') => `tasks/${encodeURIComponent(REPO)}/${slug}/tree/${write}`;

  test('removes the task from its parent, then adds it under the new one, in that order', async () => {
    const client = fakeClient(OK, OK);
    assert.equal((await setParent(REPO, 'add-tests', 'old-epic', 'new-epic', client)).outcome, 'ok');
    assert.deepEqual(client.sent, [
      { url: at('old-epic', 'remove'), body: { child: 'add-tests' } },
      { url: at('new-epic', 'add'), body: { child: 'add-tests' } },
    ]);
  });

  test('a refused remove adds nothing, and its answer comes back as is', async () => {
    const client = fakeClient(json(422, { ok: false, error: 'old-epic is retired.' }));
    assert.deepEqual(await setParent(REPO, 'add-tests', 'old-epic', 'new-epic', client), { outcome: 'refused', status: 422, error: 'old-epic is retired.' });
    assert.equal(client.sent.length, 1);
  });

  test('when the answer to the remove is lost, it says it is not known whether the task was removed, adds nothing, and says to check the board', async () => {
    const client = fakeClient({ status: 502, body: '<html>Bad gateway</html>' });
    assert.deepEqual(await setParent(REPO, 'add-tests', 'old-epic', 'new-epic', client), {
      outcome: 'failed',
      error: "It is not known whether add-tests was removed from old-epic's tree, so it was not added under new-epic: ledger serve sent an answer the page cannot read (HTTP 502). Check the board.",
    });
    assert.equal(client.sent.length, 1);
  });

  test('when the add is refused after the remove, it says the task has no parent now, and that it left its old parent', async () => {
    const client = fakeClient(OK, json(422, { ok: false, error: 'new-epic is retired.' }));
    assert.deepEqual(await setParent(REPO, 'add-tests', 'old-epic', 'new-epic', client), {
      outcome: 'refused',
      status: 422,
      error: "add-tests was removed from old-epic's tree, but it was not added under new-epic, so it has no parent now: new-epic is retired.",
      changed: { action: 'left', parent: 'old-epic' },
    });
  });

  test('when the answer to the add is lost after the remove, it says it is not known whether the task was added, to check the board, and that it left its old parent', async () => {
    const client = fakeClient(OK, { status: 502, body: '<html>Bad gateway</html>' });
    assert.deepEqual(await setParent(REPO, 'add-tests', 'old-epic', 'new-epic', client), {
      outcome: 'failed',
      error: "add-tests was removed from old-epic's tree, but it is not known whether it was added under new-epic: ledger serve sent an answer the page cannot read (HTTP 502). Check the board.",
      changed: { action: 'left', parent: 'old-epic' },
    });
  });

  test('a task with no parent is only added, and a failed add comes back as is', async () => {
    const ok = fakeClient(OK);
    assert.equal((await setParent(REPO, 'add-tests', null, 'new-epic', ok)).outcome, 'ok');
    assert.deepEqual(ok.sent, [{ url: at('new-epic', 'add'), body: { child: 'add-tests' } }]);

    const refused = fakeClient(json(422, { ok: false, error: 'Would make a cycle.' }));
    assert.deepEqual(await setParent(REPO, 'add-tests', null, 'new-epic', refused), { outcome: 'refused', status: 422, error: 'Would make a cycle.' });
  });

  test('no new parent only removes', async () => {
    const client = fakeClient(OK);
    assert.equal((await setParent(REPO, 'add-tests', 'old-epic', null, client)).outcome, 'ok');
    assert.deepEqual(client.sent, [{ url: at('old-epic', 'remove'), body: { child: 'add-tests' } }]);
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

  test('parent: once the task is under the parent sent, or under none for null', () => {
    const under = task('kid', { parent: parentIs('epic') });
    assert.equal(reflects(under, REPO, { action: 'parent', parent: 'epic' }), true);
    assert.equal(reflects(under, REPO, { action: 'parent', parent: 'other' }), false);
    assert.equal(reflects(under, REPO, { action: 'parent', parent: null }), false);
    assert.equal(reflects(task('kid'), REPO, { action: 'parent', parent: null }), true);
    assert.equal(reflects(task('kid'), REPO, { action: 'parent', parent: 'epic' }), false);
  });

  test('parent does not take a parent of another repo with the slug', () => {
    assert.equal(reflects(task('kid', { parent: parentElsewhere('epic') }), REPO, { action: 'parent', parent: 'epic' }), false);
  });

  test('left: once the task is under no parent, or under another one', () => {
    assert.equal(reflects(task('kid', { parent: parentIs('epic') }), REPO, { action: 'left', parent: 'epic' }), false);
    assert.equal(reflects(task('kid'), REPO, { action: 'left', parent: 'epic' }), true);
    assert.equal(reflects(task('kid', { parent: parentIs('other') }), REPO, { action: 'left', parent: 'epic' }), true);
    assert.equal(reflects(task('kid', { parent: parentElsewhere('epic') }), REPO, { action: 'left', parent: 'epic' }), true);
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

describe('parentChoices', () => {
  test('a parent can be a live task of the board on this machine, not the task, a descendant of it, or its parent now', () => {
    const top = task('top', { children: [child('mid')] });
    const mid = task('mid', { parent: parentIs('top'), children: [child('kid'), child('far-kid', 'active', OTHER)] });
    const kid = task('kid', { parent: parentIs('mid'), children: [child('grandkid')] });
    const grandkid = task('grandkid', { parent: parentIs('kid') });
    const tasks = [
      task('zeta'),
      top,
      mid,
      kid,
      grandkid,
      task('far-kid'),
      task('done', { status: 'retired' }),
      task('away', { status: 'active', onOtherMachine: true }),
      task('alpha', { parent: parentIs('top') }),
    ];
    assert.deepEqual(
      parentChoices({ tasks }, mid).map((t) => t.slug),
      ['zeta', 'far-kid', 'alpha'],
    );
  });

  test('a task under a parent of another repo can move under a task of this board with that slug', () => {
    const kid = task('kid', { parent: parentElsewhere('epic') });
    assert.deepEqual(
      parentChoices({ tasks: [kid, task('epic')] }, kid).map((t) => t.slug),
      ['epic'],
    );
  });
});

describe('canSetParent', () => {
  const board = { tasks: [task('epic'), task('old', { status: 'retired' }), task('away', { status: 'active', onOtherMachine: true })] };

  test('a live task on this machine with no parent, or a parent this machine can change, can move', () => {
    assert.equal(canSetParent(task('kid'), board), true);
    assert.equal(canSetParent(task('kid', { parent: parentIs('epic') }), board), true);
  });

  test('not a retired task, or one active on another machine', () => {
    assert.equal(canSetParent(task('kid', { status: 'retired' }), board), false);
    assert.equal(canSetParent(task('kid', { status: 'active', onOtherMachine: true }), board), false);
  });

  test('not while its parent is of another repo, retired, or active on another machine, as the server refuses the remove', () => {
    assert.equal(canSetParent(task('kid', { parent: parentElsewhere('epic') }), board), false);
    assert.equal(canSetParent(task('kid', { parent: parentIs('old') }), board), false);
    assert.equal(canSetParent(task('kid', { parent: parentIs('away') }), board), false);
  });
});

describe('canEditTree', () => {
  test('a live task on this machine can change; a retired one, or one active on another machine, cannot', () => {
    assert.equal(canEditTree({ status: 'backlog', onOtherMachine: false }), true);
    assert.equal(canEditTree({ status: 'retired', onOtherMachine: false }), false);
    assert.equal(canEditTree({ status: 'active', onOtherMachine: true }), false);
  });
});
