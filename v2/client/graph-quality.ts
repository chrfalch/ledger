import type { SpaceEntry } from './tree.js';

type Finding = {
  code: 'redundant-dependency' | 'cross-repository-nesting' | 'possible-extra-gate';
  taskId: string;
  relatedId: string;
  message: string;
};

const messages: Record<Finding['code'], string> = {
  'redundant-dependency': 'Another prerequisite already requires this task. Check whether the direct dependency is needed.',
  'cross-repository-nesting': 'Does the parent need this change for its own acceptance? Otherwise use siblings under a shared outcome and order only the deliveries that wait.',
  'possible-extra-gate': 'Check whether acceptance explicitly needs this follow-up. Use the existing delivery condition for an observed outcome or an inline row for a local check.',
};

// Only inspect tasks placed in this space, including folded branches. Treat user text as data and never echo it in advice.
function index(entries: SpaceEntry[]) {
  const tasks = new Map(entries.filter(e => e.item.kind === 'task').map(e => [e.item.id, e]));
  const deps = new Map<string, string[]>();
  for (const [id, entry] of tasks) {
    deps.set(id, [...new Set(entry.dependencyIds?.filter(d => tasks.has(d)))].sort());
  }
  const gates = new Set([...tasks.values()].filter(possibleGate).map(e => e.item.id));
  return { tasks, deps, gates };
}

function differentRepositories(child: SpaceEntry, parent: SpaceEntry) {
  const a = child.item.description?.repository;
  const b = parent.item.description?.repository;
  return !!a && !!b && !parent.item.containerOnly && a.toLowerCase() !== b.toLowerCase();
}

// A title can suggest a gate, never establish whether the operator asked for it.
function possibleGate(entry: SpaceEntry) {
  const title = entry.item.title.trim();
  return /^(?:wait for|await)\b.*\b(?:review|approval|merge|publication|publish|expo-bot)\b/i.test(title)
    || /^(?:verify|confirm|check)\b.*\b(?:merged|published|merge|publication|expo-bot)\b/i.test(title);
}

export function graphQuality(before: SpaceEntry[], after: SpaceEntry[]) {
  const old = index(before);
  const next = index(after);
  const findings: Finding[] = [];
  const add = (code: Finding['code'], taskId: string, relatedId: string) => {
    if (!findings.some(f => f.code === code && f.taskId === taskId && f.relatedId === relatedId))
      findings.push({ code, taskId, relatedId, message: messages[code] });
  };

  // Start one hop beyond ALL direct prerequisites. In a validated DAG,
  // any direct prerequisite reached again has a second, longer path.
  // Bound graph walks independently of the number of warnings returned.
  let budget = 100_000;
  function indirect(deps: Map<string, string[]>, direct: string[]) {
    const reached = new Set<string>();
    if (direct.length < 2) return reached;
    for (const seed of direct) {
      for (const id of deps.get(seed) ?? []) {
        if (--budget < 0) return;
        reached.add(id);
      }
    }
    for (const id of reached) {
      for (const dep of deps.get(id) ?? []) {
        if (--budget < 0) return;
        reached.add(dep);
      }
    }
    return reached;
  }

  for (const id of [...next.tasks.keys()].sort()) {
    const entry = next.tasks.get(id)!;
    const previous = old.tasks.get(id);
    const parentId = entry.item.parentId;
    if (parentId && next.tasks.has(parentId)) {
      const oldParent = previous?.item.parentId === parentId && old.tasks.get(parentId);
      const alreadyNested = previous && oldParent && differentRepositories(previous, oldParent);
      if (!alreadyNested && differentRepositories(entry, next.tasks.get(parentId)!)) {
        add('cross-repository-nesting', id, parentId);
      }
      if (next.gates.has(id) && !(oldParent && old.gates.has(id))) {
        add('possible-extra-gate', id, parentId);
      }
    }
    const direct = next.deps.get(id)!;
    const prior = old.deps.get(id) ?? [];
    const reached = indirect(next.deps, direct);
    if (!reached) return { findings, truncated: true };
    const priorReached = indirect(old.deps, prior);
    if (!priorReached) return { findings, truncated: true };
    const priorSet = new Set(prior);
    for (const dep of direct) {
      if (reached.has(dep) && !(priorSet.has(dep) && priorReached.has(dep))) {
        add('redundant-dependency', id, dep);
      }
      if (next.gates.has(dep) && !(priorSet.has(dep) && old.gates.has(dep))) {
        add('possible-extra-gate', dep, id);
      }
      if (findings.length > 20) return { findings: findings.slice(0, 20), truncated: true };
    }
    if (findings.length > 20) return { findings: findings.slice(0, 20), truncated: true };
  }
  return { findings, truncated: false };
}
