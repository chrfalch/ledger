import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { PlanningStore } from '../core/planning.js';
import { importHistory } from './history.js';
import { stageHistory } from './collect.js';
export { stageHistory } from './collect.js';

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values:{ selection, output, rehearsal } } = parseArgs({ options:{ rehearsal:{type:'string'}, selection:{type:'string'}, output:{type:'string'} } });
  if (!selection || !output) throw Error('Expected --selection FILE --output NEW_FILE');
  const source = stageHistory(JSON.parse(readFileSync(selection,'utf8')));
  writeFileSync(output,JSON.stringify(source,null,2),{flag:'wx',mode:0o600});
  if (rehearsal) {
    const store = PlanningStore.open(rehearsal);
    try { console.log(JSON.stringify(importHistory(store,source.space,source),null,2)); }
    finally { store.close(); }
  } else console.log(JSON.stringify({space:source.space, tasks:source.tasks.length, gaps:source.gaps},null,2));
}
