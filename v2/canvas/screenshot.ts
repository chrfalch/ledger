// Render a board snapshot with the built canvas. Chromium never connects to Ledger.
import { chromium } from 'playwright';
import { parseArgs } from 'node:util';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readFileSync, writeFileSync } from 'node:fs';
import { PlanningStore, type SpaceView } from '../core/planning.js';
import { cardStates, defaultStates } from '../core/preferences.js';
import { observedPrs } from '../server/pr-inbox.js';
import { addIssueNodes } from '../server/github.js';
import { externalId, externalNodes } from './flow.js';

const usage = 'npm run screenshot:v2 -- --space ID TASK_ID [TASK_ID ...] --out FILE.png [--phone] [--light] [--cards-only] [--origin https://HOST | --db FILE]';
const dist = fileURLToPath(new URL('./dist/', import.meta.url));
const valid = /^[A-Za-z0-9_-]{1,128}$/;

async function snapshot(id: string, db?: string, origin?: string) {
  if (origin) {
    const url = new URL(origin);
    if (db || url.protocol !== 'https:' || url.href !== url.origin + '/') throw Error(usage);
    const response = await fetch(url.origin + '/api/spaces/' + id, { redirect:'error', signal:AbortSignal.timeout(15000) });
    if (!response.ok) throw Error('Space read failed (HTTP ' + response.status + ')');
    const view = await response.json() as SpaceView;
    if (view.space?.id !== id) throw Error('Unexpected space in response');
    // Requested tasks stay addressable, and review history stays private.
    for (const entry of view.entries) {
      delete entry.reviewSubject;
      delete entry.run?.owner;
    }
    return view;
  }
  const file = db ?? join(homedir(), 'Library/Application Support/Ledger-v2-canvas/data/planning.sqlite');
  const inbox = join(dirname(file), 'pr-inbox.sqlite');
  const store = PlanningStore.openReadOnly(file);
  try {
    const view = store.canvasSnapshot(id, links => observedPrs(inbox, links));
    if (!view) throw Error('Unknown space ' + id);
    addIssueNodes(view, inbox);
    return view;
  } finally { store.close(); }
}

export async function capture(view: SpaceView, tasks: string[], options: { phone?:boolean; light?:boolean; cardsOnly?:boolean }) {
  const entries = new Map(view.entries.map(e => [e.item.id, e]));
  const selected = new Set(tasks);
  if (!selected.size) throw Error(usage);
  for (const id of selected) {
    const entry = entries.get(id);
    if (!entry) throw Error('Unknown task ' + id);
    if (!entry.placement.folded) for (const row of entry.rows ?? []) if (row.childId) selected.add(row.childId);
  }
  const ids = new Set(selected);
  if (!options.cardsOnly) {
    for (const node of externalNodes(view.prNodes, view.issueNodes, view.entries)) {
      if (node.links.some(link => selected.has(link.taskId))) ids.add(externalId(node));
    }
  }
  const states = [...selected].some(id =>
    ['Archived', 'Abandoned'].includes(entries.get(id)?.updates?.[0]?.stage ?? '')) ? cardStates : defaultStates;
  const html = readFileSync(join(dist, 'index.html'), 'utf8');
  const browser = await chromium.launch();
  try {
    const viewport = options.phone ? {width:390,height:844} : {width:1440,height:1000};
    const page = await browser.newPage({viewport, deviceScaleFactor:2, reducedMotion:'reduce',
      colorScheme:options.light ? 'light' : 'dark', serviceWorkers:'block'});
    const errors: string[] = [];
    page.on('pageerror', e => errors.push(e.message));
    const origin = 'https://canvas.invalid';
    await page.route('**/*', route => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.origin !== origin || req.method() !== 'GET') return route.abort();
      const path = url.pathname;
      if (path === '/') return route.fulfill({ contentType:'text/html', body:html });
      if (/^\/assets\/[\w-]+\.(css|js|woff2)$/.test(path)) return route.fulfill({path:join(dist, path)});
      if (path === '/api/spaces') return route.fulfill({json:[view.space]});
      if (path === '/api/spaces/' + view.space.id) return route.fulfill({json: options.cardsOnly
        ? { ...view, prNodes: [], issueNodes: [], entries: view.entries.map(e => ({ ...e, npmLinks: [] })) }
        : view});
      if (path === '/api/preferences/' + view.space.id)
        return route.fulfill({json:{stateVersion:4, states, collapsed:false}});
      return route.fulfill({status:404, json:{}});
    });
    await page.goto(origin + '/#' + view.space.id);
    await page.locator('.react-flow__node').first().waitFor({timeout:8000});
    await page.addStyleTag({content:'* { animation: none !important; transition: none !important; }'});
    const flow = page.locator('.react-flow');
    const result = await flow.evaluate(async (root, wanted) => {
      await document.fonts.ready;
      const frame = root.querySelector<HTMLElement>('.react-flow__viewport')!;
      // Wait for React Flow measurements, including the second pass for npm heights.
      let previous = '', stable = 0;
      for (let i = 0; i < 120 && stable < 5; i++) {
        await new Promise(requestAnimationFrame);
        const state = frame.style.transform + Array.from(frame.querySelectorAll<HTMLElement>('.react-flow__node')).map(n => n.style.cssText).join() +
          Array.from(frame.querySelectorAll('.react-flow__edge-path'), p => p.getAttribute('d')).join();
        stable = state === previous ? stable + 1 : 0;
        previous = state;
      }
      if (stable < 5) throw Error('Layout did not settle');
      const keep = new Set(wanted);
      const visible = Array.from(frame.querySelectorAll<HTMLElement>('.react-flow__node')).filter(n => {
        if (keep.has(n.dataset.id!) && getComputedStyle(n).visibility !== 'hidden') return true;
        n.style.display = 'none';
        return false;
      });
      // A folded owner represents its private resources in the summary.
      const represented = new Set(visible.flatMap(n => [n.dataset.id!,
        ...JSON.parse(n.querySelector<HTMLElement>('.resource-summary')?.dataset.foldedIds ?? '[]')]));
      const missing = wanted.filter(id => !represented.has(id));
      if (missing.length) throw Error('Not visible in this view (check folded ancestors): ' + missing.join(', '));
      const edges: string[] = [];
      const paths = [];
      for (const edge of frame.querySelectorAll<SVGGElement>('.react-flow__edge')) {
        const id = edge.dataset.testid?.replace(/^rf__edge-/, '') ?? '';
        const pair = [edge.dataset.from!, edge.dataset.to!];
        if (!pair[0] || !pair[1]) throw Error('Missing endpoints for ' + id);
        if (!pair.every(key => keep.has(key))) {
          edge.style.display = 'none';
          continue;
        }
        const d = edge.querySelector('.react-flow__edge-path')?.getAttribute('d');
        if (!d) throw Error('Missing path for ' + id);
        paths.push({from:pair[0], to:pair[1], d});
        edges.push(edge.getAttribute('aria-label') ?? id);
      }
      // Keep the board's actual coordinates, changing only the capture camera.
      frame.style.setProperty('transform','none','important');
      const bounds = root.getBoundingClientRect();
      const boxes = visible.map(n => {
        const b = n.getBoundingClientRect();
        return {id:n.dataset.id!, x:b.x-bounds.x, y:b.y-bounds.y, width:b.width, height:b.height};
      });
      const x = Math.min(...boxes.map(b=>b.x)), y = Math.min(...boxes.map(b=>b.y));
      const w = Math.max(...boxes.map(b=>b.x+b.width))-x, h = Math.max(...boxes.map(b=>b.y+b.height))-y;
      const pad = 20, scale = Math.min(1.5,(bounds.width-2*pad)/w,(bounds.height-2*pad)/h);
      const width = Math.floor(w*scale+2*pad), height = Math.floor(h*scale+2*pad);
      frame.style.setProperty('transform', 'translate('+(pad-x*scale)+'px,'+(pad-y*scale)+'px) scale('+scale+')','important');
      return {clip:{x:bounds.x,y:bounds.y,width,height}, scale, nodes:boxes, edges, paths};
    }, [...ids]);
    const png = await page.screenshot({clip:result.clip, animations:'disabled'});
    if (errors.length) throw Error(errors.join('\n'));
    return {png,...result};
  } finally { await browser.close(); }
}

async function main() {
  const { values:v, positionals:tasks } = parseArgs({allowPositionals:true, options:{
    space:{type:'string'}, out:{type:'string'}, db:{type:'string'}, origin:{type:'string'},
    phone:{type:'boolean'}, light:{type:'boolean'}, 'cards-only':{type:'boolean'}, help:{type:'boolean'},
  }});
  if (v.help) return console.log(usage);
  if (!v.space || !valid.test(v.space) || !tasks.length || tasks.some(id=>!valid.test(id)) || !v.out?.endsWith('.png'))
    throw Error(usage);
  const view = await snapshot(v.space,v.db,v.origin);
  const {png,...geometry} = await capture(view,tasks,{phone:v.phone,light:v.light,cardsOnly:v['cards-only']});
  const file = resolve(v.out);
  writeFileSync(file,png,{flag:'wx',mode:0o600});
  console.log(JSON.stringify({file,space:v.space,tasks,...geometry},null,2));
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch(error => {console.error(error.message); process.exitCode = 1;});
