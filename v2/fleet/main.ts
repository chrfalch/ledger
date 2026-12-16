import { lstatSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { readConfig } from '../reporter/config.js';
import { workerSampler } from '../telemetry/index.js';
import { runLocalReporter } from './local.js';
import { HeartbeatHub } from './hub.js';
import { serveOrigin, startHeartbeatServer } from './http.js';

process.umask(0o077);
const [action, directory, ...args] = process.argv.slice(2);
const info = lstatSync(directory);
if (!info.isDirectory() || (info.mode & 0o077)) throw Error('Use a private hub directory (0700)');
const database = join(directory, 'heartbeats.sqlite');
if (action !== 'enroll' && !lstatSync(database).isFile()) throw Error('Missing enrollment database');
const db = new DatabaseSync(database);
try {
  const hub = new HeartbeatHub(db);
  if (action === 'enroll' && args.length === 5) {
    const [machine, login, seconds, host, file] = args;
    const origin = serveOrigin(host);
    const { installation, token, expiresAt } = hub.enroll(machine, login, Number(seconds));
    try {
      writeFileSync(file, JSON.stringify({ origin, machine, installation, token }) + '\n', { flag: 'wx', mode: 0o600 });
    } catch (error) {
      hub.revoke(installation);
      throw error;
    }
    console.log('Enrolled', machine, installation, 'until', new Date(expiresAt).toISOString());
  } else if (action === 'revoke' && args.length === 1) {
    if (!hub.revoke(args[0])) throw Error('Unknown installation');
  } else if (action === 'serve' && (args.length === 2 || (args.length === 4 && args[2] === '--local-metrics')) && /^[1-9]\d{0,4}$/.test(args[1])) {
    const config = args.length === 4 ? readConfig(args[3]) : undefined;
    if (config && (config.origin !== serveOrigin(args[0]) || config.machine !== 'm5-1')) throw Error('Wrong hub config');
    const server = await startHeartbeatServer(hub, join(directory, 'fleet.json'), args[0], Number(args[1]));
    console.log('Heartbeat receiver listening on 127.0.0.1:' + server.port);
    const controller = new AbortController();
    const local = config && runLocalReporter(hub, {
      config, database: join(directory, 'local-counter.sqlite'), signal: controller.signal,
      sample: workerSampler(), onFailure: reason => console.error('Local heartbeat failed', reason),
    }).catch(() => console.error('Local reporter stopped. Check enrollment and counter storage.'));
    await new Promise<void>(resolve => {
      process.once('SIGINT', () => resolve());
      process.once('SIGTERM', () => resolve());
    });
    controller.abort();
    await server.close();
    await local;
  } else {
    throw Error('Expected enroll, revoke or serve. See v2/fleet/README.md');
  }
} finally {
  db.close();
}
