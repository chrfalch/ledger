import { dirname, join } from 'node:path';
import { readConfig } from './config.js';
import { runReporter } from './index.js';

process.umask(0o077);
const controller = new AbortController();
const stop = () => controller.abort();
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
try {
  const path = process.argv[2];
  if (!path || process.argv.length !== 3) throw Error();
  await runReporter({
    config: readConfig(path),
    database: join(dirname(path), 'heartbeat.sqlite'),
    signal: controller.signal,
    onFailure: reason => console.error('Heartbeat failed', reason),
  });
} catch {
  console.error('Reporter stopped. Check private config, counter storage and hub access.');
  process.exitCode = 1;
} finally {
  process.off('SIGINT', stop);
  process.off('SIGTERM', stop);
}
