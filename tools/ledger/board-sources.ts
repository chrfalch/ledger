import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { githubSlugOf, type BoardRow, type RepoSources, type WorktreeChanges } from './board.js';
import { byCodeUnit } from './store.js';

/**
 * What `ledger serve` builds the board of `repo` from, given the rows of that repo; stops once `signal` aborts. The PR list
 * of the repo is read again only with `refreshPrList`, on serve's PR timer; other reads may reuse the one read before.
 */
export type BoardSources = (repo: string, rows: BoardRow[], read: { signal: AbortSignal; refreshPrList: boolean }) => Promise<RepoSources>;

type Run = { env?: NodeJS.ProcessEnv; signal?: AbortSignal };
type ChangedFile = WorktreeChanges['files'][number];

/** A git or gh that hangs would hold back every later board, and with it the task list sent beside the boards. */
const TIMEOUT_MS = 30_000;
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
const DOC_NAME = /^(\d{4}(?:\.\d{3})*)-[a-z0-9-]+\.[a-z]+\.md$/;
const FENCE = /^\s*(```|~~~)/;
const TITLE = /^#\s+(.+?)\s*#*$/;

function exec(command: string, args: string[], { env, signal }: Run = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(command, args, { env, signal, timeout: TIMEOUT_MS, maxBuffer: MAX_OUTPUT_BYTES, encoding: 'utf8' }, (error, stdout, stderr) => {
      if (error) reject(new Error(stderr.trim() || error.message));
      else resolve(stdout);
    });
  });
}

const git = (folder: string, args: string[], run?: Run): Promise<string> => exec('git', ['-C', folder, ...args], run);

const isSkipped = (file: string): boolean => file.startsWith('.claude/');

/** The files of a `git diff -U0` patch, with their status and the lines added and removed. */
function patchFiles(patch: string): ChangedFile[] {
  const files: ChangedFile[] = [];
  let file: ChangedFile | undefined;
  let inHunk = false;
  const after = (line: string, prefix: string): string => line.slice(prefix.length).replace(/\t$/, '');
  for (const line of patch.split('\n')) {
    if (line.startsWith('diff --git ')) {
      file = { path: /^diff --git a\/.* b\/(.*)$/.exec(line)?.[1] ?? '', status: 'modified', added: 0, removed: 0 };
      files.push(file);
      inHunk = false;
    } else if (file === undefined) {
      continue;
    } else if (line.startsWith('@@ ')) {
      inHunk = true;
    } else if (inHunk) {
      if (line.startsWith('+')) file.added += 1;
      else if (line.startsWith('-')) file.removed += 1;
    } else if (line.startsWith('new file mode')) {
      file.status = 'added';
    } else if (line.startsWith('deleted file mode')) {
      file.status = 'deleted';
    } else if (line.startsWith('rename from ')) {
      file.status = 'renamed';
    } else if (line.startsWith('rename to ')) {
      file.path = after(line, 'rename to ');
    } else if (line.startsWith('+++ b/')) {
      file.path = after(line, '+++ b/');
    }
  }
  return files;
}

const nulList = (text: string): string[] => text.split('\0').filter((file) => file !== '' && !isSkipped(file));

async function untrackedFile(worktree: string, file: string): Promise<ChangedFile[]> {
  const full = path.join(worktree, file);
  // git lists a symbolic link to a folder, such as a linked node_modules, as a file.
  if (!(await stat(full)).isFile()) return [];
  const text = await readFile(full, 'utf8');
  const lines = text === '' ? 0 : text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
  return [{ path: file, status: 'added', added: lines, removed: 0 }];
}

/**
 * The files the worktree changed against its merge base with `base`, committed or not, untracked ones too, and whether it
 * has changes not yet committed; .claude/ is left out of both. A worktree with no merge base keeps whether it is dirty, with no
 * files. Null for a worktree that is not on disk.
 */
export async function collectWorktree(worktree: string, base: string, run: Run = {}): Promise<WorktreeChanges | null> {
  if (!existsSync(worktree)) return null;
  const [changed, untracked, mergeBase] = await Promise.all([
    git(worktree, ['diff', '--name-only', '-z', 'HEAD'], run),
    git(worktree, ['ls-files', '--others', '--exclude-standard', '-z'], run),
    git(worktree, ['merge-base', 'HEAD', base], run).then(
      (out) => out.trim(),
      () => undefined,
    ),
  ]);
  const untrackedFiles = nulList(untracked);
  const dirty = nulList(changed).length + untrackedFiles.length > 0;
  if (mergeBase === undefined) return { path: worktree, dirty, files: [], added: 0, removed: 0 };
  const patch = await git(worktree, ['-c', 'core.quotePath=false', 'diff', '-U0', '--no-color', '--no-ext-diff', '--no-textconv', '-M', '--src-prefix=a/', '--dst-prefix=b/', mergeBase], run);
  const tracked = patchFiles(patch).filter((file) => !isSkipped(file.path));
  const added = (await Promise.all(untrackedFiles.map((file) => untrackedFile(worktree, file)))).flat();
  const files = [...tracked, ...added].sort((a, b) => byCodeUnit(a.path, b.path));
  return { path: worktree, dirty, files, added: files.reduce((sum, file) => sum + file.added, 0), removed: files.reduce((sum, file) => sum + file.removed, 0) };
}

/** A document's title: its first `#` heading outside a code fence, without its `LLP <number>:`. */
function titleOf(text: string): string | undefined {
  let inFence = false;
  for (const line of text.split('\n')) {
    if (FENCE.test(line)) inFence = !inFence;
    const heading = inFence ? null : TITLE.exec(line);
    if (heading) return heading[1].replace(/^LLP [\d.]+:\s*/, '');
  }
  return undefined;
}

async function documentNames(llp: string): Promise<string[]> {
  try {
    return (await readdir(llp)).filter((name) => DOC_NAME.test(name)).sort(byCodeUnit);
  } catch {
    return [];
  }
}

/**
 * The LLP documents in the llp/ folders of the repo's `checkouts`, by number, each with its title and its GitHub address at
 * `defaultBranch` without its remote. The first checkout that has a number wins: a checkout that is behind lacks newer
 * documents, which a later one may have.
 */
export async function collectDesignDocs(checkouts: string[], repoSlug: string, defaultBranch: string): Promise<Record<string, { title: string; url: string }>> {
  const blob = `https://github.com/${repoSlug}/blob/${defaultBranch.replace(/^origin\//, '')}/llp`;
  const documents: Record<string, { title: string; url: string }> = {};
  for (const llp of checkouts.map((checkout) => path.join(checkout, 'llp'))) {
    for (const name of await documentNames(llp)) {
      const number = DOC_NAME.exec(name)?.[1];
      if (number === undefined || number in documents) continue;
      documents[number] = { title: titleOf(await readFile(path.join(llp, name), 'utf8')) ?? name, url: `${blob}/${name}` };
    }
  }
  return documents;
}

/** gh pr list of every PR of the repo `repoSlug`, "owner/name", newest first, with what the board reads of each. */
export const githubPrArgs = (repoSlug: string): string[] => ['pr', 'list', '--repo', repoSlug, '--state', 'all', '--limit', '1000', '--json', 'number,state,isDraft,headRefName'];

const isGithubPr = (pr: unknown): pr is NonNullable<RepoSources['prList']>[number] => {
  if (typeof pr !== 'object' || pr === null) return false;
  const { number, state, isDraft, headRefName } = pr as Record<string, unknown>;
  return typeof number === 'number' && typeof state === 'string' && typeof isDraft === 'boolean' && typeof headRefName === 'string';
};

async function listPrs(repoSlug: string, run: Run): Promise<RepoSources['prList']> {
  const listed: unknown = JSON.parse(await exec('gh', githubPrArgs(repoSlug), run));
  if (!Array.isArray(listed)) throw new Error('gh pr list printed no list.');
  return listed.filter(isGithubPr);
}

async function defaultBranchOf(checkout: string | undefined, run: Run): Promise<string> {
  if (checkout === undefined) return 'main';
  const head = await git(checkout, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], run).catch(() => '');
  return head.trim() || 'main';
}

const orUndefined = <T>(work: Promise<T>): Promise<T | undefined> => work.catch(() => undefined);

/**
 * The sources `ledger serve` builds each board from, read from this machine with `env`: the default branch of the repo's first
 * checkout here, the gh pr list of a GitHub repo, held from its first read, failed or not, until a refresh, the changes of each live task's
 * worktree here, and the LLP documents of the repo's checkouts. A source that fails is left out, so the board has less, and no
 * other repo's board is touched; a PR list that fails to refresh keeps the one held.
 */
export function localBoardSources(env: NodeJS.ProcessEnv): BoardSources {
  const prLists = new Map<string, RepoSources['prList']>();
  const prListOf = async (slug: string, refresh: boolean, run: Run): Promise<RepoSources['prList']> => {
    if (refresh || !prLists.has(slug)) {
      const listed = await orUndefined(listPrs(slug, run));
      if (listed !== undefined || !prLists.has(slug)) prLists.set(slug, listed);
    }
    return prLists.get(slug);
  };
  return async (repo, rows, { signal, refreshPrList }) => {
    const run = { env, signal };
    const checkouts = [...new Set(rows.flatMap((row) => row.main ?? []))].filter((checkout) => existsSync(checkout));
    const defaultBranch = await defaultBranchOf(checkouts[0], run);
    const slug = githubSlugOf(repo);
    const worktrees = [...new Set(rows.flatMap((row) => (row.status === 'retired' || row.elsewhere ? [] : (row.worktree ?? []))))];
    const [prList, changes, designDocs] = await Promise.all([
      slug === undefined ? undefined : prListOf(slug, refreshPrList, run),
      Promise.all(worktrees.map((worktree) => orUndefined(collectWorktree(worktree, defaultBranch, run)))),
      slug === undefined ? undefined : orUndefined(collectDesignDocs(checkouts, slug, defaultBranch)),
    ]);
    const collected = changes.flatMap((change) => (change ? [[change.path, change] as const] : []));
    return {
      defaultBranch,
      ...(prList === undefined ? {} : { prList }),
      ...(collected.length === 0 ? {} : { worktrees: Object.fromEntries(collected) }),
      ...(designDocs === undefined ? {} : { designDocs }),
    };
  };
}
