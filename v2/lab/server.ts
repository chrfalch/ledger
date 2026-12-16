import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { card } from './card.js';
import type { Command, Plan, Principal, Result } from './types.js';

const host = '127.0.0.1';
const limit = 1024 * 1024;

function json(response: ServerResponse, status: number, value: unknown) {
  const body = JSON.stringify(value);
  if (status >= 400) response.setHeader('Connection', 'close');
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(body);
}

async function read(request: IncomingMessage) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) continue;
    chunks.push(chunk);
  }
  if (size > limit) return;
  const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  if (typeof value?.action !== 'string' || typeof value.run !== 'string' ||
      typeof value.operation !== 'string' || !Number.isSafeInteger(value.revision)) throw Error();
  return value as Command;
}

export async function serveLab(execute: (principal: Principal, command: Command) => Result,
  credentials: Map<string, Principal>, run: Pick<Plan, 'run' | 'operation' | 'revision'>) {
  async function handle(request: IncomingMessage, response: ServerResponse) {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    const authority = host + ':' + request.socket.localPort;
    const headers = request.headersDistinct;
    if (headers.host?.length !== 1 || headers.host[0] !== authority ||
        (headers.origin && (headers.origin.length !== 1 || headers.origin[0] !== 'http://' + authority))) {
      return json(response, 403, { error: 'Invalid host or origin' });
    }
    if (request.method === 'GET' && request.url === '/') {
      const nonce = randomBytes(18).toString('base64');
      response.setHeader('Content-Security-Policy',
        `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors 'none'; form-action 'none'; base-uri 'none'`);
      response.setHeader('Content-Type', 'text/html; charset=utf-8');
      response.end(card(run, nonce));
      return;
    }
    if (request.url !== '/lab') return json(response, 404, { error: 'Not found' });
    if (request.method !== 'POST') return json(response, 405, { error: 'Expected POST' });
    const auth = headers.authorization;
    const token = auth?.length === 1 && /^Bearer (\S+)$/i.exec(auth[0])?.[1];
    const principal = token && credentials.get(token);
    if (!principal) return json(response, 401, { error: 'Invalid credentials' });
    if (headers['x-lab-card'] && principal.role !== 'reader') {
      return json(response, 403, { error: 'Reader token required' });
    }
    if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      return json(response, 415, { error: 'Expected application/json' });
    }
    const command = await read(request).catch(() => null);
    if (command === undefined) return json(response, 413, { error: 'Command too large' });
    if (!command) return json(response, 400, { error: 'Invalid command' });
    if (principal.role === 'reader' && !['run', 'history', 'pending', 'review'].includes(command.action)) {
      return json(response, 403, { error: 'Read only' });
    }
    try {
      json(response, 200, execute(principal, command));
    } catch (error) {
      json(response, 409, { error: error instanceof Error ? error.message : 'Command rejected' });
    }
  }

  const server = createServer({ requestTimeout: 10_000, headersTimeout: 5_000 }, (request, response) => {
    void handle(request, response).catch(() => response.destroy());
  });
  server.listen(0, host);
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('Missing lab address');
  return {
    url: `http://${host}:${address.port}`,
    close: () => new Promise<void>((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
      server.closeAllConnections();
    }),
  };
}
