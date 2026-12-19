import { publicEncrypt, randomBytes, type KeyObject } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Hub } from './hub.js';
import { checkLabel, InboxError, type Note } from './note.js';
import { maxPageSize } from './transport.js';

const loopback = '127.0.0.1';
const messagePath = '/board/messages';
const maxMessageBytes = 102_400;
const maxAckBytes = 16_384;

class RequestError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

const inboxStatus = { invalid: 400, forbidden: 403, missing: 404, conflict: 409, 'too-large': 413 };

function reply(response: ServerResponse, status: number, body: unknown) {
  if (response.destroyed) return;
  response.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    ...(status >= 400 ? { Connection: 'close' } : {}),
    ...(status === 401 ? { 'WWW-Authenticate': 'Bearer' } : {}),
  });
  response.end(JSON.stringify(body));
}

async function readJson(request: IncomingMessage, limit: number): Promise<unknown> {
  if (Number(request.headers['content-length']) > limit) {
    throw new RequestError(413, 'Request body too large');
  }
  const encoding = request.headers['content-encoding'];
  if (encoding !== undefined && encoding.toLowerCase() !== 'identity') {
    throw new RequestError(415, 'Unsupported content encoding');
  }
  if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(request.headers['content-type'] ?? '')) {
    throw new RequestError(415, 'Expected UTF-8 JSON');
  }

  let bytes = 0;
  const chunks: Buffer[] = [];
  // Let the response send a 413 before closing a socket with an unread body.
  for await (const chunk of request.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    bytes += chunk.length;
    if (bytes > limit) throw new RequestError(413, 'Request body too large');
    chunks.push(chunk);
  }

  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, bytes)));
  } catch {
    throw new RequestError(400, 'Invalid JSON');
  }
}

function label(segment: string): string {
  let value: string;
  try {
    value = decodeURIComponent(segment);
  } catch {
    throw new RequestError(400, 'Invalid path');
  }
  checkLabel(value);
  return value;
}

function integer(query: URLSearchParams, key: string, fallback: number): number {
  const value = query.get(key);
  if (value === null) return fallback;
  if (!/^\d+$/.test(value)) throw new RequestError(400, 'Invalid page');
  return Number(value);
}

function checkQuery(query: URLSearchParams, allowed: string[]) {
  for (const key of query.keys()) {
    if (!allowed.includes(key) || query.getAll(key).length !== 1) {
      throw new RequestError(400, 'Invalid query');
    }
  }
}

async function acknowledge(hub: Hub, actor: string, id: string, request: IncomingMessage) {
  const body = await readJson(request, maxAckBytes);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new RequestError(400, 'Invalid acknowledgement');
  }
  const { action, digest, installation, token, expiresAt, outcome } = body as Record<string, unknown>;
  if (typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest)) {
    throw new RequestError(400, 'Invalid digest');
  }
  if (action === 'attempt' && Object.keys(body).length === 2) {
    return hub.attempt(actor, id, digest) ?? null;
  }
  if (action === 'receipt' && Object.keys(body).length === 6 &&
      typeof installation === 'string' && typeof token === 'string' &&
      typeof expiresAt === 'number' && Number.isSafeInteger(expiresAt) &&
      (outcome === 'delivered' || outcome === 'denied' || outcome === 'failed')) {
    return hub.acknowledge(actor, { id, digest, installation, token, expiresAt, outcome });
  }
  throw new RequestError(400, 'Invalid acknowledgement');
}

async function dispatch(hub: Hub, actor: string, request: IncomingMessage) {
  const target = request.url ?? '';
  const queryStart = target.indexOf('?');
  const path = queryStart === -1 ? target : target.slice(0, queryStart);
  const query = new URLSearchParams(queryStart === -1 ? '' : target.slice(queryStart + 1));
  const host = /^\/board\/hosts\/([^/]+)$/.exec(path);
  const message = /^\/board\/messages\/([^/]+)(\/ack)?$/.exec(path);

  if (request.method === 'GET') {
    if (request.headers['transfer-encoding'] || Number(request.headers['content-length']) > 0) {
      throw new RequestError(400, 'Unexpected request body');
    }
    if (host) {
      checkQuery(query, []);
      return hub.resolve(actor, label(host[1]));
    }
    if (path === messagePath) {
      checkQuery(query, ['view', 'after', 'limit']);
      const after = integer(query, 'after', 0);
      const limit = integer(query, 'limit', maxPageSize);
      const view = query.get('view') ?? 'pending';
      if (view === 'pending') return hub.pendingPage(actor, after, limit);
      if (view === 'unresolved') return hub.unresolvedPage(actor, after, limit);
      throw new RequestError(400, 'Invalid message view');
    }
    if (message && !message[2]) {
      checkQuery(query, ['view']);
      const id = label(message[1]);
      const view = query.get('view');
      if (view === null) return hub.status(actor, id);
      if (view === 'grant') return hub.lookup(actor, id) ?? null;
      throw new RequestError(400, 'Invalid message view');
    }
  }

  if (request.method === 'POST') {
    checkQuery(query, []);
    if (path === messagePath) return hub.post(actor, await readJson(request, maxMessageBytes) as Note);
    if (message?.[2]) return acknowledge(hub, actor, label(message[1]), request);
  }
  throw new RequestError(404, 'Unknown fixture route');
}

export type Pilot = {
  port: number; host: string; login: string; recipient: string; key: KeyObject;
  seen: (actor: string) => void;
};

// The caller owns the synthetic Hub and enrolls its installations separately.
export async function startInboxHttpFixture(hub: Hub, installations: readonly string[], pilot?: Pilot) {
  const credentials = new Map<string, string>();
  const actors = new Map<string, string>();
  for (const installation of installations) {
    checkLabel(installation);
    if (credentials.has(installation)) throw new Error('Duplicate fixture installation');
    const token = randomBytes(32).toString('base64url');
    credentials.set(installation, token);
    actors.set(token, installation);
  }

  const wrapped = pilot && publicEncrypt({ key: pilot.key, oaepHash: 'sha256' },
    Buffer.from(credentials.get(pilot.recipient)!)).toString('base64');
  const server = createServer({
    maxHeaderSize: 8_192, headersTimeout: 5_000,
    requestTimeout: 10_000, connectionsCheckingInterval: 1_000,
  }, async (request, response) => {
    try {
      if (pilot) {
        if (request.headers.host !== pilot.host || request.headers['tailscale-user-login'] !== pilot.login ||
            request.headers.origin) throw new RequestError(403, 'Invalid pilot origin');
        if (request.method === 'GET' && request.url === '/board/pair') {
          return reply(response, 200, { wrapped, installation: pilot.recipient });
        }
      }
      const token = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(request.headers.authorization ?? '')?.[1];
      const actor = token && actors.get(token);
      if (!actor) throw new RequestError(401, 'Invalid fixture credential');
      if (request.method === 'GET' && request.url === '/board/events') {
        let first = hub.pendingPage(actor, 0, 1);
        response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
        const tick = () => {
          if (!response.write(first.items.length ? 'event: pending\ndata: fetch\n\n' : ': connected\n\n')) response.end();
        };
        pilot?.seen(actor);
        tick();
        const timer = setInterval(() => {
          try {
            first = hub.pendingPage(actor, 0, 1);
            tick();
          } catch { response.end(); }
        }, 2000);
        response.once('close', () => clearInterval(timer));
        return;
      }
      const result = await dispatch(hub, actor, request);
      pilot?.seen(actor);
      reply(response, 200, result);
    } catch (error) {
      if (error instanceof RequestError) reply(response, error.status, { error: error.message });
      else if (error instanceof InboxError) reply(response, inboxStatus[error.kind], { error: error.message });
      else reply(response, 500, { error: 'Fixture request failed' });
    }
  });
  server.setTimeout(10_000);

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(pilot?.port ?? 0, loopback, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://${loopback}:${port}`,
    credentials: credentials as ReadonlyMap<string, string>,
    close: () => new Promise<void>((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
      server.closeAllConnections();
    }),
  };
}
