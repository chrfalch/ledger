import { meetsRequirement } from '../core/requirements.js';
import type { Fleet } from '../server/fleet.js';

type Machine = Fleet['machines'][number];

export function freshness(lastSeen: number, now: number) {
  if (lastSeen > now + 1000) return 'ahead';
  return now - lastSeen > 60_000 ? 'stale' : 'current';
}

export function capabilityName(label: string) {
  if (label.startsWith('repo.')) return label.slice(5).replace('.', '/');
  if (label.startsWith('runtime.node')) return 'Node ' + label.slice(12);
  if (label.startsWith('tool.xcode>=')) return 'Xcode ≥ ' + label.slice('tool.xcode>='.length);
  if (label.startsWith('tool.xcode=')) return 'Xcode = ' + label.slice('tool.xcode='.length);
  if (label.startsWith('tool.xcode.')) return 'Xcode ' + label.slice('tool.xcode.'.length);
  if (label === 'tool.xcode') return 'Xcode';
  if (label === 'neon.completed.24h') return 'Neon completed a run in the last 24h';
  if (label === 'codex.quota') return 'Codex CLI';
  return label;
}

function candidate(machine: Machine, now: number, required: string[]) {
  const { id, lastSeen, capabilities, runningTasks, subscriptionRemaining } = machine;
  const age = freshness(lastSeen, now);
  if (age === 'ahead') return { id, reason: 'Check the clock' } as const;
  if (age === 'stale') return { id, reason: 'Waiting for a fresh report' } as const;
  const missing = required.filter(label => !meetsRequirement(capabilities, label));
  if (missing.length) return { id, reason: 'Unverified: ' + missing.map(capabilityName).join(', ') } as const;
  if (subscriptionRemaining === null || !capabilities.includes('codex.quota'))
    return { id, reason: 'Codex quota unverified' } as const;
  if (!subscriptionRemaining) return { id, reason: 'No Codex quota left' } as const;
  if (runningTasks === null) return { id, reason: 'T3 load unknown' } as const;
  return { id, load: runningTasks, quota: subscriptionRemaining } as const;
}

// Advisory only. CLI windows may be shared across machines and do not prove
// which account, repository or runtime would actually be used for a start.
export function advise(machines: Fleet['machines'], now: number, required: string[] = []) {
  const rows = machines.map(m => candidate(m, now, required));
  const eligible = rows.filter(r => r.load !== undefined)
    .sort((a, b) => a.load - b.load || b.quota - a.quota || a.id.localeCompare(b.id));
  const best = eligible[0];
  const peers = eligible.filter(r => r.load === best.load && r.quota === best.quota);
  const reason = !best ? 'No machine meets all requirements with current load and quota.'
    : peers.length > 1 ? 'Same active run count and remaining quota.'
    : eligible.length === 1 ? 'Only match with current load and remaining quota.'
    : best.load === eligible[1].load ? 'Same active run count, more Codex quota left.'
    : 'Fewest active T3 runs among machines with quota left.';
  return { picks: peers.map(r => r.id), reason, rows };
}

const names = (ids: string[]) => ids.length < 2 ? ids.join('') : ids.slice(0, -1).join(', ') + ' and ' + ids.at(-1);
/** Who has everything the task needs, only as far as the machines have said. */
export function whoCanRun(machines: Fleet['machines'], now: number, required: string[]) {
  if (!machines.length) return 'No machine has told Ledger what it has, so Ledger does not know which ones can run it.';
  const able = machines.filter(({ capabilities }) => required.every(label => meetsRequirement(capabilities, label)));
  const [fresh, old] = [true, false].map(wanted => able.filter(({ lastSeen }) => (freshness(lastSeen, now) === 'current') === wanted).map(({ id }) => id).sort());
  const heard = machines.some(({ lastSeen }) => freshness(lastSeen, now) === 'current');
  return [
    fresh.length ? names(fresh) + ' can run it.' : heard ? 'No machine that reported just now has all of this.' : 'No machine has reported lately, so Ledger does not know who can run it now.',
    ...(old.length ? [`${names(old)} could when ${old.length === 1 ? 'it' : 'they'} last reported.`] : []),
  ].join(' ');
}
