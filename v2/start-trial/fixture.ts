import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ExecutionJournal, FixtureWitness, type Start } from '../execution/journal.js';

export type Control = 'cli' | 'canvas';

const page = `<!doctype html><meta charset="utf-8"><title>Ledger start trial</title>
<main><h1>Disposable canvas</h1><article><h2>Review fixture/app on worker</h2>
<p>Recording only. No launch or arrival.</p>
<button>Start</button> <output aria-live="polite"></output></article></main>
<script>
const button = document.querySelector('button'), output = document.querySelector('output');
button.onclick = async () => {
  button.disabled = true;
  output.textContent = 'Requesting reservation…';
  const before = performance.now();
  try {
    const response = await fetch('./canvas', {method:'POST', redirect:'error'});
    if (!response.ok) throw Error('Reservation unconfirmed');
    const result = await response.json();
    output.textContent = JSON.stringify({...result, elapsedMs: performance.now() - before});
  } catch {
    output.textContent = 'Reservation unconfirmed. Retry the same operation.';
  } finally { button.disabled = false; }
};
</script>`;

// A fresh capability URL names one task. Each control retries its own immutable operation.
export async function fixture(mode: Control | 'race') {
  const namespace = randomUUID();
  const root = mkdtempSync(join(tmpdir(), 'ledger-start-trial-'));
  const db = new DatabaseSync(join(root, 'hub.sqlite'));
  const server = createServer();
  const pending = new Set<Control>();
  let release!: (ok: boolean) => void;
  const gate = new Promise<boolean>(resolve => { release = resolve; });
  let timer: NodeJS.Timeout | undefined;
  async function close() {
    clearTimeout(timer);
    release(false);
    if (server.listening) {
      const closed = once(server, 'close');
      server.close();
      server.closeAllConnections();
      await closed;
    }
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
  try {
    const journal = ExecutionJournal.create(db, new FixtureWitness(join(root, 'copy.sqlite')));
    const operations = { cli: randomUUID(), canvas: randomUUID() };
    const path = '/' + namespace + '/';
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw Error('Missing loopback address');
    const host = '127.0.0.1:' + address.port;
    const origin = 'http://' + host;
    server.on('request', async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'");
      if (req.headers.host !== host || (req.headers.origin !== undefined && req.headers.origin !== origin)) {
        res.writeHead(403).end();
        return;
      }
      if (req.method === 'GET' && req.url === path) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(page);
        return;
      }
      const control = req.url === path + 'cli' ? 'cli' : req.url === path + 'canvas' ? 'canvas' : null;
      if (req.method !== 'POST' || !control || (mode !== 'race' && mode !== control)) {
        res.writeHead(404).end();
        return;
      }
      try {
        const start: Start = { operation: operations[control], task: namespace, caller: 'operator',
          repo: 'fixture/app', host: 'worker', installation: namespace + '-worker',
          session: null, parentRun: null, provider: null, model: null, runtime: null };
        const before = performance.now();
        journal.register(start, { provider: 'fixture', model: 'record', runtime: 'none', policyRevision: '1' });
        const registered = performance.now();
        // Make both real HTTP requests overlap despite CLI startup and browser scheduling.
        if (mode === 'race') {
          pending.add(control);
          timer ??= setTimeout(() => release(false), 10000);
          if (pending.size === 2) {
            clearTimeout(timer);
            release(true);
          }
          if (!await gate) throw Error('Incomplete race');
        }
        const admitted = performance.now();
        const result = journal.reserve(start, () => ({ kind: 'ready', policyRevision: '1',
          validUntil: Date.now() + 60000, hostLimit: 2, outside: 0 }));
        const serviceMs = registered - before + (performance.now() - admitted);
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
          control, operation: start.operation, task: namespace, installation: start.installation,
          state: result.state, detail: result.detail, owner: 'owner' in result ? result.owner : null,
          serviceMs, gateMs: admitted - registered,
        }));
      } catch {
        res.writeHead(503).end();
      }
    });
    return { url: origin + path, close, snapshot: () =>
      db.prepare('SELECT operation FROM starts ORDER BY operation').all().map(row =>
        journal.status(String(row.operation), 'operator')) };
  } catch (error) {
    await close();
    throw error;
  }
}
