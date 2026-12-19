import { open } from 'node:fs/promises';

const states = ['queued', 'attempting', 'delivered', 'expired', 'unknown', 'failed', 'denied'] as const;

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('Invalid fleet record');
  return value as Record<string, unknown>;
}

function label(value: unknown) {
  if (typeof value !== 'string' || !value.trim() || value.length > 128 || /\p{Cc}/u.test(value)) {
    throw Error('Invalid fleet label');
  }
  return value;
}

function integer(value: unknown) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw Error('Invalid fleet number');
  return value;
}

// Construct every nested object explicitly. The writer may have private fields.
function machine(value: unknown) {
  const { id, lastSeen, capabilities, runningTasks, subscriptionRemaining } = record(value);
  if (!Array.isArray(capabilities)) throw Error('Invalid capabilities');
  if (subscriptionRemaining !== null && (typeof subscriptionRemaining !== 'number' ||
      subscriptionRemaining < 0 || subscriptionRemaining > 100)) throw Error('Invalid subscription');
  return {
    id: label(id), lastSeen: integer(lastSeen), capabilities: capabilities.map(label),
    runningTasks: runningTasks === null ? null : integer(runningTasks), subscriptionRemaining,
  };
}

function event(value: unknown) {
  const { id, at, from, to, state } = record(value);
  const known = states.find(candidate => candidate === state);
  if (!known) throw Error('Invalid event state');
  return { id: label(id), at: integer(at), from: label(from), to: label(to), state: known };
}

export type Fleet = { machines: ReturnType<typeof machine>[]; events: ReturnType<typeof event>[] };

export async function readFleet(file?: string): Promise<Fleet> {
  if (!file) return { machines: [], events: [] };
  const handle = await open(file, 'r').catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!handle) return { machines: [], events: [] };
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > 1024 * 1024) throw Error('Invalid fleet file');
    const text = new TextDecoder('utf-8', { fatal: true }).decode(await handle.readFile());
    const { machines, events } = record(JSON.parse(text));
    if (!Array.isArray(machines) || !Array.isArray(events)) throw Error('Invalid fleet');
    return { machines: machines.map(machine), events: events.map(event) };
  } finally {
    await handle.close();
  }
}
