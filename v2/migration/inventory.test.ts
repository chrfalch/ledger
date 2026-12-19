import { reconcileLocalFiles } from './reconcile.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { folderOf } from '../../tools/ledger/file-store.js';
import { parseRecord, recordJson } from '../../tools/ledger/record.js';
import { inventoryV1Fixture } from './inventory.js';

const REPO = 'github.com/example/app', OLD_REPO = 'github.com/example/legacy-app';
const git = (cwd: string, ...args: string[]): string => {
  const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env: { PATH: process.env.PATH ?? '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 't@example.test', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 't@example.test' } });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
};
const writeTask = (root: string, place: 'active' | 'backlog' | 'archive', repo: string, name: string, slug: string, opts: { loc?: string[]; notes?: string[]; mtimeSec?: number } = {}): void => {
  const dir = path.join(root, place, folderOf(repo)), file = path.join(dir, `${name}.json`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, recordJson(parseRecord([`# Task ledger — ${slug}`, '', '## Location', ...(opts.loc ?? []), '', '## Notes', ...(opts.notes ?? [])].join('\n'))));
  if (opts.mtimeSec !== undefined) utimesSync(file, opts.mtimeSec, opts.mtimeSec);
};

test('classifies archived outcomes, resolves aliases/precedence, and flags unresolved edges and cycles', (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'm1-inv-')), store = path.join(root, 'store');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(store, { recursive: true });
  writeFileSync(path.join(store, 'aliases.json'), JSON.stringify({ [OLD_REPO]: REPO }));
  writeTask(store, 'archive', REPO, '2026-12-01-done-dep', 'done-dep', { loc: ['- status: done 2026-12-01'] });
  writeTask(store, 'archive', REPO, '2026-12-02-abandoned-dep', 'abandoned-dep', { notes: ['2026-12-02 abandoned: superseded'] });
  writeTask(store, 'archive', REPO, '2026-12-03-legacy-dep', 'legacy-dep');
  writeTask(store, 'archive', REPO, '2026-12-04-conflict-dep', 'conflict-dep', { loc: ['- status: done 2026-12-04'], notes: ['2026-12-04 abandoned: reverted'] });
  writeTask(store, 'archive', REPO, '2026-12-01-prec', 'prec', { loc: ['- status: done 2026-12-01'] });
  writeTask(store, 'active', REPO, 'prec', 'prec', { loc: ['- host: alpha'] });
  writeTask(store, 'backlog', REPO, 'tied', 'tied', { mtimeSec: 1700000000 });
  writeTask(store, 'backlog', OLD_REPO, 'tied', 'tied', { mtimeSec: 1700000000 });
  writeTask(store, 'backlog', REPO, 'cyc-a', 'cyc-a', { loc: ['- depends on: cyc-b'] });
  writeTask(store, 'backlog', REPO, 'cyc-b', 'cyc-b', { loc: ['- depends on: cyc-a'] });
  writeTask(store, 'backlog', REPO, 'consumer', 'consumer', { loc: [`- depends on: done-dep@${OLD_REPO}, abandoned-dep, legacy-dep, conflict-dep, prec, tied, ghost`] });
  const inv = inventoryV1Fixture({ fixtureRoot: root, storeRoot: store, replicas: [] });
  const outcomeOf = (slug: string) => inv.tasks.find((x) => x.place === 'archive' && x.slug === slug)?.outcome;
  assert.deepEqual([outcomeOf('done-dep'), outcomeOf('abandoned-dep'), outcomeOf('legacy-dep'), outcomeOf('conflict-dep')], ['completed', 'abandoned', 'unknown', 'unknown']);
  const dep = (slug: string) => inv.dependencies.find((d) => d.consumerId.endsWith(':consumer') && d.originalRef.slug === slug)!;
  assert.deepEqual([dep('done-dep').satisfied, dep('done-dep').blocksAdmission], [true, false]);
  assert.deepEqual([dep('abandoned-dep').flag, dep('legacy-dep').flag, dep('conflict-dep').flag], ['archived-abandoned', 'archived-unknown', 'archived-unknown']);
  assert.equal(dep('prec').targetId, `active:${REPO}:prec`);
  assert.deepEqual([dep('tied').status, dep('tied').candidateIds?.length, dep('ghost').status], ['ambiguous', 2, 'missing']);
  assert.equal(inv.cycles.length, 1);
  assert.equal(inv.unconfirmedReplicas.some((r) => r.id === 'alpha'), true);
  assert.equal(inv.activationBlocked, true);
});

test('flags unconfirmed replicas read-only, confirms clean fixture, and blocks non-disposable paths', (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'm1-rep-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const remote = path.join(root, 'remote.git'), alpha = path.join(root, 'alpha'), former = path.join(root, 'former');
  mkdirSync(remote); git(remote, 'init', '--bare'); git(root, 'clone', remote, alpha);
  writeTask(alpha, 'archive', REPO, '2026-12-01-base', 'base', { loc: ['- status: done 2026-12-01'] });
  writeTask(alpha, 'backlog', REPO, 'seed', 'seed', { loc: ['- depends on: base'] });
  git(alpha, 'add', '.'); git(alpha, 'commit', '-m', 'seed'); git(alpha, 'push', 'origin', 'HEAD');
  const frozenTip = git(alpha, 'rev-parse', 'HEAD');
  const clean = inventoryV1Fixture({ fixtureRoot: root, storeRoot: alpha, remotePath: remote, replicas: [{ id: 'alpha', path: alpha, writerExcluded: true }] });
  assert.equal(clean.activationBlocked, false);
  assert.equal(clean.replicas[0].confirmed, true);
  assert.equal(clean.replicas[0].head, frozenTip);
  git(root, 'clone', remote, former);
  writeTask(former, 'backlog', REPO, 'unpushed', 'unpushed');
  git(former, 'add', '.'); git(former, 'commit', '-m', 'unpushed backlog');
  writeFileSync(path.join(former, 'dirty.txt'), 'local edit\n');
  writeFileSync(path.join(root, 'former-aliases.json'), JSON.stringify({ [OLD_REPO]: REPO }));
  mkdirSync(path.join(root, 'former-evidence'), { recursive: true });
  writeFileSync(path.join(root, 'former-evidence', 'proof.log'), 'local evidence');
  const inv = inventoryV1Fixture({
    fixtureRoot: root, storeRoot: alpha, remotePath: remote,
    replicas: [
      { id: 'alpha', path: alpha, writerExcluded: true },
      { id: 'former-owner', path: former, aliasesFile: path.join(root, 'former-aliases.json'), evidenceDir: path.join(root, 'former-evidence'), writerExcluded: false },
      { id: 'offline-host', available: false, writerExcluded: true },
    ],
  });
  const byId = (id: string) => inv.replicas.find((r) => r.id === id)!;
  assert.deepEqual(new Set(byId('former-owner').reasons), new Set(['exclusion-unproven', 'dirty-worktree', 'unpushed-commits', 'unique-aliases', 'unique-evidence']));
  assert.equal(byId('former-owner').localOnlyCommits, 1);
  assert.deepEqual(byId('offline-host').reasons, ['unavailable']);
  assert.equal(inv.activationBlocked, true);
  assert.equal(git(former, 'status', '--porcelain'), '?? dirty.txt');
  assert.throws(() => inventoryV1Fixture({ fixtureRoot: homedir(), storeRoot: homedir(), replicas: [] }), /disposable/);
  assert.throws(() => inventoryV1Fixture({ fixtureRoot: root, storeRoot: path.join(root, '..'), replicas: [] }), /escapes/);
});

test('rejects nested symlinks and missing remote evidence', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'm1-boundary-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const storeRoot = path.join(root, 'store');
  mkdirSync(storeRoot);
  const fixture = { fixtureRoot: root, storeRoot, replicas: [] };
  assert.throws(() => inventoryV1Fixture({ ...fixture, remotePath: root }), /remote tip/);
  symlinkSync(root, path.join(storeRoot, 'backlog'));
  assert.throws(() => inventoryV1Fixture(fixture), /Symlink/);
});

test('recover offline backlog, edits and local files before accepting a newly frozen snapshot', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'm1-return-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const remote = path.join(root, 'remote.git'), source = path.join(root, 'source'), former = path.join(root, 'former');
  git(root, 'init', '--bare', remote);
  git(root, 'clone', remote, source);
  function commit(dir: string, name: string) {
    git(dir, 'add', '.');
    git(dir, 'commit', '-m', name);
  }
  writeTask(source, 'backlog', REPO, 'original', 'original');
  commit(source, 'original');
  git(source, 'push', 'origin', 'HEAD');
  git(root, 'clone', remote, former);
  const aliasesFile = path.join(root, 'local.json'), evidenceDir = path.join(root, 'proof');
  mkdirSync(evidenceDir);
  const proof = path.join(evidenceDir, 'result.txt');
  writeFileSync(proof, 'only copy');
  writeFileSync(aliasesFile, JSON.stringify({ [OLD_REPO]: REPO }));
  const returning = { id: 'former', path: former, writerExcluded: true, aliasesFile, evidenceDir, available: false };
  const input = { fixtureRoot: root, storeRoot: source, remotePath: remote,
    replicas: [{ id: 'source', path: source, writerExcluded: true }, returning] };
  writeTask(former, 'backlog', REPO, 'local', 'local');
  commit(former, 'push failed');
  writeTask(former, 'backlog', REPO, 'original', 'original', { loc: ['- depends on: local'] });
  assert.throws(() => reconcileLocalFiles(input), /freeze/);
  returning.available = true;
  assert.throws(() => reconcileLocalFiles(input), /freeze/);
  commit(former, 'preserve pending edit');
  git(former, 'push', 'origin', 'HEAD');
  assert.throws(() => reconcileLocalFiles(input), /freeze/);
  git(source, 'pull', '--ff-only', 'origin', 'HEAD');
  const result = reconcileLocalFiles(input);
  assert.deepEqual(result.inventory.tasks.map(t => t.slug).sort(), ['local', 'original']);
  assert.equal(result.inventory.dependencies[0].targetId, 'backlog:' + REPO + ':local');
  assert.equal(result.inventory.aliases[OLD_REPO], REPO);
  const recovered = path.join(result.evidenceDir, 'result.txt');
  assert.equal(readFileSync(recovered, 'utf8'), 'only copy');
  assert.equal(result.inventory.activationBlocked, false);
  writeFileSync(proof, 'different');
  assert.throws(() => reconcileLocalFiles({ ...input, evidenceDir: result.evidenceDir }), /Conflicting evidence/);
  assert.equal(readFileSync(recovered, 'utf8'), 'only copy');
  writeFileSync(aliasesFile, JSON.stringify({ [OLD_REPO]: 'github.com/other/app' }));
  assert.throws(() => reconcileLocalFiles({ ...input, aliasesFile: result.aliasesFile }), /Conflicting repository/);
  writeFileSync(aliasesFile, '{');
  assert.throws(() => reconcileLocalFiles(input), SyntaxError);
});
