import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { copyText, fetchPick, goCommand, machineChoices, parkWrite, runControls, showsRun, UNPARK } from './runcontrol.ts';
import { taskClient, type Fetch } from './writeapi.ts';

const REPO = 'github.com/me/app';
const OTHER = 'github.com/acme/api';
const TASK = { repo: REPO, slug: 'fix-login' };
const TASK_PATH = `tasks/${encodeURIComponent(REPO)}/fix-login`;

const json = (status: number, body: unknown) => ({ status, body: JSON.stringify(body) });

/** A client whose fetch records each request and answers with `answer`; an Error is thrown as a network failure. */
function fakeClient(answer: { status: number; body: string } | Error) {
  const sent: { url: string; method: string; body?: unknown }[] = [];
  const fetchFn: Fetch = async (url, init) => {
    sent.push(init === undefined ? { url, method: 'GET' } : { url, method: init.method, body: JSON.parse(init.body) });
    if (answer instanceof Error) throw answer;
    return { status: answer.status, text: async () => answer.body };
  };
  return Object.assign(taskClient(fetchFn), { sent });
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

describe('park and unpark writes', () => {
  test('park sends the reason, trimmed', () => {
    assert.deepEqual(parkWrite('  Waits for the design.  '), { word: 'park', body: { reason: 'Waits for the design.' } });
  });

  test('park needs a reason, as ledger task park does', () => {
    assert.equal(parkWrite(''), undefined);
    assert.equal(parkWrite(' \n '), undefined);
  });

  test('unpark sends an empty body', () => {
    assert.deepEqual(UNPARK, { word: 'unpark', body: {} });
  });
});

describe('the result of a park or unpark', () => {
  const park = parkWrite('later')!;

  test('200 goes through, posted at a path relative to the page', async () => {
    const client = fakeClient(json(200, { ok: true }));
    assert.deepEqual(await client.write(TASK, park), { outcome: 'ok', data: { ok: true } });
    assert.deepEqual(client.sent, [{ url: `${TASK_PATH}/park`, method: 'POST', body: { reason: 'later' } }]);
  });

  test('409 with needsOperator keeps the text and says a person must act', async () => {
    const client = fakeClient(json(409, { ok: false, error: 'ledger task park exited 6: answer the gate.', needsOperator: true }));
    assert.deepEqual(await client.write(TASK, park), { outcome: 'needsOperator', error: 'ledger task park exited 6: answer the gate.' });
  });

  test('422 gives the CLI refusal word for word', async () => {
    const client = fakeClient(json(422, { ok: false, error: 'fix-login is waiting, so it cannot become parked.' }));
    assert.deepEqual(await client.write(TASK, park), { outcome: 'refused', status: 422, error: 'fix-login is waiting, so it cannot become parked.' });
  });

  test('another refusal gives its status and error', async () => {
    const client = fakeClient(json(409, { ok: false, error: 'fix-login has no checkout on this machine.' }));
    assert.deepEqual(await client.write(TASK, UNPARK), { outcome: 'refused', status: 409, error: 'fix-login has no checkout on this machine.' });
  });

  test('a network failure is an error, not a throw', async () => {
    const client = fakeClient(new TypeError('Failed to fetch'));
    assert.deepEqual(await client.write(TASK, park), { outcome: 'failed', error: 'Could not reach ledger serve: Failed to fetch.' });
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
  test('asks GET .../dispatch, at a path relative to the page', async () => {
    const client = fakeClient(json(200, { ok: true, pick: null, reason: 'x' }));
    await fetchPick(TASK, client);
    assert.deepEqual(client.sent, [{ url: `${TASK_PATH}/dispatch`, method: 'GET' }]);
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
    assert.deepEqual(await fetchPick(TASK, fakeClient(json(200, answer))), {
      outcome: 'ok',
      pick: {
        host: 'mini',
        reason: 'No machine has the memory for a heavy task.',
        machines: [{ host: 'mini' }, { host: 'studio' }, { host: 'far', leftOut: 'away until 18:00' }, { host: 'old', leftOut: 'not in dispatch.hosts' }],
      },
    });
  });

  test('a pick of no machine gives why', async () => {
    const answer = { ok: true, pick: null, reason: 'fix-login is parked, not in the backlog' };
    assert.deepEqual(await fetchPick(TASK, fakeClient(json(200, answer))), { outcome: 'ok', pick: { host: null, reason: 'fix-login is parked, not in the backlog', machines: [] } });
  });

  test('a pick of no machine, as this one fails a requirement, still names each machine it left out with its reason', async () => {
    const answer = {
      ok: true,
      pick: null,
      reason: 'needs xcode>=27.3, has 27.2',
      overridable: [{ pick: { host: 'lab', here: false }, reason: 'away until 18:00', kind: 'advice' }],
      excluded: [
        { host: 'old', reason: 'not in dispatch.hosts', kind: 'requirement' },
        { host: 'mini', reason: 'needs xcode>=27.3, has 27.2', kind: 'requirement' },
      ],
    };
    assert.deepEqual(await fetchPick(TASK, fakeClient(json(200, answer))), {
      outcome: 'ok',
      pick: {
        host: null,
        reason: 'needs xcode>=27.3, has 27.2',
        machines: [{ host: 'lab', leftOut: 'away until 18:00' }, { host: 'old', leftOut: 'not in dispatch.hosts' }, { host: 'mini', leftOut: 'needs xcode>=27.3, has 27.2' }],
      },
    });
  });

  test('409 with needsOperator keeps the text and says a person must act', async () => {
    const client = fakeClient(json(409, { ok: false, error: 'ledger dispatch pick exited 6: fix the settings.', needsOperator: true }));
    assert.deepEqual(await fetchPick(TASK, client), { outcome: 'needsOperator', error: 'ledger dispatch pick exited 6: fix the settings.' });
  });

  test('422 gives the CLI text word for word', async () => {
    assert.deepEqual(await fetchPick(TASK, fakeClient(json(422, { ok: false, error: 'No such task.' }))), { outcome: 'refused', status: 422, error: 'No such task.' });
  });

  test('another failure gives its status and error', async () => {
    const client = fakeClient(json(502, { ok: false, error: 'ledger dispatch pick exited 1: boom' }));
    assert.deepEqual(await fetchPick(TASK, client), { outcome: 'refused', status: 502, error: 'ledger dispatch pick exited 1: boom' });
  });

  test('a failure with no error text gives its status', async () => {
    assert.deepEqual(await fetchPick(TASK, fakeClient(json(500, { ok: false }))), { outcome: 'refused', status: 500, error: 'ledger serve refused the request (HTTP 500).' });
  });

  test('a network failure is an error, not a throw', async () => {
    assert.deepEqual(await fetchPick(TASK, fakeClient(new TypeError('Failed to fetch'))), { outcome: 'failed', error: 'Could not reach ledger serve: Failed to fetch.' });
  });

  test('a body that is not JSON, or a pick it cannot read, is an error', async () => {
    assert.deepEqual(await fetchPick(TASK, fakeClient({ status: 502, body: '<html>' })), { outcome: 'failed', error: 'ledger serve sent an answer the page cannot read (HTTP 502).' });
    assert.deepEqual(await fetchPick(TASK, fakeClient(json(200, { ok: true, pick: 'mini' }))), { outcome: 'failed', error: 'ledger serve gave a machine pick that this page cannot read.' });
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
