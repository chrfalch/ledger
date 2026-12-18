// Dependency-free pilot client. Configuration is validated by the launcher.
function check(ok) {
  if (!ok) throw Error('Incompatible canvas response');
}

const validId = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value);

async function get(url) {
  let response;
  try {
    response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(10000) });
  } catch (cause) {
    throw Error('Cannot reach canvas. Check Tailscale, TLS and the configured URL. Redirects are disabled.', { cause });
  }
  if (!response.ok) {
    const hint = [401, 403].includes(response.status) ? ' Check the authorised Tailscale login.'
      : response.status === 404 ? ' Check the configured space and canvas version.' : '';
    throw Error('Canvas HTTP ' + response.status + '.' + hint);
  }
  check(response.headers.get('content-type')?.startsWith('application/json'));
  return response.json();
}

export async function run(origin, space, args) {
  const [action, arg] = args;
  if (!validId(space) || !(
    (args.length === 1 && ['recap', 'selected', 'activity'].includes(action)) ||
    (args.length === 2 && ((action === 'show' && validId(arg)) ||
      (action === 'find' && arg.trim()) || (action === 'doctor' && arg === '--online')))
  )) throw Error('Expected recap, selected, activity, find TEXT, show ID or doctor --online');

  const base = origin + '/api/spaces/' + space;
  const link = id => origin + '/#' + space + '?task=' + encodeURIComponent(id);
  const context = 'Partial canvas view. Folded details and guidance outside this space may be missing.';
  if (action === 'activity') {
    const page = await get(base + '/activity?limit=10');
    check(Array.isArray(page?.entries) && page.entries.every(e => validId(e?.itemId) && typeof e.action === 'string'));
    return { space, context, order: 'Newest edits first, no timestamps',
      entries: page.entries.map(e => ({ ...e, url: link(e.itemId) })) };
  }

  const view = await get(base);
  check(view?.space?.id === space && typeof view.space.title === 'string' && Array.isArray(view.entries));
  const entries = new Map();
  for (const entry of view.entries) {
    const id = entry?.item?.id;
    check(validId(id) && typeof entry.item.title === 'string' && !entries.has(id));
    entries.set(id, entry);
  }
  const header = { space, title: view.space.title, context };
  if (action === 'doctor') return { ...header, online: true, items: entries.size };

  function summary({ item, updates }) {
    const { id, title, kind, parentId } = item;
    const latest = updates?.[0];
    return { id, title, kind, parentId, url: link(id),
      latest: latest && { ...latest, at: new Date(latest.at).toISOString() } };
  }
  if (action === 'recap') {
    const reported = view.entries.filter(e => e.updates?.length)
      .sort((a, b) => b.updates[0].at - a.updates[0].at);
    return { ...header, items: entries.size, reportedItems: reported.length,
      recent: reported.slice(0, 10).map(summary) };
  }
  if (action === 'find') {
    const query = arg.trim().toLowerCase();
    const matches = view.entries.filter(({ item }) =>
      [item.id, item.title].some(value => value.toLowerCase().includes(query)));
    return { ...header, total: matches.length, matches: matches.slice(0, 20).map(summary) };
  }
  if (action === 'selected') {
    const selection = await get(base + '/agent-selection');
    const ids = selection?.itemIds ?? (selection?.itemId === null ? [] : [selection?.itemId]);
    check(Number.isSafeInteger(selection?.revision) && Array.isArray(ids) && ids.every(validId));
    return { ...header, revision: selection.revision, selected: ids.map(id => {
      const entry = entries.get(id);
      if (!entry) throw Error('Selection changed during read. Retry selected.');
      return summary(entry);
    }) };
  }
  const entry = entries.get(arg);
  if (!entry) throw Error('Item unavailable in this space');
  return { ...header, ...entry, url: link(arg) };
}
