import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { promisify } from 'node:util';
import { ExecutionJournal, FixtureWitness, type Scheduled } from '../execution/journal.js';
import { Coordinator } from '../orchestration/coordinator.js';

const remote = process.env.LEDGER_D1_M5_2 === '1';
const run = promisify(execFile);
const inspect = (outside: number) => ({ kind: 'ready' as const, hostLimit: 1, parentLimit: 1,
  outside, validUntil: Date.now() + 30000, policyRevision: 'v1' });

test(`D.1 simultaneous capacity requests from ${remote ? 'M5-1 and M5-2' : 'two local processes'} survive a lost reply`, async t => {
  const root = mkdtempSync(join(tmpdir(), 'd1-'));
  const witness = new FixtureWitness(join(root, 'witness'));
  const file = join(root, 'hub');
  let db = new DatabaseSync(file);
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  let journal = ExecutionJournal.create(db, witness);
  const deadline = Date.now() + 90000;
  function job(operation: string, host: string, priority: number): Scheduled {
    return {
      start: { operation, host, installation: host, task: operation, caller: 'parent', repo: 'fixture',
        parentRun: 'run', session: null, provider: null, model: null, runtime: null },
      settings: { provider: 'fixture', model: 'recording', runtime: 'restricted', policyRevision: 'v1' },
      job: { operation, priority, dependsOn: [], deadline },
    };
  }
  let busy = 1;
  const queue = new Coordinator(journal, () => inspect(busy));
  const jobs = [job('ordinary', 'first', 0), job('urgent', 'second', 5)];
  assert.ok(queue.submit(jobs, { concurrency: 1, deadline }).every(op => op.detail === 'Host full'));
  // Bind installation to the channel, never to an identity in the request.
  // No remote files. Each client requests one claim and waits for its result.
  function client(installation: 'first' | 'second') {
    const offhost = remote && installation === 'second';
    const script = 'hostname; read -r ready && test "$ready" = ready && echo claim && read -r reply && echo "$reply"';
    const child = offhost
      ? spawn('ssh', ['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=5', 'mini2', script], { timeout: 30000 })
      : spawn('/bin/sh', ['-c', script], { timeout: 30000 });
    t.after(() => { child.stdin.end(); child.kill(); });
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    return { installation, child, lines, expected: offhost ? 'mac-mini-m5-pro-2' : hostname() };
  }
  const clients = [client('first'), client('second')];
  for (const peer of clients) assert.equal((await peer.lines.next()).value, peer.expected);
  busy = 0;
  for (const job of jobs) assert.equal(journal.status(job.start.operation, 'parent').state, 'registered');
  for (const peer of clients) peer.child.stdin.write('ready\n');
  for (const peer of clients) assert.equal((await peer.lines.next()).value, 'claim');
  const request = async (installation: string) => (await run(process.execPath, ['--import', 'tsx',
    join(import.meta.dirname, 'claim-reader.ts'), root, installation], { timeout: 15000 })).stdout.trim();
  const results = await Promise.all(clients.map(peer => request(peer.installation)));
  assert.ok(['idle', 'reconcile'].includes(results[0]!));
  assert.ok(['urgent', 'reconcile'].includes(results[1]!));
  clients[0]!.child.stdin.end(results[0] + '\n');
  assert.equal((await clients[0]!.lines.next()).value, results[0]);
  clients[1]!.child.stdin.end(); // drop the reply even if the claim committed
  assert.equal((await clients[1]!.lines.next()).done, true);
  db.close();
  db = new DatabaseSync(file);
  journal = ExecutionJournal.open(db, witness);
  // A writer may have observed an unpublished witness. Inspect before retry.
  if (journal.status('urgent', 'parent').state === 'queued') {
    assert.equal(results[1], 'reconcile');
    assert.equal(await request('second'), 'urgent');
  }
  assert.equal(journal.status('urgent', 'parent').state, 'uncertain');
  assert.equal(journal.status('ordinary', 'parent').state, 'registered');
  assert.deepEqual(await Promise.all([request('first'), request('second')]), ['idle', 'idle']);
  journal.reconcile('urgent', 'second', 'finished', 'trial-receipt');
  assert.equal(journal.status('ordinary', 'parent').state, 'registered');
  assert.equal(await request('first'), 'ordinary');
  assert.equal(await request('first'), 'idle');
});
