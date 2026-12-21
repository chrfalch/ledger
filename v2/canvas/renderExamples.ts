import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { examples, sourceExamples } from './graphExamples.js';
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
    const result = await capture(view, cards.map(c => c.entry.item.id), { phone, light: !phone });
    const expected = examples[key];
    assert.deepEqual(result.nodes.map(n => n.id).sort(), expected.nodes.map(n => n.id).sort(), key);
    assert.deepEqual(result.paths.map(p => [p.from, p.to]).sort(),
      expected.edges.map(e => [e.source, e.boundaryId ?? e.target]).sort(), key);
    const file = key + (phone ? '-phone' : '-desktop') + '.png';
    writeFileSync(join(dir, file), result.png, { flag: 'wx', mode: 0o600 });
    console.log(file, result.nodes.length, 'nodes', result.edges.length, 'edges');
  }
}
