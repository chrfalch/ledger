// UTC milliseconds. Only the signed event handler may authorise an extension.
export type Deadline = {
  firstExecutionAt: number;
  deadline: number;
  extensions: { reference: string; deadline: number }[];
};

function validTime(value: number) {
  return Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0);
}

function parseTime(value: string) {
  if (typeof value !== 'string' || !validTime(Number(value)) || String(Number(value)) !== value)
    throw Error('Invalid deadline timestamp');
  return Number(value);
}

function validate(current: Deadline) {
  if (!validTime(current?.firstExecutionAt) || !validTime(current.deadline) ||
      current.deadline <= current.firstExecutionAt || !Array.isArray(current.extensions))
    throw Error('Invalid deadline');
  let prior = current.firstExecutionAt;
  const seen = new Set<string>();
  for (const extension of current.extensions) {
    if (typeof extension?.reference !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(extension.reference))
      throw Error('Invalid extension reference');
    if (seen.has(extension.reference)) throw Error('Duplicate extension reference');
    if (!validTime(extension.deadline) || extension.deadline <= prior)
      throw Error('Extension must increase deadline');
    prior = extension.deadline;
    seen.add(extension.reference);
  }
  if (seen.size && prior !== current.deadline) throw Error('Inconsistent deadline history');
}

export function startDeadline(firstExecutionAt: string, deadline: string): Deadline {
  const initial = { firstExecutionAt: parseTime(firstExecutionAt), deadline: parseTime(deadline), extensions: [] };
  validate(initial);
  return initial;
}

export function extendDeadline(current: Deadline, deadline: string, reference: string): Deadline {
  validate(current);
  const next = parseTime(deadline);
  if (next <= current.deadline) throw Error('Extension must increase deadline');
  const extensions = current.extensions.map(entry => ({ ...entry }));
  extensions.push({ reference, deadline: next });
  const result = { firstExecutionAt: current.firstExecutionAt, deadline: next, extensions };
  validate(result);
  return result;
}

export function requireTime(current: Deadline, now: number): void {
  validate(current);
  if (!validTime(now) || now < current.firstExecutionAt) throw Error('Invalid clock or time before first execution');
  if (now >= current.deadline) throw Error('Deadline expired');
}
