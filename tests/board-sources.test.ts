import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test, type TestContext } from 'node:test';
import type { BoardRow } from '../tools/ledger/board.js';
import { collectDesignDocs, collectWorktree, githubPrArgs, localBoardSources } from '../tools/ledger/board-sources.js';
import { git, home } from './ledger-core-fixtures.js';

const write = (folder: string, file: string, text: string): void => {
  mkdirSync(path.dirname(path.join(folder, file)), { recursive: true });
  writeFileSync(path.join(folder, file), text);
};

/** A repo on main with three files, and a worktree of it on the branch task; main moves on after the branch. */
function repoWithWorktree(t: TestContext): { h: string; main: string; worktree: string } {
  const h = home(t);
  const main = path.join(h, 'app');
  mkdirSync(main);
  git(h, main, 'init', '--quiet', '-b', 'main');
  write(main, 'a.txt', 'one\ntwo\n');
  write(main, 'b.txt', 'gone\n');
  write(main, 'c.txt', 'moved\nas\nit\nwas\n');
  git(h, main, 'add', '.');
  git(h, main, 'commit', '--quiet', '-m', 'base');
  const worktree = path.join(h, 'worktree');
  git(h, main, 'worktree', 'add', '--quiet', '-b', 'task', worktree);
  write(main, 'later.txt', 'not the task\n');
  git(h, main, 'add', '.');
  git(h, main, 'commit', '--quiet', '-m', 'later on main');
  return { h, main, worktree };
}

describe('collectWorktree', () => {
  test("gives each file the worktree changed against its merge base with the default branch, committed or not, and leaves out .claude/", async (t) => {
    const { h, worktree } = repoWithWorktree(t);
    write(worktree, 'a.txt', 'one\nTWO\nthree\n');
    git(h, worktree, 'rm', '--quiet', 'b.txt');
    git(h, worktree, 'mv', 'c.txt', 'd.txt');
    write(worktree, 'e.txt', 'x\ny\n');
    git(h, worktree, 'add', '.');
    git(h, worktree, 'commit', '--quiet', '-m', 'work');
    write(worktree, 'e.txt', 'x\ny\nz\n');
    write(worktree, 'f.txt', 'new\nfile\n');
    write(worktree, '.claude/notes.md', 'not the task\n');

    assert.deepEqual(await collectWorktree(worktree, 'main'), {
      path: worktree,
      dirty: true,
      files: [
        { path: 'a.txt', status: 'modified', added: 2, removed: 1 },
        { path: 'b.txt', status: 'deleted', added: 0, removed: 1 },
        { path: 'd.txt', status: 'renamed', added: 0, removed: 0 },
        { path: 'e.txt', status: 'added', added: 3, removed: 0 },
        { path: 'f.txt', status: 'added', added: 2, removed: 0 },
      ],
      added: 7,
      removed: 2,
    });
  });

  test('a worktree whose only change is under .claude/ is clean and has no files', async (t) => {
    const { worktree } = repoWithWorktree(t);
    write(worktree, '.claude/notes.md', 'not the task\n');
    assert.deepEqual(await collectWorktree(worktree, 'main'), { path: worktree, dirty: false, files: [], added: 0, removed: 0 });
  });

  test('a committed change alone is not dirty', async (t) => {
    const { h, worktree } = repoWithWorktree(t);
    write(worktree, 'a.txt', 'one\n');
    git(h, worktree, 'commit', '--quiet', '-am', 'work');
    const changes = await collectWorktree(worktree, 'main');
    assert.equal(changes?.dirty, false);
    assert.deepEqual(changes?.files, [{ path: 'a.txt', status: 'modified', added: 0, removed: 1 }]);
  });

  test('a worktree with no merge base with the branch keeps whether it is dirty, with no files', async (t) => {
    const { worktree } = repoWithWorktree(t);
    write(worktree, 'f.txt', 'new\n');
    assert.deepEqual(await collectWorktree(worktree, 'no-such-branch'), { path: worktree, dirty: true, files: [], added: 0, removed: 0 });
  });

  test('a worktree that is not on disk has no changes', async (t) => {
    assert.equal(await collectWorktree(path.join(home(t), 'gone'), 'main'), null);
  });
});

describe('collectDesignDocs', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'ledger-design-docs-'));
  after(() => rmSync(dir, { recursive: true, force: true }));

  function checkoutWith(name: string, files: Record<string, string>): string {
    const checkout = path.join(dir, name);
    for (const [file, text] of Object.entries(files)) write(checkout, path.join('llp', file), text);
    return checkout;
  }

  const corpus = checkoutWith('repo', {
    '0009-task-board.plan.md': "# LLP 0009: Task board — a repo's Ledger tasks\n\n**Type:** Plan\n",
    '0004-product-map.rfc.md': '```md\n# LLP 0004: inside a fence\n```\n\n# LLP 0004: Product map\n',
    '1069.000-sub-part.spec.md': '# LLP 1069.000: A sub-part\n',
    '0007-untitled.plan.md': 'No heading here.\n',
    'README.md': '# Not a document\n',
  });
  const BLOB = 'https://github.com/owner/repo/blob/main/llp';

  test('names each document in llp/ by its number, with its title and a GitHub link at the default branch', async () => {
    assert.deepEqual(await collectDesignDocs([corpus], 'owner/repo', 'origin/main'), {
      '0004': { title: 'Product map', url: `${BLOB}/0004-product-map.rfc.md` },
      '0007': { title: '0007-untitled.plan.md', url: `${BLOB}/0007-untitled.plan.md` },
      '0009': { title: "Task board — a repo's Ledger tasks", url: `${BLOB}/0009-task-board.plan.md` },
      '1069.000': { title: 'A sub-part', url: `${BLOB}/1069.000-sub-part.spec.md` },
    });
  });

  test('a checkout without llp/ has no documents', async () => {
    const bare = path.join(dir, 'bare');
    mkdirSync(bare);
    assert.deepEqual(await collectDesignDocs([bare], 'owner/repo', 'origin/main'), {});
  });

  test('the branch is the default branch without its remote', async () => {
    assert.equal((await collectDesignDocs([corpus], 'owner/repo', 'origin/trunk'))['0009']?.url, 'https://github.com/owner/repo/blob/trunk/llp/0009-task-board.plan.md');
    assert.equal((await collectDesignDocs([corpus], 'owner/repo', 'main'))['0009']?.url, `${BLOB}/0009-task-board.plan.md`);
  });

  describe('in several checkouts of the repo', () => {
    const board = checkoutWith('board', { '0009-task-board.plan.md': '# LLP 0009: Board copy\n' });
    const newer = checkoutWith('newer', {
      '0002-test-suite.rfc.md': '# LLP 0002: Test suite\n',
      '0009-task-board.plan.md': '# LLP 0009: Newer copy\n',
    });
    const missing = path.join(dir, 'not-on-this-machine');

    test('a document missing from the first checkout is found in a later one, linked on the repo', async () => {
      assert.deepEqual((await collectDesignDocs([board, missing, newer], 'owner/repo', 'origin/main'))['0002'], { title: 'Test suite', url: `${BLOB}/0002-test-suite.rfc.md` });
    });

    test("the first checkout's document wins over a later one's", async () => {
      assert.equal((await collectDesignDocs([board, newer], 'owner/repo', 'origin/main'))['0009']?.title, 'Board copy');
    });

    test('the first of the later checkouts that has the document wins', async () => {
      const older = checkoutWith('older', { '0002-test-suite.rfc.md': '# LLP 0002: Older test suite\n' });
      assert.equal((await collectDesignDocs([board, older, newer], 'owner/repo', 'origin/main'))['0002']?.title, 'Older test suite');
    });

    test('a checkout that does not exist is skipped', async () => {
      assert.deepEqual(await collectDesignDocs([board, missing], 'owner/repo', 'origin/main'), { '0009': { title: 'Board copy', url: `${BLOB}/0009-task-board.plan.md` } });
    });
  });
});

test("githubPrArgs asks GitHub for every PR of the repo, with each one's number, state, draft flag and branch", () => {
  const args = githubPrArgs('owner/repo');
  assert.deepEqual(args.slice(0, 4), ['pr', 'list', '--repo', 'owner/repo']);
  assert.equal(args[args.indexOf('--state') + 1], 'all');
  assert.deepEqual(args[args.indexOf('--json') + 1]?.split(',').sort(), ['headRefName', 'isDraft', 'number', 'state']);
});

describe('localBoardSources', () => {
  /** A gh on PATH that prints the PR list held in `prs.json` and counts its runs in `gh-runs`; it fails while `prs.json` is missing. */
  function fakeGh(t: TestContext): { env: NodeJS.ProcessEnv; runs: () => number; setPrs: (prs: unknown[] | undefined) => void } {
    const h = home(t);
    const bin = path.join(h, 'fake-bin');
    write(bin, 'gh', `#!/bin/sh\necho run >> "${h}/gh-runs"\ncat "${h}/prs.json" || exit 1\n`);
    chmodSync(path.join(bin, 'gh'), 0o755);
    return {
      env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}` },
      runs: () => {
        try {
          return readFileSync(path.join(h, 'gh-runs'), 'utf8').split('\n').filter(Boolean).length;
        } catch {
          return 0;
        }
      },
      setPrs: (prs) => (prs === undefined ? rmSync(path.join(h, 'prs.json'), { force: true }) : writeFileSync(path.join(h, 'prs.json'), JSON.stringify(prs))),
    };
  }
  const REPO = 'github.com/me/app';
  const pr = (number: number) => ({ number, state: 'OPEN', isDraft: false, headRefName: `branch-${number}` });
  const read = (sources: ReturnType<typeof localBoardSources>, refreshPrList: boolean) => sources(REPO, [], { signal: new AbortController().signal, refreshPrList });

  test('lists the PRs of a repo once, then reuses that list until asked to refresh it', async (t) => {
    const gh = fakeGh(t);
    gh.setPrs([pr(1)]);
    const sources = localBoardSources(gh.env);
    assert.deepEqual((await read(sources, false)).prList, [pr(1)], 'the first read lists the PRs');
    gh.setPrs([pr(1), pr(2)]);
    assert.deepEqual((await read(sources, false)).prList, [pr(1)], 'a later read reuses the list');
    assert.equal(gh.runs(), 1);
    assert.deepEqual((await read(sources, true)).prList, [pr(1), pr(2)], 'a refresh lists them again');
    assert.equal(gh.runs(), 2);
  });

  test('a PR list that fails is not listed again until a refresh', async (t) => {
    const gh = fakeGh(t);
    const sources = localBoardSources(gh.env);
    assert.equal((await read(sources, false)).prList, undefined);
    assert.equal((await read(sources, false)).prList, undefined);
    assert.equal(gh.runs(), 1);
    gh.setPrs([pr(1)]);
    assert.deepEqual((await read(sources, true)).prList, [pr(1)]);
    assert.equal(gh.runs(), 2);
  });

  test("leaves out the worktree of a task that is elsewhere, another machine's, and reads the same worktree of a task here", async (t) => {
    const { worktree } = repoWithWorktree(t);
    write(worktree, 'a.txt', 'changed\n');
    const sources = localBoardSources(process.env);
    const row = { slug: 'one', repo: 'local/app', status: 'active', worktree, branch: 'task', labels: [], updated: '', goal: '', next: '', current: null };
    const readRows = (rows: BoardRow[]) => sources('local/app', rows, { signal: new AbortController().signal, refreshPrList: false });
    assert.equal((await readRows([{ ...row, elsewhere: true }])).worktrees, undefined);
    assert.deepEqual(Object.keys((await readRows([row])).worktrees ?? {}), [worktree]);
  });

  test('a refresh that fails keeps the list from before', async (t) => {
    const gh = fakeGh(t);
    gh.setPrs([pr(1)]);
    const sources = localBoardSources(gh.env);
    await read(sources, false);
    gh.setPrs(undefined);
    assert.deepEqual((await read(sources, true)).prList, [pr(1)]);
    assert.equal(gh.runs(), 2);
  });
});
