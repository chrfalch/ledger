import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { buildBoards, llpNumber, RETIRED_LIMIT, type BoardInput, type BoardRow, type RepoSources, type TaskBoard } from '../tools/ledger/board.js';

// The shapes the board keeps from vllp's task board, which the web page reads, and the input it is built from.
type Column = 'backlog' | 'active' | 'ready' | 'review' | 'parked' | 'retired';
type Worktree = {
  path: string;
  dirty: boolean;
  files: { path: string; status: 'added' | 'modified' | 'deleted' | 'renamed'; added: number; removed: number }[];
  added: number;
  removed: number;
};
type ExpectedTask = {
  slug: string;
  status: string;
  column: Column;
  title: string;
  goal: string;
  next: string;
  step: { number: string; text: string; status: string } | null;
  updated: string;
  archived: string | null;
  onOtherMachine: boolean;
  parent: { slug: string; elsewhere: boolean; repo: string | null } | null;
  children: { slug: string; status: string; repo: string | null }[];
  dependsOn: { slug: string; repo: string | null; done: boolean }[];
  branch: string | null;
  worktree: Worktree | null;
  pr: { number: number; state: string | null; url: string; repo: string | null } | null;
  thread?: string;
  environment?: string;
  questionOpen?: string;
  waiting: { thread: string; task: string; reason: string }[];
  machine?: string;
  pastLimit: boolean;
  designRefs?: { ref: string; number?: string; title?: string; url?: string }[];
  labels?: string[];
};
type ExpectedBoard = {
  schema: 'ledger.task-board/1';
  repo: string;
  aliases?: string[];
  asOf: string;
  defaultBranch: string;
  retired: { shown: number; total: number; limit: number };
  labelColours?: Record<string, { hex: string }>;
  tasks: ExpectedTask[];
};
/** A row of `ledger list --archived --json --no-pr-check`, as far as the board reads it, with the review state serve gives it. */
type ExpectedRow = {
  slug: string;
  repo: string;
  currentRepo?: string;
  main?: string;
  status: string;
  worktree?: string;
  elsewhere?: boolean;
  host?: string;
  branch: string;
  pr?: string;
  thread?: string;
  environment?: string;
  questionOpen?: string;
  waiting?: { thread: string; task: string; reason: string }[];
  dependsOn?: { slug: string; repo: string }[];
  labels: string[];
  designRefs?: string[] | 'none';
  parent?: { slug: string; main?: string };
  children?: { slug: string; main?: string }[];
  updated: string;
  goal: string;
  next: string;
  current: { number: string; step: string; status: string } | null;
  archived?: string;
  reviewState?: 'ready' | 'in-review';
};
type ExpectedSources = {
  defaultBranch: string;
  /** What one `gh pr list --state all --json number,state,isDraft,headRefName` gave, newest first; missing when gh could not tell. */
  prList?: { number: number; state: string; isDraft: boolean; headRefName: string }[];
  /** The changes of each worktree of the repo, by its path as the rows give it. */
  worktrees?: Record<string, Worktree>;
  /** The LLP documents of the repo, by number, such as "0009". */
  designDocs?: Record<string, { title: string; url: string }>;
};
type ExpectedInput = {
  tasks: ExpectedRow[];
  labelColours?: Record<string, { hex: string }>;
  /** A board is built for each repo named here, by Ledger's repo key, such as "github.com/chrfalch/ledger". */
  repos: Record<string, ExpectedSources>;
  /** What serve's PR poll last heard of each PR, by the PR as a row records it. */
  prs?: Record<string, { state: string; isDraft?: boolean }>;
  thisHost?: string;
};

type Same<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
const shapes: [Same<BoardInput, ExpectedInput>, Same<TaskBoard, ExpectedBoard>] = [true, true];

const REPO = 'github.com/owner/repo';
const CHECKOUT = '/repos/repo';
const LEDGER = 'github.com/chrfalch/ledger';

const row = (slug: string, more: Partial<BoardRow> = {}): BoardRow => ({
  slug,
  repo: REPO,
  main: CHECKOUT,
  status: 'backlog',
  branch: slug,
  labels: [],
  updated: '2026-11-24T10:00:00Z',
  goal: 'Do one thing.',
  next: '',
  current: null,
  ...more,
});

type Extra = Omit<BoardInput, 'tasks' | 'repos'> & { sources?: Partial<RepoSources> };

function boardOf(tasks: BoardRow[], { sources = {}, ...more }: Extra = {}): TaskBoard {
  const board = buildBoards({ tasks, repos: { [REPO]: { defaultBranch: 'main', ...sources } }, ...more })[REPO];
  assert.ok(board, `a board for ${REPO}`);
  return board;
}

const taskOf = (board: TaskBoard, slug: string) => {
  const found = board.tasks.find((t) => t.slug === slug);
  assert.ok(found, `${slug} is on the board`);
  return found;
};

describe('buildBoards', () => {
  test('makes a card of each row as Ledger lists it, on a board of the repo', () => {
    const one = row('one', {
      status: 'active',
      goal: 'Do one thing. Then more.',
      next: 'Write the tests.',
      current: { number: '2', step: 'Write the tests', status: 'in progress' },
      thread: 'thread-1',
      environment: 'env-1',
      labels: ['ios'],
    });
    assert.deepEqual(boardOf([one]), {
      schema: 'ledger.task-board/1',
      repo: 'owner/repo',
      asOf: '2026-11-24T10:00:00Z',
      defaultBranch: 'main',
      retired: { shown: 0, total: 0, limit: RETIRED_LIMIT },
      tasks: [
        {
          slug: 'one',
          status: 'active',
          column: 'active',
          title: 'Do one thing.',
          goal: 'Do one thing. Then more.',
          next: 'Write the tests.',
          step: { number: '2', text: 'Write the tests', status: 'in progress' },
          updated: '2026-11-24T10:00:00Z',
          archived: null,
          onOtherMachine: false,
          parent: null,
          children: [],
          dependsOn: [],
          branch: 'one',
          worktree: null,
          pr: null,
          thread: 'thread-1',
          environment: 'env-1',
          waiting: [],
          pastLimit: false,
          labels: ['ios'],
        },
      ],
    });
  });

  test('leaves out what a row does not give: a branch, a step, a thread, an environment, labels, a goal', () => {
    const task = taskOf(boardOf([row('bare', { branch: '', goal: '' })]), 'bare');
    assert.equal(task.branch, null);
    assert.equal(task.step, null);
    assert.equal(task.title, 'bare', 'a task with no goal is titled by its slug');
    for (const key of ['thread', 'environment', 'labels', 'designRefs']) assert.equal(key in task, false, key);
  });

  test("takes no step from the template's placeholder that a backlog ledger still holds", () => {
    const placeholder = row('fresh', { current: { number: '1', step: '<first step>', status: 'todo' } });
    assert.equal(taskOf(boardOf([placeholder]), 'fresh').step, null);
  });

  test("titles a task with its goal's whole first sentence, however long", () => {
    const sentence = `Long ${'word '.repeat(40)}end.`;
    assert.equal(taskOf(boardOf([row('one', { goal: `${sentence} More.` })]), 'one').title, sentence);
  });

  test('builds one board for each repo it is given, keyed by its repo key, with only that repo’s tasks', () => {
    const PLAIN = '/Users/me/plain';
    const EMPTY = 'github.com/owner/empty';
    const boards = buildBoards({
      tasks: [
        row('one'),
        row('moved', { repo: 'github.com/owner/old-name', currentRepo: REPO }),
        row('elsewhere', { repo: 'github.com/owner/else', main: '/repos/else' }),
        row('local', { repo: PLAIN, main: PLAIN }),
      ],
      repos: { [REPO]: { defaultBranch: 'main' }, [PLAIN]: { defaultBranch: 'trunk' }, [EMPTY]: { defaultBranch: 'main' } },
    });
    assert.deepEqual(Object.keys(boards).sort(), [PLAIN, EMPTY, REPO].sort());
    assert.deepEqual(boards[REPO]?.tasks.map((t) => t.slug), ['moved', 'one']);
    assert.equal(boards[REPO]?.repo, 'owner/repo', 'a GitHub repo is named owner/name');
    assert.deepEqual(boards[PLAIN]?.tasks.map((t) => t.slug), ['local']);
    assert.equal(boards[PLAIN]?.repo, PLAIN, 'a repo not on GitHub is named by its key');
    assert.equal(boards[PLAIN]?.defaultBranch, 'trunk');
    assert.deepEqual({ tasks: boards[EMPTY]?.tasks, asOf: boards[EMPTY]?.asOf }, { tasks: [], asOf: '' });
  });

  test('names the old keys its tasks are still filed under, once each, and has none when they are filed under its key', () => {
    const OLD = 'github.com/owner/old-name';
    const boards = buildBoards({
      tasks: [row('one'), row('moved', { repo: OLD, currentRepo: REPO }), row('also-moved', { repo: OLD, currentRepo: REPO }), row('elsewhere', { repo: 'github.com/owner/else' })],
      repos: { [REPO]: { defaultBranch: 'main' }, 'github.com/owner/else': { defaultBranch: 'main' } },
    });
    assert.deepEqual(boards[REPO]?.aliases, [OLD]);
    assert.equal(boards['github.com/owner/else']?.aliases, undefined);
  });

  describe('design refs', () => {
    const BLOB = 'https://github.com/owner/repo/blob/main/llp';
    const designDocs = {
      '0004': { title: 'Product map', url: `${BLOB}/0004-product-map.rfc.md` },
      '0009': { title: 'Task board', url: `${BLOB}/0009-task-board.plan.md` },
    };
    const refsOf = (designRefs: BoardRow['designRefs'], sources: Partial<RepoSources> = { designDocs }) =>
      taskOf(boardOf([row('one', designRefs === undefined ? {} : { designRefs })], { sources }), 'one').designRefs;

    test("links a task's design refs to the repo's LLP documents, and keeps the number alone of one it lacks", () => {
      assert.deepEqual(refsOf(['9', 'LLP 0404']), [
        { ref: '9', number: '0009', title: 'Task board', url: `${BLOB}/0009-task-board.plan.md` },
        { ref: 'LLP 0404', number: '0404' },
      ]);
    });

    test('a sub-number does not fall back to its parent document', () => {
      assert.deepEqual(refsOf(['0009.001']), [{ ref: '0009.001', number: '0009.001' }]);
    });

    test('a ref that names no LLP number keeps its text only', () => {
      assert.deepEqual(refsOf(['2', 'foo']), [{ ref: '2', number: '0002' }, { ref: 'foo' }]);
    });

    test('keeps the order written and names each document once', () => {
      assert.deepEqual(
        refsOf(['LLP 0004', '9', '0009'])?.map((r) => r.ref),
        ['LLP 0004', '9'],
      );
    });

    test('a repo with no documents gives numbers only', () => {
      assert.deepEqual(refsOf(['9', 'foo'], {}), [{ ref: '9', number: '0009' }, { ref: 'foo' }]);
    });

    test('"none", an empty list and no field all mean no refs, and the card has no designRefs key', () => {
      const board = boardOf([row('none', { designRefs: 'none' }), row('empty', { designRefs: [] }), row('missing')], { sources: { designDocs } });
      for (const slug of ['none', 'empty', 'missing']) assert.equal('designRefs' in taskOf(board, slug), false, slug);
    });
  });

  describe('llpNumber', () => {
    const cases: [string, string | undefined][] = [
      ['9', '0009'],
      ['0009', '0009'],
      ['LLP 0004', '0004'],
      ['llp 4', '0004'],
      ['1069.000', '1069.000'],
      ['LLP 1069.000', '1069.000'],
      [' LLP 20 ', '0020'],
      ['foo', undefined],
      ['LLP', undefined],
      ['12345', undefined],
      ['', undefined],
    ];
    for (const [ref, number] of cases) test(`"${ref}" is ${number ?? 'not an LLP number'}`, () => assert.equal(llpNumber(ref), number));
  });

  test('names the tasks each task waits for: one of this repo has no repo, one of another repo keeps its key', () => {
    const ledger = { slug: 'lib', repo: LEDGER };
    const board = boardOf([row('one', { dependsOn: [{ slug: 'two', repo: 'github.com/Owner/Repo' }, ledger] }), row('two')]);
    assert.deepEqual(taskOf(board, 'one').dependsOn, [
      { slug: 'two', repo: null, done: false },
      { ...ledger, done: false },
    ]);
    assert.deepEqual(taskOf(board, 'two').dependsOn, []);
  });

  describe('whether a task waited for is done', () => {
    const doneOf = (dependsOn: { slug: string; repo: string }[], others: BoardRow[]) =>
      taskOf(boardOf([row('one', { dependsOn }), ...others]), 'one').dependsOn.map((d) => `${d.slug}: ${d.done}`);
    const other = (slug: string, status: string, more: Partial<BoardRow> = {}) => row(slug, { repo: LEDGER, main: '/ledger', status, ...more });

    test('a task of this repo is done when Ledger lists it retired or marked done', () => {
      const deps = ['retired', 'marked', 'started', 'waiting'].map((slug) => ({ slug, repo: REPO }));
      const rows = [
        row('retired', { status: 'retired', archived: '2026-11-20' }),
        row('marked', { status: 'done' }),
        row('started', { status: 'active' }),
        row('waiting', { status: 'backlog' }),
      ];
      assert.deepEqual(doneOf(deps, rows), ['retired: true', 'marked: true', 'started: false', 'waiting: false']);
    });

    test('a task of another repo is done by the same rule, matched by its repo key in any case', () => {
      const deps = [
        { slug: 'shipped', repo: 'github.com/Chrfalch/Ledger' },
        { slug: 'parked', repo: LEDGER },
      ];
      assert.deepEqual(doneOf(deps, [other('shipped', 'retired'), other('parked', 'parked')]), ['shipped: true', 'parked: false']);
    });

    test('a task Ledger does not list, or lists only in another repo, is not done', () => {
      const deps = [
        { slug: 'gone', repo: LEDGER },
        { slug: 'shipped', repo: 'github.com/expo/expo' },
      ];
      assert.deepEqual(doneOf(deps, [other('shipped', 'retired')]), ['gone: false', 'shipped: false']);
    });

    test("a task's current repo, when Ledger gives one, is the key it is matched by", () => {
      const moved = { slug: 'moved', repo: 'github.com/expo/new-home' };
      assert.deepEqual(doneOf([moved], [other('moved', 'retired', { currentRepo: 'github.com/Expo/New-Home' })]), ['moved: true']);
      assert.deepEqual(doneOf([{ slug: 'moved', repo: LEDGER }], [other('moved', 'retired', { currentRepo: 'github.com/expo/new-home' })]), ['moved: false']);
    });

    test('a live row of the same task outranks an archived one, and the newest live row is the one read', () => {
      const archived = other('reused', 'retired', { archived: '2026-10-01', updated: '2026-10-01T00:00:00Z' });
      assert.deepEqual(doneOf([{ slug: 'reused', repo: LEDGER }], [archived, other('reused', 'backlog', { updated: '2026-09-01T00:00:00Z' })]), ['reused: false']);
      const older = other('reused', 'active', { updated: '2026-11-01T00:00:00Z' });
      const newer = other('reused', 'done', { updated: '2026-11-20T00:00:00Z' });
      assert.deepEqual(doneOf([{ slug: 'reused', repo: LEDGER }], [newer, older]), ['reused: true']);
      assert.deepEqual(doneOf([{ slug: 'reused', repo: LEDGER }], [older, newer]), ['reused: true']);
    });
  });

  test("names a parent's repo by its lower-case key, null for this repo, and its checkout when Ledger has no row for it; a child's repo by the same key", () => {
    const board = boardOf([
      row('one', { parent: { slug: 'release', main: '/other' } }),
      row('two', { parent: { slug: 'gone', main: '/Some/Checkout' } }),
      row('three', { parent: { slug: 'one', main: CHECKOUT } }),
      row('four', { parent: { slug: 'unlisted', main: CHECKOUT } }),
      row('release', { repo: 'github.com/Other/Repo', main: '/other', status: 'active' }),
      row('far-kid', { repo: 'github.com/Other/Repo', main: '/other', status: 'active', parent: { slug: 'one', main: CHECKOUT } }),
    ]);
    assert.deepEqual(taskOf(board, 'one').parent, { slug: 'release', elsewhere: true, repo: 'github.com/other/repo' });
    assert.deepEqual(taskOf(board, 'two').parent, { slug: 'gone', elsewhere: true, repo: '/Some/Checkout' });
    assert.deepEqual(taskOf(board, 'three').parent, { slug: 'one', elsewhere: false, repo: null });
    assert.deepEqual(taskOf(board, 'four').parent, { slug: 'unlisted', elsewhere: false, repo: null }, "a parent with no row, in a checkout of this repo's tasks, is this repo's");
    assert.deepEqual(taskOf(board, 'one').children, [
      { slug: 'three', status: 'backlog', repo: null },
      { slug: 'far-kid', status: 'active', repo: 'github.com/other/repo' },
    ]);
  });

  describe("a parent's children", () => {
    const kid = (slug: string, more: Partial<BoardRow> = {}) => row(slug, { parent: { slug: 'epic', main: CHECKOUT }, ...more });
    const childSlugs = (board: TaskBoard) => taskOf(board, 'epic').children.map((c) => c.slug);

    test("come in the order of the parent row's children, then the ones it does not name, by repo and slug", () => {
      const epic = row('epic', { children: [{ slug: 'cut', main: CHECKOUT }, { slug: 'ask', main: CHECKOUT }] });
      assert.deepEqual(childSlugs(boardOf([epic, kid('ask'), kid('zed'), kid('cut'), kid('bee')])), ['cut', 'ask', 'bee', 'zed']);
    });

    test('a parent row with no children field keeps the repo and slug order', () => {
      assert.deepEqual(childSlugs(boardOf([row('epic'), kid('cut'), kid('ask')])), ['ask', 'cut']);
    });

    test('a child is matched by slug, and by main where both name one', () => {
      const epic = row('epic', { children: [{ slug: 'kid', main: '/other' }, { slug: 'kid', main: CHECKOUT }] });
      const far = kid('kid', { repo: 'github.com/other/repo', main: '/other' });
      assert.deepEqual(
        taskOf(boardOf([epic, kid('kid'), far]), 'epic').children.map((c) => c.repo),
        ['github.com/other/repo', null],
      );
      const noMain = row('epic', { children: [{ slug: 'cut' }, { slug: 'ask' }] });
      assert.deepEqual(childSlugs(boardOf([noMain, kid('ask'), kid('cut')])), ['cut', 'ask'], 'an entry with no main matches by slug');
    });

    test('a children field that is not a list of named children is ignored, entry by entry', () => {
      const broken = { ...row('epic'), children: 'cut' } as unknown as BoardRow;
      assert.deepEqual(childSlugs(boardOf([broken, kid('cut'), kid('ask')])), ['ask', 'cut']);
      const mixed = { ...row('epic'), children: [{ main: CHECKOUT }, 'ask', { slug: 'cut' }] } as unknown as BoardRow;
      assert.deepEqual(childSlugs(boardOf([mixed, kid('ask'), kid('cut')])), ['cut', 'ask']);
    });
  });

  test('says whether a task is active in a worktree on another machine', () => {
    const board = boardOf([row('here', { status: 'active' }), row('there', { status: 'active', elsewhere: true, worktree: '/far/wt' })]);
    assert.equal(taskOf(board, 'here').onOtherMachine, false);
    assert.equal(taskOf(board, 'there').onOtherMachine, true);
  });

  test("keeps the time a task's session began to wait on a question box, and leaves out the key when none waits", () => {
    const board = boardOf([row('asking', { status: 'active', questionOpen: '2026-12-11T09:30:00.000Z' }), row('quiet', { status: 'active' })]);
    assert.equal(taskOf(board, 'asking').questionOpen, '2026-12-11T09:30:00.000Z');
    assert.equal('questionOpen' in taskOf(board, 'quiet'), false);
  });

  test('keeps the children a parent waits on, as Ledger lists them, and gives a parent that waits on none an empty list', () => {
    const waiting = [
      { thread: 'f7040ce6', task: 'part', reason: 'step 2: implement the parser' },
      { thread: '0123abcd', task: 'side', reason: 'asking a question' },
    ];
    const board = boardOf([row('epic', { waiting }), row('quiet'), row('none', { waiting: [] })]);
    assert.deepEqual(taskOf(board, 'epic').waiting, waiting);
    assert.deepEqual(taskOf(board, 'quiet').waiting, []);
    assert.deepEqual(taskOf(board, 'none').waiting, []);
  });

  test('gives the question mark only to a running task, active or blocked, as a dead session can leave it behind on any other', () => {
    const at = '2026-12-11T09:30:00.000Z';
    const statuses = ['active', 'blocked', 'done', 'waiting', 'parked', 'backlog', 'retired'];
    const board = boardOf(statuses.map((status) => row(status, { status, questionOpen: at, ...(status === 'retired' ? { archived: '2026-11-01' } : {}) })));
    assert.deepEqual(
      statuses.filter((status) => 'questionOpen' in taskOf(board, status)),
      ['active', 'blocked'],
    );
  });

  test('names the machine of a task with a worktree: its host when it is on another machine, else the machine the board is built on', () => {
    const board = boardOf(
      [
        row('here', { status: 'active', worktree: '/wt/here' }),
        row('parked', { status: 'parked', worktree: '/wt/parked' }),
        row('done', { status: 'done' }),
        row('there', { status: 'active', elsewhere: true, host: 'studio', worktree: '/far/wt' }),
        row('later', { status: 'backlog' }),
        row('old', { status: 'retired', archived: '2026-11-01' }),
      ],
      { thisHost: 'mini' },
    );
    assert.equal(taskOf(board, 'here').machine, 'mini');
    assert.equal(taskOf(board, 'parked').machine, 'mini');
    assert.equal(taskOf(board, 'there').machine, 'studio');
    for (const slug of ['done', 'later', 'old']) assert.equal('machine' in taskOf(board, slug), false, `${slug} has no worktree`);
  });

  test('names no machine where none is known: on this machine with no host label, or on another machine with no host', () => {
    assert.equal('machine' in taskOf(boardOf([row('here', { status: 'active', worktree: '/wt/here' })]), 'here'), false);
    assert.equal('machine' in taskOf(boardOf([row('there', { status: 'active', elsewhere: true })], { thisHost: 'mini' }), 'there'), false);
  });

  describe('labels', () => {
    test("keeps a task's labels in Ledger's order, and leaves out the key when it has none", () => {
      const board = boardOf([row('one', { labels: ['sdk-59', 'ios'] }), row('two', { labels: [] })], { labelColours: { 'sdk-59': { hex: '#4a90d9' } } });
      assert.deepEqual(taskOf(board, 'one').labels, ['sdk-59', 'ios']);
      assert.equal('labels' in taskOf(board, 'two'), false);
    });

    test('keeps the colours of the labels its tasks carry, and drops a colour that is not #rrggbb', () => {
      const labelColours = { 'sdk-59': { hex: '#4a90d9' }, ios: { hex: 'red' }, unused: { hex: '#00aa00' } };
      const rows = [row('one', { labels: ['sdk-59', 'ios'] }), row('other', { repo: 'github.com/owner/else', main: '/elsewhere', labels: ['unused'] })];
      assert.deepEqual(boardOf(rows, { labelColours }).labelColours, { 'sdk-59': { hex: '#4a90d9' } });
    });

    test('a board with no labels has no labelColours key, and is the same as one built without colours', () => {
      const board = boardOf([row('one')], { labelColours: { unused: { hex: '#00aa00' } } });
      assert.equal('labelColours' in board, false);
      assert.equal(JSON.stringify(board), JSON.stringify(boardOf([row('one')])));
    });
  });

  describe('pull requests', () => {
    const LEDGER_PR = 'https://github.com/chrfalch/ledger/pull/187';
    const branchPr = { number: 7, state: 'OPEN', isDraft: false, headRefName: 'one' };
    const prOf = (rows: BoardRow[], extra: Extra) => boardOf(rows, extra).tasks[0]?.pr;

    test("a PR the task recorded in the board's repo beats the PR of its branch, and takes its state from the repo's PR list", () => {
      const recorded = 'https://github.com/Owner/Repo/pull/5';
      const pr = prOf([row('one', { pr: recorded })], { sources: { prList: [branchPr, { number: 5, state: 'MERGED', isDraft: false, headRefName: 'elsewhere' }] } });
      assert.deepEqual(pr, { number: 5, state: 'MERGED', url: recorded, repo: null });
    });

    test("a recorded PR of the board's repo that GitHub did not list has no state", () => {
      const pr = prOf([row('one', { pr: 'https://github.com/owner/repo/pull/5' })], { sources: { prList: [branchPr] } });
      assert.deepEqual(pr, { number: 5, state: null, url: 'https://github.com/owner/repo/pull/5', repo: null });
    });

    test("a recorded PR of another repo takes its state from serve's PR poll, and names that repo", () => {
      const pr = prOf([row('one', { pr: LEDGER_PR })], { sources: { prList: [branchPr] }, prs: { [LEDGER_PR]: { state: 'MERGED', isDraft: false } } });
      assert.deepEqual(pr, { number: 187, state: 'MERGED', url: LEDGER_PR, repo: 'chrfalch/ledger' });
    });

    test('a recorded PR URL with a trailing slash or a path past its number is that PR, with its plain URL', () => {
      const listed = { sources: { prList: [branchPr, { number: 5, state: 'MERGED', isDraft: false, headRefName: 'elsewhere' }] } };
      for (const recorded of ['https://github.com/owner/repo/pull/5/', 'https://github.com/owner/repo/pull/5/files', 'https://github.com/owner/repo/pull/5/commits/abc123']) {
        assert.deepEqual(prOf([row('one', { pr: recorded })], listed), { number: 5, state: 'MERGED', url: 'https://github.com/owner/repo/pull/5', repo: null }, recorded);
      }
      const other = `${LEDGER_PR}/files`;
      assert.deepEqual(prOf([row('one', { pr: other })], { prs: { [other]: { state: 'OPEN', isDraft: false } } }), { number: 187, state: 'OPEN', url: LEDGER_PR, repo: 'chrfalch/ledger' });
    });

    test('a recorded PR URL in the other forms a browser gives, over http or at www., is that PR, with its plain URL', () => {
      const listed = { sources: { prList: [branchPr, { number: 5, state: 'MERGED', isDraft: false, headRefName: 'elsewhere' }] } };
      for (const recorded of ['http://www.github.com/owner/repo/pull/5/files', 'http://github.com/owner/repo/pull/5', 'https://www.github.com/owner/repo/pull/5/', 'HTTP://WWW.GitHub.com/owner/repo/pull/5']) {
        assert.deepEqual(prOf([row('one', { pr: recorded })], listed), { number: 5, state: 'MERGED', url: 'https://github.com/owner/repo/pull/5', repo: null }, recorded);
      }
      const other = 'http://www.github.com/chrfalch/ledger/pull/187/files';
      assert.deepEqual(prOf([row('one', { pr: other })], { prs: { [other]: { state: 'OPEN', isDraft: false } } }), { number: 187, state: 'OPEN', url: LEDGER_PR, repo: 'chrfalch/ledger' });
    });

    test('a recorded PR of another repo that the poll has no answer for keeps its number with no state', () => {
      const pr = prOf([row('one', { pr: LEDGER_PR })], { sources: { prList: [branchPr] } });
      assert.deepEqual(pr, { number: 187, state: null, url: LEDGER_PR, repo: 'chrfalch/ledger' });
    });

    test('an open draft PR is a draft, from the PR list and from the poll alike; a closed one stays closed', () => {
      assert.equal(prOf([row('one')], { sources: { prList: [{ ...branchPr, isDraft: true }] } })?.state, 'DRAFT');
      assert.equal(prOf([row('one')], { sources: { prList: [{ ...branchPr, state: 'CLOSED', isDraft: true }] } })?.state, 'CLOSED');
      assert.equal(prOf([row('one', { pr: LEDGER_PR })], { prs: { [LEDGER_PR]: { state: 'OPEN', isDraft: true } } })?.state, 'DRAFT');
    });

    test("serve's poll wins over the PR list for each field it has, and the list fills in the rest", () => {
      const url = 'https://github.com/owner/repo/pull/5';
      const listed = { sources: { prList: [{ number: 5, state: 'OPEN', isDraft: true, headRefName: 'elsewhere' }] } };
      assert.equal(prOf([row('one', { pr: url })], { ...listed, prs: { [url]: { state: 'OPEN' } } })?.state, 'DRAFT');
      assert.equal(prOf([row('one', { pr: url })], { ...listed, prs: { [url]: { state: 'OPEN', isDraft: false } } })?.state, 'OPEN');
      assert.equal(prOf([row('one', { pr: url })], { ...listed, prs: { [url]: { state: 'MERGED' } } })?.state, 'MERGED');
    });

    test('with no recorded PR, or one that is neither a GitHub PR URL nor a bare number, the PR of its branch is used', () => {
      const fromBranch = { number: 7, state: 'OPEN', url: 'https://github.com/owner/repo/pull/7', repo: null };
      assert.deepEqual(prOf([row('one')], { sources: { prList: [branchPr] } }), fromBranch);
      assert.deepEqual(prOf([row('one', { pr: '#5' })], { sources: { prList: [branchPr] } }), { number: 5, state: null, url: 'https://github.com/owner/repo/pull/5', repo: null });
      for (const recorded of ['https://github.com/owner/repo/issues/5', 'https://gitlab.com/owner/repo/pull/5']) {
        assert.deepEqual(prOf([row('one', { pr: recorded })], { sources: { prList: [branchPr] } }), fromBranch, recorded);
      }
    });

    test("a recorded bare number, with or without #, is that PR of the board's repo, with its state from the PR list or serve's poll", () => {
      const listed = { sources: { prList: [{ number: 7, state: 'MERGED', isDraft: false, headRefName: 'elsewhere' }] } };
      for (const recorded of ['7', '#7']) {
        assert.deepEqual(prOf([row('one', { pr: recorded })], listed), { number: 7, state: 'MERGED', url: 'https://github.com/owner/repo/pull/7', repo: null }, recorded);
        assert.equal(prOf([row('one', { pr: recorded })], { prs: { [recorded]: { state: 'OPEN', isDraft: true } } })?.state, 'DRAFT', recorded);
      }
    });

    test('a branch keeps its newest PR, the first the list gives; with no list, a task has only the PR it recorded', () => {
      const older = { ...branchPr, number: 3, state: 'CLOSED' };
      assert.equal(prOf([row('one')], { sources: { prList: [branchPr, older] } })?.number, 7);
      assert.equal(prOf([row('one')], {}), null);
    });

    describe('the review columns', () => {
      const columnOf = (more: Partial<BoardRow>, prList: (typeof branchPr)[] = [branchPr]) => boardOf([row('one', more)], { sources: { prList } }).tasks[0]?.column;

      test('Ready for review holds an active task whose PR serve calls ready, lost and waiting ones too', () => {
        for (const status of ['active', 'lost', 'waiting']) assert.equal(columnOf({ status, reviewState: 'ready' }), 'ready', status);
      });

      test('In review holds an active task whose PR serve calls in review, lost and waiting ones too', () => {
        for (const status of ['active', 'lost', 'waiting']) assert.equal(columnOf({ status, reviewState: 'in-review' }), 'review', status);
      });

      test('an open PR that is no draft and that serve gave no review state, such as one found by its branch, is ready for review', () => {
        assert.equal(columnOf({ status: 'active' }), 'ready');
      });

      test('leaves an active task in Active when its PR is a draft, merged, closed or of unknown state, or it has none', () => {
        assert.equal(columnOf({ status: 'active' }, [{ ...branchPr, isDraft: true }]), 'active');
        assert.equal(columnOf({ status: 'active' }, [{ ...branchPr, state: 'MERGED' }]), 'active');
        assert.equal(columnOf({ status: 'active' }, [{ ...branchPr, state: 'CLOSED' }]), 'active');
        assert.equal(columnOf({ status: 'active', pr: 'https://github.com/owner/repo/pull/5' }, []), 'active');
        assert.equal(columnOf({ status: 'active' }, []), 'active');
      });

      test('Done holds a task marked done, whatever its PR or review state, so that its card and every count call it done', () => {
        assert.equal(columnOf({ status: 'done' }, []), 'retired');
        assert.equal(columnOf({ status: 'done' }), 'retired', 'its PR is still open');
        assert.equal(columnOf({ status: 'done', reviewState: 'ready' }), 'retired');
        assert.equal(columnOf({ status: 'done', reviewState: 'in-review' }), 'retired');
      });

      test('never holds a task that is not active, whatever its PR or review state', () => {
        for (const status of ['backlog', 'parked', 'retired']) {
          assert.equal(columnOf({ status }), status);
          assert.equal(columnOf({ status, reviewState: 'in-review' }), status);
        }
      });
    });
  });

  test("a live task's worktree changes come from its repo's worktrees, by path; a retired task, a task elsewhere and a worktree not collected have none", () => {
    const changes = (worktree: string) => ({ path: worktree, dirty: true, files: [{ path: 'a.ts', status: 'modified' as const, added: 2, removed: 1 }], added: 2, removed: 1 });
    const worktrees = { '/wt/one': changes('/wt/one'), '/wt/old': changes('/wt/old') };
    const board = boardOf(
      [
        row('one', { status: 'active', worktree: '/wt/one' }),
        row('old', { status: 'retired', archived: '2026-11-01', worktree: '/wt/old' }),
        row('far', { status: 'active', worktree: '/wt/far' }),
        row('away', { status: 'active', worktree: '/wt/one', elsewhere: true }),
      ],
      { sources: { worktrees } },
    );
    assert.deepEqual(taskOf(board, 'one').worktree, changes('/wt/one'));
    assert.equal(taskOf(board, 'old').worktree, null);
    assert.equal(taskOf(board, 'far').worktree, null);
    assert.equal(taskOf(board, 'away').worktree, null, "another machine's worktree at the same path is not this one");
  });

  describe('retired tasks', () => {
    const day = (n: number) => new Date(Date.UTC(2026, 6, 1 + n)).toISOString().slice(0, 10);
    const retired = (n: number, more: Partial<BoardRow> = {}) => row(`retired-${n}`, { status: 'retired', archived: day(n), updated: `${day(n)}T12:00:00Z`, ...more });

    test('lists the live tasks newest first, then the newest retired ones by the day they were retired, up to the limit', () => {
      const rows = [
        row('older', { status: 'active', updated: '2026-11-20T00:00:00Z' }),
        row('newer', { updated: '2026-11-22T00:00:00Z' }),
        ...Array.from({ length: RETIRED_LIMIT + 2 }, (_, n) => retired(n)),
      ];
      const board = boardOf(rows);
      const newestRetired = Array.from({ length: RETIRED_LIMIT }, (_, n) => `retired-${RETIRED_LIMIT + 1 - n}`);
      assert.deepEqual(
        board.tasks.map((t) => t.slug),
        ['newer', 'older', ...newestRetired],
      );
      assert.deepEqual(board.retired, { shown: RETIRED_LIMIT, total: RETIRED_LIMIT + 2, limit: RETIRED_LIMIT });
      assert.equal(board.asOf, '2026-11-22T00:00:00Z');
    });

    test('keeps an older retired child of a live parent past the limit, marked pastLimit, and drops one of a retired parent', () => {
      const rows = [
        row('epic', { status: 'active' }),
        retired(0, { slug: 'old-child', parent: { slug: 'epic', main: CHECKOUT } }),
        retired(1, { slug: 'orphan', parent: { slug: 'retired-10', main: CHECKOUT } }),
        ...Array.from({ length: RETIRED_LIMIT }, (_, n) => retired(n + 10)),
      ];
      const board = boardOf(rows);
      assert.deepEqual(
        board.tasks.filter((t) => t.pastLimit).map((t) => t.slug),
        ['old-child'],
      );
      assert.equal(board.tasks.at(-1)?.slug, 'old-child');
      assert.equal(board.tasks.some((t) => t.slug === 'orphan'), false);
      assert.deepEqual(board.retired, { shown: RETIRED_LIMIT, total: RETIRED_LIMIT + 2, limit: RETIRED_LIMIT });
    });

    test('never cuts a task marked done, though it is in Done, nor counts it as retired', () => {
      const rows = [row('marked', { status: 'done', updated: '2026-01-01T00:00:00Z' }), ...Array.from({ length: RETIRED_LIMIT + 2 }, (_, n) => retired(n))];
      const board = boardOf(rows);
      assert.equal(taskOf(board, 'marked').column, 'retired');
      assert.equal(taskOf(board, 'marked').pastLimit, false);
      assert.equal(board.tasks.filter((t) => t.status === 'retired').length, RETIRED_LIMIT);
      assert.deepEqual(board.retired, { shown: RETIRED_LIMIT, total: RETIRED_LIMIT + 2, limit: RETIRED_LIMIT });
    });
  });
});
