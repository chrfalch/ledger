import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizePackage, exactVersion } from './npm-release.js';

test('only explicit public registry identifiers, never redirects or encoded paths', () => {
  for (const name of ['expo', '@expo/cli', 'react-native']) assert.equal(normalizePackage(name), name);
  for (const name of ['@foo','a/b','https://evil.test','@a/..','A','@a%2fb','foo@latest','a'.repeat(215),'a\n'])
    assert.throws(() => normalizePackage(name));
});

test('exact stable and explicit prerelease keys, no floating versions', () => {
  for (const v of ['0.0.0','27.3.0','1.0.0-canary.12','1.0.0-0']) assert.equal(exactVersion(v), v);
  for (const v of ['latest','next','*','^1.0.0','1','01.0.0','1.0.0-01','1.0.0+build','1.0.0 ','v1.0.0','1.2.3-'])
    assert.throws(() => exactVersion(v));
});
