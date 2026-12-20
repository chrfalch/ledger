import { createHash } from 'node:crypto';
import type { ChildTaskSpec, CreateTreeInput } from '../client/tree.js';
import type { RoundScope, RoundView } from './engine.js';

export function digest(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

// Fixture-only planning output. A passive URL does not establish a typed link.
// Require a readback of each task and its typed links after an uncertain write.
export function additions(
  scope: RoundScope,
  view: RoundView,
  parentRevision: number,
  known: ReadonlyMap<string, string>,
  limit = 16384,
) {
  if (!view.complete || view.gap || view.paused || !view.active)
    throw Error('Finish discovery before preview');
  if (
    !Number.isSafeInteger(parentRevision) ||
    parentRevision < 1 ||
    limit > 16384 ||
    !Number.isInteger(limit)
  )
    throw Error('Invalid destination or request limit');
  const holds: string[] = [];
  const links: { id: string; url: string; kind: 'pr' | 'issue'; operation: string }[] = [];
  const chunks: { command: CreateTreeInput; bytes: number }[] = [];
  let children: ChildTaskSpec[] = [];
  function pack(items: ChildTaskSpec[]) {
    const command = {
      spaceId: scope.space,
      parentId: scope.parentId,
      parentRevision,
      children: items,
      operation: 'round-' + digest([scope.version, scope.parentId, parentRevision, items]),
    };
    // Signatures are headers. Use a worst-case expiry and include the JSON string escaping.
    const bytes = Buffer.byteLength(
      JSON.stringify({
        command: {
          action: 'workspace',
          spaceId: scope.space,
          verb: 'create-tree',
          argument: JSON.stringify(command),
          dryRun: true,
          expiresAt: Number.MAX_SAFE_INTEGER,
        },
      }),
    );
    return { command, bytes };
  }
  for (const row of view.queue) {
    if (row.reconciliation === 'existing') continue;
    const id = 'round-' + row.operation.slice(0, 32);
    if (row.reconciliation !== 'add' || (known.has(id) && known.get(id) !== row.url)) {
      holds.push(row.url);
      continue;
    }
    links.push({ id, url: row.url, kind: row.kind, operation: 'link-' + row.operation });
    if (known.has(id)) continue;
    const child = {
      id,
      rowId: 'row-' + id,
      link: row.url,
      title: (row.kind === 'pr' ? 'PR' : 'Issue') + ' · ' + scope.repo + '#' + row.number,
    };
    if (pack([child]).bytes > limit) throw Error('Single task exceeds request limit');
    if (pack([...children, child]).bytes > limit) {
      chunks.push(pack(children));
      children = [];
    }
    children.push(child);
  }
  if (children.length) chunks.push(pack(children));
  const plan = { scope, generation: view.generation, parentRevision, chunks, links, holds };
  return { ...plan, digest: digest(plan), authority: 'none' as const };
}
