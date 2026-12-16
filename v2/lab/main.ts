import { randomBytes } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { publish } from './timeline.js';
import { Lab } from './coordinator.js';
import { serveLab } from './server.js';
import type { Plan, Principal } from './types.js';

// Operator-only setup. A restart rotates all role credentials and the loopback port.
const [mode, dir, file] = process.argv.slice(2);
if (!dir || !(mode === 'init' ? file : mode === 'resume' && !file))
  throw Error('Expected init NEW_DIRECTORY APPROVED_PLAN.json or resume EXISTING_DIRECTORY');
process.umask(0o077);
const path = join(dir, 'run.sqlite');
const saved = join(dir, 'plan.json');
if (mode === 'init') {
  mkdirSync(dir, { mode: 0o700 });
  writeFileSync(saved, readFileSync(file), { flag: 'wx' });
} else {
  const folder = lstatSync(dir);
  if (!folder.isDirectory() || (folder.mode & 0o077) || folder.uid !== process.getuid?.() ||
      !lstatSync(path).isFile() || !lstatSync(saved).isFile()) throw Error('Expected intact private lab');
}
const plan: Plan = JSON.parse(readFileSync(saved, 'utf8'));
const lab = new Lab(path, plan);
const credentials = new Map<string, Principal>();
for (const role of ['operator', 'parent', 'worker', 'reader'] as const) {
  const installation = role === 'worker' || role === 'parent' ? plan[role] : role;
  credentials.set(randomBytes(32).toString('hex'), { role, installation });
}
const { run, operation, revision } = plan;
const target = process.env.LEDGER_LAB_TIMELINE;
function refreshTimeline() {
  if (!target) return;
  const { directory, space, item, context } = JSON.parse(target);
  const history = lab.execute({ role: 'reader', installation: 'projection' },
    { run, operation, revision, action: 'history' });
  publish(directory, space, item, history, context);
}
refreshTimeline();
const server = await serveLab((who, command) => {
  const result = lab.execute(who, command);
  // A projection error must never lose a committed one-use permit.
  if (command.request) {
    try { refreshTimeline(); } catch { console.error('Canvas timeline stale. Check destination and resume to rebuild.'); }
  }
  return result;
}, credentials, { run, operation, revision });
const session = join(dir, 'session-' + randomBytes(8).toString('hex'));
mkdirSync(session);
for (const [token, { role }] of credentials) {
  writeFileSync(join(session, role + '.json'), JSON.stringify({ url: server.url, token, run, operation, revision }), { flag: 'wx' });
}
console.log(JSON.stringify({ url: server.url, session }));
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, async () => {
  await server.close();
  lab.close();
});
