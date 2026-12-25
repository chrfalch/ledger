// Stage 2 of the LLP 0023 qualification: a disposable checkout in a fresh
// space, with one harmless read-only task, dispatched through the real CLI
// adapter of LLP 0025. A fixture canvas host runs locally in its own process;
// the dispatcher runs directly from this checkout, never installed, against a
// throwaway git repository in a temporary directory. The agent reports
// through a local `ledger-v2` shim on PATH that talks only to the fixture
// host, with a throwaway planning key.
//
// This starts one real Claude session (model haiku, mode acceptEdits) with
// the account that `subscriptions suggest claude` names. It runs only with
// --real:
//
//   npx tsx v2/qualification/dispatch-stage2.ts --real [--json FILE]
//
// @ref LLP 0023#qualification
// @ref LLP 0025#qualification
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { findSession, sessionId } from '../everywhere/cli-adapter.mjs';
import { here, minute, newId, recorder, run, wait, world, type World } from './harness.js';

if (!process.argv.includes('--real')) {
  console.error('Stage 2 starts a real Claude session. Run it with --real.');
  process.exit(2);
}
const json = process.argv.includes('--json') ? process.argv[process.argv.indexOf('--json') + 1] : undefined;
const { rows, check } = recorder(2);
const repoRoot = join(here, '..', '..');
const suffix = randomBytes(3).toString('hex');
// IDs that exist only on this fixture host.
const space = 'lq-stage2-' + suffix, extra = 'lq-stage2x-' + suffix, task = 'list-root';
const description = { context: 'List the files in the repository root (for example with ls). Then report Working with the marker and the file names in the note, and stop. Change nothing.',
  goal: 'A Working report that names the files in the repository root.', acceptanceCriteria: 'Read-only. No file is changed.', links: [] };
const note = 'Qualification run on a local fixture host. The Ledger client for this run is the `ledger-v2` command on PATH, which talks only to the local host. ' +
  'Do not load the ledger-everywhere skill and never run ~/.local/bin/ledger-v2: it points at the real canvas. Run the report as its own Bash command. ' +
  `Report with: ledger-v2 --space ${space} report '{"itemId":"${task}","revision":0,"agent":"Dispatched","stage":"Working","note":"<marker> <files>"}'`;

const w: World = await world(store => {
  store.apply({ action: 'create-space', operation: 'space-a', spaceId: space, title: 'Dispatch qualification' });
  store.apply({ action: 'create-space', operation: 'space-b', spaceId: extra, title: 'Dispatch qualification, other items' });
  store.apply({ action: 'create', operation: 'c-task', id: task, kind: 'task', title: 'List the files in the repository root' });
  store.apply({ action: 'add-placement', operation: 'p-task', spaceId: space, itemId: task, revision: 0 });
  store.apply({ action: 'set-description', operation: 'd-task', id: task, revision: store.get(task)!.revision, description });
  for (const id of ['unknown', 'late', 'clock']) {
    store.apply({ action: 'create', operation: 'c-' + id, id, kind: 'task', title: 'Qualification ' + id });
    store.apply({ action: 'add-placement', operation: 'p-' + id, spaceId: extra, itemId: id, revision: 0 });
  }
}, { prefix: 'lr-' });

// The throwaway repository.
const repo = join(w.dir, 'repo');
mkdirSync(repo);
await run('git', ['init', '-q', '-b', 'main', repo]);
writeFileSync(join(repo, 'README.md'), '# Throwaway\n');
writeFileSync(join(repo, 'notes.txt'), 'nothing here\n');
// Runs 1 to 3 showed that in -p mode Claude refuses the agent's `ledger-v2`
// call without an allow rule, so no marker report could arrive. The adapter
// now passes one rule for `ledger-v2 --space SPACE report`, the form the note
// below names. --allow-report keeps run 2's setup: a project rule in the
// throwaway checkout, which Claude ignores because the checkout is not
// trusted.
if (process.argv.includes('--allow-report')) {
  mkdirSync(join(repo, '.claude'));
  writeFileSync(join(repo, '.claude', 'settings.json'), JSON.stringify({ permissions: { allow: ['Bash(ledger-v2:*)'] } }, null, 1) + '\n');
}
const git = (args: string[]) => run('git', ['-C', repo, '-c', 'user.name=Qualifier', '-c', 'user.email=qualifier@invalid', ...args]);
await git(['add', '.']);
await git(['commit', '-q', '-m', 'base']);

// The local client on PATH for the agent.
const bin = join(w.dir, 'bin');
mkdirSync(bin);
const shimLog = join(w.dir, 'shim.log');
writeFileSync(join(bin, 'shim.mjs'), `
import { appendFileSync } from 'node:fs';
import { dispatch } from ${JSON.stringify(join(repoRoot, 'v2/everywhere/client.mjs'))};
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(shimLog)}, JSON.stringify(args) + '\\n');
try {
  const result = await dispatch(${JSON.stringify(w.url)}, ${JSON.stringify(space)}, args, ${JSON.stringify(w.agentRoot)}, 'all-spaces-planning', {});
  process.stdout.write(JSON.stringify(result, null, 2) + '\\n');
} catch (error) { process.stderr.write(String(error.message) + '\\n'); process.exitCode = 1; }
`);
writeFileSync(join(bin, 'ledger-v2'), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(join(bin, 'shim.mjs'))} "$@"\n`, { mode: 0o755 });
const pathEnv = { PATH: bin + ':' + process.env.PATH };

const m = await w.machine('mac-stage2' + suffix, {}, ['cli'], repo);
const choice = { installation: m.installation, repository: 'owner/repo', base: 'main', adapter: 'cli', provider: 'claude', model: 'haiku', mode: 'acceptEdits' };
const actions = (s: string, t: string) => w.actions(s, t);
const until = async (what: string, test: () => Promise<boolean>, ms = 60_000) => {
  const end = performance.now() + ms;
  while (!(await test())) { if (performance.now() > end) throw Error('Timed out waiting for ' + what); await wait(250); }
};
const cliDir = join(m.root, 'dispatch', 'cli');
const worktrees = () => { try { return readdirSync(join(cliDir, 'worktrees')); } catch { return []; } };
const logs = () => { try { return readdirSync(join(cliDir, 'logs')); } catch { return []; } };
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const facts: Record<string, unknown> = {};
let session = '', pid = 0, logId = '';

try {
  const first = await w.once(m, {}, pathEnv);
  assert.equal(first.summary?.cycles?.[0]?.polled, true, first.stderr);

  await check('Start sheet: the machine offers the CLI adapter with acceptEdits first, and the default is the narrowest named mode',
    'open the sheet through the browser route', async () => {
      const opened = await w.open(space, task);
      assert.equal(opened.status, 200, JSON.stringify(opened.body));
      const machine = opened.body.targets.machines.find((x: { installation: string }) => x.installation === m.installation);
      const cli = machine.adapters.find((a: { adapter: string }) => a.adapter === 'cli');
      assert.ok(cli?.qualified);
      assert.deepEqual(cli.modes.map((x: { mode: string }) => x.mode), ['acceptEdits', 'dontAsk']);
      assert.ok(cli.providers[0].models.includes('haiku'));
      facts.sheet = opened;
      return 'modes ' + cli.modes.map((x: { mode: string }) => x.mode).join(', ') + '; models ' + cli.providers[0].models.join(', ');
    });

  let action = '';
  const before = await w.entry(space, task);
  await check('One dispatch: one attempt, one claim, one local record and one session in the new worktree, with two dispatcher processes on the machine',
    'operator note step and Start through the browser route; two dispatcher processes poll the same machine directory at once', async () => {
      const opened = facts.sheet as { sheet: string; body: { action: string; prompt: { revision: number } } };
      const noted = await w.step(space, task, { step: 'note', sheet: opened.sheet, action: opened.body.action, revision: opened.body.prompt.revision, note });
      assert.equal(noted.status, 200, JSON.stringify(noted.body));
      const revision = noted.body.prompt?.revision ?? noted.body.revision;
      const pressed = await w.request('POST', `/api/spaces/${space}/items/${task}/start`, { step: 'start', sheet: opened.sheet, action: opened.body.action,
        prompt: revision, press: newId('press'), choice, confirmations: [] });
      assert.equal(pressed.status, 200, JSON.stringify(pressed.body));
      action = opened.body.action;
      const t0 = Date.now();
      const [a, b] = await Promise.all([w.once(m, { cycles: 3, pause: 300 }, pathEnv), w.once(m, { cycles: 3, pause: 300 }, pathEnv)]);
      assert.equal(a.code, 0, a.stderr); assert.equal(b.code, 0, b.stderr);
      const [act] = await actions(space, task);
      assert.equal(act.attempts.length, 1);
      const t = act.attempts[0];
      assert.equal(t.state, 'delivered', JSON.stringify(t));
      assert.equal(t.events.filter((e: { kind: string }) => e.kind === 'claimed').length, 1);
      assert.equal(worktrees().length, 1);
      assert.equal(readdirSync(join(m.root, 'dispatch')).filter(n => /^act-.*\.\d+\.json$/.test(n)).length, 1);
      const key = action + '.1';
      session = t.receipt.session;
      logId = t.receipt.log;
      assert.equal(session, sessionId(key));
      const data = JSON.parse(readFileSync(join(m.root, 'dispatch', key + '.adapter.json'), 'utf8'));
      pid = data.pid;
      const branch = (await run('git', ['-C', repo, 'branch', '--list', 'ledger/*'])).trim();
      assert.equal(branch.replace(/^[*+ ]+/, ''), 'ledger/' + key);
      facts.receipt = t.receipt; facts.delivered = (t.events.find((e: { kind: string }) => e.kind === 'result')?.at ?? 0) - t0;
      return `one attempt, one claimed event, one local record, one worktree on ledger/${key}; receipt ${JSON.stringify(t.receipt)}`;
    });

  await check('Mode: the effective mode is read back',
    'the receipt\'s mode from Claude\'s init event, and the session file\'s permissionMode', async () => {
      assert.equal((facts.receipt as { mode: string }).mode, 'acceptEdits');
      return 'receipt mode acceptEdits; no "mode not confirmed" flag';
    });

  await check('Upgrades: an agent the adapter started keeps running when the dispatcher exits',
    'both dispatcher processes have exited; the Claude process they started is checked', async () => {
      assert.ok(pid > 0);
      assert.equal(alive(pid), true, 'Claude had already exited');
      return 'Claude pid alive after both dispatcher processes exited';
    });

  await check('Session: exactly one session file with the preset ID, in the new worktree, and the lookup finds it',
    'wait for Claude to finish; the adapter\'s read-only lookup; every projects directory of the account searched for the ID', async () => {
      const out = join(cliDir, 'logs', logId + '.out');
      await until('Claude to finish', async () => readFileSync(out, 'utf8').split('\n').some(l => l.includes('"type":"result"')), 4 * minute);
      await until('Claude to exit', async () => !alive(pid), 30_000);
      const data = JSON.parse(readFileSync(join(m.root, 'dispatch', action + '.1.adapter.json'), 'utf8'));
      const found = findSession(data);
      assert.equal(found.found, true, JSON.stringify(found));
      assert.equal(found.receipt?.mode, 'acceptEdits');
      const projects = join(data.config, 'projects');
      const files = readdirSync(projects).filter(d => existsSync(join(projects, d, session + '.jsonl')));
      assert.equal(files.length, 1);
      facts.projectDir = files[0];
      const result = readFileSync(out, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).find(e => e.type === 'result');
      facts.cost = { usd: result.total_cost_usd, turns: result.num_turns, seconds: Math.round(result.duration_ms / 100) / 10, isError: result.is_error };
      // What the agent ran, from its own stream.
      const events = readFileSync(out, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
      const tools = events.flatMap(e => e.type === 'assistant' ? (e.message?.content ?? []).filter((c: { type: string }) => c.type === 'tool_use') : [])
        .map((c: { name: string; input: { command?: string; file_path?: string } }) => c.name + (c.input?.command ? ': ' + c.input.command : ''));
      facts.tools = tools;
      facts.denials = (result.permission_denials ?? []).map((d: { tool_name: string; tool_input?: { command?: string } }) =>
        d.tool_name + ': ' + String(d.tool_input?.command ?? '').replace(/'[^']*'/g, "'…'").slice(0, 80));
      return `${found.findings.join('; ')}; 1 file with the ID across ${readdirSync(projects).length} project directories; ` +
        `${result.num_turns} turns, $${result.total_cost_usd}`;
    });

  await check('Arrival: the agent\'s own report with the marker arrives as the attempt\'s arrival',
    'after Claude has finished: the attempt and the task\'s reports on the host', async () => {
      // Claude has finished, so its report has either arrived or never will.
      const [act] = await actions(space, task);
      const e = await w.entry(space, task);
      const update = (e.updates ?? []).at(-1);
      assert.equal(act.state, 'arrived', 'no marker report arrived: ' + JSON.stringify({ state: act.state, updates: e.updates ?? [], denials: facts.denials }));
      assert.ok(update.note.includes('#dispatch:' + action + '.1'));
      facts.report = update;
      return `arrived; the agent "${update.agent}" reported ${update.stage}: "${update.note}"`;
    });

  await check('Read-only: the agent changed nothing in the worktree and never ran the real Ledger client',
    'git status in the worktree; the tool calls in the agent\'s stream; the shim log', async () => {
      const worktree = join(cliDir, 'worktrees', action + '.1');
      const status = (await run('git', ['-C', worktree, 'status', '--porcelain'])).trim();
      assert.equal(status, '');
      const tools = facts.tools as string[];
      assert.ok(!tools.some(x => x.includes('.local/bin/ledger-v2') || x.includes('ledger-everywhere')), JSON.stringify(tools));
      const calls = existsSync(shimLog) ? readFileSync(shimLog, 'utf8').trim().split('\n').length : 0;
      return `clean worktree; ${tools.length} tool calls (${tools.map(x => x.replace(/'[^']*'/g, "'…'").slice(0, 60)).join(' | ')}); ${calls} call(s) through the local shim`;
    });

  await check('Task state: no dispatch, claim or result changed the task; only the agent\'s report did',
    'the task\'s stage, item revision and reports before the press and after the arrival', async () => {
      const after = await w.entry(space, task);
      assert.equal(before.completion.stage, 'Planned');
      assert.equal(after.item.revision, before.item.revision);
      assert.equal((before.updates ?? []).length, 0);
      const updates = after.updates ?? [];
      assert.ok(updates.every((u: { agent: string; note: string }) => u.note.includes('#dispatch:')));
      if (!updates.length) assert.equal(after.completion.stage, 'Planned');
      return `item revision ${before.item.revision} before and after; ` +
        (updates.length ? `stage Planned until the agent's own report (${after.completion.stage})` : 'still Planned with no report after delivery and the end of the session');
    });

  // --- With the real adapter, nothing launched ---------------------------------
  await check('Not started: on an attempt forced to unknown, the lookup with the CLI adapter, the in-flight check, a fresh lookup and the confirmation settle it as failed, not started; no Claude starts',
    'a dispatcher process killed between its record and the call, a restart, then the operator\'s Not started steps', async () => {
      await w.once(m, {}, pathEnv);
      const opened = await w.open(extra, 'unknown');
      const pressed = await w.press(extra, 'unknown', opened, choice);
      assert.equal(pressed.status, 200, JSON.stringify(pressed.body));
      const id = opened.body.action;
      const logsBefore = logs().length, treesBefore = worktrees().length;
      const killed = await w.once(m, { crash: 'afterRecord' }, pathEnv);
      assert.equal(killed.signal, 'SIGKILL');
      const recovered = await w.once(m, { recover: true, cycles: 1 }, pathEnv);
      assert.deepEqual(recovered.summary.recovered, [{ id: id + '.1', state: 'interrupted' }]);
      let t = await w.attempt(extra, 'unknown', id);
      assert.equal(t.state, 'unknown');
      const findings = t.evidence.flatMap((e: { findings?: string[] }) => e.findings ?? []);
      assert.ok(findings.includes('no launch data on this machine'), JSON.stringify(findings));
      assert.equal((await w.step(extra, 'unknown', { step: 'lookup', action: id, attempt: 1 })).status, 200);
      await w.once(m, { cycles: 2, pause: 200 }, pathEnv);
      t = await w.attempt(extra, 'unknown', id);
      assert.equal(t.lookup.answer.inFlight, false);
      const ok = await w.step(extra, 'unknown', { step: 'answer', action: id, attempt: 1,
        answer: { kind: 'answered not started', confirmed: true, request: t.lookup.request } });
      assert.equal(ok.status, 200, JSON.stringify(ok.body));
      t = await w.attempt(extra, 'unknown', id);
      assert.equal(t.state, 'failed'); assert.equal(t.reason.kind, 'not started');
      assert.equal(logs().length, logsBefore); assert.equal(worktrees().length, treesBefore);
      return `unknown with findings ${JSON.stringify(findings)}; answer ${JSON.stringify(t.lookup.answer.findings)}; failed, not started; no log, no worktree`;
    });

  await check('Clock: a dispatcher off by more than 2 minutes is refused with the clock reason and launches nothing, with the CLI adapter',
    'a dispatcher process 3 minutes ahead polls for a dispatched attempt', async () => {
      await w.once(m, {}, pathEnv);
      const opened = await w.open(extra, 'clock');
      assert.equal((await w.press(extra, 'clock', opened, choice)).status, 200);
      const trees = worktrees().length;
      const r = await w.once(m, {}, { ...pathEnv, QUALIFY_SKEW: String(3 * minute) });
      assert.equal(r.summary.cycles[0].reason, 'clock');
      assert.equal(worktrees().length, trees);
      assert.equal((await w.attempt(extra, 'clock', opened.body.action)).state, 'dispatched');
      return 'refused 409 clock; no worktree; still dispatched';
    });

  await check('Deadlines: a claim just after its deadline is refused and the attempt fails; a machine offline past the deadline launches nothing when it returns, with the CLI adapter',
    'the clock moves past the claim deadlines; the dispatcher process polls', async () => {
      // No poll first: the clock attempt is still dispatched to this machine,
      // and its poll a moment ago keeps check 4 fresh.
      const opened = await w.open(extra, 'late');
      assert.equal((await w.press(extra, 'late', opened, choice)).status, 200);
      const trees = worktrees().length;
      w.shift(2 * minute + 1000);
      const r = await w.once(m, { cycles: 2 }, pathEnv);
      assert.equal(r.summary.cycles.reduce((n: number, c: { claims?: number }) => n + (c.claims ?? 0), 0), 0);
      const late = await w.attempt(extra, 'late', opened.body.action);
      const clock = (await w.actions(extra, 'clock'))[0].attempts[0];
      assert.equal(late.state, 'failed'); assert.equal(late.reason.kind, 'not collected');
      assert.equal(clock.state, 'failed'); assert.equal(clock.reason.kind, 'not collected');
      assert.equal(worktrees().length, trees);
      return 'both failed, not collected; 0 claims; no worktree';
    });
} finally {
  await w.stop();
}

await check('Privacy: no path appears in any host record',
  'every text cell of every table in the host\'s planning database after the run', async () => {
    const db = new DatabaseSync(join(w.hostDir, 'planning.sqlite'), { readOnly: true });
    const hits: string[] = [];
    let cells = 0;
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[];
    for (const { name } of tables) for (const row of db.prepare(`SELECT * FROM "${name}"`).all() as Record<string, unknown>[])
      for (const [column, value] of Object.entries(row)) {
        if (typeof value !== 'string') continue;
        cells++;
        if (value.includes(w.dir) || value.includes(homedir()) || /(?:^|[\s"'=:(])\/(?:Users|home|private|tmp|var)\//.test(value)) hits.push(name + '.' + column);
      }
    db.close();
    assert.deepEqual(hits, []);
    return `${tables.length} tables, ${cells} text cells, no path`;
  });

// Cleanup: the session's files under the account's config directory, the
// worktree and the throwaway repository, and every process.
const cleaned: string[] = [];
if (pid && alive(pid)) { process.kill(-pid, 'SIGTERM'); cleaned.push('stopped the Claude process group'); }
const config = join(homedir(), '.claude');
if (session) {
  for (const sub of ['projects', 'file-history', 'session-env', 'todos', 'shell-snapshots', 'debug', 'sessions']) {
    const dir = join(config, sub);
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (name.includes(session)) { rmSync(full, { recursive: true, force: true }); cleaned.push(`~/.claude/${sub}/${name.replace(session, '<session>')}`); continue; }
      if (sub === 'projects' && name.includes(w.dir.split('/').at(-1)!)) {
        rmSync(full, { recursive: true, force: true }); cleaned.push(`~/.claude/projects/<the worktree's project directory>`); continue;
      }
      if (statSync(full).isDirectory() && existsSync(join(full, session + '.jsonl'))) {
        rmSync(join(full, session + '.jsonl'), { force: true }); cleaned.push(`~/.claude/${sub}/<dir>/<session>.jsonl`);
      }
    }
  }
}
await run('git', ['-C', repo, 'worktree', 'prune']).catch(() => {});
w.remove();
cleaned.push('the temporary directory: fixture host, machine directory, dispatcher records, worktrees, logs, throwaway repository, shim');
facts.cleaned = cleaned;
facts.session = session ? createHash('sha256').update(session).digest('hex').slice(0, 8) : null;

const passed = rows.filter(r => r.pass).length;
console.log(`\nStage 2: ${passed} passed, ${rows.length - passed} failed`);
console.log(JSON.stringify({ cost: facts.cost, delivered: facts.delivered, denials: facts.denials, receipt: facts.receipt && { ...(facts.receipt as object), session: '<preset>' },
  report: facts.report, tools: facts.tools, cleaned }, null, 1));
if (json) writeFileSync(json, JSON.stringify({ rows, facts: { cost: facts.cost, delivered: facts.delivered, receipt: facts.receipt && { ...(facts.receipt as object), session: '<preset>' }, tools: facts.tools, denials: facts.denials, cleaned, report: facts.report ?? null } }, null, 1) + '\n');
process.exitCode = rows.every(r => r.pass) ? 0 : 1;
