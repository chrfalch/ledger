export type Job = {
  operation: string;
  dependsOn: string[];
  priority: number;
  priorityUntil?: number;
  deadline: number;
};

export function rank(jobs: readonly Job[], now: number): Job[] {
  if (!Number.isSafeInteger(now)) throw new Error('Invalid queue time');
  const graph = new Map<string, { remaining: number; dependents: string[] }>();
  const ready: string[] = [];
  for (const { operation, dependsOn, priority, priorityUntil, deadline } of jobs) {
    if (typeof operation !== 'string' || !operation.trim()) throw new Error('Invalid operation');
    if (graph.has(operation)) throw new Error('Duplicate operation');
    if (!Array.isArray(dependsOn) || !Number.isSafeInteger(priority) || !Number.isSafeInteger(deadline)
      || (priorityUntil !== undefined && !Number.isSafeInteger(priorityUntil))) {
      throw new Error('Invalid job terms');
    }
    graph.set(operation, { remaining: dependsOn.length, dependents: [] });
    if (!dependsOn.length) ready.push(operation);
  }

  // Validate the whole graph independently of dispatch order.
  for (const job of jobs) {
    for (const dependency of job.dependsOn) {
      const node = graph.get(dependency);
      if (!node) throw new Error('Unknown dependency');
      node.dependents.push(job.operation);
    }
  }
  for (const operation of ready) {
    for (const dependent of graph.get(operation)!.dependents) {
      if (--graph.get(dependent)!.remaining === 0) ready.push(dependent);
    }
  }
  if (ready.length !== jobs.length) throw new Error('Dependency cycle');

  // Stable sort preserves registration order for equal effective priorities.
  const effective = (job: Job) => job.priorityUntil !== undefined && now >= job.priorityUntil ? 0 : job.priority;
  return [...jobs].sort((a, b) => effective(b) - effective(a));
}
