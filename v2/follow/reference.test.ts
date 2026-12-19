import assert from 'node:assert/strict';
import test from 'node:test';
import { parseReference } from './reference.js';

const base = 'https://github.com/';
const path = 'Acme-1/Lib_2.js/pull/123';

test('both formats produce the same canonical reference', () => {
  for (const input of [base + path, 'Acme-1/Lib_2.js#123']) {
    assert.deepEqual(parseReference(input), {
      repo: 'acme-1/lib_2.js', number: 123,
      url: base + 'acme-1/lib_2.js/pull/123',
    });
  }
});

test('accepts boundary lengths, dot-prefixed names and safe integers', () => {
  const repo = 'a'.repeat(39) + '/.' + 'b'.repeat(99);
  assert.equal(parseReference(repo + '#1').number, 1);
  assert.equal(parseReference('a/.github#9007199254740991').number, Number.MAX_SAFE_INTEGER);
});

function reject(input: string) {
  assert.throws(() => parseReference(input), Error, JSON.stringify(input));
}

test('requires the exact HTTPS origin', () => {
  for (const origin of ['http://github.com', 'https://www.github.com',
    'https://github.com.example', 'https://github.com@evil.test',
    'https://user:pass@github.com', 'https://@github.com',
    'https://github.com:443', 'https://github.com:8080', '//github.com']) {
    reject(origin + '/' + path);
  }
});

test('rejects path normalization, extra segments and URL suffixes', () => {
  for (const prefix of ['/', './', 'x/../', 'x/%2e%2e/', 'x\\..\\']) reject(base + prefix + path);
  for (const suffix of ['/', '/files', '?', '?x=1', '#', '#comment', ' ', '\n']) reject(base + path + suffix);
  for (const value of ['a/b/issues/1', 'a/b/PULL/1', 'a/b//pull/1', 'a/b#1']) reject(base + value);
});

test('validates slugs in both formats', () => {
  for (const repo of ['/b', 'a/', '-a/b', 'a-/b', 'a--b/c', 'a_b/c', 'a.b/c',
    'a/.', 'a/..', 'a/b/c', 'a/b%2Fc', 'a/b\\c', 'a/b?', 'a/b#', 'a/b c',
    'å/b', 'a/b\t', 'a'.repeat(40) + '/b', 'a/' + 'b'.repeat(101)]) {
    reject(repo + '#1');
    reject(base + repo + '/pull/1');
  }
});

test('requires a positive safe decimal number in both formats', () => {
  for (const digits of ['', '0', '01', '-1', '+1', '1.5', '1e2', '0x10', ' 1',
    '1\n', '1#2', '9007199254740992', '9'.repeat(400)]) {
    reject('a/b#' + digits);
    reject(base + 'a/b/pull/' + digits);
  }
});
