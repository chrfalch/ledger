// The launcher validates the installation origin. Only explicit discovery and
// space overrides need the directory. Never enumerate spaces at startup.
async function directory(origin) {
  let response;
  try {
    response = await fetch(origin + '/api/spaces', { redirect: 'error', signal: AbortSignal.timeout(10000) });
  } catch (cause) {
    throw Error('Cannot reach canvas space list. Redirects are disabled.', { cause });
  }
  if (response.status !== 200) throw Error('Canvas HTTP ' + response.status + ' while listing spaces');
  if (!/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') ?? ''))
    throw Error('Expected a JSON space list');
  const rows = await response.json().catch(() => null);
  if (!Array.isArray(rows)) throw Error('Invalid canvas space list');
  const seen = new Set();
  return rows.map(row => {
    const { id, title, revision, repositories } = row ?? {};
    if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(id) || seen.has(id) ||
        typeof title !== 'string' || !title.trim() || !Number.isSafeInteger(revision) || revision < 1)
      throw Error('Invalid canvas space list');
    if (repositories !== undefined && (!Array.isArray(repositories) || repositories.length > 64 ||
        repositories.some(repo => typeof repo !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*\/[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(repo))))
      throw Error('Invalid canvas space repositories');
    seen.add(id);
    return { id, title, revision, ...(repositories && { repositories }), url: origin + '/#' + id };
  });
}

export async function resolveArgs(origin, defaultSpace, args) {
  if (args[0] === 'spaces') {
    if (args.length !== 1) throw Error('Expected spaces without arguments');
    return { result: { spaces: await directory(origin) } };
  }
  if (!args.includes('--space')) return { space: defaultSpace, args };
  const ref = args[1]?.trim();
  if (args[0] !== '--space' || !ref || !args[2] || args[2] === 'spaces' || args.lastIndexOf('--space') !== 0)
    throw Error('Expected --space ID_OR_TITLE COMMAND before command arguments');

  return { space: await resolveSpace(origin, ref), args: args.slice(2) };
}

export async function resolveSpace(origin, name) {
  const ref = name.trim();
  if (!ref) throw Error('Expected a space ID or title');
  const spaces = await directory(origin);
  const exact = spaces.find(space => space.id === ref);
  const matches = exact ? [exact] : spaces.filter(space => space.title.trim().toLowerCase() === ref.toLowerCase());
  if (!matches.length) throw Error('Unknown space. Use spaces to list available IDs.');
  if (matches.length > 1) throw Error('Ambiguous space. Choose an ID from ' + matches.map(m => m.id).join(', '));
  return matches[0].id;
}
