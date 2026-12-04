import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { batchResults, parsePrFacts, prFacts, prFactsArgs, prQuery, type PrQuery } from '../tools/ledger/git.js';
import { reviewStateOf } from '../tools/ledger/review-state.js';
import { asCli, home } from './ledger-core-fixtures.js';

const open = (unresolvedThreads = 0) => ({ state: 'OPEN', isDraft: false, unresolvedThreads });

test('an open PR that is not a draft is ready while the review stage has not passed', () => {
  for (const stage of ['plan', 'build', 'verify', 'review', undefined]) assert.equal(reviewStateOf('code', stage, open()), 'ready', String(stage));
});

test('an open PR is in review once the review stage has passed and no thread is unresolved', () => {
  assert.equal(reviewStateOf('code', 'pr', open()), 'in-review');
  assert.equal(reviewStateOf('code', 'finished', open()), 'in-review');
});

test('an open PR past review stays ready while a thread is unresolved, or while how many is unknown', () => {
  assert.equal(reviewStateOf('code', 'pr', open(2)), 'ready');
  assert.equal(reviewStateOf('code', 'finished', { ...open(), unresolvedThreads: undefined }), 'ready');
});

test('a draft, a closed or merged PR, no PR, and a PR whose draft flag is unknown have no review state', () => {
  assert.equal(reviewStateOf('code', 'pr', { ...open(), isDraft: true }), undefined);
  assert.equal(reviewStateOf('code', 'build', { ...open(), isDraft: true }), undefined);
  assert.equal(reviewStateOf('code', 'pr', { ...open(), state: 'CLOSED' }), undefined);
  assert.equal(reviewStateOf('code', 'pr', { ...open(), state: 'MERGED' }), undefined);
  assert.equal(reviewStateOf('code', 'pr', undefined), undefined);
  assert.equal(reviewStateOf('code', 'pr', { state: 'OPEN', unresolvedThreads: 0 }), undefined);
});

test('each kind passes review at its own stages, and a task with no kind is code', () => {
  assert.equal(reviewStateOf('docs', 'build', open()), 'ready');
  assert.equal(reviewStateOf('docs', 'review', open()), 'ready');
  assert.equal(reviewStateOf('docs', 'pr', open()), 'in-review');
  assert.equal(reviewStateOf('investigation', 'report', open()), 'ready');
  assert.equal(reviewStateOf('investigation', 'review', open()), 'ready');
  assert.equal(reviewStateOf('investigation', 'finished', open()), 'in-review');
  assert.equal(reviewStateOf(undefined, 'verify', open()), 'ready');
  assert.equal(reviewStateOf(undefined, 'pr', open()), 'in-review');
});

const answer = (pullRequest: unknown): string => JSON.stringify({ data: { repository: { pullRequest } } });
const threads = (resolved: boolean[], totalCount = resolved.length) => ({ totalCount, nodes: resolved.map((isResolved) => ({ isResolved })) });

test("GitHub's answer gives the PR's state, merge time, draft flag and unresolved threads", () => {
  assert.deepEqual(parsePrFacts(answer({ state: 'OPEN', mergedAt: null, isDraft: false, reviewThreads: threads([true, false, false]) })), {
    state: 'OPEN',
    mergedAt: null,
    isDraft: false,
    unresolvedThreads: 2,
  });
  assert.deepEqual(parsePrFacts(answer({ state: 'MERGED', mergedAt: '2026-12-02T10:00:00Z', isDraft: false, reviewThreads: threads([]) })), {
    state: 'MERGED',
    mergedAt: '2026-12-02T10:00:00Z',
    isDraft: false,
    unresolvedThreads: 0,
  });
});

test('threads GitHub left out make the count unknown only when every thread it gave is resolved', () => {
  const facts = (reviewThreads: unknown) => parsePrFacts(answer({ state: 'OPEN', mergedAt: null, isDraft: false, reviewThreads }));
  assert.deepEqual(facts(threads(Array<boolean>(100).fill(true), 150)), { state: 'OPEN', mergedAt: null, isDraft: false, unresolvedThreads: undefined });
  assert.deepEqual(facts(threads([false, ...Array<boolean>(99).fill(true)], 150)), { state: 'OPEN', mergedAt: null, isDraft: false, unresolvedThreads: 1 });
  assert.deepEqual(facts(undefined), { state: 'OPEN', mergedAt: null, isDraft: false, unresolvedThreads: undefined });
});

test('an answer without a PR state or draft flag is an error', () => {
  for (const stdout of ['not json', JSON.stringify({ errors: [{ message: 'Could not resolve to a PullRequest' }] }), answer(null), answer({ state: 'OPEN', mergedAt: null })]) {
    assert.ok('error' in parsePrFacts(stdout), stdout);
  }
});

test('the GraphQL call names the repo and number of a PR address, and the repo of the folder for a bare number', () => {
  const args = prFactsArgs('https://github.com/me/app/pull/42');
  assert.deepEqual(args?.slice(0, 3), ['api', 'graphql', '-f']);
  assert.match(args?.[3] ?? '', /^query=.*reviewThreads\(first: 100\)/s);
  assert.deepEqual(args?.slice(4), ['-f', 'owner=me', '-f', 'name=app', '-F', 'number=42']);
  assert.deepEqual(prFactsArgs('42')?.slice(4), ['-F', 'owner={owner}', '-F', 'name={repo}', '-F', 'number=42']);
  assert.equal(prFactsArgs('PR #42'), undefined);
});

test('a bare number written with # is the same PR of the same repo as the number alone', () => {
  assert.deepEqual(prFactsArgs('#42'), prFactsArgs('42'));
  assert.deepEqual(prQuery('#7', 'github.com/me/app', '/repos/app'), prQuery('7', 'github.com/me/app', '/repos/app'));
});

test('the GraphQL call reads a github.com PR address also in the forms a browser gives, and no other address', () => {
  const browserForms = [
    'https://github.com/me/app/pull/42/',
    'https://github.com/me/app/pull/42/files',
    'https://github.com/me/app/pull/42/commits/0a1b2c3',
    'http://github.com/me/app/pull/42',
    'https://www.github.com/me/app/pull/42',
    'https://github.com/me/app/pull/42?notification_referrer_id=1',
    'https://github.com/me/app/pull/42#issuecomment-1',
  ];
  for (const pr of browserForms) assert.deepEqual(prFactsArgs(pr)?.slice(4), ['-f', 'owner=me', '-f', 'name=app', '-F', 'number=42'], pr);
  for (const pr of ['https://github.example.com/me/app/pull/42', 'https://github.com/me/app/issues/42', 'https://github.com/me/app/pull/42x', 'github.com/me/app/pull/42']) {
    assert.equal(prFactsArgs(pr), undefined, pr);
  }
});

test('a PR has one key however a task names it: its address in any case or browser form, or its number in a checkout of its repo', () => {
  for (const pr of ['https://github.com/me/app/pull/7', 'https://github.com/Me/App/pull/7', 'http://www.github.com/ME/app/pull/7/files']) {
    assert.equal(prQuery(pr, 'github.com/someone/else', '/repos/else')?.key, 'github.com/me/app#7', pr);
  }
  assert.equal(prQuery('7', 'github.com/me/app', '/repos/app')?.key, 'github.com/me/app#7');
  assert.equal(prQuery('https://github.example.com/me/app/pull/7', 'github.example.com/me/app', '/repos/app'), undefined, 'a PR the query cannot name');
});

/** gh, first on PATH, answering every call with an open PR followed by `padding` spaces, which JSON allows. */
function paddedGh(t: TestContext, padding: number): void {
  const h = home(t);
  const answer = JSON.stringify({ data: { repository: { pullRequest: { state: 'OPEN', mergedAt: null, isDraft: false } } } });
  writeFileSync(path.join(h, 'stub-bin', 'gh'), `#!/bin/sh\nprintf '%s' '${answer}'\nhead -c ${padding} /dev/zero | tr '\\0' ' '\n`);
  asCli(t, h);
}

const addressQueries = (count: number): PrQuery[] =>
  Array.from({ length: count }, (_, n) => prQuery(`https://github.com/me/app/pull/${n + 1}`, 'github.com/me/app', undefined) ?? assert.fail('an address names its PR'));

test('the answers of one batch come back past 1 MiB in all: 3 MB, as much as about 1,200 full answers', (t) => {
  paddedGh(t, 1_000_000);
  assert.equal(prFacts(addressQueries(3)).size, 3);
});

test('a batch whose answers come to more than 16 MiB loses those answers and throws nothing', (t) => {
  paddedGh(t, 1_000_000);
  assert.deepEqual(prFacts(addressQueries(17)), new Map());
});

test('a PR address in any case of scheme and host is read, keyed and queried as the lowercase form', () => {
  const lower = prQuery('https://github.com/me/app/pull/7', 'github.com/someone/else', '/repos/else');
  for (const pr of ['https://GitHub.com/me/app/pull/7', 'HTTP://WWW.GITHUB.COM/me/app/pull/7', 'Https://Www.GitHub.Com/me/app/pull/7/files']) {
    assert.deepEqual(prFactsArgs(pr), prFactsArgs('https://github.com/me/app/pull/7'), pr);
    assert.deepEqual(prQuery(pr, 'github.com/someone/else', '/repos/else'), lower, pr);
  }
});

/** gh, first on PATH, that writes each call's arguments as one line to the file it gives back, and answers with an open PR. */
function loggingGh(t: TestContext): string {
  const h = home(t);
  const log = path.join(h, 'gh-calls');
  const answer = JSON.stringify({ data: { repository: { pullRequest: { state: 'OPEN', mergedAt: null, isDraft: false } } } });
  writeFileSync(path.join(h, 'stub-bin', 'gh'), `#!/bin/sh\nprintf '%s' "$*" | tr '\\n' ' ' >> '${log}'\necho >> '${log}'\nprintf '%s' '${answer}'\n`);
  asCli(t, h);
  return log;
}

test('the query for a PR address goes to github.com, whatever host GH_HOST names', (t) => {
  const log = loggingGh(t);
  const saved = process.env.GH_HOST;
  process.env.GH_HOST = 'github.example.com';
  t.after(() => (saved === undefined ? delete process.env.GH_HOST : (process.env.GH_HOST = saved)));
  assert.equal(prFacts(addressQueries(1)).size, 1);
  assert.match(readFileSync(log, 'utf8'), /^api graphql .* --hostname github\.com .*-F number=1$/m);
});

test('a batch whose child process failed fails every call, even when what it printed reads as a full report', () => {
  const calls = [{ args: ['api', 'graphql'] }];
  const report = JSON.stringify([{ status: 0, stdout: answer({ state: 'OPEN', mergedAt: null, isDraft: false }), stderr: '', timedOut: false }]);
  const oks = (result: Parameters<typeof batchResults>[1]): boolean[] => batchResults(calls, result, 1000).map(({ ok }) => ok);
  assert.deepEqual(oks({ status: 0, stdout: report, stderr: '', error: undefined }), [true], 'a batch that ended well');
  const overflow = Object.assign(new Error('spawnSync node ENOBUFS'), { code: 'ENOBUFS' });
  assert.deepEqual(oks({ status: 0, stdout: report, stderr: '', error: overflow }), [false], 'too much output');
  assert.deepEqual(oks({ status: null, stdout: report, stderr: '', error: undefined }), [false], 'killed by a signal');
  assert.deepEqual(oks({ status: 1, stdout: report, stderr: 'boom', error: undefined }), [false], 'a non-zero exit');
});
