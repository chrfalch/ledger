import { randomUUID } from 'node:crypto';
import { renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFleet } from '../server/fleet.js';
import { type HeartbeatHub, Rejected } from './hub.js';

const limit = 4096;

async function body(request: IncomingMessage) {
  const headers = request.headersDistinct;
  if (headers['content-type']?.length !== 1 ||
      !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(headers['content-type'][0]) ||
      (headers['content-encoding'] && (headers['content-encoding'].length !== 1 ||
        headers['content-encoding'][0].toLowerCase() !== 'identity'))) throw new Rejected(415);
  if (Number(request.headers['content-length']) > limit) throw new Rejected(413);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > limit) throw new Rejected(413);
    chunks.push(chunk);
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    throw new Rejected(400);
  }
}

async function receive(hub: HeartbeatHub, host: string, request: IncomingMessage) {
  const headers = request.headersDistinct;
  const logins = headers['tailscale-user-login'];
  if (headers.host?.length !== 1 || headers.host[0] !== host || logins?.length !== 1 ||
      headers.origin || headers.cookie) throw new Rejected(403);
  if (request.url !== '/fleet/heartbeat') throw new Rejected(404);
  if (request.method !== 'POST') throw new Rejected(405);
  const token = /^Bearer ([a-f0-9]{64})$/.exec(request.headers.authorization ?? '')?.[1];
  if (!token || headers.authorization?.length !== 1) throw new Rejected(401);
  hub.preflight(logins[0], token);
  return hub.accept(logins[0], token, await body(request));
}

export function serveOrigin(host: string) {
  const match = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.){2}ts\.net(?::([1-9]\d{0,4}))?$/.exec(host);
  if (!match || match[1] === '443' || Number(match[1]) > 65535) throw Error('Expected a Tailscale Serve host');
  return 'https://' + host;
}

export async function startHeartbeatServer(hub: HeartbeatHub, file: string, host: string, port = 0) {
  serveOrigin(host);
  // Take over the stopped pilot's snapshot. Keep only validated event fields.
  const { events } = await readFleet(file);
  let lastMachines = '';
  function project() {
    const machines = hub.machines();
    const snapshot = JSON.stringify(machines);
    if (snapshot === lastMachines) return;
    const data = JSON.stringify({ machines, events });
    if (Buffer.byteLength(data) > 1024 * 1024) throw Error('Fleet file too large');
    const temp = file + '.' + randomUUID();
    try {
      writeFileSync(temp, data, { flag: 'wx', mode: 0o600 });
      renameSync(temp, file);
      lastMachines = snapshot;
    } finally {
      rmSync(temp, { force: true });
    }
  }

  const server = createServer({ requestTimeout: 10_000, headersTimeout: 5000, maxHeaderSize: 8192 },
    (request, response) => {
      response.setHeader('Cache-Control', 'no-store');
      response.setHeader('Content-Type', 'application/json');
      void receive(hub, host, request).then(receipt => {
        // Commit first. A failed publication can be retried with the same receipt.
        project();
        response.end(JSON.stringify(receipt));
      }).catch((error: unknown) => {
        response.statusCode = error instanceof Rejected ? error.status : 503;
        response.setHeader('Connection', 'close');
        if (response.statusCode === 401) response.setHeader('WWW-Authenticate', 'Bearer');
        response.end('{"error":"Heartbeat rejected"}');
      });
    });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  try {
    project();
  } catch (error) {
    server.close();
    throw error;
  }
  const timer = setInterval(() => {
    try { project(); } catch { console.error('Fleet projection unavailable'); }
  }, 1000);
  server.once('close', () => clearInterval(timer));
  return {
    port: (server.address() as AddressInfo).port,
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  };
}
