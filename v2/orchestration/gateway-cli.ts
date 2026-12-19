// Start only on the coordinator. The forwarded worker cannot choose the run,
// assignment, planning executable or report contents.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { workerGateway } from './gateway.js';

const [plan, dir, worker, file] = process.argv.slice(2);
if (!plan || !dir || !worker || !file) throw Error('Expected PLAN DIR WORKER TOKEN_FILE');
const ttl = 15 * 60_000;
const cli = fileURLToPath(new URL('./local-cli.ts', import.meta.url));
const server = workerGateway(readFileSync(file, 'utf8').trim(), Date.now() + ttl, action => {
  execFileSync(process.execPath, ['--import', 'tsx', cli, plan, dir, action, worker], { timeout: 30000 });
  console.log(worker, action);
});
server.listen(0, '127.0.0.1', () => {
  const address = server.address();
  if (address && typeof address !== 'string') console.log('Loopback port', address.port);
});
setTimeout(() => server.close(), ttl).unref();
