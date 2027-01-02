import { session } from '../rounds/session.js';
import { hostDiscovery, previewService, PreviewError } from '../rounds/live.js';
import { github, addIssueNodes } from './github.js';
import { requestRefresh } from '../follow/queue.js';
import { observerHealth } from './observer-health.js';
import { replyReuse } from './reuse.js';
import { stageRequest } from '../migration/stage-request.js';
import { stagedHistory } from '../migration/history.js';
import { previewWorkspace, workspace } from '../client/workspace.js';
import { applySignedTree } from './signed-tree.js';
import { signedProposal, signedReport } from './planning-grant.js';
import { historyPage, type Journal } from '../follow/recent.js';
import { activityFeed } from './activity.js';
import { allDiagnostics, changes, clearChanges, diagnostics } from './changes.js';
import { changeInbox, inbox as readOperatorInbox } from './inbox.js';
import { pending, see, type Notice } from '../follow/work.js';
import { access, observedPrs, readInbox, markRead } from './pr-inbox.js';
import { applyPrEdit, inspectPrLinks } from '../client/pr-links.js';
import { resolvePr } from '../follow/merge.js';
import type { Description } from '../core/description.js';
import { parseReference } from '../follow/reference.js';
import { validPreferences } from '../core/preferences.js';
import { readWorktree } from '../worktrees/report.js';
import { CanvasError } from '../core/canvas-registry.js';
import { createHash } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { resolve, dirname, join } from 'node:path';
import { editTaskImage, imageRoute, readTaskImages, receiveImage, serveImage } from './images.js';
import { RequestError } from './request-error.js';
import { assetSender, digest, sendPolled } from './reply.js';
import { preference } from '../preferences/store.js';
import { repeat, markRuns, markTemplates } from '../procedures/repeat.js';
import { PlanningGraphError, type ActivityQuery, type PlanningStore, type SpaceView } from '../core/planning.js';
import { readUsage } from '../meter/usage-report.js';
import { lstatSync } from 'node:fs';
import { executionSnapshot, workerActivity } from './worker-activity.js';
import { readFleet } from './fleet.js';
import { partRoute, viewPart } from './part.js';
import { acceptReport, machinesView, ReportError } from './machines.js';
import { applyFixtureCommand, type FixtureCommand } from './commands.js';
import { createTree } from '../client/tree.js';
import { indexView, mergeIndexes } from '../search/index.js';
import { withholdTemplates } from '../core/dispatch.js';
import { dispatcherRequest, markStarts, namedActions, offersFrom, recordedDispatchers, startStep, type Dispatchers, type Offers } from './dispatch.js';

export type NewTask = { id: string; title: string; description?: Description; dependsOn?: string[] };
export type TreeCommand = { action: 'create-tree'; operation: string; spaceId: string } & (
  | { root: NewTask & { kind: 'idea' | 'task' } } | { parentId: string; children: NewTask[] });

const loopback = '127.0.0.1';
const bodyLimit = 16 * 1024;
const bodyTimeout = 10_000;
const assetTypes = new Map([
  ['js', 'text/javascript'],
  ['css', 'text/css'],
  ['png', 'image/png'],
  ['webp', 'image/webp'],
  ['svg', 'image/svg+xml'],
  ['woff2', 'font/woff2'],
]);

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
  return digest(JSON.stringify(view));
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

async function serveStatic(path: string, root: string, response: ServerResponse, send: ReturnType<typeof assetSender>) {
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
  return send(response, path, type, data);
}

// Meter trees can span spaces. Expose totals without descendant or attempt identifiers.
function usageCounts({ includedTaskIds, failedAttempts, unresolvedAttempts, ...summary }: ReturnType<typeof readUsage>['task']) {
  return {
    ...summary, includedTaskCount: includedTaskIds.length,
    failedAttempts: failedAttempts.length, unresolvedAttempts: unresolvedAttempts.length,
  };
}

function taskUsage(file: string | undefined, taskId: string) {
  if (!file) return null;
  try {
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return null;
    if (!stat.isFile()) throw Error();
    const { task, tree, quota } = readUsage(file, taskId);
    // Every usage record and event has a timestamp. Offline gaps can exist by themselves.
    if (tree.elapsedMs === null && !tree.offlineGaps) return null;
    return { taskId, quota, task: usageCounts(task), tree: usageCounts(tree) };
  } catch {
    throw new RequestError(503, 'Usage unavailable');
  }
}

export async function startFixtureServer(store: PlanningStore, staticRoot: string, port = 0,
  serve?: { host: string; login: string; trial?: boolean }, fleetFile?: string, timelines?: string, _attentionFile?: string, worktrees?: string,
  meterFile?: string, inboxFile?: string, workFile?: string, handledFile?: string, grantFile?: string,
  roundDiscovery?: ReturnType<typeof hostDiscovery>, offered?: Offers, given?: Dispatchers) {
  // The sheet, Machines and check 4 read what dispatchers reported, unless a
  // test gives its own dispatchers or offers.
  const dispatchers = given ?? recordedDispatchers(store, grantFile);
  const offers = offered ?? (given ? offersFrom(given) : undefined);
  const discover = roundDiscovery ?? (serve && inboxFile ? hostDiscovery(inboxFile) : undefined);
  const previewRound = discover && previewService({ store, inboxFile, workFile, handledFile }, discover);
  if (serve && (!/^[a-z0-9.-]+\.ts\.net:[1-9][0-9]{0,4}$/.test(serve.host) || !serve.login.trim())) {
    throw Error('Expected Tailscale Serve hostname with port and login');
  }
  // One authenticated Serve login owns this host. Installation keys authorise
  // the signed route, never a caller-supplied operator. Local fixtures are isolated.
  const operator = serve ? createHash('sha256').update(serve.login).digest('hex') : 'operator';
  // Set LEDGER_V2_REUSE=off to do all the work again for every poll.
  const reuse = process.env.LEDGER_V2_REUSE === 'off' ? undefined : replyReuse({ store, inboxFile, workFile, grantFile, timelines });
  function workflows(space: string, input: unknown, channel: 'agent' | 'operator') {
    if (!grantFile) throw new RequestError(503, 'Workflow store unavailable');
    const current = store.listSpaces().find(s => s.id === space);
    if (!current) throw new RequestError(404, 'Unknown space');
    return repeat(store, operator, space, input, channel, links => observedPrs(inboxFile, links));
  }
  function operatorPreferences(space: string, input: unknown) {
    if (!grantFile) throw new RequestError(503, 'Preference store unavailable');
    const current = store.listSpaces().find(s => s.id === space);
    if (!current) throw new RequestError(404, 'Unknown space');
    return preference(join(dirname(grantFile), 'operator-preferences.sqlite'), operator,
      current.repositories ?? [], input);
  }
  function canvasView(id: string): SpaceView | undefined {
    const view=store.canvasSnapshot(id, links => observedPrs(inboxFile, links),
      grantFile ? view => markRuns(store, operator, view) : undefined);
    if(view) addIssueNodes(view,inboxFile);
    if(view && grantFile) markTemplates(store, view);
    if(view) withholdTemplates(view);
    if(view) markStarts(store, view, dispatchers);
    return view;
  }
  // The same host facts that the canvas view uses, for the Start checks.
  const startPrepare = {
    observe: (links: Parameters<typeof observedPrs>[1]) => observedPrs(inboxFile, links),
    ...(grantFile && { runs: (view: SpaceView) => markRuns(store, operator, view), templates: (view: SpaceView) => markTemplates(store, view) }),
  };
  // Titles, states and keys of every space for one search. Never descriptions,
  // notes or addresses.
  function searchIndex() {
    const views = store.searchSnapshot(links => observedPrs(inboxFile, links),
      grantFile ? view => markRuns(store, operator, view) : undefined);
    return mergeIndexes(views.map(view => {
      addIssueNodes(view, inboxFile, new Set(view.entries.map(entry => entry.item.id)));
      if (grantFile) markTemplates(store, view);
      return indexView(view);
    }));
  }
  const sendAsset = assetSender();
  // An image can take longer than any fixed limit, so the body deadline is set
  // per request. Uploads replace it with a limit on silence.
  const server = createServer({ requestTimeout: 0, headersTimeout: 5_000 }, (request, response) => {
    const deadline = setTimeout(() => { if (!request.complete) request.destroy(); }, bodyTimeout);
    response.once('close', () => clearTimeout(deadline));
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    void handle(request, response, () => clearTimeout(deadline)).catch((error: unknown) => {
      response.setHeader('Connection', 'close');
      // The page now reads again to see what changed. That must not be a kept body.
      if (error instanceof RequestError && error.status === 409) reuse?.forget();
      if (error instanceof RequestError || error instanceof PreviewError || error instanceof CanvasError) json(response, error.status, { error: error.message });
      else json(response, 500, { error: 'Fixture server error' });
    });
  });

  async function handle(request: IncomingMessage, response: ServerResponse, unhurried: () => void) {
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
    const proposals = /^\/api\/spaces\/([a-zA-Z0-9_-]{1,128})\/proposals$/.exec(path);
    const preferences = /^\/api\/preferences\/([a-zA-Z0-9_-]{1,128})$/.exec(path);
    const canvas = /^\/api\/canvases(?:\/([0-9]{1,3}))?$/.exec(path);
    function visible({ space, task }: Pick<Notice, 'space' | 'task'>) {
      const placement = store.getPlacement(space, task);
      return !!placement && !('removed' in placement) && store.get(task)?.kind === 'task';
    }
    const prLinks = /^\/api\/spaces\/([a-zA-Z0-9_-]{1,128})\/items\/([a-zA-Z0-9_-]{1,128})\/pr-links$/.exec(path);
    const order = /^\/api\/spaces\/([a-zA-Z0-9_-]{1,128})\/items\/([a-zA-Z0-9_-]{1,128})\/delivery-order$/.exec(path);
    if (order && !visible({space: order[1], task: order[2]})) throw new RequestError(404, 'Unknown task');
    const npmLinks = /^\/api\/spaces\/([a-zA-Z0-9_-]{1,128})\/items\/([a-zA-Z0-9_-]{1,128})\/npm-links$/.exec(path);
    if (npmLinks) {
      const [, space, task] = npmLinks;
      if (!visible({ space, task }) || !store.listSpaces().some(s => s.id === space))
        throw new RequestError(404, 'Unknown task');
      if (request.method === 'GET') return json(response, 200, store.readNpmRequirements(space, task));
    }
    const images = imageRoute(path);
    const saved = /^\/api\/spaces\/([a-zA-Z0-9_-]{1,128})\/items\/([a-zA-Z0-9_-]{1,128})\/saved$/.exec(path);
    if (saved && request.method === 'GET') {
      if (!visible({ space: saved[1], task: saved[2] }) || !store.listSpaces().some(s => s.id === saved[1]))
        throw new RequestError(404, 'Unknown task');
      return json(response, 200, store.readSaved(saved[1], saved[2]));
    }
    const operatorRoute = /^\/api\/spaces\/([a-zA-Z0-9_-]{1,128})\/operator-preferences$/.exec(path);
    const workflowRoute = /^\/api\/spaces\/([a-zA-Z0-9_-]{1,128})\/workflows$/.exec(path);
    const hostEdit = /^\/api\/spaces\/([a-zA-Z0-9_-]{1,128})\/items\/([a-zA-Z0-9_-]{1,128})\/github$/.exec(path);
    const issues = /^\/api\/spaces\/([a-zA-Z0-9_-]{1,128})\/items\/([a-zA-Z0-9_-]{1,128})\/issue-links$/.exec(path);
    if(request.method==='GET' && issues){
      if(!visible({space:issues[1],task:issues[2]}) || !store.listSpaces().some(s=>s.id===issues[1])) throw new RequestError(404,'Unknown task');
      if(!inboxFile || !lstatSync(inboxFile,{throwIfNoEntry:false})) return json(response,200,{taskId:issues[2],links:[]});
      return json(response,200,github({store,inboxFile},issues[1],'canvas',{action:'issue-links',taskId:issues[2]}));
    }
    const refresh = /^\/api\/spaces\/([a-zA-Z0-9_-]{1,128})\/items\/([a-zA-Z0-9_-]{1,128})\/pr-refresh$/.exec(path);
    // The dispatcher's signed poll and result. The host never contacts a machine.
    const dispatcher = path === '/api/dispatch';
    const start = /^\/api\/spaces\/([a-zA-Z0-9_-]{1,128})\/items\/([a-zA-Z0-9_-]{1,128})\/(start|actions|copies)$/.exec(path);
    if (start && (!visible({ space: start[1], task: start[2] }) || !store.listSpaces().some(s => s.id === start[1])))
      throw new RequestError(404, 'Unknown task');
    if (start && (request.headersDistinct['x-ledger-key'] || request.headersDistinct['x-ledger-signature']))
      throw new RequestError(403, 'Operator only');
    // PR routes read and write local records only. Evidence comes from the
    // followed PR database; nothing here contacts GitHub.
    if (prLinks && !visible({ space: prLinks[1], task: prLinks[2] })) throw new RequestError(404, 'Unknown task');
    const viewer = request.headers['x-ledger-viewer'];
    if (preferences && (typeof viewer !== 'string' || !/^[a-f0-9]{32}$/.test(viewer))) {
      throw new RequestError(400, 'Invalid viewer');
    }
    if (request.method === 'GET') {
      if (reuse?.answer(path, request, response)) return;
      if (start?.[3] === 'actions') return json(response, 200, namedActions(store.startActions({ space: start[1], task: start[2] }), dispatchers));
      if (images) return images.id ? serveImage(store, images, request, response)
        : json(response, 200, readTaskImages(store, images));
      const round = /^\/api\/spaces\/([a-zA-Z0-9_-]{1,128})\/on-call-round(?:\?(.*))?$/.exec(path);
      if (round) {
        if (request.headers['x-ledger-fixture'] !== '1' || request.headersDistinct['x-ledger-key'] ||
            request.headersDistinct['x-ledger-signature']) throw new RequestError(403, 'Explicit operator preview required');
        if (!previewRound) throw new RequestError(503, 'On-call discovery is unavailable');
        return json(response, 200, await previewRound(round[1], round[2] ?? ''));
      }
      const coordinator = /^\/api\/spaces\/([a-zA-Z0-9_-]{1,128})\/items\/([a-zA-Z0-9_-]{1,128})\/coordinator$/.exec(path);
      if (coordinator) {
        // Only the verified operator or the local fixture can inspect this.
        if (request.headersDistinct['x-ledger-key'] || request.headersDistinct['x-ledger-signature'])
          throw new RequestError(403, 'Operator view only');
        return json(response, 200, store.coordinatorInSpace(coordinator[1], coordinator[2]) ?? null);
      }
      if (canvas?.[1]) return json(response, 200, store.canvases.read(Number(canvas[1])));
      const log = /^\/api\/spaces\/([A-Za-z0-9_-]{1,128})\/diagnostics$/.exec(path);
      if (log) {
        const result = diagnostics({ store, inboxFile, workFile }, log[1]);
        if (!result) throw new RequestError(404, 'Unknown space');
        return sendPolled(response, JSON.stringify({ ...result, observer: observerHealth(inboxFile) }));
      }
      const updates = /^\/api\/spaces\/([A-Za-z0-9_-]{1,128})\/items\/([A-Za-z0-9_-]{1,128})\/updates\/(work|pr|questions|conversations|tree)(?:\?before=([1-9][0-9]*))?$/.exec(path);
      if (updates) {
        const [, space, task, journal, cursor] = updates;
        if (!visible({ space, task })) throw new RequestError(404, 'Unknown task');
        const before = cursor ? Number(cursor) : undefined;
        if (cursor && !Number.isSafeInteger(before)) throw new RequestError(400, 'Invalid update cursor');
        try {
          if (journal === 'tree') {
            const page = store.activity(space, { before, limit: 20 }, task);
            if (!page) return json(response, 404, { error: 'Task not visible' });
            return json(response, 200, page);
          }
          return json(response, 200, historyPage({ store, inboxFile, workFile, handledFile }, space, task, journal as Journal, before));
        } catch { throw new RequestError(503, 'Task updates unavailable'); }
      }
      const changed = /^\/api\/changes(?:\/([A-Za-z0-9_-]+)\/([A-Za-z0-9_-]+))?$/.exec(path);
      if (changed) {
        const snapshot = changes({ store, inboxFile, workFile, handledFile }, changed[2], changed[1]);
        if (!snapshot) throw new RequestError(404, 'Unknown task');
        return json(response, 200, snapshot);
      }
      if (path === '/api/inbox') {
        const feed = readOperatorInbox({ store, inboxFile, workFile, handledFile, dispatchers });
        // Ready rows offer Start only when the host's own check says so. @ref LLP 0026#where-start-appears
        const getsStart = new Map<string, Set<string>>();
        for (const row of feed.ready) {
          if (!getsStart.has(row.space)) getsStart.set(row.space, store.tasksGettingStart(row.space, startPrepare));
          if (getsStart.get(row.space)!.has(row.task)) row.start = true;
        }
        return sendPolled(response, JSON.stringify(feed));
      }
      // Only the verified operator or the local fixture reads across spaces.
      const feed = /^\/api\/activity(?:\/([A-Za-z0-9_-]{1,128}))?(?:\?before=([1-9][0-9]*))?$/.exec(path);
      if (feed || path === '/api/search' || path === '/api/diagnostics') {
        if (request.headersDistinct['x-ledger-key'] || request.headersDistinct['x-ledger-signature'])
          throw new RequestError(403, 'Operator view only');
        if (path === '/api/search') return json(response, 200, searchIndex());
        if (!feed) return sendPolled(response, JSON.stringify({ ...allDiagnostics({ store, inboxFile, workFile }), observer: observerHealth(inboxFile) }));
        const before = feed[2] ? Number(feed[2]) : undefined;
        if (feed[2] && !Number.isSafeInteger(before)) throw new RequestError(400, 'Invalid activity cursor');
        const page = activityFeed({ store, inboxFile, workFile, dispatchers }, feed[1], before);
        if (!page) throw new RequestError(404, 'Unknown space');
        return sendPolled(response, JSON.stringify(page));
      }
      const notices = /^\/api\/work-inbox(?:\?after=(0|[1-9][0-9]*))?$/.exec(path);
      if (notices) {
        const after = Number(notices[1] ?? 0);
        if (!Number.isSafeInteger(after)) throw new RequestError(400, 'Invalid inbox cursor');
        try { return json(response, 200, pending(workFile, after, visible)); }
        catch { throw new RequestError(503, 'Task inbox unavailable'); }
      }
      const inbox = /^\/api\/pr-inbox(?:\?after=(0|[1-9][0-9]*))?$/.exec(path);
      if (inbox) {
        const after = Number(inbox[1] ?? 0);
        if (!Number.isSafeInteger(after)) throw new RequestError(400, 'Invalid inbox cursor');
        try { return json(response, 200, readInbox(inboxFile, after)); }
        catch { throw new RequestError(503, 'PR inbox unavailable'); }
      }
      if (preferences) {
        const value = store.preferences(preferences[1], String(viewer));
        if (value === undefined) throw new RequestError(404, 'Unknown space');
        return json(response, 200, value);
      }
      if (path === '/api/machines') return json(response, 200, { ...machinesView(grantFile, Date.now()), dispatchers: dispatchers() });
      if (path === '/api/fleet') {
        const fleet = await readFleet(fleetFile).catch(() => { throw new RequestError(503, 'Machine feed unavailable'); });
        return sendPolled(response, JSON.stringify(fleet));
      }
      if (path === '/api/removed-spaces') return json(response, 200, store.removedSpaces());
      if (path === '/api/spaces') {
        // Only the live board is served to a login from a directory that was named.
        if (!serve || serve.trial) response.setHeader('X-Ledger-Trial', '1');
        return sendPolled(response, JSON.stringify(store.listSpaces()));
      }
      const space = /^\/api\/spaces\/([a-zA-Z0-9_-]{1,128})$/.exec(path);
      if (space) {
        const view = canvasView(space[1]);
        if (!view) throw new RequestError(404, 'Unknown space');
        const text = JSON.stringify(view);
        const tag = digest(text);
        response.setHeader('X-Ledger-View', tag);
        // Keep transient run data outside the planning tag used for optimistic edits.
        const workers = timelines && await workerActivity(timelines, view);
        return workers ? sendPolled(response, JSON.stringify({ ...view, workers })) : sendPolled(response, text, tag);
      }
      const activity = /^\/api\/spaces\/([a-zA-Z0-9_-]{1,128})\/activity(?:\?(.*))?$/.exec(path);
      if (activity) {
        const [, spaceId, search] = activity;
        const page = store.activity(spaceId, activityQuery(search));
        if (!page) throw new RequestError(404, 'Unknown space');
        const expected = request.headers['x-ledger-view'];
        if (expected !== undefined && expected !== viewTag(canvasView(spaceId)!)) {
          throw new RequestError(409, 'Space view changed');
        }
        return json(response, 200, page);
      }
      const part = partRoute(path);
      if (part) {
        const view = canvasView(part.space);
        if (!view) throw new RequestError(404, 'Unknown space');
        return json(response, 200, viewPart(view, part));
      }
      if (prLinks) {
        try { return json(response, 200, inspectPrLinks(store, prLinks[1], prLinks[2], inboxFile)); }
        catch (error) {
          if (error instanceof Error && /^(Unknown or removed space|Expected a placed task)$/.test(error.message))
            throw new RequestError(404, 'Unknown task');
          throw error;
        }
      }
      const resolving = /^\/api\/spaces\/([a-zA-Z0-9_-]{1,128})\/items\/([a-zA-Z0-9_-]{1,128})\/pr-resolve\?ref=([^&#]{1,512})$/.exec(path);
      if (resolving) {
        const [, space, task, encoded] = resolving;
        if (!visible({ space, task })) throw new RequestError(404, 'Unknown task');
        let reference: string;
        try {
          reference = decodeURIComponent(encoded);
          parseReference(reference);
        } catch { throw new RequestError(400, 'Invalid pull request reference'); }
        let resolved;
        try { resolved = access(inboxFile, false, inbox => resolvePr(inbox, reference)); }
        catch (error) {
          const message = error instanceof Error && !('code' in error) ? error.message : '';
          if (message === 'Ambiguous PR identity') throw new RequestError(409, message);
          if (message.startsWith('Follow or refresh')) throw new RequestError(404, message);
          throw new RequestError(503, 'PR evidence unavailable');
        }
        if (!resolved) throw new RequestError(404, 'Follow or refresh this PR before linking it');
        const { repo, repoId, number, base } = resolved;
        return json(response, 200, { repo, repoId, number, base });
      }
      const usage = /^\/api\/spaces\/([a-zA-Z0-9_-]{1,128})\/items\/([a-zA-Z0-9_-]{1,128})\/usage$/.exec(path);
      if (usage) {
        const [, spaceId, itemId] = usage;
        const placement = store.getPlacement(spaceId, itemId);
        if (!placement || 'removed' in placement || store.get(itemId)?.kind !== 'task') {
          throw new RequestError(404, 'Unknown task');
        }
        return json(response, 200, taskUsage(meterFile, itemId));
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
          return json(response, 200, await executionSnapshot(timelines, spaceId, itemId));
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
        const typing = store.typingSessions(itemId);
        return json(response, 200, entries.map(({ revision, kind, title }) =>
          ({ revision, kind, title, ...(typing.has(revision) && { typing: typing.get(revision) }) })));
      }
      return serveStatic(path, staticRoot, response, sendAsset);
    }
    if (request.method !== 'POST' || (path !== '/api/removed-spaces' && path !== '/api/changes/seen' && path !== '/api/inbox' && path !== '/api/commands' && path !== '/api/arrange' && path !== '/api/work-inbox/read' && path !== '/api/pr-inbox/read' && !canvas && !preferences && !proposals && !prLinks && !order && !npmLinks && !refresh && !hostEdit && !workflowRoute && !operatorRoute && !images && !(start && start[3] !== 'actions') && !dispatcher)) throw new RequestError(404, 'Not found');
    const upload = images && !images.id;
    if (!proposals && !upload && !dispatcher && (request.headersDistinct['x-ledger-key'] || request.headersDistinct['x-ledger-signature'])) {
      throw new RequestError(403, 'Expected signed proposal route');
    }
    const fixture = request.headersDistinct['x-ledger-fixture'];
    if (fixture?.length !== 1 || fixture[0] !== '1') throw new RequestError(403, 'Expected fixture header');
    if (upload) {
      unhurried();
      return json(response, 200, await receiveImage(store, images, request, origin, grantFile));
    }
    const contentType = request.headersDistinct['content-type'];
    if (contentType?.length !== 1 || !/^application\/json(?:\s*;\s*charset\s*=\s*(?:"utf-8"|utf-8))?$/i.test(contentType[0])) {
      throw new RequestError(415, 'Expected application/json');
    }
    const arrangement = path === '/api/arrange';
    // A dispatcher's poll carries its whole offer: about 3 KiB for each
    // repository on both adapters, so about 210 KiB at the 64 an offer may name.
    const command = await readCommand(request, arrangement || !!workflowRoute || !!preferences || path === '/api/changes/seen' || path === '/api/inbox' || dispatcher || !!proposals);
    // Only a saved draft may be longer than the other signed commands.
    if (proposals && (command as { command?: { verb?: string } }).command?.verb !== 'saved' &&
        Buffer.byteLength(JSON.stringify(command)) > bodyLimit) throw new RequestError(413, 'Command body too large');
    if (images) return json(response, 200, editTaskImage(store, images, command));
    if (dispatcher) {
      const reply = dispatcherRequest(store, grantFile, request, origin, command, startPrepare);
      // A refusal the page reads again after, as a thrown 409 is: no kept body may answer that read.
      if (reply.status === 409) reuse?.forget();
      return json(response, reply.status, reply.body);
    }
    if (start?.[3] === 'start') {
      const reply = startStep(store, start[1], start[2], command as unknown as Record<string, unknown>,
        { by: operator, offers, prepare: startPrepare, dispatchers });
      if (reply.status === 409) reuse?.forget();
      return json(response, reply.status, reply.body);
    }
    if (start?.[3] === 'copies') {
      // LLP 0026 lists the controls that record a copy.
      const { control } = command as unknown as Record<string, unknown>;
      if (Object.keys(command).length !== 1 || typeof control !== 'string') throw new RequestError(400, 'Expected one copy control');
      try { store.recordCopy(start[1], start[2], control); }
      catch (error) { throw new RequestError(400, error instanceof Error ? error.message : 'Invalid copy'); }
      return json(response, 200, { recorded: true });
    }
    if (refresh) {
      const [, space, task] = refresh;
      const { repoId, number } = command as unknown as Record<string, unknown>;
      if (Object.keys(command).length !== 2 || typeof repoId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(repoId) ||
          typeof number !== 'number' || !Number.isSafeInteger(number) || number < 1)
        throw new RequestError(400, 'Expected repoId and positive PR number');
      const health = observerHealth(inboxFile);
      if (!visible({ space, task }) || !store.listSpaces().some(s => s.id === space))
        throw new RequestError(404, 'Unknown task');
      const active = store.readPrRequirements(space, task).links.some(link =>
        !link.removed && link.pr.repoId === repoId && link.pr.number === number);
      if (!active) throw new RequestError(404, 'No active link to this PR');
      if (!health || health.status === 'stale')
        throw new RequestError(503, 'PR observer offline. Check the activity log before retrying.');
      try {
        const ref = { repoId, number };
        const queued = access(inboxFile, true, (inbox, db) => {
          const followed = inbox.get(ref);
          if (!followed?.active) throw new RequestError(409, 'Follow this PR before refreshing it');
          return requestRefresh(db, followed).status === 'queued';
        });
        if (queued === null) throw Error();
        return json(response, 200, { queued });
      } catch (error) {
        if (error instanceof RequestError) throw error;
        throw new RequestError(503, 'PR refresh queue unavailable. Try again later.');
      }
    }
    if (path === '/api/removed-spaces') {
      const { action, id, revision, tag } = command as unknown as Record<string, unknown>;
      if ((action !== 'remove' && action !== 'restore') || typeof id !== 'string' ||
          typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1)
        throw new RequestError(400, 'Invalid space action');
      try {
        const result = store.writeBatch(() => {
          if (action === 'remove') {
            const view = canvasView(id);
            if (!view || viewTag(view) !== tag) throw Error('Stale revision');
          }
          return store.setSpaceRemoved(id, revision, action === 'remove');
        });
        return json(response, 200, result);
      } catch (error) {
        if (error instanceof Error && ['Move or remove child spaces first', 'Restore the parent space first'].includes(error.message))
          throw new RequestError(409, error.message);
        if (error instanceof Error && error.message === 'Stale revision')
          throw new RequestError(409, 'Space changed. Refresh and review it before trying again.');
        throw error;
      }
    }
    if (path === '/api/changes/seen') {
      try { return json(response, 200, clearChanges({ store, inboxFile, workFile }, command)); }
      catch (error) {
        if (error instanceof Error && error.message === 'Invalid receipt') throw new RequestError(400, error.message);
        throw new RequestError(503, 'Could not mark changes seen');
      }
    }
    if (path === '/api/inbox') {
      try { return json(response, 200, changeInbox({ store, inboxFile, workFile, operator }, command)); }
      catch (error) {
        const message = error instanceof Error ? error.message : '';
        if (message === 'Invalid receipt') throw new RequestError(400, message);
        if (message === 'Inbox entry changed') throw new RequestError(409, 'This request changed. Read the latest version first.');
        throw new RequestError(503, 'Could not update the inbox');
      }
    }
    if (canvas) {
      if (canvas[1]) return json(response, 200, store.canvases.send(Number(canvas[1]), command));
      const { session, spaceId, ...rest } = command as unknown as Record<string, unknown>;
      const fields = Object.keys(rest);
      if (typeof session !== 'string' || typeof spaceId !== 'string' ||
          (fields.length && (fields.length !== 2 || !('revision' in rest) || !('itemIds' in rest))))
        throw new RequestError(400, 'Invalid canvas registration');
      const sync = () => store.canvases.sync(session, spaceId,
        fields.length ? rest as { revision: number; itemIds: string[] } : undefined);
      return json(response, 200, reuse ? reuse.apart(sync) : sync());
    }
    if (path === '/api/pr-inbox/read' || path === '/api/work-inbox/read') {
      if (Object.keys(command).length !== 1 || !('cursor' in command) ||
          typeof command.cursor !== 'number' || !Number.isSafeInteger(command.cursor) || command.cursor <= 0)
        throw new RequestError(400, 'Expected one inbox cursor');
      let receipt;
      try { receipt = path === '/api/work-inbox/read' ? see(workFile, command.cursor, visible) : markRead(inboxFile, command.cursor); }
      catch { throw new RequestError(503, 'PR inbox unavailable'); }
      if (!receipt) throw new RequestError(404, 'Unknown inbox entry');
      return json(response, 200, receipt);
    }
    if (preferences) {
      if (!validPreferences(command)) throw new RequestError(400, 'Invalid view preferences');
      const result = store.preferences(preferences[1], String(viewer), command);
      if (!result) throw new RequestError(404, 'Unknown space');
      return json(response, 200, result);
    }
    if (prLinks) {
      const { action, taskId } = command as unknown as Record<string, unknown>;
      if (action !== 'link-pr' && action !== 'unlink-pr' && action !== 'set-pr-handoff')
        throw new RequestError(400, 'Invalid PR action');
      if (taskId !== prLinks[2]) throw new RequestError(400, 'Command task differs from the route');
    }
    if (!prLinks && arrangement !== (command.action === 'arrange')) throw new RequestError(400, 'Wrong command route');
    let result;
    try {
      if (order) {
        const data = command as unknown as import('../core/delivery-order.js').OrderCommand;
        if (data.spaceId !== order[1] || data.source?.taskId !== order[2])
          throw new RequestError(400, 'Invalid delivery order scope');
        return json(response, 200, store.applyDeliveryOrder(data));
      }
      if (npmLinks) {
        const data = command as unknown as Record<string, unknown>;
        if ('spaceId' in data || data.taskId !== npmLinks[2]) throw new RequestError(400, 'Invalid npm task scope');
        return json(response, 200, store.applyNpmRequirement({ ...data, spaceId: npmLinks[1] } as import('../core/npm-requirements.js').NpmCommand));
      }
      if (proposals && (command as {command?:{verb?:string}})?.command?.verb === 'round') {
        if (!previewRound || !grantFile) throw new RequestError(503, 'Round service unavailable');
        const authorize = () => {
          const proposal = signedProposal(grantFile, request, origin, proposals[1], command);
          if (proposal?.action !== 'workspace' || proposal.verb !== 'round' || proposal.dryRun)
            throw new RequestError(403, 'Invalid planning grant or signature');
          return proposal;
        };
        const input = JSON.parse(authorize().argument ?? 'null');
        return json(response, 200, await session({store,inboxFile,workFile,handledFile}, previewRound,
          operator, dirname(grantFile), proposals[1], input, authorize));
      }
      if (proposals && (command as { command?: { action?: string } })?.command?.action === 'machine-report') {
        const signed = signedReport(grantFile, request, origin, proposals[1], command);
        if (!grantFile || !signed) throw new RequestError(403, 'Invalid planning grant or signature');
        try { acceptReport(grantFile, signed, Date.now()); }
        catch (error) {
          if (error instanceof ReportError) throw new RequestError(error.status, error.message);
          throw error;
        }
        return json(response, 200, { accepted: true });
      }
      if (operatorRoute) {
        return json(response, 200, operatorPreferences(operatorRoute[1], command));
      }
      if (workflowRoute) {
        return json(response, 200, workflows(workflowRoute[1], command, 'operator'));
      }
      if(hostEdit){
        const data=command as unknown as Record<string,unknown>;
        if(!['link-pr','link-issue','unlink-issue','refresh-issue'].includes(String(data.action)) || 'taskId' in data)
          throw Error('Invalid GitHub command');
        const result=store.writeBatch(()=>github({store,inboxFile},hostEdit[1],'canvas',{...data,taskId:hostEdit[2]}));
        return json(response,200,result);
      }
      result = prLinks ? applyPrEdit(store, prLinks[1], command as unknown as Record<string, unknown>, inboxFile)
      : proposals ? store.writeBatch(() => {
        const proposal = signedProposal(grantFile, request, origin, proposals[1], command);
        if (!proposal) throw new RequestError(403, 'Invalid planning grant or signature');
        if (proposal.action === 'workspace') {
          if (!store.listSpaces().some(space => space.id === proposal.spaceId)) throw new RequestError(404, 'Unknown space');
          if (proposal.verb === 'prefs') {
            let input;
            try { input = JSON.parse(proposal.argument ?? ''); }
            catch { throw new RequestError(400, 'Invalid preference arguments'); }
            return operatorPreferences(proposal.spaceId, input);
          }
          if (proposal.verb === 'workflow') {
            let input;
            try { input = JSON.parse(proposal.argument ?? ''); }
            catch { throw new RequestError(400, 'Invalid workflow request'); }
            return workflows(proposal.spaceId, input, 'agent');
          }
          if(proposal.verb==='github'){
            let input;
            try {input=JSON.parse(proposal.argument??'');}catch{throw Error('Invalid GitHub command');}
            const result=github({store,inboxFile,workFile,handledFile},proposal.spaceId,request.headersDistinct['x-ledger-key']![0],input,proposal.dryRun);
            return proposal.dryRun?{dryRun:true,result}:result;
          }
          if (proposal.verb === 'check') return { access: 'all-spaces', spaceId: proposal.spaceId };
          if (proposal.verb === 'stage-v1') return stageRequest(store, grantFile!, proposal.spaceId, proposal.argument);
          if (proposal.verb === 'import-v1') {
            if (proposal.dryRun ? proposal.argument !== undefined : !/^[a-f0-9]{64}$/.test(proposal.argument ?? ''))
              throw new RequestError(400, 'Expected history preview or commit digest');
            return stagedHistory(store, grantFile!, proposal.spaceId, proposal.argument);
          }
          if (proposal.verb === 'v1-history') {
            const id = proposal.argument ?? '';
            const placement = store.getPlacement(proposal.spaceId,id);
            if (!placement || 'removed' in placement) throw new RequestError(404, 'Unknown task');
            return { id, record: store.importedHistory(proposal.spaceId,id) };
          }
          const execute = () => workspace(store, proposal.spaceId, proposal.verb, proposal.argument, { canvasUrl: origin, inboxFile });
          return proposal.dryRun ? previewWorkspace(store, proposal.spaceId, proposal.verb, execute) : execute();
        }
        return proposal.action === 'apply-proposal' ? store.applyProposal(proposal) : applySignedTree(store, proposal);
      }) : (command as { action: string }).action === 'create-tree' ? createTask(command as unknown as TreeCommand) : applyFixtureCommand(store, command);
    } catch (error) {
      if (!(error instanceof Error) || 'code' in error) throw error;
      if (error instanceof RequestError || error instanceof PreviewError) throw error;
      // The validator's witness may include tasks outside the current space.
      if (error instanceof PlanningGraphError) throw new RequestError(400, 'This change would create a cycle');
      const message = error.message;
      const status = message.startsWith('Unknown ') ? 404 :
        /^(Preferences changed|Workflow changed|PR changed|Decision already recorded|Stale selection|Stale history preview|Stale (?:(?:progress|space) )?revision|Operation reused|.* already exists)/.test(message) ? 409 : 400;
      throw new RequestError(status, message);
    }
    json(response, 200, result);
  }

  // The planning client's atomic tree command, for the new-task window. It takes
  // no revision guards, so a retry after a lost reply returns the first result.
  function createTask({ action: _, spaceId, ...tree }: TreeCommand) {
    // The client also accepts part of a title. A window names its space exactly.
    if (!store.listSpaces().some(space => space.id === spaceId)) throw new RequestError(404, 'Unknown space');
    const { operation, created } = createTree(store, spaceId, tree);
    return { operation, created: created.map(item => item.id) };
  }

  server.once('close', () => reuse?.close());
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
