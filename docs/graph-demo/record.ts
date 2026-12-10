import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
import { startDemoServer } from './serve.ts';
import { demoTimeline } from './timeline.ts';

/** Just over the finished tree at zoom 1, so it fills the frame. */
const VIEWPORT = { width: 960, height: 680 };
const FPS = 12;
/** Widths to try, largest first, until the GIF fits under MAX_BYTES. */
const GIF_WIDTHS = [VIEWPORT.width, 1000, 800];
const MAX_BYTES = 5 * 1024 * 1024;
/** Covers the first layout and the fit that glides the view onto it. */
const SETTLE_MS = 700;
const OUT = fileURLToPath(new URL('../ledger-graph-demo.gif', import.meta.url));

/**
 * Runs in the page before the app. The graph keeps the viewer's pan and zoom on a live update, so cards added while
 * planning would sit off-centre and then grow out of view. Once a layout lands, this centres the graph with the scroll
 * that pans it, or, once it outgrows the pane, presses the graph's own Fit view; the viewport glides either way. It also
 * unfolds done tasks, which the graph folds away by default.
 * A string, not a function, as tsx's name-keeping helpers do not exist in the page.
 */
const STAGE_SCRIPT = `
const style = document.createElement('style');
style.textContent = \`
.react-flow__viewport { transition: transform 500ms ease-in-out; }
.topbar, .graph-toolbar, .board-filter, .react-flow__controls, .react-flow__attribution, .graph-band > h2, .graph-group { display: none !important; }
.graph-band { border-color: transparent !important; background: transparent !important; }
.task-graph-flow { margin-top: 0 !important; border-top: 0 !important; }
\`;
document.addEventListener('DOMContentLoaded', () => document.head.append(style));
const numbers = (element) => (element.style.transform.match(/-?[\\d.]+/g) ?? []).map(Number);
const MARGIN = 16;
const frameGraph = () => {
  const pane = document.querySelector('.react-flow__pane');
  const viewport = document.querySelector('.react-flow__viewport');
  const nodes = [...document.querySelectorAll('.react-flow__node')];
  if (!pane || !viewport || !nodes.length) return;
  const [tx, ty, zoom] = numbers(viewport);
  const xs = nodes.flatMap((node) => [numbers(node)[0], numbers(node)[0] + node.offsetWidth].map((x) => tx + x * zoom));
  const ys = nodes.flatMap((node) => [numbers(node)[1], numbers(node)[1] + node.offsetHeight].map((y) => ty + y * zoom));
  const [left, right, top, bottom] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
  if (left < MARGIN || top < MARGIN || right > pane.clientWidth - MARGIN || bottom > pane.clientHeight - MARGIN) return document.querySelector('.react-flow__controls-fitview')?.click();
  const dx = (pane.clientWidth - left - right) / 2, dy = (pane.clientHeight - top - bottom) / 2;
  // The graph pans by half a scroll's delta, the other way.
  if (Math.abs(dx) > 1 || Math.abs(dy) > 1) pane.dispatchEvent(new WheelEvent('wheel', { deltaX: -2 * dx, deltaY: -2 * dy, bubbles: true, cancelable: true }));
};
let settle;
new MutationObserver((mutations) => {
  for (const button of document.querySelectorAll('.task-graph button')) if (button.textContent.includes('done folded')) button.click();
  if (!mutations.some(({ target }) => target.matches?.('.react-flow__node, .react-flow__nodes'))) return;
  clearTimeout(settle);
  settle = setTimeout(frameGraph, 50);
}).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ['style'] });
`;

export type Captured = { file: string; atMs: number }[];

/**
 * Plays the demo timeline in headless Chromium and saves each frame the page paints to `dir` as a PNG, from the settled
 * first view to the end of the timeline. Lossless frames, not Playwright's VP8 video, so the GIF's text stays sharp.
 */
export async function captureFrames(dir: string): Promise<Captured> {
  const server = await startDemoServer();
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: VIEWPORT, colorScheme: 'dark' });
    await page.addInitScript(STAGE_SCRIPT);
    const frames: Captured = [];
    const writes: Promise<void>[] = [];
    const cdp = await page.context().newCDPSession(page);
    cdp.on('Page.screencastFrame', ({ data, sessionId }) => {
      void cdp.send('Page.screencastFrameAck', { sessionId });
      const file = path.join(dir, `${String(frames.length).padStart(5, '0')}.png`);
      frames.push({ file, atMs: Date.now() });
      writes.push(writeFile(file, data, 'base64'));
    });
    // Frames come only when the page paints, so the screencast runs from the start to have the one on screen at any moment.
    await cdp.send('Page.startScreencast', { format: 'png', maxWidth: VIEWPORT.width, maxHeight: VIEWPORT.height });

    const hello = server.nextHello();
    await page.goto(server.graphUrl);
    const startMs = await hello;
    await page.locator('.react-flow__node-task').first().waitFor();
    await page.waitForTimeout(SETTLE_MS);
    const fromMs = Date.now();
    const endMs = startMs + demoTimeline().durationMs;
    await page.waitForTimeout(endMs - Date.now());
    await cdp.send('Page.stopScreencast');
    await Promise.all(writes);

    const first = frames.findLastIndex(({ atMs }) => atMs <= fromMs);
    return [{ ...frames[first], atMs: fromMs }, ...frames.slice(first + 1), { ...frames.at(-1)!, atMs: endMs }];
  } finally {
    await browser.close();
    await server.close();
  }
}

function ffmpeg(args: string[]): void {
  const ran = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args], { stdio: ['ignore', 'ignore', 'inherit'] });
  if (ran.error) throw new Error(`Could not run ffmpeg: ${ran.error.message}. Install it, such as with brew install ffmpeg.`);
  if (ran.status !== 0) throw new Error(`ffmpeg exited ${ran.status}.`);
}

/** Encodes the frames, each held until the next, as a GIF that loops forever, with one palette made for the whole run. */
async function encodeGif(frames: Captured, dir: string, width: number): Promise<number> {
  const list = path.join(dir, 'frames.txt');
  const entries = frames.slice(0, -1).map(({ file, atMs }, i) => `file '${file}'\nduration ${((frames[i + 1].atMs - atMs) / 1000).toFixed(3)}`);
  // The concat demuxer takes the last duration only from a file listed after it.
  await writeFile(list, [...entries, `file '${frames.at(-1)!.file}'`].join('\n'));
  const filters = `fps=${FPS},scale=${width}:-1:flags=lanczos,split[a][b];[a]palettegen=stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=5:diff_mode=rectangle`;
  ffmpeg(['-f', 'concat', '-safe', '0', '-i', list, '-vf', filters, '-loop', '0', OUT]);
  return (await stat(OUT)).size;
}

async function main(): Promise<void> {
  // Before the half-minute recording, not after it.
  ffmpeg(['-version']);
  const dir = await mkdtemp(path.join(tmpdir(), 'ledger-graph-demo-'));
  try {
    const frames = await captureFrames(dir);
    for (const width of GIF_WIDTHS) {
      const bytes = await encodeGif(frames, dir, width);
      console.log(`${path.relative(process.cwd(), OUT)}: ${width} px wide, ${(bytes / 1024 / 1024).toFixed(1)} MB`);
      if (bytes <= MAX_BYTES) return;
    }
    console.warn(`Still over ${MAX_BYTES / 1024 / 1024} MB at ${GIF_WIDTHS.at(-1)} px wide.`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main();
