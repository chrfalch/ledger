import type { Failed } from './evidence.js';

export type Checks = { checks: string; failed?: Failed; required?: string[] };
const running = (c: Checks) => ['PENDING', 'EXPECTED'].includes(c.checks);
export const settled = (c: Checks) => ['SUCCESS', 'FAILURE', 'ERROR', 'CANCELLED', 'ACTION_REQUIRED'].includes(c.checks);

// Undefined unless every failing job is named. At most ten names are stored.
function failedJobs({ failed }: Checks) {
  if (!failed || failed.count !== failed.jobs.length || failed.jobs.some(job => job.name === 'Unnamed job')) return;
  return failed.jobs.map(job => job.name).sort();
}

// Whether a check result adds nothing to the last settled one at the same head.
export function repeats(next: Checks, last?: Checks) {
  const sameRequired = JSON.stringify(next.required) === JSON.stringify(last?.required);
  const jobs = failedJobs(next);
  const before = last && failedJobs(last);
  if (running(next)) {
    // Required checks can fail or all pass while other checks still run.
    const gate = next.required;
    if (gate && (gate.includes('failed') || gate.every(r => r === 'passed')) && !sameRequired) return false;
    return !next.failed || (!!jobs && !!before && jobs.every(name => before.includes(name)));
  }
  if (!last || !settled(next) || next.checks !== last.checks || !sameRequired) return false;
  return !['FAILURE', 'ERROR'].includes(next.checks) || (!!jobs && JSON.stringify(jobs) === JSON.stringify(before));
}
