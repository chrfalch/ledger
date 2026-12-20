import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PlanningStore } from '../core/planning.js';
import { replayWait } from './recent.js';
import { changes, clearChanges, type Receipt } from '../server/changes.js';

const usage = 'Expected DIRECTORY list [SPACE] | show SPACE TASK | seen SPACE [TASK] | wait SPACE TASK CURSOR';
const valid = (s: string) => /^[a-zA-Z0-9_-]{1,128}$/.test(s);

function run([directory, action, space, task, cursor, ...extra]: string[]) {
  if (!directory || extra.length || (action !== 'wait' && cursor !== undefined) || (space !== undefined && !valid(space)) ||
      (task !== undefined && !valid(task)) ||
      !(action === 'wait' && task && /^[1-9]\d*$/.test(cursor) || action === 'list' && !task || action === 'show' && task || action === 'seen' && space))
    throw Error(usage);

  // Never re-fetch pending changes to decide what the operator saw.
  const receipt = action === 'seen' ? JSON.parse(readFileSync(0, 'utf8')) : undefined;
  if (action === 'seen' && (receipt?.space !== space || receipt.task !== (task ?? null) ||
      !Array.isArray(receipt.items) || receipt.items.some((item: Receipt) => task && item.task !== task)))
    throw Error('Expected the matching space or task receipt on stdin');

  const file = join(directory, 'planning.sqlite');
  if (!lstatSync(file).isFile()) throw Error('Expected a regular planning file');
  const store = action === 'seen' && receipt.items.some((r: Receipt) => r.attention?.length)
    ? PlanningStore.open(file) : PlanningStore.openReadOnly(file);
  try {
    const sources = { store, handledFile: join(directory, 'handled.sqlite'), workFile: join(directory, 'work-inbox.sqlite'), inboxFile: join(directory, 'pr-inbox.sqlite') };
    if (space && !store.listSpaces().some(s => s.id === space)) throw Error('Unknown space');
    if (action === 'wait') return replayWait(sources, space, task, Number(cursor));
    if (action === 'seen') return clearChanges(sources, { space, items: receipt.items });
    const result = changes(sources, task, space);
    if (!result) throw Error('Unknown task in space');
    if (!space) return result.spaces.map(s => ({ space: s.space, count: s.items.length }));
    const items = result.spaces.find(s => s.space === space)?.items ?? [];
    return {
      count: items.length,
      tasks: items.map(({ task }) => ({ id: task, title: store.get(task)?.title })),
      ...(task && { details: result.details }),
      receipt: { space, task: task ?? null, items },
    };
  } finally { store.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    console.log(JSON.stringify(run(process.argv.slice(2))));
  } catch (error) {
    console.error(error instanceof SyntaxError ? 'Expected JSON receipt' : error instanceof Error ? error.message : usage);
    process.exitCode = 1;
  }
}
