import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { GitRunner } from '../../tools/ledger/git.js';

/** One checkout: its branch, or its commit on a detached HEAD, and its `git status --porcelain --ignored` lines in git's order. */
export type FakeCheckout = { branch?: string; head?: string; status?: string[] };

/**
 * A linked worktree at `path`, where git has it. `locked` as after `git worktree lock`: git keeps the worktree on a
 * forced remove and on prune. `moved` is the folder it was moved to on disk, where git finds it from inside while it
 * lists it at `path`, until `git worktree repair` there makes that its path.
 */
export type FakeWorktree = FakeCheckout & { path: string; locked?: boolean; moved?: string };

/**
 * `files` are all the files the commit has, as paths from the top of the repo; `contents` the text of those a new
 * worktree of the commit has on disk, as git writes them there. The fake writes no other file.
 */
export type FakeCommit = { subject: string; date: string; parent?: string; files?: string[]; contents?: Record<string, string> };

export type FakeRemote = { url: string; branches: Record<string, string> };

/** A repository with the fields of its main checkout. Refs have full names, such as refs/heads/main, and each names a declared commit. */
export type FakeRepo = FakeCheckout & {
  originHead?: string;
  remotes?: Record<string, FakeRemote>;
  refs?: Record<string, string>;
  commits?: Record<string, FakeCommit>;
  worktrees?: FakeWorktree[];
};

/**
 * A repository at an address, which a clone copies: the branch a clone checks out, every branch, and their commits. It is
 * also the remote of each repo whose remote has its address, so a push from one repo is what a fetch in another gets.
 */
export type FakeServer = { head: string; branches: Record<string, string>; commits: Record<string, FakeCommit> };

/** Repositories keyed by main checkout, folders that are in no repository, and repositories to clone keyed by address. */
export type FakeGitState = { repos: Record<string, FakeRepo>; outside?: string[]; servers?: Record<string, FakeServer> };

/** `calls` holds each command as its folder followed by its arguments; `state` is a copy of the declared state, which commands change. */
export type FakeGit = { runner: GitRunner; calls: string[][]; state: FakeGitState };

type Answer = ReturnType<GitRunner>;

/** The checkout at `root` of the repo at `main` that holds the folder a command runs in. */
type Here = { main: string; repo: FakeRepo; root: string; checkout: FakeCheckout; state: FakeGitState };

type Command = { usage: string; answer: (here: Here, ...values: string[]) => Answer; outside?: (state: FakeGitState, ...values: string[]) => Answer };

const done = (stdout = ''): Answer => ({ ok: true, stdout, stderr: '' });
const failed = (stderr = ''): Answer => ({ ok: false, stdout: '', stderr });
const lines = (entries: string[]): string => entries.map((entry) => `${entry}\n`).join('');
const notARepo = (): Answer => failed('fatal: not a git repository (or any of the parent directories): .git');

function gap(reason: string): never {
  throw new Error(reason);
}

const checkouts = (main: string, repo: FakeRepo): [root: string, checkout: FakeCheckout][] => [[main, repo], ...(repo.worktrees ?? []).map((worktree): [string, FakeCheckout] => [worktree.path, worktree])];

/** The deepest declared checkout or outside folder that holds `folder`, as git finds the checkout from the folder up. */
function placeOf(state: FakeGitState, folder: string): Here | 'outside' | undefined {
  const target = path.resolve(folder);
  const candidates: [string, Here | 'outside'][] = [
    ...Object.entries(state.repos).flatMap(([main, repo]): [string, Here][] => [
      [main, { main, repo, root: main, checkout: repo, state }],
      ...(repo.worktrees ?? []).map((worktree): [string, Here] => {
        const root = worktree.moved ?? worktree.path;
        return [root, { main, repo, root, checkout: worktree, state }];
      }),
    ]),
    ...(state.outside ?? []).map((outside): [string, 'outside'] => [outside, 'outside']),
  ];
  return candidates.filter(([at]) => target === at || target.startsWith(at + path.sep)).sort(([a], [b]) => b.length - a.length)[0]?.[1];
}

const refsOf = (repo: FakeRepo): Record<string, string> => (repo.refs ??= {});

const headOf = ({ repo, checkout }: Here): string | undefined => (checkout.branch === undefined ? checkout.head : repo.refs?.[`refs/heads/${checkout.branch}`]);

function commitAt({ repo }: Here, sha: string): FakeCommit {
  return repo.commits?.[sha] ?? gap(`the state declares no commit ${sha}`);
}

/** The commit `name` names, in the order gitrevisions(7) looks a name up. */
function resolve(here: Here, name: string): string | undefined {
  if (name === 'HEAD') return headOf(here);
  const refs = here.repo.refs ?? {};
  const ref = [name, `refs/${name}`, `refs/tags/${name}`, `refs/heads/${name}`, `refs/remotes/${name}`].find((candidate) => refs[candidate] !== undefined);
  const sha = ref === undefined ? abbreviated(here, name) : refs[ref];
  if (sha !== undefined) commitAt(here, sha);
  return sha;
}

function abbreviated({ repo }: Here, name: string): string | undefined {
  if (!/^[0-9a-f]{4,40}$/.test(name)) return undefined;
  const matches = Object.keys(repo.commits ?? {}).filter((sha) => sha.startsWith(name));
  return matches.length === 1 ? matches[0] : undefined;
}

/** `sha` and every commit before it. */
function history(here: Here, sha: string): string[] {
  const shas: string[] = [];
  for (let at: string | undefined = sha; at !== undefined; at = commitAt(here, at).parent) shas.push(at);
  return shas;
}

function onCommit(here: Here, name: string, answer: (sha: string, commit: FakeCommit) => Answer): Answer {
  const sha = resolve(here, name);
  return sha === undefined ? failed(`fatal: ambiguous argument '${name}': unknown revision or path not in the working tree.`) : answer(sha, commitAt(here, sha));
}

const linkedAt = (here: Here, folder: string): FakeWorktree | undefined => here.repo.worktrees?.find((worktree) => worktree.path === path.resolve(here.root, folder));

const holderOf = (here: Here, branch: string): string | undefined => checkouts(here.main, here.repo).find(([, checkout]) => checkout.branch === branch)?.[0];

/** The rules of git check-ref-format for `refs/heads/<name>`: no control character, space or any of ~^:?*[\, no .., @{ or //, no end in / or ., and no part that starts with . or ends with .lock. */
const INVALID_REF = /[\x00-\x20\x7f~^:?*[\\]|\.\.|@\{|\/\/|\/$|\.$|(^|\/)\.|\.lock(\/|$)/;

const isBranchName = (name: string): boolean => !name.startsWith('-') && name !== 'HEAD' && !INVALID_REF.test(`refs/heads/${name}`);

const checkBranchName = (name: string): Answer => (isBranchName(name) ? done(`${name}\n`) : failed(`fatal: '${name}' is not a valid branch name`));

const gitFolderOf = (main: string, worktree: string): string => path.join(main, '.git/worktrees', path.basename(worktree));

function addWorktree(here: Here, branch: string, folder: string, start: string): Answer {
  const at = path.resolve(here.root, folder);
  if (!isBranchName(branch)) return checkBranchName(branch);
  if (refsOf(here.repo)[`refs/heads/${branch}`] !== undefined) return failed(`fatal: a branch named '${branch}' already exists`);
  if (checkouts(here.main, here.repo).some(([root]) => root === at)) return failed(`fatal: '${at}' already exists`);
  const sha = resolve(here, start);
  if (sha === undefined) return failed(`fatal: invalid reference: ${start}`);
  refsOf(here.repo)[`refs/heads/${branch}`] = sha;
  return attach(here, { path: at, branch }, sha);
}

/** Adds `worktree` of the commit `sha` to the repo, with its folder, the .git file there, the files of the commit and its git folder, as git makes them. */
function attach(here: Here, worktree: FakeWorktree, sha: string): Answer {
  (here.repo.worktrees ??= []).push(worktree);
  const gitFolder = gitFolderOf(here.main, worktree.path);
  mkdirSync(gitFolder, { recursive: true });
  mkdirSync(worktree.path, { recursive: true });
  writeFileSync(path.join(worktree.path, '.git'), `gitdir: ${gitFolder}\n`);
  for (const [file, text] of Object.entries(commitAt(here, sha).contents ?? {})) {
    mkdirSync(path.dirname(path.join(worktree.path, file)), { recursive: true });
    writeFileSync(path.join(worktree.path, file), text);
  }
  return done();
}

/** `git worktree add <folder> <name>`: the branch `name` checked out there, which `force` lets two worktrees share, or else the commit `name` names on a detached HEAD. */
function checkoutWorktree(here: Here, folder: string, name: string, force: boolean): Answer {
  const at = path.resolve(here.root, folder);
  const refs = refsOf(here.repo);
  const branch = refs[`refs/heads/${name}`];
  // As git: an unknown name fails before the folder is checked, a taken folder before a branch held elsewhere.
  if (branch === undefined && Object.keys(refs).some((ref) => ref.startsWith('refs/remotes/') && ref.endsWith(`/${name}`))) gap(`the fake makes no branch ${name} from a remote branch of that name, as git does`);
  const sha = branch ?? resolve(here, name);
  if (sha === undefined) return failed(`fatal: invalid reference: ${name}`);
  if (checkouts(here.main, here.repo).some(([root]) => root === at)) return failed(`fatal: '${at}' already exists`);
  if (branch === undefined) return attach(here, { path: at, head: sha }, sha);
  const holder = holderOf(here, name);
  if (holder !== undefined && !force) return failed(`fatal: '${name}' is already used by worktree at '${holder}'`);
  return attach(here, { path: at, branch: name }, branch);
}

function removeWorktree(here: Here, folder: string, force: boolean): Answer {
  if (path.resolve(here.root, folder) === here.main) return failed(`fatal: '${folder}' is a main working tree`);
  const worktree = linkedAt(here, folder);
  if (worktree === undefined) return failed(`fatal: '${folder}' is not a working tree`);
  if (worktree.locked) return failed("fatal: cannot remove a locked working tree;\nuse 'remove -f -f' to override or unlock first");
  // As git, ignored files do not keep a worktree, untracked ones do.
  if (!force && (worktree.status ?? []).some((entry) => !entry.startsWith('!! '))) return failed(`fatal: '${folder}' contains modified or untracked files, use --force to delete it`);
  here.repo.worktrees = here.repo.worktrees?.filter((other) => other !== worktree);
  rmSync(worktree.path, { recursive: true, force: true });
  rmSync(gitFolderOf(here.main, worktree.path), { recursive: true, force: true });
  return done();
}

function deleteBranch(here: Here, branch: string): Answer {
  const holder = holderOf(here, branch);
  if (holder !== undefined) return failed(`error: cannot delete branch '${branch}' used by worktree at '${holder}'`);
  const refs = refsOf(here.repo);
  if (refs[`refs/heads/${branch}`] === undefined) return failed(`error: branch '${branch}' not found`);
  delete refs[`refs/heads/${branch}`];
  return done();
}

function listWorktrees(here: Here): Answer {
  const blocks = checkouts(here.main, here.repo).map(([root, checkout]) => {
    const head = headOf({ ...here, root, checkout }) ?? gap(`the state declares no commit for the checkout ${root}`);
    const locked = 'locked' in checkout && checkout.locked === true ? ['locked'] : [];
    return lines([`worktree ${root}`, `HEAD ${head}`, checkout.branch === undefined ? 'detached' : `branch refs/heads/${checkout.branch}`, ...locked]);
  });
  return done(blocks.join('\n'));
}

/** The server declared at `url`, or at <url>.git, as git finds a repository at either address. */
function serverAt(state: FakeGitState, url: string): FakeServer | undefined {
  return state.servers?.[url] ?? state.servers?.[`${url}.git`];
}

/** The branches of the remote `remote`: its server's when one is declared at its address, else the remote's own. */
function remoteBranches(here: Here, remote: string): { branches: Record<string, string>; server?: FakeServer } | undefined {
  const from = here.repo.remotes?.[remote];
  if (from === undefined) return undefined;
  const server = serverAt(here.state, from.url);
  return server === undefined ? { branches: from.branches } : { branches: server.branches, server };
}

function fetch(here: Here, remote: string, refspec: string): Answer {
  const from = remoteBranches(here, remote);
  if (from === undefined) return failed(`fatal: '${remote}' does not appear to be a git repository`);
  const [, branch, into] = /^\+refs\/heads\/(.+):(refs\/remotes\/.+)$/.exec(refspec) ?? gap(`the fake fetches only +refs/heads/<branch>:refs/remotes/<remote>/<branch>`);
  const sha = from.branches[branch];
  if (sha === undefined) return failed(`fatal: couldn't find remote ref refs/heads/${branch}`);
  if (from.server !== undefined) here.repo.commits = { ...from.server.commits, ...here.repo.commits };
  refsOf(here.repo)[into] = sha;
  return done();
}

/** A push of `branch` to the same branch of `remote`, which also moves <remote>/<branch> here; refused unless it fast-forwards. */
function push(here: Here, remote: string, refspec: string): Answer {
  const [, branch, target] = /^refs\/heads\/(.+):refs\/heads\/(.+)$/.exec(refspec) ?? gap('the fake pushes only refs/heads/<branch>:refs/heads/<branch>');
  if (branch !== target) gap('the fake pushes a branch only to the branch of its name');
  const to = remoteBranches(here, remote);
  if (to === undefined) return failed(`fatal: '${remote}' does not appear to be a git repository`);
  const sha = refsOf(here.repo)[`refs/heads/${branch}`];
  if (sha === undefined) return failed(`error: src refspec refs/heads/${branch} does not match any`);
  const before = to.branches[branch];
  if (before !== undefined && !history(here, sha).includes(before)) return failed(`! [rejected]        ${branch} -> ${branch} (non-fast-forward)`);
  if (to.server !== undefined) for (const each of history(here, sha)) to.server.commits[each] ??= commitAt(here, each);
  to.branches[branch] = sha;
  refsOf(here.repo)[`refs/remotes/${remote}/${branch}`] = sha;
  return done();
}

/** Whether `ancestor` is in the history of `descendant`; it fails, as git does, also when either names no commit. */
function isAncestor(here: Here, ancestor: string, descendant: string): Answer {
  const [from, to] = [resolve(here, ancestor), resolve(here, descendant)];
  if (from === undefined || to === undefined) return failed(`fatal: Not a valid commit name ${from === undefined ? ancestor : descendant}`);
  return history(here, to).includes(from) ? done() : failed();
}

function fastForward(here: Here, ref: string): Answer {
  const target = resolve(here, ref);
  if (target === undefined) return failed(`merge: ${ref} - not something we can merge`);
  const head = headOf(here);
  if (head !== undefined && history(here, head).includes(target)) return done();
  if (head !== undefined && !history(here, target).includes(head)) return failed('fatal: Not possible to fast-forward, aborting.');
  if (here.checkout.branch === undefined) here.checkout.head = target;
  else refsOf(here.repo)[`refs/heads/${here.checkout.branch}`] = target;
  return done();
}

function countAhead(here: Here, range: string): Answer {
  const [base, head] = range.split('..');
  if (head === undefined) gap('the fake counts only a range <base>..<head>');
  return onCommit(here, base, (from) => onCommit(here, head, (to) => {
    const before = new Set(history(here, from));
    return done(`${history(here, to).filter((sha) => !before.has(sha)).length}\n`);
  }));
}

const status = ({ checkout }: Here, ignored: boolean): Answer => done(lines((checkout.status ?? []).filter((entry) => ignored || !entry.startsWith('!! '))));

function repairWorktree(here: Here, folder: string): Answer {
  const at = path.resolve(here.root, folder);
  const moved = here.repo.worktrees?.find((worktree) => worktree.moved === at);
  if (moved !== undefined) {
    if (lostGitFolder(at) !== undefined) writeFileSync(path.join(at, '.git'), `gitdir: ${gitFolderOf(here.main, moved.path)}\n`);
    moved.path = at;
    delete moved.moved;
  }
  if (!checkouts(here.main, here.repo).some(([root]) => root === at)) return failed(`error: ${at}: .git is not a file`);
  return existsSync(at) ? done() : failed(`error: ${at}: not a valid directory`);
}

function pruneWorktrees(here: Here): Answer {
  here.repo.worktrees = here.repo.worktrees?.filter((worktree) => worktree.locked || existsSync(worktree.path));
  return done();
}

function lockWorktree(here: Here, folder: string, locked: boolean): Answer {
  const worktree = linkedAt(here, folder);
  if (worktree === undefined) return failed(`fatal: '${folder}' is not a working tree`);
  if (locked && worktree.locked) return failed(`fatal: '${folder}' is already locked`);
  if (!locked && !worktree.locked) return failed(`fatal: '${folder}' is not locked`);
  worktree.locked = locked || undefined;
  return done();
}

function deleteRef(here: Here, ref: string, expected: string): Answer {
  const refs = refsOf(here.repo);
  const current = refs[ref];
  if (current === undefined) return failed(`error: unable to resolve reference '${ref}'`);
  if (current !== resolve(here, expected)) return failed(`error: cannot lock ref '${ref}': is at ${current} but expected ${expected}`);
  delete refs[ref];
  return done();
}

/**
 * A clone of the server at `url` into `folder`, as its own repository with `url` as origin; it fails as git does for an
 * unknown address or a folder with files in it. As git, it finds the server of <url>.git at <url> too.
 */
function clone(state: FakeGitState, url: string, folder: string): Answer {
  const server = serverAt(state, url);
  if (server === undefined) return failed(`fatal: repository '${url}' does not exist`);
  if (existsSync(folder) && readdirSync(folder).length > 0) return failed(`fatal: destination path '${folder}' already exists and is not an empty directory.`);
  const tracking = Object.fromEntries(Object.entries(server.branches).map(([branch, sha]) => [`refs/remotes/origin/${branch}`, sha]));
  state.repos[path.resolve(folder)] = {
    branch: server.head,
    originHead: `origin/${server.head}`,
    remotes: { origin: { url, branches: { ...server.branches } } },
    refs: { [`refs/heads/${server.head}`]: server.branches[server.head], ...tracking },
    commits: structuredClone(server.commits),
  };
  mkdirSync(path.join(folder, '.git/info'), { recursive: true });
  return done();
}

const COMMANDS: Command[] = [
  { usage: 'rev-parse --path-format=absolute --git-common-dir', answer: ({ main }) => done(`${path.join(main, '.git')}\n`) },
  ...['rev-parse --absolute-git-dir', 'rev-parse --path-format=absolute --git-dir'].map((usage) => ({
    usage,
    answer: ({ main, root }: Here) => done(`${root === main ? path.join(main, '.git') : gitFolderOf(main, root)}\n`),
  })),
  { usage: 'rev-parse --show-toplevel', answer: ({ root }) => done(`${root}\n`) },
  { usage: 'branch --show-current', answer: ({ checkout }) => done(checkout.branch === undefined ? '' : `${checkout.branch}\n`) },
  {
    usage: 'cat-file -e *',
    answer: (here, object) => {
      const [, name, file] = /^([^:]*):(.*)$/.exec(object) ?? gap('the fake tells only whether <commit>:<file> exists');
      const sha = resolve(here, name);
      return sha !== undefined && commitAt(here, sha).files?.includes(file) ? done() : failed(`fatal: path '${file}' does not exist in '${name}'`);
    },
  },
  {
    usage: 'rev-parse --quiet --verify *',
    answer: (here, name) => {
      const sha = resolve(here, name.replace(/\^\{commit\}$/, ''));
      return sha === undefined ? failed() : done(`${sha}\n`);
    },
  },
  { usage: 'rev-parse --short *', answer: (here, name) => onCommit(here, name, (sha) => done(`${sha.slice(0, 7)}\n`)) },
  { usage: 'log -1 --format=%s *', answer: (here, name) => onCommit(here, name, (_, commit) => done(`${commit.subject}\n`)) },
  { usage: 'log -1 --format=%cs', answer: (here) => onCommit(here, 'HEAD', (_, commit) => done(`${commit.date}\n`)) },
  { usage: 'remote -v', answer: ({ repo }) => done(lines(Object.entries(repo.remotes ?? {}).flatMap(([name, { url }]) => [`${name}\t${url} (fetch)`, `${name}\t${url} (push)`]))) },
  { usage: 'symbolic-ref --quiet --short refs/remotes/origin/HEAD', answer: ({ repo }) => (repo.originHead === undefined ? failed() : done(`${repo.originHead}\n`)) },
  { usage: 'show-ref --verify --quiet *', answer: ({ repo }, ref) => (repo.refs?.[ref] === undefined ? failed() : done()) },
  { usage: 'check-ref-format --branch *', answer: (_, name) => checkBranchName(name), outside: (_, name) => checkBranchName(name) },
  { usage: 'worktree add --quiet -b * * *', answer: addWorktree },
  { usage: 'worktree add --quiet * *', answer: (here, folder, name) => checkoutWorktree(here, folder, name, false) },
  { usage: 'worktree add --quiet -f * *', answer: (here, folder, name) => checkoutWorktree(here, folder, name, true) },
  { usage: 'worktree remove *', answer: (here, folder) => removeWorktree(here, folder, false) },
  { usage: 'worktree remove --force *', answer: (here, folder) => removeWorktree(here, folder, true) },
  { usage: 'branch --quiet -D *', answer: deleteBranch },
  { usage: 'worktree list --porcelain', answer: listWorktrees },
  { usage: 'fetch --quiet --no-write-fetch-head * *', answer: fetch },
  { usage: 'push --quiet --set-upstream * *', answer: push },
  { usage: 'merge-base --is-ancestor * *', answer: isAncestor },
  { usage: 'merge --quiet --ff-only *', answer: fastForward },
  { usage: 'rev-list --count *', answer: countAhead },
  { usage: 'status --porcelain', answer: (here) => status(here, false) },
  { usage: 'status --porcelain --untracked-files=all', answer: (here) => status(here, false) },
  { usage: 'status --porcelain --ignored', answer: (here) => status(here, true) },
  { usage: 'status --porcelain -z --ignored', answer: ({ checkout }) => done((checkout.status ?? []).map((entry) => `${entry}\0`).join('')) },
  { usage: 'worktree repair *', answer: repairWorktree },
  { usage: 'worktree prune', answer: pruneWorktrees },
  { usage: 'worktree lock *', answer: (here, folder) => lockWorktree(here, folder, true) },
  { usage: 'worktree unlock *', answer: (here, folder) => lockWorktree(here, folder, false) },
  { usage: 'update-ref -d * *', answer: deleteRef },
  { usage: 'clone --quiet * *', answer: () => gap('the fake clones only into a folder outside every repository'), outside: clone },
  // The fake keeps no config, and git makes no branch section for a branch that tracks nothing.
  { usage: 'config --remove-section *', answer: (_, section) => failed(`fatal: no such section: ${section}`) },
];

/** The command `args` runs, and the arguments in the places its usage marks with *. */
function commandOf(args: string[]): [Command, string[]] | undefined {
  for (const command of COMMANDS) {
    const words = command.usage.split(' ');
    if (words.length === args.length && words.every((word, index) => word === '*' || word === args[index])) {
      return [command, args.filter((_, index) => words[index] === '*')];
    }
  }
  return undefined;
}

/**
 * The git folder that the .git file of the linked worktree at `root` names, when that folder is gone, as after its main
 * checkout moved: git then finds no repository there until worktree repair.
 */
function lostGitFolder(root: string): string | undefined {
  const file = path.join(root, '.git');
  if (!existsSync(file) || !statSync(file).isFile()) return undefined;
  const named = /^gitdir: (.*)$/m.exec(readFileSync(file, 'utf8'))?.[1];
  return named !== undefined && !existsSync(named) ? named : undefined;
}

/**
 * A git that answers from `state` and starts no process. A command or folder the state does not cover throws an error
 * that names both, so a gap fails the test that hit it rather than passing on a made-up answer. Worktree commands make
 * and remove the worktree's folder, as git does; only prune and repair, and the .git file of a linked worktree, which
 * git reads to find its repository, are read from the disk.
 */
export function fakeGit(declared: FakeGitState): FakeGit {
  const state = structuredClone(declared);
  const calls: string[][] = [];
  const runner: GitRunner = (folder, args) => {
    calls.push([folder, ...args]);
    try {
      const [command, values] = commandOf(args) ?? gap('the fake has no such command');
      const place = placeOf(state, folder) ?? gap('the state declares no such folder');
      if (place === 'outside') return (command.outside ?? notARepo)(state, ...values);
      const lost = place.root === place.main ? undefined : lostGitFolder(place.root);
      return lost === undefined ? command.answer(place, ...values) : failed(`fatal: not a git repository: ${lost}`);
    } catch (error) {
      throw new Error(`fake git cannot answer \`git ${args.join(' ')}\` in ${folder}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  return { runner, calls, state };
}
