import assert from 'node:assert/strict';
import { get, request as httpRequest, type IncomingMessage } from 'node:http';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { startServer, type CliInput, type CliKind, type CliRun, type LedgerServer } from '../tools/ledger/serve.js';
import { home } from './ledger-core-fixtures.js';

const LIST_ARGS = ['list', '--archived', '--json', '--no-pr-check'];
const HOSTS_ARGS = ['hosts', '--json'];
const REPO_KEY = 'github.com/me/app';
const MAIN = '/repos/app';
const REF = `fix-login@${MAIN}`;
const TASK = `/tasks/${encodeURIComponent('me/app')}/fix-login`;
const NEW_ROUTE = `/tasks/${encodeURIComponent(REPO_KEY)}`;
const SHOWN = { ok: true, repo: REPO_KEY, name: 'fix-login', location: '/store/fix-login.md', text: '# fix-login\n' };
const liveRow = (more: Record<string, unknown> = {}) => ({ slug: 'fix-login', repo: REPO_KEY, main: MAIN, status: 'active', place: 'active', ...more });
const backlogRow = (more: Record<string, unknown> = {}) => liveRow({ status: 'backlog', place: 'backlog', ...more });
const WRITE_HEADERS = { 'X-Ledger-Request': '1', 'Content-Type': 'application/json' };
const RESOLVE_CALLS = [['show', '--repo=me/app', '--no-pr-check', '--json', '--', 'fix-login'], LIST_ARGS];

type Call = { args: string[]; kind: CliKind; stdin?: string; cwd?: string };

/** A runner that answers show and list for fix-login, and every other command with {"ok":true,"ran":<its words>}. */
function writeRunner({ rows = [liveRow()], answer }: { rows?: unknown[]; answer?: (args: string[]) => CliRun | undefined } = {}) {
  const calls: Call[] = [];
  const run = async (args: string[], _signal: AbortSignal, kind: CliKind, input?: CliInput): Promise<CliRun> => {
    calls.push({ args, kind, ...(input?.stdin === undefined ? {} : { stdin: input.stdin }), ...(input?.cwd === undefined ? {} : { cwd: input.cwd }) });
    const given = answer?.(args);
    if (given !== undefined) return given;
    if (args[0] === 'show') return { code: 0, stdout: JSON.stringify(SHOWN), stderr: '' };
    if (args[0] === 'list') return { code: 0, stdout: JSON.stringify({ ok: true, tasks: rows, labelColours: {} }), stderr: '' };
    return { code: 0, stdout: JSON.stringify({ ok: true, ran: args.slice(0, 2).join(' ') }), stderr: '' };
  };
  return Object.assign(run, { calls, args: () => calls.map((call) => call.args) });
}

type Answer = (args: string[]) => CliRun | undefined;

/** An answer to ledger hosts --json with a host record for each host label in `records`, naming its checkouts by repo key. */
function hostsAnswer(records: Record<string, Record<string, string>>): Answer {
  const hosts = Object.entries(records).map(([host, repos]) => ({ host, claims: [], repos, writtenAt: '2026-12-01T00:00:00.000Z' }));
  return (args) => (args[0] === 'hosts' ? { code: 0, stdout: JSON.stringify({ ok: true, hosts }), stderr: '' } : undefined);
}

/** The read that tells the server what a folder its host record names holds now. */
const sessionArgs = (folder: string): string[] => ['session', '--json', '--', folder];

/** An answer to ledger session --json for each folder of `sessions`, with the main checkout and repo key it gives there. */
function sessionAnswer(sessions: Record<string, { main?: string; repo?: string; removed?: true }>): Answer {
  return (args) => {
    const folder = args[0] === 'session' ? args.at(-1) : undefined;
    const found = folder === undefined ? undefined : sessions[folder];
    return found === undefined ? undefined : { code: 0, stdout: JSON.stringify({ ok: true, folder, removed: false, own: false, ledgers: [], ...found }), stderr: '' };
  };
}

const answering = (...answers: Answer[]): Answer => (args) => answers.map((answer) => answer(args)).find((given) => given !== undefined);

/** This machine's host record names /repos/app-here for REPO_KEY, a main checkout of it now, and another machine's names its own. */
const RECORDED_HERE = answering(
  hostsAnswer({ 'other-mac': { [REPO_KEY]: '/Users/someone/app' }, 'this-mac': { [REPO_KEY]: '/repos/app-here' } }),
  sessionAnswer({ '/repos/app-here': { main: '/repos/app-here', repo: REPO_KEY } }),
);

async function serving(t: TestContext, run: ReturnType<typeof writeRunner>, { thisHost }: { thisHost?: string } = {}): Promise<LedgerServer> {
  const server = await startServer({ port: 0, lockPath: path.join(home(t), '.claude', 'ledger-server.lock'), run, thisHost });
  t.after(() => server.close());
  return server;
}

type Sent = { status: number | undefined; allow: string | undefined; body: Record<string, unknown> };

function send(server: LedgerServer, route: string, { method = 'POST', headers = WRITE_HEADERS, body }: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<Sent> {
  return new Promise((resolve, reject) => {
    const framing = body === undefined ? {} : { 'Content-Length': String(Buffer.byteLength(body)) };
    const sending = httpRequest({ host: '127.0.0.1', port: server.address.port, path: route, method, headers: { ...headers, ...framing } }, (response) => {
      let text = '';
      response.setEncoding('utf8').on('data', (chunk: string) => (text += chunk));
      response.on('end', () => resolve({ status: response.statusCode, allow: response.headers.allow, body: JSON.parse(text) as Record<string, unknown> }));
    });
    sending.on('error', reject);
    sending.end(body);
  });
}

const post = (server: LedgerServer, route: string, body: unknown, headers: Record<string, string> = WRITE_HEADERS): Promise<Sent> => send(server, route, { headers, body: JSON.stringify(body) });

function assertRefused({ status, body }: Sent, expected: number, what: string): void {
  assert.equal(status, expected, `${what}: ${JSON.stringify(body)}`);
  assert.equal(body.ok, false, what);
  assert.equal(typeof body.error, 'string', what);
}

async function until(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!check()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function openEvents(server: LedgerServer): Promise<{ response: IncomingMessage; received: () => string; close: () => void }> {
  return new Promise((resolve, reject) => {
    const request = get(`${server.url}/events`, (response) => {
      let text = '';
      response.setEncoding('utf8').on('data', (chunk: string) => (text += chunk));
      response.on('error', () => {});
      resolve({ response, received: () => text, close: () => request.destroy() });
    });
    request.on('error', reject);
  });
}

/** Items the real ledger notes batch takes, each checked against ledger notes <word> --help. */
const NOTE_ITEMS = [
  ['decide', 'Keep files', '--because', 'they are simple', '--tag', 'observed'],
  ['constraint', 'The port is fixed', '--source', 'the operator', '--tag', 'confirmed'],
  ['question', 'Which port?'],
  ['note', 'Seen on the task page.'],
  ['remove', 'note', '1'],
  ['next', 'Review it'],
];

/** Each task write: its route word, a body it takes, the command line that body runs, and one body it refuses as 400. */
const TASK_WRITES: { word: string; body: unknown; args: string[]; refused: unknown; rows?: unknown[]; stdin?: string; cwd?: string }[] = [
  { word: 'edit', body: { goal: 'Users can log in again.', kind: 'docs' }, args: ['task', 'edit', '--goal=Users can log in again.', '--kind=docs', '--json', '--', REF], refused: {} },
  { word: 'edit', body: { kind: '--goal=x' }, args: ['task', 'edit', '--kind=--goal=x', '--json', '--', REF], refused: { goal: 7 } },
  { word: 'discard', body: {}, args: ['task', 'discard', '--json', '--', 'fix-login'], cwd: MAIN, rows: [backlogRow()], refused: [] },
  { word: 'park', body: { reason: 'Waits for the design.' }, args: ['task', 'park', '--reason=Waits for the design.', '--json', '--', REF], refused: {} },
  { word: 'unpark', body: {}, args: ['task', 'unpark', '--json', '--', REF], refused: 'null' },
  { word: 'block', body: { on: '-x an operator answer' }, args: ['task', 'block', '--on=-x an operator answer', '--json', '--', REF], refused: { on: ['a'] } },
  { word: 'unblock', body: {}, args: ['task', 'unblock', '--json', '--', REF], refused: '[]' },
  { word: 'requires', body: { requirements: ['xcode>=27.3', '--json'] }, args: ['task', 'requires', '--json', '--', REF, 'xcode>=27.3', '--json'], refused: { requirements: 'xcode>=27.3' } },
  { word: 'requires', body: { requirements: [] }, args: ['task', 'requires', '--json', '--', REF], refused: { requirements: [27] } },
  { word: 'tree/add', body: { child: 'part-one' }, args: ['tree', 'add', '--json', '--', REF, `part-one@${MAIN}`], refused: { child: 'part-one@/etc' } },
  { word: 'tree/remove', body: { child: 'part-one' }, args: ['tree', 'remove', '--json', '--', REF, `part-one@${MAIN}`], refused: { child: null } },
  { word: 'tree/order', body: { children: ['two', 'one'] }, args: ['tree', 'order', '--json', '--', REF, `two@${MAIN}`, `one@${MAIN}`], refused: { children: [] } },
  {
    word: 'tree/depends',
    body: { on: ['api@github.com/acme/api', 'base', 'lib@/repos/lib'] },
    args: ['tree', 'depends', '--json', '--', REF, 'api@github.com/acme/api', 'base', 'lib@/repos/lib'],
    refused: { on: 'base' },
  },
  { word: 'tree/depends', body: { on: [] }, args: ['tree', 'depends', '--json', '--', REF], refused: { on: [['base']] } },
  {
    word: 'notes',
    body: { items: NOTE_ITEMS },
    args: ['notes', 'batch', `--task=${REF}`, '--json'],
    stdin: JSON.stringify(NOTE_ITEMS),
    refused: { items: [] },
  },
];

for (const { word, body, args, refused, rows, stdin, cwd } of TASK_WRITES) {
  test(`POST .../${word} ${JSON.stringify(body)} runs ${args.slice(0, 2).join(' ')} as a write on the task named by its main checkout, and gives what it printed`, async (t) => {
    const run = writeRunner({ rows });
    const server = await serving(t, run);
    const sent = await post(server, `${TASK}/${word}`, body);
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    assert.deepEqual(sent.body, { ok: true, ran: args.slice(0, 2).join(' ') });
    assert.deepEqual(run.args(), [...RESOLVE_CALLS, args]);
    assert.deepEqual(run.calls.at(-1), { args, kind: 'write', ...(stdin === undefined ? {} : { stdin }), ...(cwd === undefined ? {} : { cwd }) });
  });

  test(`POST .../${word} with the body ${JSON.stringify(refused)}, a key it does not take, or no JSON, gives 400 and runs no command`, async (t) => {
    const run = writeRunner({ rows });
    const server = await serving(t, run);
    assertRefused(await send(server, `${TASK}/${word}`, { body: typeof refused === 'string' ? refused : JSON.stringify(refused) }), 400, JSON.stringify(refused));
    const withExtra = isObject(body) ? { ...body, task: 'other' } : body;
    assertRefused(await post(server, `${TASK}/${word}`, withExtra), 400, 'an unknown key');
    assertRefused(await send(server, `${TASK}/${word}`, { body: '{"reason":' }), 400, 'malformed JSON');
    assert.deepEqual(run.calls, []);
  });
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

test('POST /tasks/<repo key> runs ledger task new for the one main checkout of the live tasks of that repo, with the slug after --', async (t) => {
  const run = writeRunner({ rows: [liveRow(), backlogRow({ slug: 'other', main: undefined }), liveRow({ slug: 'old', place: 'archive', main: '/repos/old' }), liveRow({ repo: 'github.com/me/else', main: '/repos/else' })] });
  const server = await serving(t, run);
  const sent = await post(server, NEW_ROUTE, { slug: '--revive', goal: 'Users cannot log in.', kind: 'code', labels: ['ios', 'sdk-59'], requires: ['xcode>=27.3'] });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  assert.deepEqual(sent.body, { ok: true, ran: 'task new' });
  const args = ['task', 'new', `--repo=${MAIN}`, '--goal=Users cannot log in.', '--kind=code', '--label=ios', '--label=sdk-59', '--requires=xcode>=27.3', '--json', '--', '--revive'];
  assert.deepEqual(run.calls, [{ args: LIST_ARGS, kind: 'read' }, { args, kind: 'write', cwd: MAIN }], 'run in the main checkout, so no task of the server\'s own folder notes it');
});

test('POST /tasks/<repo key> with only a slug and goal runs task new with no other option', async (t) => {
  const run = writeRunner();
  const server = await serving(t, run);
  assert.equal((await post(server, NEW_ROUTE, { slug: 'fix-logout', goal: 'Users cannot log out.' })).status, 200);
  assert.deepEqual(run.args(), [LIST_ARGS, ['task', 'new', `--repo=${MAIN}`, '--goal=Users cannot log out.', '--json', '--', 'fix-logout']]);
});

test('POST /tasks/<repo key> with a wrong body gives 400 and runs no command', async (t) => {
  const run = writeRunner();
  const server = await serving(t, run);
  const bodies: unknown[] = [{}, { slug: 'a' }, { goal: 'g' }, { slug: 7, goal: 'g' }, { slug: 'a', goal: 'g', labels: 'ios' }, { slug: 'a', goal: 'g', requires: [5] }, { slug: 'a', goal: 'g', kind: false }, { slug: 'a', goal: 'g', here: true }, ['a']];
  for (const body of bodies) assertRefused(await post(server, NEW_ROUTE, body), 400, JSON.stringify(body));
  assert.deepEqual(run.calls, []);
});

test('POST /tasks/<repo key> gives 422 with what task new printed when it refuses the slug', async (t) => {
  const error = 'Bad Slug is no slug: lowercase letters, digits and hyphens.';
  const run = writeRunner({ answer: (args) => (args[1] === 'new' ? { code: 1, stdout: JSON.stringify({ ok: false, error }), stderr: '' } : undefined) });
  const server = await serving(t, run);
  const sent = await post(server, NEW_ROUTE, { slug: 'Bad Slug', goal: 'g' });
  assertRefused(sent, 422, 'bad slug');
  assert.equal(sent.body.error, `ledger task new exited 1: ${error}`);
});

test('POST /tasks/<repo key> for a repo with no main checkout, or several, gives 409 and writes nothing', async (t) => {
  const cases: [string, unknown[]][] = [
    ['no live task', [liveRow({ place: 'archive' }), liveRow({ repo: 'github.com/me/else' })]],
    ['no main', [backlogRow({ main: undefined })]],
    ['two mains', [liveRow(), backlogRow({ slug: 'other', main: '/repos/app-two' })]],
  ];
  for (const [what, rows] of cases) {
    const run = writeRunner({ rows });
    const server = await serving(t, run);
    const sent = await post(server, NEW_ROUTE, { slug: 'fix-logout', goal: 'g' });
    assertRefused(sent, 409, what);
    assert.deepEqual(run.args(), [LIST_ARGS], what);
    await server.close();
  }
});

test('POST /tasks/<repo key> whose live tasks name no checkout on this machine runs task new in the one its host record names for the key', async (t) => {
  const cases: [string, unknown[]][] = [
    ['written by repo name', [backlogRow({ main: undefined })]],
    ['on another machine', [liveRow({ status: 'waiting', elsewhere: true, main: '/Users/someone/app' })]],
  ];
  for (const [what, rows] of cases) {
    const run = writeRunner({ rows, answer: RECORDED_HERE });
    const server = await serving(t, run, { thisHost: 'this-mac' });
    const sent = await post(server, NEW_ROUTE, { slug: 'fix-logout', goal: 'g' });
    assert.equal(sent.status, 200, `${what}: ${JSON.stringify(sent.body)}`);
    const args = ['task', 'new', '--repo=/repos/app-here', '--goal=g', '--json', '--', 'fix-logout'];
    const reads = [LIST_ARGS, HOSTS_ARGS, sessionArgs('/repos/app-here')].map((read) => ({ args: read, kind: 'read' }));
    assert.deepEqual(run.calls, [...reads, { args, kind: 'write', cwd: '/repos/app-here' }], what);
    await server.close();
  }
});

test('POST /tasks/<repo key> whose live tasks name no checkout here, nor this machine\'s host record, gives 409 and writes nothing', async (t) => {
  const run = writeRunner({ rows: [backlogRow({ main: undefined })], answer: hostsAnswer({ 'this-mac': { 'github.com/me/else': '/repos/else' } }) });
  const server = await serving(t, run, { thisHost: 'this-mac' });

  assertRefused(await post(server, NEW_ROUTE, { slug: 'fix-logout', goal: 'g' }), 409, 'no checkout');

  assert.deepEqual(run.args(), [LIST_ARGS, HOSTS_ARGS]);
});

test('POST .../discard of a task that is not in the backlog gives 409 and runs no write', async (t) => {
  for (const rows of [[liveRow()], [liveRow({ status: 'parked' })], [backlogRow({ main: undefined }), liveRow()]]) {
    const run = writeRunner({ rows });
    const server = await serving(t, run);
    const sent = await post(server, `${TASK}/discard`, {});
    assertRefused(sent, 409, JSON.stringify(rows));
    assert.match(String(sent.body.error), /backlog/);
    assert.deepEqual(run.args(), RESOLVE_CALLS);
    await server.close();
  }
});

const OLD_KEY = 'github.com/me/old-app';

test('POST .../discard gives 409 with needsOperator, and runs no write, while two live ledgers have the slug under a key of the repo', async (t) => {
  const shownUnder = (repo: string) => (args: string[]) => (args[0] === 'show' ? { code: 0, stdout: JSON.stringify({ ...SHOWN, repo }), stderr: '' } : undefined);
  const cases: { what: string; rows: unknown[]; answer?: (args: string[]) => CliRun | undefined }[] = [
    { what: 'two under the key', rows: [backlogRow(), backlogRow()] },
    { what: 'one under an old key of it', rows: [backlogRow(), backlogRow({ repo: OLD_KEY, currentRepo: REPO_KEY })] },
    { what: 'shown under the old key', rows: [backlogRow({ repo: OLD_KEY, currentRepo: REPO_KEY }), backlogRow()], answer: shownUnder(OLD_KEY) },
  ];
  for (const { what, rows, answer } of cases) {
    const run = writeRunner({ rows, answer });
    const server = await serving(t, run);
    const sent = await post(server, `${TASK}/discard`, {});
    assertRefused(sent, 409, what);
    assert.equal(sent.body.needsOperator, true, what);
    assert.deepEqual(run.args(), RESOLVE_CALLS, what);
    await server.close();
  }
});

test('POST .../discard counts no ledger of the slug in another repo, or retired, as a second one', async (t) => {
  const run = writeRunner({ rows: [backlogRow(), backlogRow({ repo: 'github.com/me/else', main: '/repos/else' }), backlogRow({ place: 'archive', status: 'retired' })] });
  const server = await serving(t, run);
  const sent = await post(server, `${TASK}/discard`, {});
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  assert.deepEqual(run.args(), [...RESOLVE_CALLS, ['task', 'discard', '--json', '--', 'fix-login']]);
});

test('POST /tasks/<repo key> leaves out a task on another machine, whose main is a path there', async (t) => {
  const run = writeRunner({ rows: [liveRow(), liveRow({ slug: 'remote', status: 'waiting', elsewhere: true, main: '/Users/someone/app' })] });
  const server = await serving(t, run);
  const sent = await post(server, NEW_ROUTE, { slug: 'fix-logout', goal: 'g' });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  assert.deepEqual(run.args(), [LIST_ARGS, ['task', 'new', `--repo=${MAIN}`, '--goal=g', '--json', '--', 'fix-logout']]);
});

test('POST /tasks/<repo key> whose only tasks with a checkout are on other machines gives 409 that says so, and writes nothing', async (t) => {
  const remote = liveRow({ status: 'waiting', elsewhere: true, main: '/Users/someone/app' });
  for (const rows of [[remote], [remote, backlogRow({ slug: 'other', main: undefined })]]) {
    const run = writeRunner({ rows });
    const server = await serving(t, run);
    const sent = await post(server, NEW_ROUTE, { slug: 'fix-logout', goal: 'g' });
    assertRefused(sent, 409, JSON.stringify(rows));
    assert.match(String(sent.body.error), /other machines/, JSON.stringify(rows));
    assert.deepEqual(run.args(), [LIST_ARGS], JSON.stringify(rows));
    await server.close();
  }
});

test('a write or a dispatch pick whose ledger list exits 6 gives 409 with needsOperator and runs nothing more; another exit gives 502 without it', async (t) => {
  const error = 'A backlog ledger hides Markdown from before records.';
  const routes = [
    { route: `${TASK}/park`, body: { reason: 'later' }, calls: RESOLVE_CALLS },
    { route: NEW_ROUTE, body: { slug: 'fix-logout', goal: 'g' }, calls: [LIST_ARGS] },
    { route: `${TASK}/dispatch`, body: undefined, calls: RESOLVE_CALLS },
  ];
  for (const [code, status] of [
    [6, 409],
    [1, 502],
  ] as const) {
    for (const { route, body, calls } of routes) {
      const what = `${route}, list exit ${code}`;
      const run = writeRunner({ answer: (args) => (args[0] === 'list' ? { code, stdout: JSON.stringify({ ok: false, error }), stderr: '' } : undefined) });
      const server = await serving(t, run);
      const sent = body === undefined ? await send(server, route, { method: 'GET', headers: {} }) : await post(server, route, body);
      assertRefused(sent, status, what);
      assert.equal(sent.body.error, `ledger list exited ${code}: ${error}`, what);
      assert.equal(sent.body.needsOperator, code === 6 ? true : undefined, what);
      assert.deepEqual(run.args(), calls, what);
      await server.close();
    }
  }
});

test('GET .../dispatch whose dispatch pick exits 6 gives 409 with needsOperator; another exit gives 502 without it', async (t) => {
  const error = 'Two live ledgers of the repo have the slug fix-login.';
  for (const [code, status] of [
    [6, 409],
    [1, 502],
  ] as const) {
    const run = writeRunner({ rows: [backlogRow()], answer: (args) => (args[0] === 'dispatch' ? { code, stdout: JSON.stringify({ ok: false, error }), stderr: '' } : undefined) });
    const server = await serving(t, run);
    const sent = await send(server, `${TASK}/dispatch`, { method: 'GET', headers: {} });
    assertRefused(sent, status, `exit ${code}`);
    assert.equal(sent.body.error, `ledger dispatch pick exited ${code}: ${error}`, `exit ${code}`);
    assert.equal(sent.body.needsOperator, code === 6 ? true : undefined, `exit ${code}`);
    await server.close();
  }
});

test('POST .../notes refuses, with 400 and no command run, an item a page may not write', async (t) => {
  const run = writeRunner();
  const server = await serving(t, run);
  const refused: unknown[][] = [
    [['stage', 'review', 'pass']],
    [['note', 'fine'], ['remove', 'step', '1']],
    [['plan', 'add', 'x']],
    [['step', '1', '--status', 'done']],
    [['report', '--step', '1']],
    [['autonomy', 'full']],
    [['label', 'add', 'ios']],
    [['remove', '--', 'step', '1']],
    [['remove']],
    [[]],
    [['note', 5]],
    ['note'],
    Array.from({ length: 51 }, () => ['note', 'x']),
  ];
  for (const items of refused) assertRefused(await post(server, `${TASK}/notes`, { items }), 400, JSON.stringify(items).slice(0, 80));
  assert.deepEqual(run.calls, []);
  assert.equal((await post(server, `${TASK}/notes`, { items: Array.from({ length: 50 }, () => ['note', 'x']) })).status, 200, '50 items');
});

test('a write of a new route that the CLI refuses with exit 6 gives 409 with needsOperator; another exit gives 422 without it', async (t) => {
  const error = 'The task is claimed by another session.';
  for (const [code, status] of [
    [6, 409],
    [1, 422],
    [3, 422],
  ] as const) {
    const run = writeRunner({ answer: (args) => (args[1] === 'park' ? { code, stdout: JSON.stringify({ ok: false, error }), stderr: '' } : undefined) });
    const server = await serving(t, run);
    const sent = await post(server, `${TASK}/park`, { reason: 'later' });
    assertRefused(sent, status, `exit ${code}`);
    assert.equal(sent.body.error, `ledger task park exited ${code}: ${error}`);
    assert.equal(sent.body.needsOperator, code === 6 ? true : undefined, `exit ${code}`);
    await server.close();
  }
});

test('a label edit that the CLI refuses with exit 6 gives 409 with needsOperator', async (t) => {
  const run = writeRunner({ answer: (args) => (args[1] === 'label' ? { code: 6, stdout: JSON.stringify({ ok: false, error: 'Ask the operator.' }), stderr: '' } : undefined) });
  const server = await serving(t, run);
  const sent = await post(server, `${TASK}/labels`, { add: ['ios'] });
  assertRefused(sent, 409, 'labels exit 6');
  assert.equal(sent.body.needsOperator, true);
});

test('a write of a new route without X-Ledger-Request, or from another origin, gives 403 and runs no command', async (t) => {
  const run = writeRunner();
  const server = await serving(t, run);
  const { port } = server.address;
  for (const route of [`${TASK}/park`, NEW_ROUTE, `${TASK}/notes`, `${TASK}/tree/add`]) {
    assertRefused(await post(server, route, {}, { 'Content-Type': 'application/json' }), 403, `${route} without X-Ledger-Request`);
    for (const origin of ['https://evil.example', `http://127.0.0.1:${port + 1}`]) assertRefused(await post(server, route, {}, { ...WRITE_HEADERS, Origin: origin }), 403, `${route} from ${origin}`);
    assertRefused(await post(server, route, {}, { 'X-Ledger-Request': '1', 'Content-Type': 'text/plain' }), 415, `${route} as text`);
  }
  assert.deepEqual(run.calls, []);
});

test('a write of a new route is served from either own origin', async (t) => {
  const server = await serving(t, writeRunner());
  const { port } = server.address;
  for (const origin of [`http://127.0.0.1:${port}`, `http://localhost:${port}`]) assert.equal((await post(server, `${TASK}/unpark`, {}, { ...WRITE_HEADERS, Origin: origin })).status, 200, origin);
});

test('a write of a new route for a task that is retired gives 404, and one on another machine 409, and neither writes', async (t) => {
  for (const [rows, status] of [
    [[liveRow({ place: 'archive', status: 'done' })], 404],
    [[liveRow({ status: 'waiting', elsewhere: true })], 409],
    [[liveRow({ main: undefined })], 409],
  ] as const) {
    const run = writeRunner({ rows: [...rows] });
    const server = await serving(t, run);
    assertRefused(await post(server, `${TASK}/unblock`, {}), status, JSON.stringify(rows));
    assert.deepEqual(run.args(), RESOLVE_CALLS);
    await server.close();
  }
});

test('a write of a task written by repo name, which names no checkout, runs in the one this machine\'s host record names for its repo', async (t) => {
  const cases: [string, unknown, Call][] = [
    ['edit', { goal: 'Users can log in again.' }, { args: ['task', 'edit', '--goal=Users can log in again.', '--json', '--', 'fix-login@/repos/app-here'], kind: 'write' }],
    ['discard', {}, { args: ['task', 'discard', '--json', '--', 'fix-login'], kind: 'write', cwd: '/repos/app-here' }],
  ];
  for (const [word, body, written] of cases) {
    const run = writeRunner({ rows: [backlogRow({ main: undefined })], answer: RECORDED_HERE });
    const server = await serving(t, run, { thisHost: 'this-mac' });
    const sent = await post(server, `${TASK}/${word}`, body);
    assert.equal(sent.status, 200, `${word}: ${JSON.stringify(sent.body)}`);
    assert.deepEqual(run.args(), [...RESOLVE_CALLS, HOSTS_ARGS, sessionArgs('/repos/app-here'), written.args], word);
    assert.deepEqual(run.calls.at(-1), written, word);
    await server.close();
  }
});

test('a write of a task written by repo name runs in the checkout its host record names when that checkout has an old key of the repo, which a task of it is filed under', async (t) => {
  const old = 'github.com/me/old-app';
  const rows = [backlogRow({ main: undefined }), backlogRow({ slug: 'older', repo: old, currentRepo: REPO_KEY, main: undefined })];
  const answer = answering(hostsAnswer({ 'this-mac': { [REPO_KEY]: '/repos/app-here' } }), sessionAnswer({ '/repos/app-here': { main: '/repos/app-here', repo: old } }));
  const run = writeRunner({ rows, answer });
  const server = await serving(t, run, { thisHost: 'this-mac' });

  const sent = await post(server, `${TASK}/edit`, { goal: 'g' });

  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  assert.deepEqual(run.args().at(-1), ['task', 'edit', '--goal=g', '--json', '--', 'fix-login@/repos/app-here']);
});

test('a write, or a new task, gives 409 naming the folder and the repo and writes nothing, when the checkout this machine\'s host record names is no main checkout of that repo now', async (t) => {
  const here = '/repos/app-here';
  const cases: [string, Answer][] = [
    ['a checkout of another repo', sessionAnswer({ [here]: { main: here, repo: 'github.com/me/other' } })],
    ['a folder inside a checkout of the repo', sessionAnswer({ [here]: { main: '/repos', repo: REPO_KEY } })],
    ['a folder that is gone', sessionAnswer({ [here]: { removed: true } })],
  ];
  const routes: [string, string, unknown, string[][]][] = [
    ['edit', `${TASK}/edit`, { goal: 'g' }, [...RESOLVE_CALLS, HOSTS_ARGS, sessionArgs(here)]],
    ['new task', NEW_ROUTE, { slug: 'fix-logout', goal: 'g' }, [LIST_ARGS, HOSTS_ARGS, sessionArgs(here)]],
  ];
  for (const [holds, session] of cases) {
    for (const [route, at, body, calls] of routes) {
      const what = `${route}, ${holds}`;
      const run = writeRunner({ rows: [backlogRow({ main: undefined })], answer: answering(hostsAnswer({ 'this-mac': { [REPO_KEY]: here } }), session) });
      const server = await serving(t, run, { thisHost: 'this-mac' });
      const sent = await post(server, at, body);
      assertRefused(sent, 409, what);
      assert.ok(String(sent.body.error).includes(here) && String(sent.body.error).includes(REPO_KEY), `${what}: ${JSON.stringify(sent.body)}`);
      assert.deepEqual(run.args(), calls, what);
      await server.close();
    }
  }
});

test('a write of a task written by repo name gives 502 and writes nothing when ledger session cannot say what the recorded checkout holds', async (t) => {
  const failing: Answer = (args) => (args[0] === 'session' ? { code: 1, stdout: '', stderr: 'The store is locked.' } : undefined);
  const run = writeRunner({ rows: [backlogRow({ main: undefined })], answer: answering(hostsAnswer({ 'this-mac': { [REPO_KEY]: '/repos/app-here' } }), failing) });
  const server = await serving(t, run, { thisHost: 'this-mac' });

  assertRefused(await post(server, `${TASK}/edit`, { goal: 'g' }), 502, 'session failing');

  assert.deepEqual(run.args(), [...RESOLVE_CALLS, HOSTS_ARGS, sessionArgs('/repos/app-here')]);
});

test('a write of a task that names no checkout here gives 409 when this machine\'s host record names none for its repo, 502 when the records cannot be read, and 409 on another machine whatever they name', async (t) => {
  const byName = [backlogRow({ main: undefined })];
  const cases: [string, unknown[], (args: string[]) => CliRun | undefined, number, string[][]][] = [
    ['no record of the repo here', byName, hostsAnswer({ 'other-mac': { [REPO_KEY]: '/Users/someone/app' }, 'this-mac': { 'github.com/me/else': '/repos/else' } }), 409, [...RESOLVE_CALLS, HOSTS_ARGS]],
    ['hosts failing', byName, (args) => (args[0] === 'hosts' ? { code: 1, stdout: '', stderr: 'The store is locked.' } : undefined), 502, [...RESOLVE_CALLS, HOSTS_ARGS]],
    ['on another machine', [liveRow({ status: 'waiting', elsewhere: true, main: '/Users/someone/app' })], hostsAnswer({ 'this-mac': { [REPO_KEY]: '/repos/app-here' } }), 409, RESOLVE_CALLS],
  ];
  for (const [what, rows, answer, status, calls] of cases) {
    const run = writeRunner({ rows, answer });
    const server = await serving(t, run, { thisHost: 'this-mac' });
    assertRefused(await post(server, `${TASK}/edit`, { goal: 'g' }), status, what);
    assert.deepEqual(run.args(), calls, what);
    await server.close();
  }
});

/** The write events `stream` got before now: a mark sent now comes after every event sent before it, as one stream keeps its order. */
async function writesSoFar(server: LedgerServer, stream: { received: () => string }): Promise<unknown[]> {
  server.broadcast('mark', {});
  await until(() => stream.received().includes('event: mark\n'), 'the mark');
  return [...stream.received().matchAll(/^event: write\ndata: (.*)$/gm)].map(([, data]) => JSON.parse(data ?? 'null') as unknown);
}

test('a write is sent to /events as exactly one write event, and a labels add and remove as exactly two', async (t) => {
  const written = (slug: string, command: string[]) => ({ repo: REPO_KEY, slug, command, ok: true });
  const cases: { route: string; body: unknown; events: unknown[] }[] = [
    { route: `${TASK}/block`, body: { on: 'design' }, events: [written('fix-login', ['task', 'block', '--on=design', '--json', '--', REF])] },
    { route: NEW_ROUTE, body: { slug: 'fix-logout', goal: 'g' }, events: [written('fix-logout', ['task', 'new', `--repo=${MAIN}`, '--goal=g', '--json', '--', 'fix-logout'])] },
    {
      route: `${TASK}/labels`,
      body: { add: ['fresh'], remove: ['stale'] },
      events: [
        written('fix-login', ['notes', 'label', 'add', `--task=${REF}`, '--json', '--', 'fresh']),
        written('fix-login', ['notes', 'label', 'remove', `--task=${REF}`, '--json', '--', 'stale']),
      ],
    },
  ];
  for (const { route, body, events } of cases) {
    const server = await serving(t, writeRunner());
    const stream = await openEvents(server);
    await until(() => stream.received().includes('event: hello\n'), 'hello');
    assert.equal((await post(server, route, body)).status, 200, route);
    assert.deepEqual(await writesSoFar(server, stream), events, route);
    stream.close();
    await server.close();
  }
});

test('the new write routes take POST only, an unknown route word gives 404, and neither runs a command', async (t) => {
  const run = writeRunner();
  const server = await serving(t, run);
  for (const route of [NEW_ROUTE, `${TASK}/park`, `${TASK}/tree/order`, `${TASK}/notes`]) {
    for (const method of ['GET', 'PUT', 'DELETE']) {
      const sent = await send(server, route, { method, headers: {} });
      assertRefused(sent, 405, `${method} ${route}`);
      assert.equal(sent.allow, 'POST', `${method} ${route}`);
    }
  }
  for (const word of ['retire', 'abandon', 'pr', 'go', 'tree', 'tree/start', 'tree/add/more', 'constructor', '__proto__', 'hasOwnProperty', 'notes/stage']) {
    assertRefused(await post(server, `${TASK}/${word}`, {}), 404, word);
  }
  assert.deepEqual(run.calls, []);
});

test('GET .../dispatch runs ledger dispatch pick for the task as a read, with no write checks, and gives what it printed', async (t) => {
  const picked = { ok: true, pick: { host: 'mini' }, excluded: [] };
  const run = writeRunner({ rows: [backlogRow()], answer: (args) => (args[0] === 'dispatch' ? { code: 0, stdout: JSON.stringify(picked), stderr: '' } : undefined) });
  const server = await serving(t, run);
  const sent = await send(server, `${TASK}/dispatch`, { method: 'GET', headers: {} });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  assert.deepEqual(sent.body, picked);
  assert.deepEqual(run.calls, [
    { args: RESOLVE_CALLS[0], kind: 'read' },
    { args: LIST_ARGS, kind: 'read' },
    { args: ['dispatch', 'pick', '--json', `--repo=${MAIN}`, '--', 'fix-login'], kind: 'read' },
  ]);
  const posted = await post(server, `${TASK}/dispatch`, {});
  assertRefused(posted, 405, 'POST');
  assert.equal(posted.allow, 'GET');
});

test('POST /tasks/<repo key> finds the main checkout by the key a renamed repo is listed under now', async (t) => {
  const run = writeRunner({ rows: [liveRow({ repo: 'github.com/me/old-app', currentRepo: REPO_KEY })] });
  const server = await serving(t, run);
  assert.equal((await post(server, NEW_ROUTE, { slug: 'fix-logout', goal: 'g' })).status, 200);
  assert.deepEqual(run.args(), [LIST_ARGS, ['task', 'new', `--repo=${MAIN}`, '--goal=g', '--json', '--', 'fix-logout']]);
});

test('POST .../tree/depends refuses, with 400 and no command run, a task named by a path that is not absolute', async (t) => {
  const run = writeRunner();
  const server = await serving(t, run);
  for (const on of ['base@../other', 'base@./app', 'base@app', 'base@repos/app', 'base@', 'base@~/app']) {
    assertRefused(await post(server, `${TASK}/tree/depends`, { on: ['fine', on] }), 400, on);
  }
  assert.deepEqual(run.calls, []);
});

test('POST .../tree/depends refuses an address as https, ssh or scp, which the CLI also reads, so a page sends the key form', async (t) => {
  const run = writeRunner();
  const server = await serving(t, run);
  for (const on of ['api@https://github.com/acme/api', 'api@ssh://git@github.com/acme/api.git', 'api@git@github.com:acme/api.git']) {
    assertRefused(await post(server, `${TASK}/tree/depends`, { on: [on] }), 400, on);
  }
  assert.deepEqual(run.calls, []);
});

test('a write whose ledger show exits 6 gives 409 with needsOperator, and runs nothing more', async (t) => {
  const error = 'A backlog ledger hides Markdown from before records.';
  const run = writeRunner({ answer: (args) => (args[0] === 'show' ? { code: 6, stdout: JSON.stringify({ ok: false, error }), stderr: '' } : undefined) });
  const server = await serving(t, run);
  const sent = await post(server, `${TASK}/park`, { reason: 'later' });
  assertRefused(sent, 409, 'show exit 6');
  assert.equal(sent.body.needsOperator, true);
  assert.equal(sent.body.error, `ledger show exited 6: ${error}`);
  assert.deepEqual(run.args(), [RESOLVE_CALLS[0]]);
});

test('a write of a new route with a body over 16 KiB gives 413 and runs no command', async (t) => {
  const run = writeRunner();
  const server = await serving(t, run);
  assertRefused(await send(server, `${TASK}/park`, { body: JSON.stringify({ reason: 'x'.repeat(16 * 1024) }) }), 413, 'over 16 KiB');
  assert.deepEqual(run.calls, []);
});

test('POST .../tree/remove and .../tree/order refuse, with 400 and no command run, a child that names a repo', async (t) => {
  const run = writeRunner();
  const server = await serving(t, run);
  assertRefused(await post(server, `${TASK}/tree/remove`, { child: 'x@/etc' }), 400, 'tree/remove');
  assertRefused(await post(server, `${TASK}/tree/order`, { children: ['a', 'b@/etc'] }), 400, 'tree/order');
  assert.deepEqual(run.calls, []);
});

test('POST .../notes runs the batch for a remove of each target a page may remove, and refuses a remove of a step with 400', async (t) => {
  for (const target of ['decision', 'constraint', 'question', 'note']) {
    const run = writeRunner();
    const server = await serving(t, run);
    const items = [['remove', target, '1']];
    const sent = await post(server, `${TASK}/notes`, { items });
    assert.equal(sent.status, 200, `${target}: ${JSON.stringify(sent.body)}`);
    assert.deepEqual(run.calls.at(-1), { args: ['notes', 'batch', `--task=${REF}`, '--json'], kind: 'write', stdin: JSON.stringify(items) }, target);
    await server.close();
  }
  const run = writeRunner();
  const server = await serving(t, run);
  assertRefused(await post(server, `${TASK}/notes`, { items: [['remove', 'step', '1']] }), 400, 'remove step 1');
  assert.deepEqual(run.calls, []);
});

test('a write whose body holds a NUL in any string gives 400 that says so, and runs no command', async (t) => {
  const run = writeRunner();
  const server = await serving(t, run);
  const cases: [string, unknown][] = [
    [NEW_ROUTE, { slug: 'fix-logout', goal: 'Users cannot\u0000 log out.' }],
    [`${TASK}/edit`, { goal: 'Users can log in\u0000 again.' }],
    [`${TASK}/requires`, { requirements: ['xcode>=27.3', 'x\u0000'] }],
    [`${TASK}/notes`, { items: [['note', 'Seen\u0000 here.']] }],
  ];
  for (const [route, body] of cases) {
    const sent = await post(server, route, body);
    assertRefused(sent, 400, route);
    assert.match(String(sent.body.error), /NUL/, route);
  }
  assert.deepEqual(run.calls, []);
});

test('a route word with an encoded slash names no route: it gives 404 and runs no command', async (t) => {
  const run = writeRunner();
  const server = await serving(t, run);
  for (const word of ['tree%2Fadd', 'tree%2fremove', 'tree%2Forder', 'tree%2Fdepends']) {
    assertRefused(await post(server, `${TASK}/${word}`, { child: 'part-one' }), 404, word);
  }
  assert.deepEqual(run.calls, []);
});
