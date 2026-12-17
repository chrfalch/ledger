import { signal } from '../server/attention.js';
import { PlanningStore } from '../core/planning.js';
import { workspace } from './workspace.js';

const [file, space, action, arg, ...extra] = process.argv.slice(2);
if (!file || !space || !action || extra.length) throw Error('Expected DATABASE SPACE ACTION [ARG]');
const store = PlanningStore.open(file);
try {
  if (action === 'highlight' || action === 'focus') {
    const view = store.view(space);
    if (!view || !arg) throw Error('Expected a space and item ID');
    console.log(JSON.stringify(signal(file + '.attention', view, action, arg)));
  } else console.log(JSON.stringify(workspace(store, space, action, arg), null, 2));
} finally {
  store.close();
}
