import { targetKey, type DeliveryStep, type Rule, type Target } from './delivery-order.js';
import type { SpaceView } from './planning.js';
import type { PrLink } from './pr-requirements.js';
import type { Update } from './progress.js';

type Entry = SpaceView['entries'][number];
type State = DeliveryStep['state'];
type Evidence = { state: State; label: string; reason: string };
type TaskStage = (id: string) => Update['stage'] | 'Skipped' | undefined;

// Resolve a delivery link independently of its owning task. Requiring another
// task's merge does not require its other work, or its local handoff.
export function deliveryResolver(rules: Rule[], entries: Map<string, Entry>, links: PrLink[], visible: Set<string>) {
  if (!rules.length) return;
  const evidence = new Map<string, Evidence>();
  const indexes = new Map<string, number>();
  for (const link of links) {
    if (link.removed || link.kind !== 'delivery') continue;
    // deliveries() emits one requirement per active delivery in link order.
    const {taskId, pr} = link;
    const index = indexes.get(taskId) ?? 0;
    indexes.set(taskId, index + 1);
    const gate = entries.get(taskId)?.delivery?.requirements[index];
    if (!gate) continue;
    evidence.set(targetKey({type:'pr', taskId, repoId:pr.repoId, number:pr.number}), {
      label: gate.repo + '#' + gate.number + ' (' + gate.condition + ')',
      state: gate.outcome === 'waiting' ? 'ready' : gate.outcome, reason: gate.reason,
    });
  }
  for (const entry of entries.values()) for (const link of entry.npmLinks ?? []) {
    if (link.removed || link.kind !== 'delivery') continue;
    const {taskId, name, version, status} = link;
    evidence.set(targetKey({type:'npm', taskId, name, version}), {
      label: name + '@' + version, reason: status,
      state: status === 'published' ? 'satisfied' : status === 'missing' ? 'ready' :
        status === 'withdrawn' || status === 'changed' ? 'blocked' : 'unknown',
    });
  }
  const byKey = new Map(rules.map(rule => [targetKey(rule.source), rule]));
  const byOwner = new Map<string, Rule[]>();
  for (const rule of rules) {
    const id = rule.source.taskId;
    const list = byOwner.get(id) ?? [];
    list.push(rule);
    byOwner.set(id, list);
  }
  const resolved = new Map<string, DeliveryStep>();
  function evaluate(rule: Rule, taskStage: TaskStage): DeliveryStep {
    const key = targetKey(rule.source);
    const prior = resolved.get(key);
    if (prior) return prior;
    const own = evidence.get(key)!;
    const step: DeliveryStep = { ...rule, prerequisites: [], reasons: [], state: 'unknown', nextAction: '' };
    resolved.set(key, step);
    let blocked = false, unknown = false, pending = false;
    for (const target of rule.prerequisites) {
      const ref = targetKey(target);
      const placed = entries.get(target.taskId);
      const available = target.type === 'task' ? placed : evidence.get(ref);
      if (!available) {
        step.missingPrerequisites = (step.missingPrerequisites ?? 0) + 1;
        step.reasons.push('Prerequisite removed or unavailable');
        blocked = true;
        continue;
      }
      const hidden = !visible.has(target.taskId);
      if (hidden) step.hiddenPrerequisites = (step.hiddenPrerequisites ?? 0) + 1;
      else step.prerequisites.push(target);
      const state = prerequisite(target, taskStage);
      if (state === 'satisfied') continue;
      const label = hidden ? 'Folded prerequisite' : target.type === 'task' ? placed!.item.title : evidence.get(ref)!.label;
      step.reasons.push(label + ' · ' + (state === 'ready' ? 'pending' : state));
      blocked ||= state === 'blocked';
      unknown ||= state === 'unknown';
      pending ||= state === 'ready' || state === 'waiting';
    }
    step.state = blocked || own.state === 'blocked' ? 'blocked' : unknown && !pending ? 'unknown' :
      step.reasons.length ? 'waiting' : own.state;
    if (!rule.fulfilment && !rule.prerequisites.length) return step;
    const action = rule.source.type === 'npm' ? 'Publish ' + own.label : own.label + ' · ' + own.reason;
    if (step.state === 'satisfied') step.nextAction = 'Complete · ' + own.label;
    else if (own.state === 'blocked') step.nextAction = 'Resolve ' + own.label + ' · ' + own.reason;
    else if (step.reasons.length) step.nextAction = 'Waiting for ' + step.reasons.join(', ');
    else if (own.state === 'unknown') step.nextAction = 'Check evidence for ' + own.label;
    else switch (rule.fulfilment) {
      case 'automatic': step.nextAction = 'Await automation · ' + own.label; break;
      case 'agent-with-approval': step.nextAction = 'Request approval · ' + action; break;
      case 'agent': step.nextAction = 'Agent · ' + action; break;
      case 'operator': step.nextAction = 'Operator · ' + action; break;
      default: step.nextAction = 'Confirm responsibility · ' + own.label;
    }
    return step;
  }
  function prerequisite(target: Target, taskStage: TaskStage): State {
    if (target.type === 'task') {
      const stage = taskStage(target.taskId);
      return stage === 'Verified' || stage === 'Skipped' ? 'satisfied' : stage === 'Blocked' || stage === 'Abandoned' ? 'blocked' : 'waiting';
    }
    const key = targetKey(target);
    const rule = byKey.get(key);
    return rule ? evaluate(rule, taskStage).state : evidence.get(key)!.state;
  }
  return (id: string, taskStage: TaskStage) => byOwner.get(id)
    ?.filter(rule => evidence.has(targetKey(rule.source))).map(rule => evaluate(rule, taskStage));
}
