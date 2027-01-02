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

const mentions = /(?:([\w.-]+\/[\w.-]+)#|\bgithub\.com\/([\w.-]+\/[\w.-]+)\/pull\/|(?<![\w/])#)(\d+)\b/gi;
/** Whether the text names a pull request by its number, linked or not. */
export const namesPull = (text: string) => text.search(mentions) >= 0;
/** Whether the text names a pull request other than this one, linked or not. */
export const namesOther = (text: string, pr: { repo: string; number: number }) => [...text.matchAll(mentions)].some(([, short, url, number]) =>
  Number(number) !== pr.number || (short ?? url ?? pr.repo).toLowerCase() !== pr.repo.toLowerCase());

// "Mark #123 ready" is about a linked PR. Without a number, only a single
// linked PR can be meant. Never guess between two.
export function pullFor(text: string, links: { removed?: boolean; pr: { repo: string; number: number | null } }[]) {
  const active = [...new Map(links.filter(l => !l.removed && l.pr.number !== null)
    .map(l => [(l.pr.repo + '#' + l.pr.number).toLowerCase(), l.pr])).values()];
  const named = [...text.matchAll(mentions)];
  const hits = new Set(named.flatMap(([, short, url, number]) => active.filter(pr => String(pr.number) === number &&
    (!(short ?? url) || (short ?? url).toLowerCase() === pr.repo.toLowerCase()))));
  const found = named.length ? [...hits] : /\b(PR|pull request)\b/i.test(text) ? active : [];
  if (found.length !== 1) return;
  const label = found[0].repo + '#' + found[0].number;
  return { label, url: parseReference(label).url };
}
