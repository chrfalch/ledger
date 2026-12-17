import { execFileSync } from 'node:child_process';
import { handoff, PendingReports } from './local.js';

const [plan, dir, action, arg] = process.argv.slice(2);
if (!plan || !dir || !action || !['init','claim','review','verify','sync'].includes(action))
  throw Error('Expected PLAN DIR init JOBS_JSON | claim WORKER | review WORKER | verify WORKER | sync');
function call(command: string, value: string) {
  return JSON.parse(execFileSync(plan!, [command, value], { encoding: 'utf8' }));
}
try {
  console.table(handoff(dir, {
    revision(card) {
      const entry = call('show', card);
      if (entry.item?.id !== card || entry.item.kind !== 'task') throw Error('Expected a placed task');
      return entry.updates?.[0]?.revision ?? 0;
    },
    report: update => call('report', JSON.stringify(update)),
  }, action as Parameters<typeof handoff>[2], arg, action === 'init' ? JSON.parse(arg!) : []));
} catch (error) {
  if (!(error instanceof PendingReports)) throw error;
  console.table(error.states);
  console.error(error.message);
  process.exitCode = 2;
}
