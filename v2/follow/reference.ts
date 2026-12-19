// Match the raw input so URL normalization cannot hide traversal or a default port.
const pull = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/([1-9][0-9]*)$/;
const short = /^([^/]+)\/([^/#]+)#([1-9][0-9]*)$/;
const ownerSlug = /^[a-zA-Z0-9](?:-?[a-zA-Z0-9])*$/;
const repoSlug = /^[a-zA-Z0-9._-]{1,100}$/;

export function parseReference(input: string): {repo: string; number: number; url: string} {
  const match = pull.exec(input) ?? short.exec(input);
  if (!match) throw new Error('Invalid pull request reference');

  const [, owner, name, digits] = match;
  if (owner.length > 39 || !ownerSlug.test(owner) || !repoSlug.test(name) ||
      name === '.' || name === '..') {
    throw new Error('Invalid GitHub repository');
  }

  const number = Number(digits);
  if (!Number.isSafeInteger(number)) throw new Error('Unsafe pull request number');

  const repo = (owner + '/' + name).toLowerCase();
  return {repo, number, url: 'https://github.com/' + repo + '/pull/' + number};
}
