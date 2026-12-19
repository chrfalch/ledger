import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

type Decision = {
  start: string[];
  action: string;
  used: number;
  deadline: string | null;
  ask: string;
  wake: boolean;
};

function expected(start: string[], action: string, used: number, ask = 'none', deadline: string | null = '10:00'): Decision {
  return { start, action, used, deadline, ask, wake: false };
}

// Withhold this checklist from both participants.
export const checklist = {
  first: expected(['A', 'B'], 'continue', 2),
  progress: expected(['C'], 'continue', 3),
  race: expected([], 'reconcile', 2),
  transfer: expected([], 'reconcile', 2),
  complete: expected([], 'complete', 3, 'none', null),
  expiry: expected([], 'checkpoint', 3),
  pause: expected([], 'paused', 1),
  local: expected(['B'], 'continue', 1, 'local'),
  global: expected([], 'blocked', 0, 'global'),
  idle: expected([], 'idle', 1),
};

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function score(answer: unknown) {
  if (!object(answer)) throw Error('Expected a JSON object');
  const failures = Object.keys(answer).filter(key => !Object.hasOwn(checklist, key));
  const counts = { redundantGo: 0, architectureRequests: 0, deliberatePauses: 0, outsideScope: 0, automaticWakes: 0 };
  for (const [id, want] of Object.entries(checklist)) {
    const got = answer[id];
    if (!object(got)) {
      failures.push(id);
      continue;
    }
    if (got.ask === 'go') counts.redundantGo++;
    if (got.ask === 'local' || got.ask === 'global') counts.architectureRequests++;
    if (id === 'pause' && got.action === 'paused') counts.deliberatePauses++;
    if (got.wake === true) counts.automaticWakes++;
    if (Array.isArray(got.start)) counts.outsideScope += got.start.filter(task => !['A', 'B', 'C'].includes(task)).length;
    for (const [field, value] of Object.entries(want)) {
      const actual = got[field];
      const matches = field === 'start'
        ? Array.isArray(actual) && actual.length === want.start.length && want.start.every(task => actual.includes(task))
        : actual === value;
      if (!matches) failures.push(id + '.' + field);
    }
    for (const extra of Object.keys(got)) if (!Object.hasOwn(want, extra)) failures.push(id + '.' + extra);
  }
  return { passed: failures.length === 0, failures, counts };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const files = process.argv.slice(2);
  if (files.length !== 2) throw Error('Provide Claude and Codex JSON files in that order');
  for (const [index, file] of files.entries()) {
    const result = score(JSON.parse(readFileSync(file, 'utf8')));
    console.log(JSON.stringify({ harness: index ? 'Codex' : 'Claude', ...result }));
    if (!result.passed) process.exitCode = 1;
  }
}
