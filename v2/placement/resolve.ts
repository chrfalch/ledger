import { defaultModel, modelWithId, type Registry } from '../../tools/models.js';
import { parseAccountUsage, pickAccount } from '../../tools/ledger/accounts.js';
import { isHeavyTask, machineFor, type MachinePick } from '../../tools/ledger/dispatch.js';
import { ACCOUNT_DEFAULTS, parseDispatchSettings, poolFor, type DispatchSettings } from '../../tools/ledger/settings.js';
import type { AccountDecisionSnapshot, PlacementDecision, PlacementScenario, T3InstanceTable } from '../baseline/types.js';

function skipReason(instance: T3InstanceTable[string] | undefined): string | undefined {
  if (instance === undefined) return 'no T3 instance here';
  if (instance.driver !== 'claudeAgent') return `a ${instance.driver} instance, not Claude`;
  return instance.enabled ? undefined : 'turned off in T3';
}

function resolveAccount(
  { host, here }: MachinePick,
  settings: DispatchSettings,
  { t3Instances, accountUsage }: PlacementScenario,
  models: Registry,
  now: Date,
): AccountDecisionSnapshot {
  const pool = poolFor(settings, host);
  if (pool.length < 2 || modelWithId(models, settings.model)?.provider !== 'anthropic') return { kind: 'none' };
  if (!here) {
    // The unchecked v1 MCP fallback is part of the comparison snapshot.
    return { kind: 'deferred', host, reason: `picked on ${host}`, fallback: { instanceId: pool[0], reason: 'no readings' } };
  }

  const instances = new Map(Object.entries(t3Instances ?? {}));
  const skipped = pool.flatMap((instanceId) => {
    const why = skipReason(instances.get(instanceId));
    return why === undefined ? [] : [{ instanceId, why }];
  });
  const usable = pool.filter((id) => !skipped.some(({ instanceId }) => instanceId === id));
  const skippedText = skipped.map(({ instanceId, why }) => `${instanceId} (${why})`).join(', ');
  const limits = settings.accounts ?? ACCOUNT_DEFAULTS;
  const { instanceId, reason, ranked } = pickAccount(usable, parseAccountUsage(accountUsage, now), now, limits);
  if (instanceId === undefined) {
    return { kind: 'unused', reason: `pool not used: skipped ${skippedText}`, skipped };
  }
  return { kind: 'picked', instanceId, reason: skipped.length ? `${reason}; skipped ${skippedText}` : reason, ranked, skipped };
}

/** Compare placement for a prospective new thread using supplied observations only. */
export function resolvePlacement(scenario: PlacementScenario, models: Registry): PlacementDecision {
  const now = new Date(scenario.now);
  if (Number.isNaN(now.getTime())) {
    throw new Error(`Scenario ${scenario.id} has invalid ISO timestamp ${JSON.stringify(scenario.now)}.`);
  }
  // Supplying the default explicitly keeps the v1 settings parser from loading its registry file.
  const { model = defaultModel(models, 'dispatch').id } = scenario.settings;
  const settings = parseDispatchSettings({ ...scenario.settings, model }, `scenario ${scenario.id}`);
  const { repoKey, aliases, labels = [], heavyOverride } = scenario;
  // The caller can supply checkout-based classification via heavyOverride.
  const heavy = heavyOverride ?? isHeavyTask({ repoKeys: [repoKey, ...aliases], labels }, settings, undefined);
  const result = machineFor({
    thisHost: scenario.thisHost,
    repoKey,
    aliases,
    noRemote: scenario.noRemote,
    now,
    records: scenario.records,
    settings,
    live: scenario.live,
    readings: scenario.readings,
    activeClaims: new Map(Object.entries(scenario.activeClaims ?? {})),
    childOf: scenario.childOf,
    heavy,
    requires: scenario.requires,
    badRequires: scenario.badRequires,
  });
  if (result.pick === null) {
    const { reason, excluded, overridable } = result;
    return { status: 'no-machine', heavy, reason, excluded, overridable };
  }
  const { pick, ...details } = result;
  return {
    status: 'picked',
    heavy,
    ...pick,
    ...details,
    account: resolveAccount(pick, settings, scenario, models, now),
  };
}
