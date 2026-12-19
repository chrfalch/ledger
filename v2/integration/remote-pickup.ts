import type { Registry } from '../../tools/models.js';
import { T3ArrivalVerifier } from '../arrival/t3.js';
import type { PlacementScenario } from '../baseline/types.js';
import type { ExecutionJournal, Inspection, Start } from '../execution/journal.js';
import { withSubscriptions } from '../orchestration/coordinator.js';
import { buildLaunchRequest, type BuildLaunchRequestInput } from '../pickup-trial/trial.js';
import { resolvePlacement } from '../placement/resolve.js';
import { inspectTargetPickup, type TargetPickupCheckInput } from '../usage-trial/rehearsal.js';

type Admission = Pick<Start, 'operation' | 'caller' | 'task'> & {
  session: string;
  installations: ReadonlyMap<string, string>;
  preflight: Extract<Inspection, { kind: 'ready' }>;
  maxAgeMs: number;
};

export function reserveRemote(hub: ExecutionJournal, scenario: PlacementScenario, models: Registry, input: Admission) {
  const pick = resolvePlacement(scenario, models);
  if (pick.status !== 'picked' || pick.here || pick.ask || pick.problem || !pick.environmentId || !pick.runtimeMode)
    throw Error('No eligible remote placement');
  const installation = input.installations.get(pick.environmentId);
  if (!installation) throw Error('Unknown remote installation');

  // The deferred account fallback is for replay only. Pin under the journal lock.
  const { operation, caller, task, session, preflight } = input;
  const settings = { provider: pick.provider, model: pick.model, runtime: pick.runtimeMode };
  const start = { operation, caller, task, session, ...settings, repo: scenario.repoKey,
    host: pick.host, installation, parentRun: null };
  hub.register(start, { ...settings, policyRevision: preflight.policyRevision });
  const [inspect, reserve] = withSubscriptions(() => preflight, input.maxAgeMs);
  return hub.reserve(start, inspect, reserve);
}

// Only an explicit simulation can cross the journal's pickup boundary.
export function pickupRemote(hub: ExecutionJournal, operation: string,
  target: TargetPickupCheckInput & { installation: string; repo: string; model: string; runtime: string },
  attempt: 'simulate' | BuildLaunchRequestInput) {
  return hub.pickup(operation, target.installation, op => {
    if (!op.pin || target.repo !== op.start.repo || target.model !== op.settings.model ||
        target.runtime !== op.settings.runtime) return { kind: 'refused', reason: 'Remote target changed' };
    const check = inspectTargetPickup(op, target);
    if (check.kind !== 'ready' || attempt === 'simulate') return check;
    const request = buildLaunchRequest(op, attempt);
    if (new T3ArrivalVerifier().supports(request)) throw Error('Unexpected live adapter support');
    return { kind: 'refused', reason: 'Unverified live adapter' };
  });
}
