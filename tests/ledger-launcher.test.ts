import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { freshHome, REPO } from './helpers.js';

const REQUIRED = 'ledger: Node.js >=20.19 <21 || >=22.12 is required\n';

/** Runs bin/ledger --help on this Node with `process.versions.node` faked to `version`, as package.json engines are checked against it. */
function helpUnderNode(home: string, version: string) {
  const preload = path.join(home, 'version.cjs');
  writeFileSync(preload, `Object.defineProperty(process.versions, 'node', { value: '${version}' });\n`);
  return spawnSync(process.execPath, ['--disable-warning=DEP0205', '--require', preload, path.join(REPO, 'bin/ledger'), '--help'], {
    cwd: home,
    env: { ...process.env, HOME: home },
    encoding: 'utf8',
  });
}

for (const version of ['18.19.0', '20.18.9', '21.7.0', '22.11.0']) {
  test(`bin/ledger rejects Node ${version}, outside package.json engines, naming the range`, (t) => {
    const result = helpUnderNode(freshHome(t), version);
    assert.deepEqual({ status: result.status, stdout: result.stdout, stderr: result.stderr }, { status: 1, stdout: '', stderr: REQUIRED });
  });
}

for (const version of ['20.19.0', '22.12.0', '24.0.0']) {
  test(`bin/ledger accepts Node ${version}`, (t) => {
    const result = helpUnderNode(freshHome(t), version);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout.includes('Usage'), result.stdout);
  });
}
