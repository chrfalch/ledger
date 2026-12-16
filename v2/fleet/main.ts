import { lstatSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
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
  } else if (action === 'serve' && args.length === 2 && /^[1-9]\d{0,4}$/.test(args[1])) {
    const server = await startHeartbeatServer(hub, join(directory, 'fleet.json'), args[0], Number(args[1]));
    console.log('Heartbeat receiver listening on 127.0.0.1:' + server.port);
    await new Promise<void>(resolve => {
      process.once('SIGINT', () => resolve());
      process.once('SIGTERM', () => resolve());
    });
    await server.close();
  } else {
    throw Error('Expected enroll, revoke or serve. See v2/fleet/README.md');
  }
} finally {
  db.close();
}
