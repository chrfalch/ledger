import assert from 'node:assert/strict';
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { type Deployed, type Report, deployLatest, deployLatestJson, succeeded, stopped, oneLine, useEnv, deployRepo, fetchMeanwhile, PARTIAL_DEPLOY, sshOrigin } from './ledger-deploy-latest-shared.js';

test('deploy --latest fast-forwards a main checkout that is behind and deploys the new commit', async (t) => {
  const fixture = deployRepo(t);
  const latest = fixture.pushed('Remote commit');
  const report = succeeded(await deployLatestJson(fixture.repo));
  assert.equal(fixture.head(), latest);
  assert.deepEqual(
    { commit: report.commit, subject: report.subject, from: report.from, to: report.to },
    { commit: fixture.short(latest), subject: 'Remote commit', from: fixture.short(fixture.initial), to: fixture.short(latest) },
  );
  assert.deepEqual(fixture.runs().map(({ cwd }) => cwd), [realpathSync(fixture.repo)]);
});

test('deploy --latest runs bin/deploy without --force, without a terminal on stdin, and without the pull check', async (t) => {
  const fixture = deployRepo(t);
  useEnv(t, { DEPLOY_PULL_CHECK: '1' });
  fixture.pushed('Remote commit');
  succeeded(await deployLatestJson(fixture.repo));
  const [run] = fixture.runs();
  assert.ok(!run.argv.includes('--force'), JSON.stringify(run.argv));
  assert.equal(run.stdinTty, false);
  assert.equal(run.pullCheck, null);
});

test('deploy --latest names the move from the old commit to the new one in plain words', async (t) => {
  const fixture = deployRepo(t);
  const latest = fixture.pushed('Remote commit');
  const { code, stdout } = await deployLatest({ repo: fixture.repo });
  assert.equal(code, 0);
  for (const expected of [fixture.short(fixture.initial), fixture.short(latest), 'Remote commit']) assert.ok(stdout.includes(expected), stdout);
});

test('deploy --latest deploys a main checkout that is already up to date and says so', async (t) => {
  const fixture = deployRepo(t);
  const report = succeeded(await deployLatestJson(fixture.repo));
  const initial = fixture.short(fixture.initial);
  assert.deepEqual({ commit: report.commit, subject: report.subject, from: report.from, to: report.to }, { commit: initial, subject: 'Initial deploy stub', from: initial, to: initial });
  const plain = await deployLatest({ repo: fixture.repo });
  assert.equal(plain.code, 0);
  assert.match(plain.stdout, /already up to date/);
  assert.ok(plain.stdout.includes(initial), plain.stdout);
  assert.equal(fixture.runs().length, 2);
});

for (const [change, staged] of [['an unstaged', false], ['a staged', true]] as const) {
  test(`deploy --latest stops on ${change} change to a tracked file and deploys nothing`, async (t) => {
    const fixture = deployRepo(t);
    fixture.pushed('Remote commit');
    writeFileSync(path.join(fixture.repo, 'notes.txt'), 'edited\n');
    if (staged) fixture.git(fixture.repo, 'add', 'notes.txt');
    const error = stopped(await deployLatestJson(fixture.repo));
    oneLine(error);
    assert.match(error, /uncommitted changes to tracked files/);
    assert.equal(fixture.git(fixture.repo, 'rev-parse', 'origin/main'), fixture.initial, 'nothing was fetched');
    assert.equal(fixture.head(), fixture.initial);
    assert.deepEqual(fixture.runs(), []);
  });
}

test('deploy --latest gives its reason to stop in one plain line on stderr', async (t) => {
  const fixture = deployRepo(t);
  writeFileSync(path.join(fixture.repo, 'notes.txt'), 'edited\n');
  const { code, stdout, stderr } = await deployLatest({ repo: fixture.repo });
  assert.notEqual(code, 0);
  assert.equal(stdout, '');
  oneLine(stderr.trimEnd());
  assert.deepEqual(fixture.runs(), []);
});

test('deploy --latest deploys past untracked files', async (t) => {
  const fixture = deployRepo(t);
  const latest = fixture.pushed('Remote commit');
  writeFileSync(path.join(fixture.repo, 'scratch.txt'), 'untracked\n');
  succeeded(await deployLatestJson(fixture.repo));
  assert.equal(fixture.head(), latest);
  assert.equal(fixture.runs().length, 1);
});

test('deploy --latest reads a git status of more than 1 MiB', async (t) => {
  const fixture = deployRepo(t);
  const latest = fixture.pushed('Remote commit');
  // git status gives each untracked file of the top folder a line of its own: here about 1.4 MB.
  for (let index = 0; index < 6000; index++) writeFileSync(path.join(fixture.repo, `${String(index).padStart(6, '0')}${'u'.repeat(230)}`), '');
  succeeded(await deployLatestJson(fixture.repo));
  assert.equal(fixture.head(), latest);
});

for (const shape of ['has diverged from', 'is ahead of'] as const) {
  test(`deploy --latest stops when local main ${shape} its upstream`, async (t) => {
    const fixture = deployRepo(t);
    if (shape === 'has diverged from') fixture.pushed('Remote commit');
    const local = fixture.commit(fixture.repo, 'Local commit');
    oneLine(stopped(await deployLatestJson(fixture.repo)));
    assert.equal(fixture.head(), local);
    assert.deepEqual(fixture.runs(), []);
  });
}

test('deploy --latest stops when the main checkout is on a branch other than the default one', async (t) => {
  const fixture = deployRepo(t);
  fixture.pushed('Remote commit');
  fixture.git(fixture.repo, 'checkout', '--quiet', '-b', 'feature', '--track', 'origin/main');
  const error = stopped(await deployLatestJson(fixture.repo));
  oneLine(error);
  assert.ok(error.includes('feature') && error.includes('main'), error);
  assert.equal(fixture.head(), fixture.initial);
  assert.deepEqual(fixture.runs(), []);
});

test('deploy --latest stops when the main checkout has a detached HEAD', async (t) => {
  const fixture = deployRepo(t);
  fixture.pushed('Remote commit');
  fixture.git(fixture.repo, 'checkout', '--quiet', '--detach');
  const error = stopped(await deployLatestJson(fixture.repo));
  oneLine(error);
  assert.match(error, /detached HEAD/);
  assert.equal(fixture.head(), fixture.initial);
  assert.deepEqual(fixture.runs(), []);
});

const unready: [state: string, change: (fixture: ReturnType<typeof deployRepo>) => unknown][] = [
  ['has a change to a tracked file', (fixture) => writeFileSync(path.join(fixture.repo, 'notes.txt'), 'edited\n')],
  ['is on another branch', (fixture) => fixture.git(fixture.repo, 'checkout', '--quiet', '-b', 'feature', '--track', 'origin/main')],
  ['has a commit not pushed', (fixture) => fixture.commit(fixture.repo, 'Local commit')],
];

for (const [state, change] of unready) {
  test(`deploy --latest exits 6, and says so in the JSON, when the main checkout ${state}, as only a person may change it`, async (t) => {
    const fixture = deployRepo(t);
    change(fixture);
    const { code, report } = await deployLatestJson(fixture.repo);
    assert.equal(code, 6, JSON.stringify(report));
    assert.deepEqual({ ok: report.ok, needsOperator: (report as Record<string, unknown>).needsOperator }, { ok: false, needsOperator: true });
    assert.equal((await deployLatest({ repo: fixture.repo })).code, 6);
    assert.deepEqual(fixture.runs(), []);
  });
}

test('deploy --latest exits 1 when the fetch fails, as a retry may work', async (t) => {
  const fixture = deployRepo(t);
  fixture.git(fixture.repo, 'remote', 'set-url', 'origin', path.join(fixture.home, 'missing.git'));
  const { code, report } = await deployLatestJson(fixture.repo);
  assert.equal(code, 1, JSON.stringify(report));
  assert.equal((report as Record<string, unknown>).needsOperator, undefined);
});

test('deploy --latest stops, and says how to set it, when the main checkout has no origin/HEAD', async (t) => {
  const fixture = deployRepo(t);
  fixture.pushed('Remote commit');
  fixture.git(fixture.repo, 'remote', 'set-head', 'origin', '--delete');
  const error = stopped(await deployLatestJson(fixture.repo));
  oneLine(error);
  assert.match(error, /git remote set-head origin --auto/);
  assert.equal(fixture.git(fixture.repo, 'rev-parse', 'origin/main'), fixture.initial, 'nothing was fetched');
  assert.equal(fixture.head(), fixture.initial);
  assert.deepEqual(fixture.runs(), []);
});

for (const [change, meanwhile, reason] of [
  ['switches to another branch', 'git checkout --quiet -b feature', /the branch feature/],
  ['gets a change to a tracked file', 'echo edited > notes.txt', /uncommitted changes to tracked files/],
] as const) {
  test(`deploy --latest stops when the main checkout ${change} during the fetch`, async (t) => {
    const fixture = deployRepo(t);
    fixture.pushed('Remote commit');
    fetchMeanwhile(t, fixture, meanwhile);
    const error = stopped(await deployLatestJson(fixture.repo));
    oneLine(error);
    assert.match(error, reason);
    assert.equal(fixture.head(), fixture.initial);
    assert.deepEqual(fixture.runs(), []);
  });
}

test('deploy --latest fetches the default branch also when the fetch refspecs of origin leave it out', async (t) => {
  const fixture = deployRepo(t);
  fixture.git(fixture.repo, 'config', 'remote.origin.fetch', '+refs/heads/elsewhere:refs/remotes/origin/elsewhere');
  const latest = fixture.pushed('Remote commit');
  const report = succeeded(await deployLatestJson(fixture.repo));
  assert.equal(report.commit, fixture.short(latest));
  assert.equal(fixture.head(), latest);
});

test('deploy --latest stops when the fetch fails', async (t) => {
  const fixture = deployRepo(t);
  fixture.git(fixture.repo, 'remote', 'set-url', 'origin', path.join(fixture.home, 'missing.git'));
  oneLine(stopped(await deployLatestJson(fixture.repo)));
  assert.deepEqual(fixture.runs(), []);
});

test('deploy --latest reports a reinstalled mod and that Claude Code needs a reload', async (t) => {
  const fixture = deployRepo(t);
  fixture.stub({ stdout: ['mods     marketplace ledger already added', 'mods     reinstalled ledger@ledger (installed copy differed from mods/ledger)'] });
  const report = succeeded(await deployLatestJson(fixture.repo));
  assert.deepEqual({ reinstalled: report.reinstalled, installed: report.installed, needsReload: report.needsReload }, { reinstalled: ['ledger@ledger'], installed: [], needsReload: true });
});

test('deploy --latest reports a newly installed mod and that Claude Code needs a reload', async (t) => {
  const fixture = deployRepo(t);
  fixture.stub({ stdout: ['mods     added marketplace ledger (this repo)', 'mods     installed ledger@ledger (/ledger)'] });
  const report = succeeded(await deployLatestJson(fixture.repo));
  assert.deepEqual({ reinstalled: report.reinstalled, installed: report.installed, needsReload: report.needsReload }, { reinstalled: [], installed: ['ledger@ledger'], needsReload: true });
});

test('deploy --latest warns when the marketplace points elsewhere, and asks for no reload', async (t) => {
  const fixture = deployRepo(t);
  const elsewhere = 'marketplace ledger points at /elsewhere/ledger, not this repo; to fix: claude plugin marketplace remove ledger, then run deploy again';
  const skipped = 'skipped install of ledger@ledger until the marketplace points at this repo';
  fixture.stub({ stdout: [`mods     ${elsewhere}`, `mods     ${skipped}`] });
  const report = succeeded(await deployLatestJson(fixture.repo));
  for (const warning of [elsewhere, skipped]) assert.ok(report.warnings.some((line) => line.includes(warning)), JSON.stringify(report.warnings));
  assert.deepEqual({ reinstalled: report.reinstalled, installed: report.installed, needsReload: report.needsReload }, { reinstalled: [], installed: [], needsReload: false });
});

test('deploy --latest warns that open sessions keep v1 when the deploy uninstalled it', async (t) => {
  const fixture = deployRepo(t);
  const open = 'Claude Code sessions that are open now keep the v1 task list until you restart them; /reload-plugins is not enough';
  fixture.stub({ stdout: ['mods     uninstalled ledger@ledger (the v1 task list is off)', `mods     ${open}`] });
  const report = succeeded(await deployLatestJson(fixture.repo));
  assert.deepEqual({ warnings: report.warnings, needsReload: report.needsReload }, { warnings: [open], needsReload: false });
});

test('deploy --latest warns when no claude CLI was found to install the mods', async (t) => {
  const fixture = deployRepo(t);
  fixture.stub({ stdout: ['mods     skipped (no claude CLI on PATH)'] });
  const report = succeeded(await deployLatestJson(fixture.repo));
  assert.ok(report.warnings.some((line) => line.includes('no claude CLI on PATH')), JSON.stringify(report.warnings));
});

test('deploy --latest reads more than 1 MiB of what bin/deploy printed', async (t) => {
  const fixture = deployRepo(t);
  fixture.stub({ stdout: ['x'.repeat(2 * 1024 * 1024), 'mods     reinstalled ledger@ledger (installed copy differed from mods/ledger)'] });
  const report = succeeded(await deployLatestJson(fixture.repo));
  assert.deepEqual(report.reinstalled, ['ledger@ledger']);
});

// A later tools/deploy-mods-lines.ts, which reads the other wording that the tools/deploy.ts of its commit would print.
const REWORDED_PARSER = `export function readModsLines(stdout: string) {
  return { reinstalled: [...stdout.matchAll(/^plugin refreshed (\\S+)$/gm)].map(([, mod]) => mod), installed: [], warnings: [] };
}
`;

test('deploy --latest reads what bin/deploy printed with the tools/deploy-mods-lines.ts that the fast-forward brought', async (t) => {
  const fixture = deployRepo(t);
  succeeded(await deployLatestJson(fixture.repo));
  writeFileSync(path.join(fixture.peer, 'tools/deploy-mods-lines.ts'), REWORDED_PARSER);
  fixture.git(fixture.peer, 'add', 'tools/deploy-mods-lines.ts');
  fixture.pushed('Reword the mods lines');
  fixture.stub({ stdout: ['plugin refreshed ledger@ledger'] });
  const report = succeeded(await deployLatestJson(fixture.repo));
  assert.deepEqual({ reinstalled: report.reinstalled, needsReload: report.needsReload }, { reinstalled: ['ledger@ledger'], needsReload: true });
});

test('deploy --latest deploys nothing, and leaves the main checkout where it was, when the new commit has no tools/deploy-mods-lines.ts', async (t) => {
  const fixture = deployRepo(t);
  fixture.git(fixture.peer, 'rm', '--quiet', 'tools/deploy-mods-lines.ts');
  fixture.pushed('Drop the mods lines');
  const error = stopped(await deployLatestJson(fixture.repo));
  oneLine(error);
  assert.match(error, /^Nothing deployed: .*tools\/deploy-mods-lines\.ts/);
  assert.equal(fixture.head(), fixture.initial);
  assert.deepEqual(fixture.runs(), []);
});

test('deploy --latest that cannot load the tools/deploy-mods-lines.ts of the new commit stops after the fast-forward, and says so', async (t) => {
  const fixture = deployRepo(t);
  writeFileSync(path.join(fixture.peer, 'tools/deploy-mods-lines.ts'), 'export const wording = 2;\n');
  fixture.git(fixture.peer, 'add', 'tools/deploy-mods-lines.ts');
  const latest = fixture.pushed('Break the mods lines');
  const run = await deployLatestJson(fixture.repo);
  assert.match(stopped(run), /^Nothing deployed: ledger could not load .*tools\/deploy-mods-lines\.ts: it has no readModsLines/);
  const report = run.report as Extract<Report, { ok: false }> & Partial<Deployed>;
  assert.deepEqual({ from: report.from, to: report.to }, { from: fixture.short(fixture.initial), to: fixture.short(latest) });
  assert.equal(fixture.head(), latest);
  assert.deepEqual(fixture.runs(), []);
});

test('deploy --latest fails with the error bin/deploy printed when it exits non-zero', async (t) => {
  const fixture = deployRepo(t);
  fixture.stub({ stdout: ['mods     marketplace ledger already added'], stderr: ['deploy: claude plugin install ledger@ledger failed: boom'], exitCode: 1 });
  const error = stopped(await deployLatestJson(fixture.repo));
  assert.ok(error.includes('deploy: claude plugin install ledger@ledger failed: boom'), error);
  assert.equal(fixture.runs().length, 1);
});

test('deploy --latest exits 6 and needs the operator when bin/deploy exits 6', async (t) => {
  const fixture = deployRepo(t);
  fixture.stub({ stdout: [], stderr: ['deploy: a file of your own is in the way'], exitCode: 6 });
  const run = await deployLatestJson(fixture.repo);
  assert.equal(run.code, 6);
  assert.equal((run.report as Record<string, unknown>).needsOperator, true);
  assert.equal((run.report as Record<string, unknown>).stdout, undefined);
});

test('deploy --latest that fails after the fast-forward still reports the move and what bin/deploy did', async (t) => {
  const fixture = deployRepo(t);
  fixture.stub(PARTIAL_DEPLOY);
  const latest = fixture.pushed('Remote commit');
  const run = await deployLatestJson(fixture.repo);
  const error = stopped(run);
  assert.ok(error.includes('deploy: links failed: boom'), error);
  assert.deepEqual(run.report, {
    ok: false,
    error,
    commit: fixture.short(latest),
    subject: 'Remote commit',
    from: fixture.short(fixture.initial),
    to: fixture.short(latest),
    reinstalled: ['ledger@ledger'],
    installed: [],
    warnings: ['skipped (no claude CLI on PATH)'],
    needsReload: true,
    restartedServe: false,
  });
});

test('deploy --latest that fails after the fast-forward prints the move and the mods after the failure', async (t) => {
  const fixture = deployRepo(t);
  fixture.stub(PARTIAL_DEPLOY);
  const latest = fixture.pushed('Remote commit');
  const { code, stdout, stderr } = await deployLatest({ repo: fixture.repo });
  assert.notEqual(code, 0);
  assert.equal(stdout, '');
  const [failure, ...after] = stderr.trimEnd().split('\n');
  assert.match(failure, /bin\/deploy/);
  const rest = after.join('\n');
  for (const expected of [fixture.short(fixture.initial), fixture.short(latest), 'Reinstalled: ledger@ledger', '/reload-plugins', 'Warning: skipped (no claude CLI on PATH)']) {
    assert.ok(rest.includes(expected), stderr);
  }
});

test('deploy --latest that stops before the deploy reports only the error, and whether it needs the operator', async (t) => {
  const fixture = deployRepo(t);
  writeFileSync(path.join(fixture.repo, 'notes.txt'), 'edited\n');
  assert.deepEqual(Object.keys((await deployLatestJson(fixture.repo)).report), ['ok', 'error', 'needsOperator']);
});

test('deploy --latest fetches with git terminal prompts turned off', async (t) => {
  const fixture = deployRepo(t);
  const seen = path.join(fixture.home, 'terminal-prompt.txt');
  sshOrigin(t, fixture, `printf '%s' "\${GIT_TERMINAL_PROMPT-unset}" > '${seen}'\nexit 1\n`);
  stopped(await deployLatestJson(fixture.repo));
  assert.equal(readFileSync(seen, 'utf8'), '0');
});

test('deploy --latest stops and names the fetch when the fetch runs out of time', async (t) => {
  const fixture = deployRepo(t);
  sshOrigin(t, fixture, 'sleep 6\n');
  const started = Date.now();
  const error = stopped(await deployLatestJson(fixture.repo, { timeLimitMs: 2000 }));
  oneLine(error);
  assert.match(error, /^Nothing deployed: git fetch origin main ran out of time/);
  assert.ok(Date.now() - started < 5000, `${Date.now() - started} ms`);
  assert.deepEqual(fixture.runs(), []);
});

test('deploy --latest gives bin/deploy only the time the fetch left, and reports the move when it runs out', async (t) => {
  const fixture = deployRepo(t);
  fixture.stub({ sleepMs: 8000 });
  const latest = fixture.pushed('Remote commit');
  const started = Date.now();
  const run = await deployLatestJson(fixture.repo, { timeLimitMs: 3000 });
  assert.ok(Date.now() - started < 4000, `${Date.now() - started} ms`);
  assert.match(stopped(run), /bin\/deploy ran out of time/);
  const report = run.report as Extract<Report, { ok: false }> & Partial<Deployed>;
  assert.deepEqual({ from: report.from, to: report.to }, { from: fixture.short(fixture.initial), to: fixture.short(latest) });
});
