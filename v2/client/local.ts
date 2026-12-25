import { session } from '../rounds/session.js';
import { dirname, join } from 'node:path';
import { repeat } from '../procedures/repeat.js';
import { runLocal, resolveSpace, workflowOperator } from './workspace.js';
import { PlanningStore } from '../core/planning.js';
import { normalizeCanvasUrl } from './tree.js';
import { roundArgs, roundResult } from '../everywhere/client.mjs';
import { hostDiscovery, previewService } from '../rounds/live.js';

// The host uses its own planning store, including when Serve has no loopback.
async function localPreview(argv: string[]) {
  const [file, , , target, ...args] = argv;
  const request = roundArgs(args);
  const dir = dirname(file);
  const inboxFile = join(dir, 'pr-inbox.sqlite');
  const store = 'action' in request ? PlanningStore.open(file) : PlanningStore.openReadOnly(file);
  try {
    const space = resolveSpace(store, target);
    if ('action' in request && request.action==='round-history')
      return {data:repeat(store,workflowOperator(process.env),space.id,request)};
    const sources = {store, inboxFile, workFile: join(dir, 'work-inbox.sqlite')};
    const preview = previewService(sources, hostDiscovery(inboxFile));
    if ('action' in request) {
      const base = normalizeCanvasUrl(process.env.LEDGER_V2_CANVAS_URL);
      return {data: roundResult(await session(sources, preview,
        workflowOperator(process.env), dir, space.id, request), space.id, base)};
    }
    const {repo, since} = request;
    return { data: await preview(space.id, new URLSearchParams({repo, since: String(since)}).toString()) };
  } finally { store.close(); }
}

try {
  const argv = process.argv.slice(2);
  const result = argv[2] === '--space' && argv[4] === 'on-call-round'
    ? await localPreview(argv) : runLocal(argv, process.env);
  if ('help' in result) console.log(result.help);
  else console.log(typeof result.data === 'string' ? result.data : JSON.stringify(result.data, null, 2));
} catch (error) {
  console.error(JSON.stringify({
    error: error instanceof Error ? error.message : String(error),
  }));
  process.exitCode = 1;
}
