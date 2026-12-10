import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
import { startDemoServer } from './serve.ts';
import { demoTimeline, TERMINAL_COLUMNS, TERMINAL_ROWS, terminalRows } from './timeline.ts';

/** The graph above the terminal fits the finished tree at about zoom 1. */
const VIEWPORT = { width: 960, height: 1000 };
const FPS = 12;
/** Widths to try, largest first, until the GIF fits under MAX_BYTES. */
const GIF_WIDTHS = [VIEWPORT.width, 800, 640];
const MAX_BYTES = 5 * 1024 * 1024;
/** Covers the first layout and the fit that glides the view onto it. */
const SETTLE_MS = 700;
const OUT = fileURLToPath(new URL('../ledger-graph-demo.gif', import.meta.url));

/**
 * Runs in the page before the app. The graph keeps the viewer's pan and zoom on a live update, so cards added while
 * planning would sit off-centre and then grow out of view. Once a layout lands, this centres the graph with the scroll
 * that pans it, gliding there, or, as soon as it outgrows the pane, presses the graph's own Fit view at once. It also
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
const graphBounds = () => {
  const pane = document.querySelector('.react-flow__pane');
  const viewport = document.querySelector('.react-flow__viewport');
  const nodes = [...document.querySelectorAll('.react-flow__node')];
  if (!pane || !viewport || !nodes.length) return;
  const xs = nodes.flatMap((node) => [numbers(node)[0], numbers(node)[0] + node.offsetWidth]);
  const ys = nodes.flatMap((node) => [numbers(node)[1], numbers(node)[1] + node.offsetHeight]);
  const flow = { left: Math.min(...xs), right: Math.max(...xs), top: Math.min(...ys), bottom: Math.max(...ys) };
  const [tx, ty, zoom] = numbers(viewport);
  const [left, right, top, bottom] = [tx + flow.left * zoom, tx + flow.right * zoom, ty + flow.top * zoom, ty + flow.bottom * zoom];
  const outgrown = left < MARGIN || top < MARGIN || right > pane.clientWidth - MARGIN || bottom > pane.clientHeight - MARGIN;
  return { pane, viewport, flow, left, right, top, bottom, outgrown };
};
/**
 * React Flow applies Fit view a frame after the click, so the outgrown layout would paint first, cut off where the
 * terminal starts. This sets the viewport Fit view will land on before that paint, as React Flow's getViewportForBounds
 * works it out with the button's 5% padding and the graph's zoom limits, and without the glide.
 */
const fitAtOnce = ({ pane, viewport, flow }) => {
  const [width, height] = [pane.clientWidth, pane.clientHeight];
  const [padX, padY] = [Math.floor(width * 0.05), Math.floor(height * 0.05)];
  const zoom = Math.min(Math.max(Math.min((width - 2 * padX) / (flow.right - flow.left), (height - 2 * padY) / (flow.bottom - flow.top)), 0.1), 2);
  const [x, y] = [width / 2 - ((flow.left + flow.right) / 2) * zoom, height / 2 - ((flow.top + flow.bottom) / 2) * zoom];
  viewport.style.transition = 'none';
  viewport.style.transform = \`translate(\${x}px, \${y}px) scale(\${zoom})\`;
  document.querySelector('.react-flow__controls-fitview')?.click();
  // Fit view lands on React Flow's next render; the glide comes back only after that frame is painted.
  requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => (viewport.style.transition = ''))));
};
const centreGraph = () => {
  const bounds = graphBounds();
  if (!bounds) return;
  const { pane, left, right, top, bottom, outgrown } = bounds;
  if (outgrown) return fitAtOnce(bounds);
  const dx = (pane.clientWidth - left - right) / 2, dy = (pane.clientHeight - top - bottom) / 2;
  // The graph pans by half a scroll's delta, the other way.
  if (Math.abs(dx) > 1 || Math.abs(dy) > 1) pane.dispatchEvent(new WheelEvent('wheel', { deltaX: -2 * dx, deltaY: -2 * dy, bubbles: true, cancelable: true }));
};
let settle;
new MutationObserver((mutations) => {
  for (const button of document.querySelectorAll('.task-graph button')) if (button.textContent.includes('done folded')) button.click();
  if (!mutations.some(({ target }) => target.matches?.('.react-flow__node, .react-flow__nodes'))) return;
  // Observers run before the browser paints, so a layout that outgrows the pane is fitted before it is ever shown.
  const bounds = graphBounds();
  if (bounds?.outgrown) return fitAtOnce(bounds);
  clearTimeout(settle);
  settle = setTimeout(centreGraph, 50);
}).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ['style'] });
`;

const TERMINAL = { linePx: 20, padX: 14, padY: 12, margin: 8, border: 1.5 };
/** The largest font whose TERMINAL_COLUMNS characters, 0.6 em each in a monospace font, fit the panel. */
const TERMINAL_FONT_PX = Math.floor((VIEWPORT.width - 2 * (TERMINAL.margin + TERMINAL.border + TERMINAL.padX)) / (0.6 * TERMINAL_COLUMNS));
const TERMINAL_HEIGHT = TERMINAL_ROWS * TERMINAL.linePx + 2 * (TERMINAL.padY + TERMINAL.border);
const TYPE_MS = 90;

/**
 * Runs in the page before the app: a Claude Code terminal pinned under the graph, in the colours and font of the
 * README's terminal demo, which shrinks the app to the space above it. `playTerminal` then shows each entry from its
 * `fromMs` after `startMs`, scrolled to the newest row, typing out the operator's prompts.
 */
const TERMINAL_SCRIPT = `
const terminalStyle = document.createElement('style');
terminalStyle.textContent = \`
.app { height: calc(var(--app-height) - ${TERMINAL_HEIGHT + 2 * TERMINAL.margin}px) !important; }
.demo-terminal {
  position: fixed; z-index: 10; left: ${TERMINAL.margin}px; right: ${TERMINAL.margin}px; bottom: ${TERMINAL.margin}px; height: ${TERMINAL_HEIGHT}px;
  box-sizing: border-box; padding: ${TERMINAL.padY}px ${TERMINAL.padX}px;
  background: #0d1117; border: ${TERMINAL.border}px solid #3d444d; border-radius: 12px; color: #e6edf3;
  font: ${TERMINAL_FONT_PX}px/${TERMINAL.linePx}px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}
.demo-terminal > div { height: 100%; overflow: hidden; }
.demo-terminal > div > div { white-space: pre; }
.demo-terminal :is(.tint-ok, .tint-fail) { width: fit-content; margin-left: -6px; padding: 0 12px 0 6px; border-radius: 4px; }
.demo-terminal .tint-ok { background: #0f2a1c; }
.demo-terminal .tint-fail { background: #2d1418; }
.demo-terminal :is(.prompt, .mark) { color: #f0883e; }
.demo-terminal :is(.tool, .ok) { color: #3fb950; }
.demo-terminal .fail { color: #ff7b72; }
.demo-terminal .helper { color: #bc8cff; }
.demo-terminal :is(.dim, .elbow) { color: #9198a1; }
/* ⎿ comes from a wider fallback font, which would push its row out of line. */
.demo-terminal .elbow { display: inline-block; width: 0.6em; }
.demo-terminal .bold { font-weight: 700; }
.demo-terminal .cursor { display: inline-block; width: 0.6em; height: 1.2em; vertical-align: -0.25em; background: #e6edf3; opacity: 0.75; animation: blink 1s steps(1) infinite; }
@keyframes blink { 50% { opacity: 0; } }
\`;
document.addEventListener('DOMContentLoaded', () => document.head.append(terminalStyle));
window.playTerminal = (startMs, entries) => {
  const panel = document.createElement('div');
  panel.className = 'demo-terminal';
  const terminal = panel.appendChild(document.createElement('div'));
  document.body.append(panel);
  const cursor = document.createElement('span');
  cursor.className = 'cursor';
  const typing = [];
  let shown = 0;
  setInterval(() => {
    const elapsed = Date.now() - startMs;
    const due = shown;
    let onPrompt = false;
    for (; shown < entries.length && entries[shown].fromMs <= elapsed; shown++)
      for (const { spans, typed, tint } of entries[shown].rows) {
        const row = terminal.appendChild(document.createElement('div'));
        if (tint) row.className = 'tint-' + tint;
        for (const { text, style } of spans) row.append(Object.assign(document.createElement('span'), { className: style ?? '', textContent: text }));
        if (typed) typing.push({ span: row.lastChild, text: row.lastChild.textContent, fromMs: entries[shown].fromMs });
        onPrompt = Boolean(typed);
      }
    if (shown > due) {
      // As in the README's terminal, the cursor shows only on a prompt, until the next line comes.
      if (onPrompt) terminal.lastChild.append(cursor);
      else cursor.remove();
      terminal.scrollTop = terminal.scrollHeight;
    }
    for (const { span, text, fromMs } of typing) span.textContent = text.slice(0, Math.max(0, Math.floor((elapsed - fromMs) / ${TYPE_MS})));
  }, 20);
};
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
    await page.addInitScript(TERMINAL_SCRIPT);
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
    const { log, durationMs } = demoTimeline();
    // A prompt's time is when the operator presses Enter, so its typing ends then.
    const entries = log.map((entry) => ({ fromMs: entry.atMs - (entry.kind === 'prompt' ? entry.text.length * TYPE_MS : 0), rows: terminalRows(entry) }));
    await page.evaluate(`playTerminal(${startMs}, ${JSON.stringify(entries)})`);
    await page.locator('.react-flow__node-task').first().waitFor();
    await page.waitForTimeout(SETTLE_MS);
    const fromMs = Date.now();
    const endMs = startMs + durationMs;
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
