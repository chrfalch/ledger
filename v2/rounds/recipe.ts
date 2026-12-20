import { digest } from './preview.js';
import type { RoundScope } from './engine.js';

export type Recipe = RoundScope & {
  role: 'reviewer';
  context: 'sdk-duty';
  policy: 'confirmed-external';
  enabled: boolean;
};
export function recipe(input: unknown): Recipe {
  const r = input as Recipe;
  const keys = [
    'operator',
    'space',
    'repo',
    'repoId',
    'parentId',
    'version',
    'workflowVersion',
    'since',
    'priority',
    'role',
    'context',
    'policy',
    'enabled',
  ];
  const token = (s: string) => typeof s === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(s);
  if (
    !r ||
    Object.keys(r).some((k) => !keys.includes(k)) ||
    ![r.operator, r.space, r.repoId, r.parentId].every(token) ||
    typeof r.repo !== 'string' ||
    !/^[a-z0-9_-]+\/[a-z0-9_-][a-z0-9_.-]*$/.test(r.repo) ||
    ![r.version, r.workflowVersion].every((n) => Number.isSafeInteger(n) && n > 0) ||
    !Number.isSafeInteger(r.since) ||
    r.since < 0 ||
    (r.priority !== undefined && !token(r.priority)) ||
    r.policy !== 'confirmed-external' ||
    r.role !== 'reviewer' ||
    r.context !== 'sdk-duty' ||
    typeof r.enabled !== 'boolean'
  )
    throw Error('Expected one complete SDK round definition. See schema.');
  return r;
}

export function preview(previous: Recipe | undefined, next: Recipe) {
  recipe(next);
  if (next.version !== (previous?.version ?? 0) + 1) throw Error('Stale round definition');
  if (
    previous &&
    ['operator', 'space', 'repoId', 'role', 'context'].some(
      (k) => previous[k as keyof Recipe] !== next[k as keyof Recipe],
    )
  )
    throw Error('Different scope. Use a separate fixture.');
  const change = { previous: previous ?? null, next, authority: 'none' as const };
  return { ...change, digest: digest(change) };
}

export function scopeFor(definition: Recipe): RoundScope {
  const { role, context, policy, enabled, ...scope } = recipe(definition);
  if (!enabled) throw Error('Disabled round');
  return scope;
}

export function intent(text: string) {
  switch (text.trim().toLowerCase()) {
    case 'on-call round':
      return 'start';
    case 'resume on-call round':
      return 'resume';
    case 'what changed?':
      return 'read';
    default:
      return 'unmatched';
  }
}
