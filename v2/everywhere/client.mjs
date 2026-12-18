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

function localDate(date) {
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()]
    .map(n => String(n).padStart(2, '0')).join('-');
}

function usageSummary(data) {
  const count = n => Number.isSafeInteger(n) && n >= 0;
  function bucket(b) {
    check(count(b?.totalTokens) && count(b.unpricedTokens) && b.unpricedTokens <= b.totalTokens &&
      (b.pricedSubtotalUsd === null || (Number.isFinite(b.pricedSubtotalUsd) && b.pricedSubtotalUsd >= 0)));
    return { totalTokens: b.totalTokens, unpricedTokens: b.unpricedTokens, pricedSubtotalUsd: b.pricedSubtotalUsd };
  }
  check(['complete', 'partial', 'unavailable'].includes(data?.costCoverage) &&
    Array.isArray(data.labels) && data.labels.every(label => typeof label === 'string'));
  const summary = { observed: bucket(data.observed), estimated: bucket(data.estimated),
    costCoverage: data.costCoverage, labels: data.labels };
  for (const key of ['includedTaskCount', 'attempts', 'failedAttempts', 'unresolvedAttempts',
    'offlineGaps', 'missingUsageCount', 'activeDurationMs']) {
    check(count(data[key]));
    summary[key] = data[key];
  }
  return summary;
}

export async function run(origin, space, args) {
  const [action, arg, taskId, title] = args;
  const proposing = action === 'propose' && args.length === 4 && ['row', 'child', 'rename'].includes(arg)
    && validId(taskId) && typeof title === 'string' && title && title === title.trim() && [...title].length <= 240
    && !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(title);
  if (!validId(space) || !(proposing ||
    (args.length === 1 && ['recap', 'selected', 'activity'].includes(action)) ||
    (args.length === 2 && ((['show', 'usage'].includes(action) && validId(arg)) ||
      (action === 'recap' && (arg === 'yesterday' || (/^\d{4}-\d{2}-\d{2}$/.test(arg) &&
        localDate(new Date(arg + 'T12:00:00')) === arg))) ||
      (action === 'find' && arg.trim()) || (action === 'doctor' && arg === '--online')))
  )) throw Error('Expected recap [yesterday|YYYY-MM-DD], selected, activity, find TEXT, show ID, usage ID, propose row|child|rename ID TITLE or doctor --online');

  const base = origin + '/api/spaces/' + space;
  const link = id => origin + '/#' + space + '?task=' + encodeURIComponent(id);
  const context = 'Partial canvas view. Folded details and guidance outside this space may be missing.';
  if (action === 'usage') {
    const report = await get(base + '/items/' + arg + '/usage');
    const identity = { space, taskId: arg, url: link(arg), quota: 'unknown' };
    if (report === null) return { ...identity, status: 'no-data' };
    check(report?.taskId === arg && report.quota === 'unknown');
    return { ...identity, status: 'reported', task: usageSummary(report.task), tree: usageSummary(report.tree) };
  }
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
    const yesterday = new Date();
    yesterday.setDate(yesterday.getDate() - 1);
    const day = arg === 'yesterday' ? localDate(yesterday) : arg;
    const reported = view.entries.map(entry => ({ ...entry, updates: day ?
      entry.updates?.filter(u => localDate(new Date(u.at)) === day) : entry.updates }))
      .filter(e => e.updates?.length)
      .sort((a, b) => b.updates[0].at - a.updates[0].at);
    return { ...header, items: entries.size, reportedItems: reported.length,
      day, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      scope: 'Latest matching report per task from up to five retained reports. At most ten tasks shown. Missing reports do not imply inactivity.',
      recent: reported.slice(0, 10).map(summary) };
  }
  if (action === 'find') {
    const query = arg.trim().toLowerCase();
    const matches = view.entries.filter(({ item }) =>
      [item.id, item.title].some(value => value.toLowerCase().includes(query)));
    return { ...header, total: matches.length, matches: matches.slice(0, 20).map(summary) };
  }
  if (action === 'selected' || proposing) {
    const selection = await get(base + '/agent-selection');
    const ids = selection?.itemIds ?? (selection?.itemId === null ? [] : [selection?.itemId]);
    check(Number.isSafeInteger(selection?.revision) && Array.isArray(ids) && ids.every(validId));
    if (proposing) {
      const entry = entries.get(taskId);
      if (!ids.includes(taskId) || entry?.item.kind !== 'task') throw Error('Choose a selected task in this space');
      const revisions = { spaceRevision: view.space.revision, selectionRevision: selection.revision,
        placementRevision: entry.placement?.revision, itemRevision: entry.item.revision };
      check(Object.values(revisions).every(n => Number.isSafeInteger(n) && n > 0));
      return { action: 'apply-proposal', operation: crypto.randomUUID(), kind: arg, taskId, spaceId: space,
        title, ...revisions, expiresAt: Date.now() + 15 * 60_000 };
    }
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
