import { readFile } from 'node:fs/promises';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { pageBuilder } from '../../tools/ledger/web-build.ts';
import { demoTimeline, PARENT, REPO_KEY } from './timeline.ts';

export type DemoServer = {
  url: string;
  /** The page address that opens the graph on only the parent task and its children, with no task selected, as selecting one dims the rest. */
  graphUrl: string;
  /** Resolves with the wall-clock time of the next `hello`, when that stream's timeline starts. */
  nextHello: () => Promise<number>;
  close: () => Promise<void>;
};

const eventText = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

/** Replays the demo timeline on this stream from its start; the stream stays open after the last frame, so the page shows no lost connection. */
function replay(response: ServerResponse, startedAt: string): number {
  const startMs = Date.now();
  const [first, ...rest] = demoTimeline(startMs).frames;
  response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store' });
  response.write(eventText('hello', { pid: process.pid, startedAt, version: 0, boards: first.boards }));
  const timers = rest.map(({ atMs, boards }, i) => setTimeout(() => response.write(eventText('snapshot', { version: i + 1, boards })), atMs));
  response.on('close', () => timers.forEach(clearTimeout));
  return startMs;
}

/** Serves the built task page, as `ledger serve` does at / and /index.html, and the demo timeline at /events. */
export async function startDemoServer(port = 0): Promise<DemoServer> {
  const page = pageBuilder({ cache: path.join(tmpdir(), 'ledger-graph-demo'), print: (text) => console.log(text), env: process.env });
  const html = await readFile(path.join(await page(), 'index.html'), 'utf8');
  const startedAt = new Date().toISOString();
  const streams = new Set<ServerResponse>();
  let helloWaiters: ((atMs: number) => void)[] = [];

  const server = createServer((request, response) => {
    const { pathname } = new URL(request.url ?? '/', 'http://localhost');
    if (pathname === '/' || pathname === '/index.html') return void response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }).end(html);
    if (pathname !== '/events') return void response.writeHead(404).end();
    streams.add(response);
    response.on('close', () => streams.delete(response));
    const startMs = replay(response, startedAt);
    helloWaiters.forEach((resolve) => resolve(startMs));
    helloWaiters = [];
  });
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const query = new URLSearchParams({ repo: REPO_KEY, tab: 'graph', parent: PARENT });
  return {
    url,
    graphUrl: `${url}/?${query}`,
    nextHello: () => new Promise((resolve) => helloWaiters.push(resolve)),
    close: () => {
      streams.forEach((stream) => stream.destroy());
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const { graphUrl } = await startDemoServer(Number(process.env.PORT ?? 7421));
  console.log(`Open ${graphUrl}; each load replays the timeline from the start.`);
}
