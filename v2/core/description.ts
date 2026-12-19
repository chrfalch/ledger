import { parseReference } from '../follow/reference.js';

export type Description = {
  context: string;
  goal: string;
  acceptanceCriteria: string;
  links: string[];
  repository?: string;
  branch?: string;
  pullRequest?: string;
};

export function validateLink(link: string) {
  if (typeof link !== 'string' || /[\uD800-\uDFFF\s\u0000-\u001f\u007f]/u.test(link)) throw Error('Invalid link');
  const url = URL.parse(link);
  if (!url || !['https:', 'http:', 't3-thread:'].includes(url.protocol)) throw Error('Invalid link');
}

// Stable field order makes retries independent of JSON object key order.
export function description(value: unknown): Description {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('Invalid description (expected an object)');
  for (const key of Object.keys(value)) {
    if (!['context', 'goal', 'acceptanceCriteria', 'links', 'repository', 'branch', 'pullRequest'].includes(key)) {
      throw Error(`Invalid description field "${key}"`);
    }
  }
  const { context, goal, acceptanceCriteria, links, repository, branch, pullRequest } = value as Description;
  for (const [key, text] of Object.entries({ context, goal, acceptanceCriteria })) {
    if (typeof text !== 'string' || /[\uD800-\uDFFF\u0000]/u.test(text)) {
      throw Error(`Invalid description.${key} (expected a string)`);
    }
  }
  if (!Array.isArray(links)) throw Error('Invalid description.links (expected an array of URLs)');
  for (const [index, link] of links.entries()) {
    try { validateLink(link); } catch {
      throw Error(`Invalid link at description.links[${index}] (use http://, https:// or t3-thread://)`);
    }
  }
  const result: Description = { context, goal, acceptanceCriteria, links: [...links] };
  if (repository !== undefined) {
    try {
      if (typeof repository !== 'string') throw Error();
      parseReference(repository + '#1');
    } catch { throw Error('Invalid description.repository (expected GitHub owner/name)'); }
    result.repository = repository;
  }
  if (branch !== undefined) {
    if (typeof branch !== 'string' || branch === 'HEAD' || branch === '@' || branch.startsWith('-') ||
        branch.endsWith('.') || branch.includes('..') || branch.includes('@{') ||
        /[\uD800-\uDFFF\s\u0000-\u001f\u007f~^:?*\[\\]/u.test(branch) ||
        branch.split('/').some(part => !part || part.startsWith('.') || part.endsWith('.lock'))) {
      throw Error('Invalid description.branch (expected a Git branch name such as feature/login)');
    }
    result.branch = branch;
  }
  if (pullRequest !== undefined) {
    try {
      if (typeof pullRequest !== 'string' || !pullRequest.startsWith('https://github.com/')) throw Error();
      parseReference(pullRequest);
    } catch { throw Error('Invalid description.pullRequest (expected https://github.com/owner/name/pull/123)'); }
    result.pullRequest = pullRequest;
  }
  // Leave room for command metadata within the 16 KiB HTTP body limit.
  if (new TextEncoder().encode(JSON.stringify(result)).length > 15 * 1024) throw Error('Description exceeds 15 KiB');
  return result;
}
