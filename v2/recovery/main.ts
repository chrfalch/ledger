import { readFileSync } from 'node:fs';
import { confirm, prepare, restore, store, worker } from './checkpoint.js';

const [command, dir, ...args] = process.argv.slice(2);
const receipt = (path: string) => readFileSync(path, 'utf8').trim();
switch (command) {
  case 'worker': worker(dir); break;
  case 'prepare': console.log(JSON.stringify(prepare(dir, args[0]))); break;
  case 'store': console.log(store(dir, args[0], args[1])); break;
  case 'confirm': console.log(JSON.stringify(confirm(dir, receipt(args[0])))); break;
  case 'restore': console.log(JSON.stringify(restore(dir, args[0], args[1], receipt(args[2])))); break;
  default: throw Error('Expected worker, prepare, store, confirm or restore');
}
