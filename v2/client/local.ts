import { session } from '../rounds/session.js';
import { dirname, join } from 'node:path';
import { runLocal, resolveSpace } from './workspace.js';
import { PlanningStore } from '../core/planning.js';
import { roundArgs } from '../everywhere/client.mjs';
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
    const sources = {store, inboxFile, workFile: join(dir, 'work-inbox.sqlite')};
    const preview = previewService(sources, hostDiscovery(inboxFile));
    if ('action' in request) return {data: await session(sources, preview,
      process.env.LEDGER_V2_WORKFLOW_OPERATOR ?? 'operator', join(dir,'workflows.sqlite'), space.id, request)};
    const {repo, since} = request;
    return { data: await preview(space.id, new URLSearchParams({repo, since: String(since)}).toString()) };
  } finally { store.close(); }
}

try {
  const argv = process.argv.slice(2);
  const result = argv[2] === '--space' && argv[4] === 'on-call-round'
    ? await localPreview(argv) : runLocal(argv, process.env);
  if ('help' in result) console.log(result.help);
  else console.log(JSON.stringify(result.data, null, 2));
} catch (error) {
  console.error(JSON.stringify({
    error: error instanceof Error ? error.message : String(error),
  }));
  process.exitCode = 1;
}
