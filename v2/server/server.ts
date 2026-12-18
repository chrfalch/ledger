import { validPreferences } from '../core/preferences.js';
import { readWorktree } from '../worktrees/report.js';
import { attentionHeader } from './attention.js';
import { createHash } from 'node:crypto';
import { open, readFile, realpath } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { resolve } from 'node:path';
import { PlanningGraphError, type ActivityQuery, type PlanningStore, type SpaceView } from '../core/planning.js';
import { constants } from 'node:fs';
import { project } from '../lab/timeline.js';
import { readFleet } from './fleet.js';
import { applyFixtureCommand, type FixtureCommand } from './commands.js';

const loopback = '127.0.0.1';
const bodyLimit = 16 * 1024;
const assetTypes = new Map([
  ['js', 'text/javascript'],
  ['css', 'text/css'],
  ['png', 'image/png'],
  ['webp', 'image/webp'],
  ['svg', 'image/svg+xml'],
  ['woff2', 'font/woff2'],
]);

class RequestError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

function activityQuery(search?: string) {
  const query: ActivityQuery = {};
  for (const pair of search?.split('&') ?? []) {
    const match = /^(limit|before)=([1-9][0-9]*)$/.exec(pair);
    if (!match) throw new RequestError(400, 'Invalid activity query');
    const key = match[1] as keyof ActivityQuery;
    const value = Number(match[2]);
    if (key in query || !Number.isSafeInteger(value) || (key === 'limit' && value > 100)) {
      throw new RequestError(400, 'Invalid activity ' + key);
    }
    query[key] = value;
  }
  return query;
}

// The space revision alone doesn't change when a card is folded or removed.
function viewTag(view: SpaceView) {
  return createHash('sha256').update(JSON.stringify(view)).digest('hex');
}

function json(response: ServerResponse, status: number, data: unknown) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(data));
}

async function readCommand(request: IncomingMessage, arrangement: boolean): Promise<FixtureCommand> {
  const limit = arrangement ? 512 * 1024 : bodyLimit;
  if (Number(request.headers['content-length']) > limit) {
    throw new RequestError(413, 'Command body too large');
  }
  const chunks: Buffer[] = [];
  let size = 0;
  // Keep the socket open long enough to send a 413 if a streamed body exceeds the limit.
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    if (size > limit) throw new RequestError(413, 'Command body too large');
    chunks.push(buffer);
  }
  try {
    const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error();
    return value as FixtureCommand;
  } catch {
    throw new RequestError(400, 'Expected a JSON command object');
  }
}

async function serveStatic(path: string, root: string, response: ServerResponse) {
  const asset = /^\/assets\/([a-zA-Z0-9_-]+\.([a-z0-9]+))$/.exec(path);
  const index = path === '/' || path === '/index.html';
  const type = index ? 'text/html; charset=utf-8' : asset && assetTypes.get(asset[2]);
  if (!type) throw new RequestError(404, 'Not found');
  let data: Buffer;
  try {
    const directory = await realpath(root);
    const file = resolve(directory, index ? 'index.html' : path.slice(1));
    if (await realpath(file) !== file) throw new RequestError(404, 'Not found');
    data = await readFile(file);
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'EISDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) {
      throw new RequestError(404, 'Not found');
    }
    throw error;
  }
  response.writeHead(200, { 'Content-Type': type });
  response.end(data);
}

export async function startFixtureServer(store: PlanningStore, staticRoot: string, port = 0,
  serve?: { host: string; login: string }, fleetFile?: string, timelines?: string, attentionFile?: string, worktrees?: string) {
  if (serve && (!/^[a-z0-9.-]+\.ts\.net:[1-9][0-9]{0,4}$/.test(serve.host) || !serve.login.trim())) {
    throw Error('Expected Tailscale Serve hostname with port and login');
  }
  const server = createServer({ requestTimeout: 10_000, headersTimeout: 5_000 }, (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    void handle(request, response).catch((error: unknown) => {
      response.setHeader('Connection', 'close');
      if (error instanceof RequestError) json(response, error.status, { error: error.message });
      else json(response, 500, { error: 'Fixture server error' });
    });
  });

  async function handle(request: IncomingMessage, response: ServerResponse) {
    const host = serve?.host ?? `${loopback}:${request.socket.localPort}`;
    const origin = `${serve ? 'https' : 'http'}://${host}`;
    if (serve) {
      const logins = request.headersDistinct['tailscale-user-login'];
      if (logins?.length !== 1 || logins[0] !== serve.login ||
          (request.method === 'POST' && !request.headers.origin)) {
        throw new RequestError(403, 'Expected authorised Tailscale Serve request');
      }
      response.setHeader('Content-Security-Policy', "frame-ancestors 'none'");
    }
    const origins = request.headersDistinct.origin;
    if (request.headersDistinct.host?.length !== 1 || request.headers.host !== host ||
        (origins && (origins.length !== 1 || origins[0] !== origin))) {
      throw new RequestError(403, 'Invalid host or origin');
    }
    const path = request.url ?? '';
    const preferences = /^\/api\/preferences\/([a-zA-Z0-9_-]{1,128})$/.exec(path);
    const viewer = request.headers['x-ledger-viewer'];
    if (preferences && (typeof viewer !== 'string' || !/^[a-f0-9]{32}$/.test(viewer))) {
      throw new RequestError(400, 'Invalid viewer');
    }
    if (request.method === 'GET') {
      if (preferences) {
        const value = store.preferences(preferences[1], String(viewer));
        if (value === undefined) throw new RequestError(404, 'Unknown space');
        return json(response, 200, value);
      }
      if (path === '/api/fleet') {
        const fleet = await readFleet(fleetFile).catch(() => { throw new RequestError(503, 'Machine feed unavailable'); });
        return json(response, 200, fleet);
      }
      if (path === '/api/spaces') return json(response, 200, store.listSpaces());
      const space = /^\/api\/spaces\/([a-zA-Z0-9_-]{1,128})$/.exec(path);
      if (space) {
        const view = store.view(space[1]);
        if (!view) throw new RequestError(404, 'Unknown space');
        const cue = attentionFile && attentionHeader(attentionFile, view, store.listSpaces());
        if (cue) response.setHeader('X-Ledger-Attention', cue);
        response.setHeader('X-Ledger-View', viewTag(view));
        return json(response, 200, view);
      }
      const activity = /^\/api\/spaces\/([a-zA-Z0-9_-]{1,128})\/activity(?:\?(.*))?$/.exec(path);
      if (activity) {
        const [, spaceId, search] = activity;
        const page = store.activity(spaceId, activityQuery(search));
        if (!page) throw new RequestError(404, 'Unknown space');
        const expected = request.headers['x-ledger-view'];
        if (expected !== undefined && expected !== viewTag(store.view(spaceId)!)) {
          throw new RequestError(409, 'Space view changed');
        }
        return json(response, 200, page);
      }
      const worktree = /^\/api\/spaces\/([a-zA-Z0-9_-]{1,128})\/items\/([a-zA-Z0-9_-]{1,128})\/worktree$/.exec(path);
      if (worktree) {
        const [, spaceId, itemId] = worktree;
        const placement = store.getPlacement(spaceId, itemId);
        if (!placement || 'removed' in placement) throw new RequestError(404, 'Unknown item');
        if (!worktrees) return json(response, 200, null);
        try { return json(response, 200, await readWorktree(worktrees, spaceId, itemId)); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return json(response, 200, null);
          throw new RequestError(503, 'Worktree status unavailable');
        }
      }
      const execution = /^\/api\/spaces\/([a-zA-Z0-9_-]{1,128})\/items\/([a-zA-Z0-9_-]{1,128})\/execution$/.exec(path);
      if (execution) {
        const [, spaceId, itemId] = execution;
        const placement = store.getPlacement(spaceId, itemId);
        if (!placement || 'removed' in placement) throw new RequestError(404, 'Unknown item');
        if (!timelines) return json(response, 200, null);
        try {
          const file = await open(resolve(timelines, spaceId, itemId + '.json'),
            constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
          try {
            const stat = await file.stat();
            if (!stat.isFile() || stat.size > 1024 * 1024) throw Error();
            return json(response, 200, project(JSON.parse(await file.readFile('utf8'))));
          } finally { await file.close(); }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return json(response, 200, null);
          throw new RequestError(503, 'Execution history unavailable');
        }
      }
      const placements = /^\/api\/spaces\/([a-zA-Z0-9_-]{1,128})\/items\/([a-zA-Z0-9_-]{1,128})\/placements$/.exec(path);
      if (placements) {
        const [, spaceId, itemId] = placements;
        const placement = store.getPlacement(spaceId, itemId);
        if (!placement || 'removed' in placement) throw new RequestError(404, 'Unknown item');
        return json(response, 200, store.listSpaces().map(({ id }) => {
          const current = store.getPlacement(id, itemId);
          return { spaceId: id, revision: current?.revision ?? 0, placed: !!current && !('removed' in current) };
        }));
      }
      const history = /^\/api\/spaces\/([a-zA-Z0-9_-]{1,128})\/items\/([a-zA-Z0-9_-]{1,128})\/history$/.exec(path);
      if (history) {
        const [, spaceId, itemId] = history;
        const placement = store.getPlacement(spaceId, itemId);
        if (!placement || 'removed' in placement) throw new RequestError(404, 'Unknown item');
        const entries = store.history(itemId);
        if (!entries.length) throw new RequestError(404, 'Unknown item');
        // Never spread store results; promoted child history carries origin and link fields.
        return json(response, 200, entries.map(({ revision, kind, title }) => ({ revision, kind, title })));
      }
      return serveStatic(path, staticRoot, response);
    }
    if (request.method !== 'POST' || (path !== '/api/commands' && path !== '/api/arrange' && !preferences)) throw new RequestError(404, 'Not found');
    const fixture = request.headersDistinct['x-ledger-fixture'];
    if (fixture?.length !== 1 || fixture[0] !== '1') throw new RequestError(403, 'Expected fixture header');
    const contentType = request.headersDistinct['content-type'];
    if (contentType?.length !== 1 || !/^application\/json(?:\s*;\s*charset\s*=\s*(?:"utf-8"|utf-8))?$/i.test(contentType[0])) {
      throw new RequestError(415, 'Expected application/json');
    }
    const arrangement = path === '/api/arrange';
    const command = await readCommand(request, arrangement);
    if (preferences) {
      if (!validPreferences(command)) throw new RequestError(400, 'Invalid view preferences');
      const result = store.preferences(preferences[1], String(viewer), command);
      if (!result) throw new RequestError(404, 'Unknown space');
      return json(response, 200, result);
    }
    if (arrangement !== (command.action === 'arrange')) throw new RequestError(400, 'Wrong command route');
    let result;
    try {
      result = applyFixtureCommand(store, command);
    } catch (error) {
      if (!(error instanceof Error) || 'code' in error) throw error;
      // The validator's witness may include tasks outside the current space.
      if (error instanceof PlanningGraphError) throw new RequestError(400, 'This change would create a cycle');
      const message = error.message;
      const status = message.startsWith('Unknown ') ? 404 :
        /^(Stale revision|Operation reused|.* already exists)/.test(message) ? 409 : 400;
      throw new RequestError(status, message);
    }
    json(response, 200, result);
  }

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, loopback, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('Expected loopback listener');
  return { server, url: `http://${loopback}:${address.port}` };
}
