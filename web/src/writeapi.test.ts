import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { taskClient, type Fetch, type TaskRecord, type TaskWrite } from './writeapi.ts';

type Answer = { status: number; body: unknown } | Error;
type Call = { url: string; init: RequestInit | undefined };

/** A fetch that answers each request with the next of `answers`, and keeps what it was asked. */
function stubFetch(...answers: Answer[]) {
  const calls: Call[] = [];
  const fetch: Fetch = async (url, init) => {
    calls.push({ url, init });
    const answer = answers.shift() ?? assert.fail(`no answer left for ${url}`);
    if (answer instanceof Error) throw answer;
    return new Response(typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body), { status: answer.status });
  };
  return { fetch, calls };
}

const TASK = { repo: 'github.com/me/app', slug: 'fix-login' };
const TASK_URL = 'tasks/github.com%2Fme%2Fapp/fix-login';

const record: TaskRecord = {
  goal: 'Fix login.',
  kind: 'code',
  status: 'backlog',
  state: 'active',
  labels: ['web'],
  requires: [],
  next: null,
  decisions: [],
  constraints: [],
  questions: [],
  notes: [{ text: 'Check the callback.', number: 1, removable: true }],
  parkedReason: null,
  blockedOn: null,
  place: 'backlog',
};

const PARK: TaskWrite = { word: 'park', body: { reason: 'Waiting for design' } };
const EDIT: TaskWrite = { word: 'edit', body: { goal: 'Fix it.' } };
const NEXT: TaskWrite = { word: 'notes', body: { items: [['next', '--', 'Review it']] } };

describe('read', () => {
  test('gets the task and gives its record', async () => {
    const { fetch, calls } = stubFetch({ status: 200, body: { ok: true, repo: TASK.repo, name: TASK.slug, text: '#', record } });
    assert.deepEqual(await taskClient(fetch).read(TASK), { outcome: 'ok', data: record });
    assert.equal(calls[0].url, TASK_URL);
    assert.equal(calls[0].init?.method ?? 'GET', 'GET');
  });

  test('a legacy Markdown ledger, with a null record, is unavailable', async () => {
    const { fetch } = stubFetch({ status: 200, body: { ok: true, text: '#', record: null } });
    const read = await taskClient(fetch).read(TASK);
    assert.equal(read.outcome, 'unavailable');
    assert.equal(read.outcome === 'unavailable' && read.reason, 'legacy');
    assert.match(read.outcome === 'unavailable' ? read.error : '', /ledger CLI/);
  });

  test('an answer without a record failed', async () => {
    const { fetch } = stubFetch({ status: 200, body: { ok: true, text: '#' } });
    assert.equal((await taskClient(fetch).read(TASK)).outcome, 'failed');
  });

  test('an archived copy, which the server reads like any task, is unavailable, as the writes go to the live task', async () => {
    const { fetch } = stubFetch({ status: 200, body: { ok: true, text: '#', record: { ...record, place: 'archive' } } });
    assert.deepEqual(await taskClient(fetch).read(TASK), {
      outcome: 'unavailable',
      reason: 'archived',
      error: 'This is an archived copy of the task, so it cannot be changed or deleted here.',
    });
  });

  test('a slug with characters a path cannot hold is encoded', async () => {
    const { fetch, calls } = stubFetch({ status: 200, body: { ok: true, record } });
    await taskClient(fetch).read({ repo: '/Users/me/app', slug: 'a b' });
    assert.equal(calls[0].url, 'tasks/%2FUsers%2Fme%2Fapp/a%20b');
  });
});

describe('write', () => {
  test('posts the body as JSON to the route of its word, with the header a write needs', async () => {
    const output = { ok: true, slug: 'fix-login', parked: { date: '2026-12-11', reason: 'Waiting for design' } };
    const { fetch, calls } = stubFetch({ status: 200, body: output });
    assert.deepEqual(await taskClient(fetch).write(TASK, PARK), { outcome: 'ok', data: output });
    const [{ url, init }] = calls;
    assert.equal(url, `${TASK_URL}/park`);
    assert.equal(init?.method, 'POST');
    const headers = new Headers(init?.headers);
    assert.equal(headers.get('Content-Type'), 'application/json');
    assert.ok(headers.get('X-Ledger-Request'));
    assert.deepEqual(JSON.parse(String(init?.body)), { reason: 'Waiting for design' });
  });

  test('a write with an empty body sends {}', async () => {
    const { fetch, calls } = stubFetch({ status: 200, body: { ok: true } });
    await taskClient(fetch).write(TASK, { word: 'unpark', body: {} });
    assert.equal(calls[0].url, `${TASK_URL}/unpark`);
    assert.equal(calls[0].init?.body, '{}');
  });

  test('a CLI refusal is refused with its status and error', async () => {
    const { fetch } = stubFetch({ status: 422, body: { ok: false, error: 'fix-login is done, so it cannot become parked.' } });
    assert.deepEqual(await taskClient(fetch).write(TASK, PARK), { outcome: 'refused', status: 422, error: 'fix-login is done, so it cannot become parked.' });
  });

  test('a refusal that needs the operator says so', async () => {
    const { fetch } = stubFetch({ status: 409, body: { ok: false, error: 'Two ledgers have the slug.', needsOperator: true } });
    assert.deepEqual(await taskClient(fetch).write(TASK, PARK), { outcome: 'needsOperator', error: 'Two ledgers have the slug.' });
  });

  test('a labels write whose add went through and whose remove was refused gives the labels it added', async () => {
    const error = 'ios is not a label of fix-login. The add before it went through.';
    const { fetch } = stubFetch({ status: 422, body: { ok: false, error, added: ['web', 'sdk-59'] } });
    const labels: TaskWrite = { word: 'labels', body: { add: ['web', 'sdk-59'], remove: ['ios'] } };
    assert.deepEqual(await taskClient(fetch).write(TASK, labels), { outcome: 'refused', status: 422, error, added: ['web', 'sdk-59'] });
  });

  test('a partial labels write that then needs the operator keeps the labels it added', async () => {
    const { fetch } = stubFetch({ status: 409, body: { ok: false, error: 'Settle it.', needsOperator: true, added: ['web'] } });
    const labels: TaskWrite = { word: 'labels', body: { add: ['web'], remove: ['ios'] } };
    assert.deepEqual(await taskClient(fetch).write(TASK, labels), { outcome: 'needsOperator', error: 'Settle it.', added: ['web'] });
  });

  test('a refusal without an error text still says what happened', async () => {
    const { fetch } = stubFetch({ status: 403, body: { ok: false } });
    const result = await taskClient(fetch).write(TASK, PARK);
    assert.equal(result.outcome, 'refused');
    assert.match(result.outcome === 'refused' ? result.error : '', /403/);
  });

  test('a request that cannot reach the server failed', async () => {
    const { fetch } = stubFetch(new TypeError('Failed to fetch'));
    const result = await taskClient(fetch).write(TASK, PARK);
    assert.equal(result.outcome, 'failed');
    assert.match(result.outcome === 'failed' ? result.error : '', /Failed to fetch/);
  });

  test('an answer that is not JSON failed', async () => {
    const { fetch } = stubFetch({ status: 502, body: '<html>Bad gateway</html>' });
    const result = await taskClient(fetch).write(TASK, PARK);
    assert.equal(result.outcome, 'failed');
    assert.match(result.outcome === 'failed' ? result.error : '', /502/);
  });

  test('an answer that is JSON but not an object failed', async () => {
    const { fetch } = stubFetch({ status: 200, body: [1, 2] });
    assert.equal((await taskClient(fetch).write(TASK, PARK)).outcome, 'failed');
  });
});

describe('writeAll', () => {
  test('runs each write in order and applies them all', async () => {
    const { fetch, calls } = stubFetch({ status: 200, body: { ok: true } }, { status: 200, body: { ok: true } });
    assert.deepEqual(await taskClient(fetch).writeAll(TASK, [EDIT, NEXT]), { applied: [EDIT, NEXT], stopped: undefined });
    assert.deepEqual(
      calls.map(({ url }) => url),
      [`${TASK_URL}/edit`, `${TASK_URL}/notes`],
    );
  });

  test('stops at the first write that is refused, and names the ones that went through', async () => {
    const { fetch, calls } = stubFetch({ status: 200, body: { ok: true } }, { status: 422, body: { ok: false, error: 'No.' } });
    assert.deepEqual(await taskClient(fetch).writeAll(TASK, [EDIT, PARK, NEXT]), {
      applied: [EDIT],
      stopped: { write: PARK, failure: { outcome: 'refused', status: 422, error: 'No.' } },
    });
    assert.equal(calls.length, 2);
  });

  test('stops at a failure to reach the server too', async () => {
    const { fetch } = stubFetch(new TypeError('offline'));
    const run = await taskClient(fetch).writeAll(TASK, [EDIT, NEXT]);
    assert.deepEqual(run.applied, []);
    assert.equal(run.stopped?.write, EDIT);
    assert.equal(run.stopped?.failure.outcome, 'failed');
  });

  test('no writes sends nothing', async () => {
    const { fetch, calls } = stubFetch();
    assert.deepEqual(await taskClient(fetch).writeAll(TASK, []), { applied: [], stopped: undefined });
    assert.equal(calls.length, 0);
  });
});

describe('post', () => {
  test('posts a write its path names, such as a tree write, with the header a write needs', async () => {
    const { fetch, calls } = stubFetch({ status: 200, body: { ok: true } });
    assert.deepEqual(await taskClient(fetch).post({ path: `${TASK_URL}/tree/add`, body: { child: 'a' } }), { outcome: 'ok', data: { ok: true } });
    const [{ url, init }] = calls;
    assert.equal(url, `${TASK_URL}/tree/add`);
    assert.equal(init?.method, 'POST');
    assert.ok(new Headers(init?.headers).get('X-Ledger-Request'));
    assert.deepEqual(JSON.parse(String(init?.body)), { child: 'a' });
  });

  test('a 200 whose body is not JSON failed', async () => {
    const { fetch } = stubFetch({ status: 200, body: 'ok' });
    assert.equal((await taskClient(fetch).post({ path: `${TASK_URL}/tree/add`, body: { child: 'a' } })).outcome, 'failed');
  });

  test('a refusal of any status gives the error of the server as it is', async () => {
    const { fetch } = stubFetch({ status: 409, body: { ok: false, error: 'fix-login has no checkout on this machine.' } });
    assert.deepEqual(await taskClient(fetch).post({ path: `${TASK_URL}/tree/add`, body: { child: 'a' } }), {
      outcome: 'refused',
      status: 409,
      error: 'fix-login has no checkout on this machine.',
    });
  });
});

describe('create', () => {
  test('posts the new task to the route of its repo', async () => {
    const output = { ok: true, slug: 'new-one' };
    const { fetch, calls } = stubFetch({ status: 200, body: output });
    const body = { slug: 'new-one', goal: 'Do it.', kind: 'docs', labels: ['web'] };
    assert.deepEqual(await taskClient(fetch).create(TASK.repo, body), { outcome: 'ok', data: output });
    assert.equal(calls[0].url, 'tasks/github.com%2Fme%2Fapp');
    assert.equal(calls[0].init?.method, 'POST');
    assert.ok(new Headers(calls[0].init?.headers).get('X-Ledger-Request'));
    assert.deepEqual(JSON.parse(String(calls[0].init?.body)), body);
  });

  test('a repo with no checkout here is refused', async () => {
    const { fetch } = stubFetch({ status: 409, body: { ok: false, error: 'No checkout.' } });
    assert.deepEqual(await taskClient(fetch).create(TASK.repo, { slug: 'x', goal: 'y' }), { outcome: 'refused', status: 409, error: 'No checkout.' });
  });
});
