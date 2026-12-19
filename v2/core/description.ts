export type Description = {
  context: string;
  goal: string;
  acceptanceCriteria: string;
  links: string[];
};

export function validateLink(link: string) {
  if (typeof link !== 'string' || /[\uD800-\uDFFF\s\u0000-\u001f\u007f]/u.test(link)) throw Error('Invalid link');
  const url = URL.parse(link);
  if (!url || !['https:', 'http:', 't3-thread:'].includes(url.protocol)) throw Error('Invalid link');
}

// Stable field order makes retries independent of JSON object key order.
export function description(value: Description): Description {
  if (!value || typeof value !== 'object' || Object.keys(value).some(key =>
    !['context', 'goal', 'acceptanceCriteria', 'links'].includes(key))) throw Error('Invalid description');
  const { context, goal, acceptanceCriteria, links } = value;
  if (![context, goal, acceptanceCriteria].every(text =>
    typeof text === 'string' && !/[\uD800-\uDFFF\u0000]/u.test(text)) || !Array.isArray(links)) {
    throw Error('Invalid description');
  }
  for (const link of links) validateLink(link);
  const result = { context, goal, acceptanceCriteria, links: [...links] };
  // Leave room for command metadata within the 16 KiB HTTP body limit.
  if (new TextEncoder().encode(JSON.stringify(result)).length > 15 * 1024) throw Error('Description exceeds 15 KiB');
  return result;
}
