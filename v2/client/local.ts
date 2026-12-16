import { PlanningStore } from '../core/planning.js';
import { workspace } from './workspace.js';

const [file, space, action, arg, ...extra] = process.argv.slice(2);
if (!file || !space || !action || extra.length) throw Error('Expected DATABASE SPACE ACTION [ARG]');
const store = PlanningStore.open(file);
try {
  console.log(JSON.stringify(workspace(store, space, action, arg), null, 2));
} finally {
  store.close();
}
