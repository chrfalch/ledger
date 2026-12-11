import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { startServer } from '../tools/ledger/serve.js';
import { pageBuilder, reasonOf } from '../tools/ledger/web-build.js';
import { home } from './ledger-core-fixtures.js';

/**
 * A Ledger checkout whose Vite only writes an index.html into its --outDir. It notes each run's web/main.ts in `vite-runs`,
 * fails with the text of `fail` while that file exists, and waits while `hold-<web/main.ts>` exists.
 */
function checkout(t: TestContext): { repo: string; cache: string } {
  const h = home(t);
  const repo = path.join(h, 'ledger');
  const vite = path.join(repo, 'node_modules', 'vite', 'bin');
  mkdirSync(vite, { recursive: true });
  writeFileSync(
    path.join(vite, 'vite.js'),
    `const fs = require('node:fs');
const source = fs.readFileSync('web/main.ts', 'utf8');
fs.appendFileSync('vite-runs', source + '\\n');
if (fs.existsSync('fail')) {
  process.stderr.write(fs.readFileSync('fail', 'utf8'));
  process.exit(1);
}
const out = process.argv[process.argv.indexOf('--outDir') + 1];
const finish = () => {
  if (fs.existsSync('hold-' + source)) return setTimeout(finish, 10);
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(out + '/index.html', '<p>' + source + '</p>');
};
finish();
`,
  );
  mkdirSync(path.join(repo, 'web'));
  writeFileSync(path.join(repo, 'web', 'main.ts'), 'one');
  writeFileSync(path.join(repo, 'vite.config.ts'), '');
  writeFileSync(path.join(repo, 'package-lock.json'), '{}');
  return { repo, cache: path.join(h, 'cache') };
}

const viteRuns = (repo: string): string[] => (existsSync(path.join(repo, 'vite-runs')) ? readFileSync(path.join(repo, 'vite-runs'), 'utf8').split('\n').filter(Boolean) : []);

async function until(condition: () => boolean): Promise<void> {
  for (let tries = 0; !condition(); tries++) {
    if (tries > 500) throw new Error('timed out waiting');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const deadPid = (): number => {
  const { pid } = spawnSync(process.execPath, ['-e', '']);
  assert.ok(pid !== undefined);
  return pid;
};

const VITE_NODE_FAILURE = `\u001b[31merror during build:\u001b[39m
✗ Build failed in 12ms
Error: something else went wrong first
You are using Node.js 18.0.0. Vite requires Node.js version 20.19+ or 22.12+. Please upgrade your Node.js version.
    at checkNode (node_modules/vite/dist/node/cli.js:1:1)
`;

test('a new build removes the pages built of older sources and the builds of processes that are gone, and leaves a live build alone', async (t) => {
  const { repo, cache } = checkout(t);
  const build = pageBuilder({ cache, repo, print: () => {}, env: process.env });
  const first = await build();
  const live = path.join(cache, `${path.basename(first)}.building-${process.ppid}`);
  const dead = path.join(cache, `${path.basename(first)}.building-${deadPid()}`);
  mkdirSync(live);
  mkdirSync(dead);

  writeFileSync(path.join(repo, 'web', 'main.ts'), 'two');
  const second = await build();

  assert.notEqual(second, first);
  assert.ok(existsSync(path.join(second, 'index.html')));
  assert.deepEqual(readdirSync(cache).sort(), [path.basename(live), path.basename(second)].sort());
});

test('a build of older sources that ends after a build of newer ones leaves the newer page in place', async (t) => {
  const { repo, cache } = checkout(t);
  const build = pageBuilder({ cache, repo, print: () => {}, env: process.env });
  writeFileSync(path.join(repo, 'hold-one'), '');
  const older = build();
  await until(() => viteRuns(repo).includes('one'));

  writeFileSync(path.join(repo, 'web', 'main.ts'), 'two');
  const newer = await build();
  rmSync(path.join(repo, 'hold-one'));
  await older;

  assert.ok(existsSync(path.join(newer, 'index.html')));
  assert.equal(await build(), newer);
  assert.deepEqual(viteRuns(repo), ['one', 'two']);
});

test('a new build removes the build of a process that is gone even when it carries the hash being built', async (t) => {
  const { repo, cache } = checkout(t);
  writeFileSync(path.join(repo, 'web', 'main.ts'), 'two');
  const two = path.basename(await pageBuilder({ cache: path.join(cache, '..', 'other-cache'), repo, print: () => {}, env: process.env })());
  writeFileSync(path.join(repo, 'web', 'main.ts'), 'one');
  const build = pageBuilder({ cache, repo, print: () => {}, env: process.env });
  await build();
  const live = `${two}.building-${process.ppid}`;
  mkdirSync(path.join(cache, live));
  mkdirSync(path.join(cache, `${two}.building-${deadPid()}`));

  writeFileSync(path.join(repo, 'web', 'main.ts'), 'two');
  assert.equal(path.basename(await build()), two);
  assert.deepEqual(readdirSync(cache).sort(), [live, two].sort());
});

test('a build whose sources change while Vite runs is not kept under the hash of the sources before, and the changed sources are built', async (t) => {
  const { repo, cache } = checkout(t);
  // Unlike the checkout's Vite, this one reads web/main.ts again when it writes the page, as a real build may.
  writeFileSync(
    path.join(repo, 'node_modules', 'vite', 'bin', 'vite.js'),
    `const fs = require('node:fs');
fs.appendFileSync('vite-runs', fs.readFileSync('web/main.ts', 'utf8') + '\\n');
const out = process.argv[process.argv.indexOf('--outDir') + 1];
const finish = () => {
  if (fs.existsSync('hold')) return setTimeout(finish, 10);
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(out + '/index.html', '<p>' + fs.readFileSync('web/main.ts', 'utf8') + '</p>');
};
finish();
`,
  );
  const build = pageBuilder({ cache, repo, print: () => {}, env: process.env });
  writeFileSync(path.join(repo, 'hold'), '');
  const pending = build();
  await until(() => viteRuns(repo).includes('one'));
  writeFileSync(path.join(repo, 'web', 'main.ts'), 'two');
  rmSync(path.join(repo, 'hold'));

  const folder = await pending;
  assert.equal(readFileSync(path.join(folder, 'index.html'), 'utf8'), '<p>two</p>');
  assert.deepEqual(readdirSync(cache), [path.basename(folder)]);
  assert.equal(await build(), folder);
  assert.deepEqual(viteRuns(repo), ['one', 'two']);
});

test('a change to a module outside web/ that the page imports, directly or through another, builds the page again; a change to one it does not import does not', async (t) => {
  const { repo, cache } = checkout(t);
  const tools = path.join(repo, 'tools', 'ledger');
  mkdirSync(tools, { recursive: true });
  writeFileSync(path.join(repo, 'web', 'main.ts'), "import { isLabel } from '../tools/ledger/labels.ts';");
  writeFileSync(path.join(tools, 'labels.ts'), "import { fail } from './failure.js';");
  writeFileSync(path.join(tools, 'failure.ts'), 'one');
  writeFileSync(path.join(tools, 'cli.ts'), 'one');
  const build = pageBuilder({ cache, repo, print: () => {}, env: process.env });
  const first = await build();

  writeFileSync(path.join(tools, 'cli.ts'), 'two');
  assert.equal(await build(), first);

  writeFileSync(path.join(tools, 'labels.ts'), "import { fail } from './failure.js';\n");
  const second = await build();
  assert.notEqual(second, first);

  writeFileSync(path.join(tools, 'failure.ts'), 'two');
  assert.notEqual(await build(), second);
});

test('a type import, an import of a test file, and a folder an import names add nothing to what builds the page again', async (t) => {
  const { repo, cache } = checkout(t);
  const tools = path.join(repo, 'tools', 'ledger');
  mkdirSync(path.join(tools, 'rules'), { recursive: true });
  writeFileSync(path.join(repo, 'web', 'main.ts'), "import type { Board } from '../tools/ledger/board.js';\nimport { rule } from '../tools/ledger/rules';");
  writeFileSync(path.join(repo, 'web', 'main.test.ts'), "import { sync } from '../tools/ledger/sync.js';");
  writeFileSync(path.join(tools, 'rules.ts'), 'one');
  writeFileSync(path.join(tools, 'board.ts'), 'one');
  writeFileSync(path.join(tools, 'sync.ts'), 'one');
  const build = pageBuilder({ cache, repo, print: () => {}, env: process.env });
  const first = await build();

  writeFileSync(path.join(tools, 'board.ts'), 'two');
  writeFileSync(path.join(tools, 'sync.ts'), 'two');
  assert.equal(await build(), first);

  writeFileSync(path.join(tools, 'rules.ts'), 'two');
  assert.notEqual(await build(), first);
});

test('requests that come during a build share it', async (t) => {
  const { repo, cache } = checkout(t);
  const build = pageBuilder({ cache, repo, print: () => {}, env: process.env });
  writeFileSync(path.join(repo, 'hold-one'), '');
  const first = build();
  const second = build();
  await until(() => viteRuns(repo).length > 0);
  rmSync(path.join(repo, 'hold-one'));

  const [a, b] = await Promise.all([first, second]);
  assert.equal(a, b);
  assert.deepEqual(viteRuns(repo), ['one']);
});

test('a build that failed is tried again on the next request', async (t) => {
  const { repo, cache } = checkout(t);
  const printed: string[] = [];
  const build = pageBuilder({ cache, repo, print: (text) => printed.push(text), env: process.env });
  writeFileSync(path.join(repo, 'fail'), 'Error: broken\n');
  await assert.rejects(build(), /vite build failed: Error: broken/);
  assert.ok(printed.some((line) => line.startsWith('Could not build the task page')));

  rmSync(path.join(repo, 'fail'));
  assert.ok(existsSync(path.join(await build(), 'index.html')));
  assert.equal(viteRuns(repo).length, 2);
});

test('GET / answers 500 with a one-line reason when the build fails, and the server keeps answering', async (t) => {
  const { repo, cache } = checkout(t);
  writeFileSync(path.join(repo, 'fail'), VITE_NODE_FAILURE);
  const webDist = pageBuilder({ cache, repo, print: () => {}, env: process.env });
  const server = await startServer({ port: 0, lockPath: path.join(home(t), 'ledger-server.lock'), run: async () => ({ code: 0, stdout: '{}', stderr: '' }), webDist });
  t.after(() => server.close());

  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await fetch(`${server.url}/`);
    assert.equal(response.status, 500);
    const text = await response.text();
    assert.equal(text, 'vite build failed: You are using Node.js 18.0.0. Vite requires Node.js version 20.19+ or 22.12+. Please upgrade your Node.js version.\n');
  }

  rmSync(path.join(repo, 'fail'));
  const response = await fetch(`${server.url}/`);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), '<p>one</p>');
});

test("reasonOf picks the Node.js version line out of Vite's output, else its first message, else the fallback", () => {
  assert.equal(reasonOf(VITE_NODE_FAILURE, 'fallback'), 'You are using Node.js 18.0.0. Vite requires Node.js version 20.19+ or 22.12+. Please upgrade your Node.js version.');
  assert.equal(reasonOf('error during build:\n✗ Build failed\nError: broken\n    at x\n', 'fallback'), 'Error: broken');
  assert.equal(reasonOf('', 'fallback'), 'fallback');
});
