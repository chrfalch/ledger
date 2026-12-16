import type { Fleet } from '../server/fleet.js';

type Machine = Fleet['machines'][number];

export function freshness(lastSeen: number, now: number) {
  if (lastSeen > now + 1000) return 'ahead';
  return now - lastSeen > 60_000 ? 'stale' : 'current';
}

function candidate(machine: Machine, now: number) {
  const { id, lastSeen, capabilities, runningTasks, subscriptionRemaining } = machine;
  const age = freshness(lastSeen, now);
  if (age === 'ahead') return { id, reason: 'Check the clock' } as const;
  if (age === 'stale') return { id, reason: 'Waiting for a fresh report' } as const;
  if (subscriptionRemaining === null || !capabilities.includes('codex.quota'))
    return { id, reason: 'Codex quota unverified' } as const;
  if (!subscriptionRemaining) return { id, reason: 'No Codex quota left' } as const;
  if (runningTasks === null) return { id, reason: 'T3 load unknown' } as const;
  return { id, load: runningTasks, quota: subscriptionRemaining } as const;
}

// Advisory only. CLI windows may be shared across machines and do not prove
// which account, repository or runtime would actually be used for a start.
export function advise(machines: Fleet['machines'], now: number) {
  const rows = machines.map(m => candidate(m, now));
  const eligible = rows.filter(r => r.load !== undefined)
    .sort((a, b) => a.load - b.load || b.quota - a.quota || a.id.localeCompare(b.id));
  const best = eligible[0];
  const peers = eligible.filter(r => r.load === best.load && r.quota === best.quota);
  const reason = !best ? 'No machine has both a current run count and verified remaining quota.'
    : peers.length > 1 ? 'Same active run count and remaining quota.'
    : eligible.length === 1 ? 'Only machine with a current run count and verified remaining quota.'
    : best.load === eligible[1].load ? 'Same active run count, more Codex quota left.'
    : 'Fewest active T3 runs among machines with quota left.';
  return { picks: peers.map(r => r.id), reason, rows };
}
