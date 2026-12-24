/** A pull request or a chat belongs to one run, not to every run. */
export function reusableLink(link: string) {
  const url = new URL(link);
  return url.protocol !== 't3-thread:' &&
    !(url.hostname.toLowerCase() === 'github.com' && /^\/[^/]+\/[^/]+\/pull\/\d+(?:\/|$)/i.test(url.pathname));
}
