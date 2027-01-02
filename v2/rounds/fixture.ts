import { spawn } from 'node:child_process';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { TestContext } from 'node:test';
import { PlanningStore } from '../core/planning.js';
import type { Report } from '../core/progress.js';
import { FollowStore, type Followed, type Observation } from '../follow/store.js';
import { repeat } from '../procedures/repeat.js';
import { startFixtureServer } from '../server/server.js';
import type { DiscoveryItem, ReadOptions } from './discovery.js';
import { stableScope } from './journal.js';
import { previewService } from './live.js';
import type { PullFacts } from './pulls.js';
import { session, settleRounds, type RoundInput } from './session.js';

// One space with invented pull requests and a stand-in for GitHub, for the round tests.
export const space = 'garden', repo = 'team/garden', operator = 'operator', repoId = '123';
export const A = 'a'.repeat(40), B = 'b'.repeat(40);
export const scope = stableScope(operator, space, repoId);
export const at = Date.UTC(2026, 11, 1, 9);
export const form = (postAs: string, text: string, problems = 'none', risk = 'Only the water folder') => `Post as: ${postAs}\nRisk: ${risk}\nProblems: ${problems}\n\n${text}`;
export const comment = form('comment', 'Thanks! Does this also cover **dry** soil?\n\n- One more line.');
export const labels = (answer: any) => answer.choices.map((c: any) => c.label);

export function setup(t: TestContext, reviewer = true) {
  const dir = mkdtempSync(join(tmpdir(), 'round-'));
  const file = join(dir, 'planning.sqlite'), inboxFile = join(dir, 'pr-inbox.sqlite');
  const sources = { store: PlanningStore.create(file), inboxFile };
  const db = new DatabaseSync(inboxFile);
  const follow = new FollowStore(db);
  t.after(() => { sources.store.close(); db.close(); rmSync(dir, { recursive: true, force: true }); });
  t.mock.timers.enable({ apis: ['Date'], now: at });
  sources.store.apply({ action: 'create-space', spaceId: space, title: 'Garden', operation: 'space', repositories: [repo],
    logins: { own: ['robin'], internal: ['kim-soil'], reviewBots: ['garden-bot'] } });
  const id = 'd'.repeat(64);
  if (reviewer) sources.store.writeBatch(() => sources.store.appendWorkflow(operator, 'version', id, '1', {
    id, spaceId: space, spaceTitle: 'Garden', version: 1, includes: [], fields: ['repo', 'pr', 'head'],
    reviewer: { repo, role: 'reviewer', context: 'sdk-duty' },
    plan: { key: 'review', title: 'Review {{pr}}', children: [
      { key: 'triage', title: 'Triage the PR' }, { key: 'draft', title: 'Draft the review', dependsOn: ['triage'] }] },
  }));
  // GitHub as the round sees it.
  const items: DiscoveryItem[] = [];
  const pulls = new Map<number, PullFacts>();
  const reads: string[] = [];
  let gaps: string[] = [], failing = false, saves = 0;
  const discover = async (name: string, since: number, until: number, options?: ReadOptions) => {
    const now = Date.now();
    // Real discovery refuses a scan it did not start for this name.
    if (options?.scan && options.scan.repo !== name) throw Error('Invalid value');
    if (options?.pulls) {
      const { numbers, older } = options.pulls;
      reads.push('pulls ' + numbers.join(',') + (older ? 'older ' + (older.after ?? 'start') : ''));
      if (failing) return { repoId: '', prs: [], issues: [], requests: 1, gaps: ['pulls'] };
      const found = numbers.flatMap(n => pulls.has(n) ? [{ ...pulls.get(n)!, at: now }] : []);
      const open = older ? [...pulls.values()].filter(p => p.createdAt < at - 30 * 86_400_000 && !older.skip(p)) : [];
      const from = older?.after ? open.findIndex(p => p.number === Number(older.after)) + 1 : 0;
      const page = open.slice(from, from + (older?.count ?? 0));
      return { repoId, prs: [], issues: [], requests: 1, gaps: [], pulls: [...found, ...page.map(p => ({ ...p, at: now }))],
        ...(older && { older: { numbers: page.map(p => p.number), next: from + page.length < open.length ? String(page.at(-1)!.number) : null } }) };
    }
    reads.push('since ' + since);
    const scan = gaps.length ? { repo: name, repoId, since, until, gaps, stopped: false, rows: items,
      positions: { prs: { oldest: 0, phase: 'scan' as const, cursors: [], restarted: false }, issues: { oldest: 0, phase: 'done' as const, cursors: [], restarted: false } } } : undefined;
    const old = (i: DiscoveryItem) => i.event.startsWith('updated-');
    return { repoId, requests: 1, gaps, scan, prs: items.filter(i => i.kind === 'pr' && !old(i)), issues: items.filter(i => i.kind === 'issue'), updated: items.filter(old) };
  };
  const later = (ms: number) => t.mock.timers.tick(ms);
  const f = {
    sources, db, dir, follow, items, pulls, reads, discover, later, id,
    setGaps: (value: string[]) => { gaps = value; }, fail: (value: boolean) => { failing = value; },
    reopen() { sources.store.close(); sources.store = PlanningStore.open(file); },
    /** One step of an agent that prepares every draft it is given. */
    async run(action = 'open', token?: string, authorize = () => {}): Promise<any> {
      const answer = await f.send({ action, ...(token && { token }) }, authorize);
      if (answer.phase !== 'prepare') return answer;
      for (const item of answer.prepare) f.draft(item);
      const { changed, unreadable } = answer;
      return { ...(changed && { changed }), ...(unreadable && { unreadable }), ...await f.run('next', answer.token) };
    },
    /** What the returned `save` command does. */
    draft({ task, head }: { task: string; head: string }, text = comment) {
      return sources.store.saveText({ spaceId: space, taskId: task, operation: 'draft-' + ++saves, agent: 'Agent', kind: 'draft', text, head }).operation;
    },
    card: (number: number) => f.entries().find(e => e.item.title.startsWith('#' + number + ' '))!.item.id,
    saved: (number: number) => sources.store.readSaved(space, f.card(number)).draft,
    /** A review tree that someone starts by hand, or one that a round made before it drafted first. */
    tree(number: number, { head = A, round = false } = {}) {
      const alias = JSON.stringify([operator, space, repo]);
      if (!sources.store.roundCheckpoint(alias)) sources.store.writeBatch(() => sources.store.roundCheckpoint(alias, JSON.stringify({ repoId })));
      const input = { action: 'start', id, inputs: { repo, pr: `https://github.com/${repo}/pull/${number}`, head }, resumeAware: true };
      const observe = () => [{ repo, number, repoId, active: true, gapAt: null, observation: { at: Date.now(), state: 'open', draft: false, merged: false, base: 'main', head } }] as unknown as Followed[];
      const start = (confirm?: string) => repeat(sources.store, operator, space, { ...input, ...(confirm && { confirm }) }, 'agent', observe);
      const { run } = start((start() as { digest: string }).digest) as { run: { id: string; taskId: string } };
      if (round) {
        const raw = new DatabaseSync(file);
        raw.prepare("UPDATE run_summary SET round='old' WHERE run=?").run(run.id);
        raw.close();
      }
      return run.taskId;
    },
    async send(input: object, authorize = () => {}): Promise<any> {
      const preview = previewService(sources, discover, Date.now);
      return JSON.parse(JSON.stringify(await session(sources, preview, operator, dir, space, { repo, order: 3, ...input } as RoundInput, authorize)));
    },
    /** A new pull request from outside, as discovery and the question read see it. */
    pull(number: number, extra: Partial<PullFacts> = {}) {
      const created = Date.now() - 60_000;
      pulls.set(number, { number, title: 'Water plant ' + number, author: 'sprout', external: true, state: 'open', draft: false, head: A, base: 'main',
        createdAt: created, at: Date.now(), additions: 10, deletions: 2, files: 1, areas: ['src/water'], ci: 'CI passed', checks: 'SUCCESS', awaiting: 0, ciSafety: { safe: true }, asked: [], reviewed: [], others: [], ...extra });
      items.push({ kind: 'pr', number, title: 'Water plant ' + number, author: 'sprout', at: created, arrivalAt: created, event: 'created-' + created, open: true,
        external: true, draft: false, head: extra.head ?? A });
    },
    issue(number: number) {
      const created = Date.now() - 60_000;
      items.push({ kind: 'issue', number, title: 'Dry soil ' + number, author: 'sprout', at: created, arrivalAt: created, event: 'created-' + created, open: true, external: true });
    },
    /** What the observer reads. The host tick then settles links and tasks. */
    observe(number: number, extra: Partial<Observation> = {}) {
      const ref = { repo, repoId, number };
      follow.follow(ref);
      follow.observe(ref, { at: Date.now(), state: 'open', head: A, checks: 'SUCCESS', reviews: 'r', comments: 'c', draft: false, merged: false,
        base: 'main', author: 'sprout', title: 'Water plant ' + number, reviewStates: [], reviewFingerprints: [], triage: {}, ...extra } as Observation);
      settleRounds(sources, space);
    },
    /** The same for the one issue of a test. A gap keeps the last snapshot. */
    observeIssue(state: 'open' | 'closed' | 'gap') {
      if (state === 'gap') db.prepare('UPDATE issue_sources SET gapAt=?').run(Date.now());
      else db.prepare('UPDATE issue_sources SET repoId=?, snapshot=?, gapAt=NULL').run(repoId,
        JSON.stringify({ at: Date.now(), title: 'Dry soil', state, labels: [], assignees: [], comments: 'c' }));
      settleRounds(sources, space);
    },
    /** A round that finds these pull requests, and the card it makes for each. */
    async tracked(...numbers: number[]) {
      for (const n of numbers) f.pull(n);
      await f.run('continue', (await f.run()).token);
      for (const n of numbers) f.observe(n);
      later(60_000);
      return numbers.map(f.card);
    },
    report(itemId: string, stage: Report['stage'], note = 'Evidence', agent = 'Agent') {
      sources.store.report({ itemId, spaceId: space, revision: f.stage(itemId)?.revision ?? 0, agent, stage, note });
    },
    hand(id: string, number: number, kind: 'tracking' | 'delivery' = 'tracking') {
      if (!sources.store.get(id)) sources.store.createAndPlace({ action: 'create', operation: 'make-' + id, id, kind: 'task', title: id }, space, 'place-' + id);
      f.linkPull(id, number, kind);
    },
    linkPull(taskId: string, number: number, kind: 'tracking' | 'delivery' = 'tracking', revision = 0, action = 'link-pr') {
      sources.store.applyPrRequirement({ spaceId: space, taskId, pr: { ...(action === 'link-pr' && { repo }), repoId, number, forge: 'github.com' }, action, revision,
        operation: [action, taskId, number, revision].join('-'), ...(action === 'link-pr' && { kind, ...(kind === 'delivery' && { condition: 'merge', base: 'main' }) }),
      } as Parameters<PlanningStore['applyPrRequirement']>[0]);
    },
    /** Open, look for new work and go to the first question. */
    async first() { return f.run('next', (await f.run('continue', (await f.run()).token)).token); },
    stage: (task: string) => sources.store.latestReports(space, [task])[0]?.report,
    journal: () => JSON.parse(sources.store.roundCheckpoint(scope)!),
    entries: () => sources.store.planningStructure(space),
  };
  return f;
}
export const numberOf = (answer: any) => Number(answer.pullRequest.url.split('/').at(-1));

/** A host for the signed client, on the real clock. `folder` holds its key. */
export async function host(t: TestContext, f: ReturnType<typeof setup>) {
  t.mock.timers.reset();
  const grants = join(f.dir, 'grants.json');
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const id = createHash('sha256').update(publicKey.export({ type: 'spki', format: 'der' })).digest('hex');
  writeFileSync(join(f.dir, 'planning-key.pem'), privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  writeFileSync(grants, JSON.stringify({ [id]: { access: 'all-spaces', expiresAt: Date.now() + 600_000, publicKey: publicKey.export({ type: 'spki', format: 'pem' }) } }));
  const { server, url } = await startFixtureServer(f.sources.store, f.dir, 0, undefined, undefined, undefined, undefined, undefined, undefined,
    f.sources.inboxFile, undefined, undefined, grants, f.discover);
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { url, grants };
}

type Written = { user: { login: string }; body: string; html_url: string; commit_id?: string; state?: string };
/** What the stand-in for `gh` reads and writes. `fail` names calls that stop, `cut` one that works and then kills the shell, `lose` one that works and then reports an error. */
export type Hub = { heads: Record<string, string>; closed: string[]; reviews: Record<string, Written[]>; comments: Record<string, Written[]>; requested: Record<string, string[]>; runs: string[];
  /** Every request for a review, also one that was answered or removed. */
  events: Record<string, { event: string; created_at: string; review_requester: { login: string }; requested_reviewer: { login: string } }[]>;
  fail?: string; cut?: string; lose?: string; slow?: number; writes: string[] };

/** The real client as `ledger-v2` and a stand-in for `gh`, both on the PATH of `sh`. */
export function shell(f: ReturnType<typeof setup>, url: string) {
  const bin = join(f.dir, 'bin'), state = join(f.dir, 'hub.json');
  mkdirSync(bin);
  const client = new URL('../everywhere/client.mjs', import.meta.url).href;
  writeFileSync(join(bin, 'cli.mjs'), `import { dispatch } from ${JSON.stringify(client)};
    try { console.log(JSON.stringify(await dispatch(${JSON.stringify(url)}, 'default', process.argv.slice(2), ${JSON.stringify(f.dir)}, 'all-spaces-planning', {}))); }
    catch (error) { console.error(error.message); process.exitCode = 1; }`);
  writeFileSync(join(bin, 'ledger-v2'), `#!/bin/sh\nexec "${process.execPath}" "${join(bin, 'cli.mjs')}" "$@"\n`, { mode: 0o755 });
  writeFileSync(join(bin, 'gh.cjs'), `
    const fs = require('node:fs'), { execFileSync } = require('node:child_process');
    const args = process.argv.slice(2), file = ${JSON.stringify(state)}, call = args.join(' ');
    const hub = JSON.parse(fs.readFileSync(file, 'utf8'));
    const option = name => args[args.indexOf(name) + 1], has = name => args.includes(name);
    const fields = Object.fromEntries(args.flatMap((a, i) => a === '-f' ? [[args[i + 1].split('=')[0], args[i + 1].slice(args[i + 1].indexOf('=') + 1)]] : []));
    const show = value => process.stdout.write(has('--jq') ? execFileSync('jq', ['-r', option('--jq')], { input: JSON.stringify(value) }) : JSON.stringify(value) + '\\n');
    if (hub.fail && call.includes(hub.fail)) { process.stdout.write('{"message":"Bad gateway","status":"502"}'); console.error('gh: HTTP 502'); process.exit(1); }
    const path = args.find(a => a.startsWith('repos/')) ?? '', number = /(?:pulls|issues|pull)\\/(\\d+)/.exec(call)?.[1], method = has('-X') ? option('-X') : 'GET';
    const write = change => {
      // Another process can write at the same time, so read again right before.
      const now = JSON.parse(fs.readFileSync(file, 'utf8')); change(now); now.writes.push(call);
      fs.writeFileSync(file + process.pid, JSON.stringify(now)); fs.renameSync(file + process.pid, file);
      if (hub.cut && call.includes(hub.cut)) process.kill(process.ppid, 'SIGKILL');
      if (hub.lose && call.includes(hub.lose)) { console.error('gh: connection lost'); process.exit(1); }
    };
    const add = (now, list, extra) => (now[list][number] ??= []).push({ user: { login: 'Robin' }, body: fields.body, html_url: 'https://github.com/team/garden/pull/' + number + '#' + list, ...extra });
    const states = { COMMENT: 'COMMENTED', APPROVE: 'APPROVED', REQUEST_CHANGES: 'CHANGES_REQUESTED' };
    if (hub.slow) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, hub.slow);
    if (args[1] === 'user') console.log('robin');
    else if (args[0] === 'pr' && args[1] === 'view') show({ state: hub.closed.includes(number) ? 'CLOSED' : 'OPEN', headRefOid: hub.heads[number] ?? '${A}' });
    else if (args[0] === 'pr' && args[1] === 'close') write(now => now.closed.push(number));
    else if (path.includes('/requested_reviewers')) {
      if (method === 'GET') show({ users: (hub.requested[number] ?? []).map(login => ({ login })), teams: [] });
      else write(now => {
        now.requested[number] = method === 'POST' ? [fields['reviewers[]']] : [];
        if (method === 'POST') (now.events[number] ??= []).push({ event: 'review_requested', created_at: new Date().toISOString().slice(0, 19) + 'Z', review_requester: { login: 'Robin' }, requested_reviewer: { login: fields['reviewers[]'] } });
      });
    } else if (path.includes('/events')) show(hub.events[number] ?? []);
    else if (path.includes('/reviews')) {
      if (method === 'GET') show(hub.reviews[number] ?? []); else write(now => add(now, 'reviews', { commit_id: fields.commit_id, state: states[fields.event] }));
    } else if (path.includes('/comments')) {
      if (method === 'GET') show(hub.comments[number] ?? []); else write(now => add(now, 'comments'));
    } else if (path.endsWith('/approve')) write(now => { now.runs = now.runs.filter(id => !path.includes('/' + id + '/')); });
    else if (path.includes('/actions/runs')) show({ workflow_runs: hub.runs.map(id => ({ id })) });
    else { console.error('unknown call ' + call); process.exit(2); }`);
  writeFileSync(join(bin, 'gh'), `#!/bin/sh\nexec "${process.execPath}" "${join(bin, 'gh.cjs')}" "$@"\n`, { mode: 0o755 });
  const hub = (change: Partial<Hub> = {}): Hub => {
    const now = { ...(JSON.parse(readFileSync(state, 'utf8')) as Hub), ...change };
    writeFileSync(state, JSON.stringify(now));
    return now;
  };
  writeFileSync(state, JSON.stringify({ heads: {}, closed: [], reviews: {}, comments: {}, requested: {}, events: {}, runs: [], writes: [] } satisfies Hub));
  const run = (command: string, sh = 'sh') => new Promise<{ code: number | null; out: string; err: string }>(done => {
    const child = spawn(sh, ['-c', command], { cwd: f.dir, env: { ...process.env, PATH: bin + ':' + process.env.PATH } });
    let out = '', err = '';
    child.stdout.on('data', chunk => { out += chunk; });
    child.stderr.on('data', chunk => { err += chunk; });
    child.on('close', code => done({ code, out, err }));
  });
  return { hub, run,
    /** A Ledger command that must work. */
    async cli(command: string): Promise<any> {
      const { code, out, err } = await run(command);
      if (code) throw Error(command + ': ' + err);
      return JSON.parse(out);
    },
    /** Time goes by, so that what was begun no longer counts as running. */
    wait() {
      const db = new DatabaseSync(join(f.dir, 'planning.sqlite'));
      db.exec('UPDATE round_setups SET at=at-600000');
      db.close();
    } };
}
/** The command in a line of `next`. */
export const commandIn = (line: string) => /`((?:text=|ledger-v2).*)`/s.exec(line)![1];
