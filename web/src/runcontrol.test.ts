import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { copyText, fetchPick, goCommand, machineChoices, parkRequest, pickPath, runControls, showsRun, unparkRequest, type Get } from './runcontrol.ts';
import { postWrite, type Fetch } from './treewrite.ts';

const REPO = 'github.com/me/app';
const OTHER = 'github.com/acme/api';
const TASK_PATH = `tasks/${encodeURIComponent(REPO)}/fix-login`;

const json = (status: number, body: unknown) => ({ status, body: JSON.stringify(body) });

/** A fetch that records each request and answers with `answer`; an Error is thrown as a network failure. */
function fakeFetch(answer: { status: number; body: string } | Error) {
  const sent: { url: string; method: string; body?: unknown }[] = [];
  const respond = async () => {
    if (answer instanceof Error) throw answer;
    return { status: answer.status, text: async () => answer.body };
  };
  const post: Fetch = async (url, init) => {
    sent.push({ url, method: init.method, body: JSON.parse(init.body) });
    return respond();
  };
  const get: Get = async (url, init) => {
    sent.push({ url, method: init.method });
    return respond();
  };
  return { post, get, sent };
}

describe('runControls', () => {
  const controls = (status: string, onOtherMachine = false) => runControls({ status, onOtherMachine });

  test('a backlog task can start', () => {
    assert.deepEqual(controls('backlog'), { start: true, park: false, resume: false });
  });

  test('an active task can park', () => {
    assert.deepEqual(controls('active'), { start: false, park: true, resume: false });
  });

  test('a parked task can resume, or start, which unparks it too', () => {
    assert.deepEqual(controls('parked'), { start: true, park: false, resume: true });
  });

  test('a task that ledger task park refuses gets no park: blocked, waiting, lost or done', () => {
    for (const status of ['blocked', 'waiting', 'lost', 'done']) assert.deepEqual(controls(status), { start: false, park: false, resume: false }, status);
  });

  test('a retired task, and one active on another machine, get no control', () => {
    assert.deepEqual(controls('retired'), { start: false, park: false, resume: false });
    assert.deepEqual(controls('active', true), { start: false, park: false, resume: false });
  });
});

describe('goCommand', () => {
  test('names the task by its slug and repo key, so a T3 thread of any repo finds it, and the chosen machine', () => {
    assert.equal(goCommand(REPO, 'fix-login', 'mini'), `/ledger:go fix-login@${REPO} --on mini`);
  });

  test('a task of another repo is named by its own key', () => {
    assert.equal(goCommand(OTHER, 'auth', 'studio'), `/ledger:go auth@${OTHER} --on studio`);
  });

  test('a repo with no remote is named by its checkout path, which the CLI reads as a folder', () => {
    assert.equal(goCommand('/Users/me/plain', 'tidy', 'mini'), '/ledger:go tidy@/Users/me/plain --on mini');
  });

  test('with no machine, the command leaves the pick to Ledger when it runs', () => {
    assert.equal(goCommand(REPO, 'fix-login'), `/ledger:go fix-login@${REPO}`);
  });
});

describe('park and unpark requests', () => {
  test('park sends the reason, trimmed, at a path relative to the page', () => {
    assert.deepEqual(parkRequest(REPO, 'fix-login', '  Waits for the design.  '), { path: `${TASK_PATH}/park`, body: { reason: 'Waits for the design.' } });
  });

  test('park needs a reason, as ledger task park does', () => {
    assert.equal(parkRequest(REPO, 'fix-login', ''), undefined);
    assert.equal(parkRequest(REPO, 'fix-login', ' \n '), undefined);
  });

  test('unpark sends an empty body', () => {
    assert.deepEqual(unparkRequest(REPO, 'fix-login'), { path: `${TASK_PATH}/unpark`, body: {} });
  });
});

describe('the result of a park or unpark', () => {
  const park = parkRequest(REPO, 'fix-login', 'later')!;

  test('200 goes through, posted with the write header', async () => {
    const send = fakeFetch(json(200, { ok: true }));
    assert.deepEqual(await postWrite(park, send.post), { ok: true });
    assert.deepEqual(send.sent, [{ url: `${TASK_PATH}/park`, method: 'POST', body: { reason: 'later' } }]);
  });

  test('409 with needsOperator keeps the text and says a person must act', async () => {
    const send = fakeFetch(json(409, { ok: false, error: 'ledger task park exited 6: answer the gate.', needsOperator: true }));
    assert.deepEqual(await postWrite(park, send.post), { ok: false, error: 'ledger task park exited 6: answer the gate.', needsOperator: true });
  });

  test('422 gives the CLI refusal word for word', async () => {
    const send = fakeFetch(json(422, { ok: false, error: 'fix-login is waiting, so it cannot become parked.' }));
    assert.deepEqual(await postWrite(park, send.post), { ok: false, error: 'fix-login is waiting, so it cannot become parked.', needsOperator: false });
  });

  test('another refusal gives its status and error', async () => {
    const send = fakeFetch(json(409, { ok: false, error: 'fix-login has no checkout on this machine.' }));
    assert.deepEqual(await postWrite(unparkRequest(REPO, 'fix-login'), send.post), {
      ok: false,
      error: 'ledger serve refused the change (409): fix-login has no checkout on this machine.',
      needsOperator: false,
    });
  });

  test('a network failure is an error, not a throw', async () => {
    const send = fakeFetch(new TypeError('Failed to fetch'));
    assert.deepEqual(await postWrite(park, send.post), { ok: false, error: 'Could not reach ledger serve: Failed to fetch', needsOperator: false });
  });
});

describe('showsRun', () => {
  test('a park shows once the board lists the task parked', () => {
    assert.equal(showsRun({ status: 'active' }, 'parked'), false);
    assert.equal(showsRun({ status: 'parked' }, 'parked'), true);
  });

  test('an unpark shows once the board lists the task as no longer parked', () => {
    assert.equal(showsRun({ status: 'parked' }, 'unparked'), false);
    assert.equal(showsRun({ status: 'active' }, 'unparked'), true);
  });
});

describe('fetchPick', () => {
  const path = pickPath(REPO, 'fix-login');

  test('asks GET .../dispatch, at a path relative to the page', async () => {
    const send = fakeFetch(json(200, { ok: true, pick: null, reason: 'x' }));
    await fetchPick(path, send.get);
    assert.deepEqual(send.sent, [{ url: `${TASK_PATH}/dispatch`, method: 'GET' }]);
  });

  test('gives the pick, why it would ask, and every machine it named, the pick first and each left out one with its reason', async () => {
    const answer = {
      ok: true,
      pick: { host: 'mini', here: true },
      ask: true,
      askReason: 'No machine has the memory for a heavy task.',
      alternatives: [{ host: 'mini', here: true }, { host: 'studio', here: false }],
      overridable: [{ pick: { host: 'far', here: false }, reason: 'away until 18:00' }],
      excluded: [
        { host: 'far', reason: 'away until 18:00' },
        { host: 'old', reason: 'not in dispatch.hosts' },
      ],
    };
    assert.deepEqual(await fetchPick(path, fakeFetch(json(200, answer)).get), {
      ok: true,
      host: 'mini',
      reason: 'No machine has the memory for a heavy task.',
      machines: [{ host: 'mini' }, { host: 'studio' }, { host: 'far', leftOut: 'away until 18:00' }, { host: 'old', leftOut: 'not in dispatch.hosts' }],
    });
  });

  test('a pick of no machine gives why', async () => {
    const answer = { ok: true, pick: null, reason: 'fix-login is parked, not in the backlog' };
    assert.deepEqual(await fetchPick(path, fakeFetch(json(200, answer)).get), { ok: true, host: null, reason: 'fix-login is parked, not in the backlog', machines: [] });
  });

  test('409 with needsOperator keeps the text and says a person must act', async () => {
    const send = fakeFetch(json(409, { ok: false, error: 'ledger dispatch pick exited 6: fix the settings.', needsOperator: true }));
    assert.deepEqual(await fetchPick(path, send.get), { ok: false, error: 'ledger dispatch pick exited 6: fix the settings.', needsOperator: true });
  });

  test('422 gives the CLI text word for word', async () => {
    assert.deepEqual(await fetchPick(path, fakeFetch(json(422, { ok: false, error: 'No such task.' })).get), { ok: false, error: 'No such task.', needsOperator: false });
  });

  test('another failure gives its status and error', async () => {
    const send = fakeFetch(json(502, { ok: false, error: 'ledger dispatch pick exited 1: boom' }));
    assert.deepEqual(await fetchPick(path, send.get), { ok: false, error: 'ledger serve could not pick a machine (502): ledger dispatch pick exited 1: boom', needsOperator: false });
  });

  test('a failure with no error text gives its status', async () => {
    assert.deepEqual(await fetchPick(path, fakeFetch(json(500, { ok: false })).get), { ok: false, error: 'ledger serve could not pick a machine (500) and gave no reason.', needsOperator: false });
  });

  test('a network failure is an error, not a throw', async () => {
    assert.deepEqual(await fetchPick(path, fakeFetch(new TypeError('Failed to fetch')).get), { ok: false, error: 'Could not reach ledger serve: Failed to fetch', needsOperator: false });
  });

  test('a body that is not JSON, or a pick it cannot read, is an error', async () => {
    assert.deepEqual(await fetchPick(path, fakeFetch({ status: 502, body: '<html>' }).get), { ok: false, error: 'ledger serve answered 502 with a body that is not JSON.', needsOperator: false });
    assert.deepEqual(await fetchPick(path, fakeFetch(json(200, { ok: true, pick: 'mini' })).get), {
      ok: false,
      error: 'ledger serve gave a machine pick that this page cannot read.',
      needsOperator: false,
    });
  });
});

describe('machineChoices', () => {
  const pick = { host: 'mini', machines: [{ host: 'mini' }, { host: 'studio' }, { host: 'far', leftOut: 'away until 18:00' }] };

  test("the pick first, then the machines Ledger named, then the other known machines, each once", () => {
    assert.deepEqual(machineChoices(pick, undefined, ['air', 'far', 'MINI']), [
      { host: 'mini', note: "Ledger's pick" },
      { host: 'studio' },
      { host: 'far', note: 'left out: away until 18:00' },
      { host: 'air' },
    ]);
  });

  test("a task with a worktree, such as a parked one, is offered only the machine of its worktree", () => {
    assert.deepEqual(machineChoices({ host: null, machines: [] }, 'mini', ['air', 'mini']), [{ host: 'mini', note: 'has its worktree' }]);
    assert.deepEqual(machineChoices(pick, 'Studio', ['air']), [{ host: 'Studio', note: 'has its worktree' }]);
  });

  test('none when no machine is known', () => {
    assert.deepEqual(machineChoices({ host: null, machines: [] }, undefined, []), []);
  });
});

describe('copyText', () => {
  test('true once the clipboard took the text', async () => {
    const copied: string[] = [];
    assert.equal(await copyText('/ledger:go x', { writeText: async (text) => void copied.push(text) }), true);
    assert.deepEqual(copied, ['/ledger:go x']);
  });

  test('false, not a throw, when the browser refuses or has no clipboard', async () => {
    assert.equal(await copyText('x', { writeText: async () => Promise.reject(new Error('denied')) }), false);
    assert.equal(await copyText('x', undefined), false);
  });
});
