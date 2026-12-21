import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sourceExamples } from './graphExamples.js';
import { capture } from './screenshot.js';
import type { SpaceView } from '../core/planning.js';

// Render synthetic inputs through the real app without a server or a live space.
const dir = mkdtempSync(join(tmpdir(), 'ledger-examples-'));
console.log(dir);
for (const [key, { cards, external }] of Object.entries(sourceExamples)) {
  const view: SpaceView = {
    space: { id: 'example', title: 'Example', revision: 1 },
    entries: cards.map(c => c.entry),
    prNodes: external.flatMap(n => 'npm' in n || n.issue ? [] : [n]),
    issueNodes: external.flatMap(n => 'issue' in n && n.issue ? [n.issue] : []),
  };
  for (const phone of [true, false]) {
    const inline = phone;
    const result = await capture(view, cards.map(c => c.entry.item.id), { phone, light: !phone, inline });
    assert.equal(result.nodes.length + result.embedded.length, cards.length + external.length, key);
    if (inline && key === 'fix') assert.deepEqual(result.embedded, ['pr:1:42']);
    if (inline && key === 'stacked') assert.deepEqual(result.embedded, ['pr:1:51', 'pr:1:52']);
    if (key === 'reviewTools') assert.equal(result.edges.length, 4);
    const file = key + (phone ? '-phone' : '-desktop') + '.png';
    writeFileSync(join(dir, file), result.png, { flag: 'wx', mode: 0o600 });
    console.log(file, result.nodes.length, 'nodes', result.edges.length, 'edges', result.embedded.length, 'inline');
  }
}
