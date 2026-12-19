import { createHash, randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { resolveArgs, resolveSpace } from './spaces.mjs';

// Dependency-free pilot client. Configuration is validated by the launcher.
function check(ok) {
  if (!ok) throw Error('Incompatible canvas response');
}

const validId = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value);

async function get(url, options) {
  let response;
  try {
    response = await fetch(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(10000) });
  } catch (cause) {
    throw Error('Cannot confirm canvas request. Check Tailscale, TLS and the configured URL. Redirects are disabled.', { cause });
  }
  if (!response.ok) {
    const hint = [401, 403].includes(response.status) ? ' Check the authorised Tailscale login.'
      : response.status === 404 && url.includes('/api/canvases/') ? ' Check that the numbered canvas is open and the target exists.'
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

const scoped = ['selected', 'selected-changes', 'prepare', 'submit', 'propose', 'status'];
const controls = ['open', 'focus', 'highlight', 'select', 'deselect'];
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const pin = canvas => canvas.number + '@' + canvas.identity;

async function lookup(origin, ref, requirePin = false) {
  const match = /^(\d{1,3})(?:@([^@]+))?$/.exec(ref ?? '');
  if (!match || !Number(match[1]) || ((requirePin || match[2]) && !uuid.test(match[2])))
    throw Error('Expected --canvas NUMBER or a pinned NUMBER@UUID');
  const number = Number(match[1]);
  const canvas = await get(origin + '/api/canvases/' + number);
  check(canvas?.number === number && uuid.test(canvas.identity) && validId(canvas.spaceId) &&
    Number.isSafeInteger(canvas.revision) && canvas.revision >= 0 && Array.isArray(canvas.itemIds) &&
    canvas.itemIds.length <= 50 && canvas.itemIds.every(validId) && new Set(canvas.itemIds).size === canvas.itemIds.length);
  if (match[2] && canvas.identity !== match[2]) throw Error('Canvas number reassigned. Ask for the current canvas.');
  return canvas;
}

// The conversation ID routes commands only. It grants no permissions.
function preference(root, origin, env) {
  const provider = ['T3CODE_THREAD_ID', 'CODEX_THREAD_ID'].find(key => env[key]?.trim());
  if (!provider) return;
  const digest = createHash('sha256').update(JSON.stringify([origin, provider, env[provider]])).digest('hex');
  return join(root, 'canvas-defaults', digest);
}

export async function dispatch(origin, defaultSpace, args, root, profile, env = process.env) {
  const explicit = args[0] === '--canvas';
  const ref = explicit ? args[1] : undefined;
  if (explicit) args = args.slice(2);
  if (args.includes('--canvas') || !args.length || (explicit && args.includes('--space')))
    throw Error('Expected --canvas NUMBER COMMAND or --space SPACE COMMAND');
  const resolved = await resolveArgs(origin, defaultSpace, args);
  if ('result' in resolved) {
    if (explicit) throw Error('Use spaces without --canvas');
    return resolved.result;
  }
  const spaceOverride = args[0] === '--space';
  args = resolved.args;
  const [action, target] = args;
  if (action === 'use-canvas' || action === 'forget-canvas') {
    if (explicit || spaceOverride || args.length !== (action === 'use-canvas' ? 2 : 1))
      throw Error('Expected use-canvas NUMBER or forget-canvas');
    const file = preference(root, origin, env);
    if (!file) throw Error('No conversation ID. Supply --canvas NUMBER for each command.');
    if (action === 'forget-canvas') {
      rmSync(file, { force: true });
      return { forgotten: true };
    }
    const canvas = await lookup(origin, target);
    const dir = dirname(file);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!lstatSync(dir).isDirectory()) throw Error('Invalid canvas defaults directory');
    const temp = file + '.' + randomUUID();
    writeFileSync(temp, pin(canvas), { flag: 'wx', mode: 0o600 });
    try { renameSync(temp, file); } finally { rmSync(temp, { force: true }); }
    return { ...canvas, reference: pin(canvas) };
  }
  const full = profile === 'all-spaces-planning';
  if (['apply', 'create-tree', 'update-tree', 'report', 'planning-check', 'list', 'link', 'reviews', 'plan-tree'].includes(action)) {
    if (!full) throw Error('Requires all-spaces planning');
    if (explicit) throw Error('Use --space SPACE for direct planning, or prepare and submit for a selected task');
    const json = ['apply', 'create-tree', 'update-tree', 'report'].includes(action);
    if (args.length !== ((json || action === 'link') ? 2 : ['plan-tree', 'reviews'].includes(action) && target ? 2 : 1))
      throw Error('Expected a planning command and its exact arguments');
    const verb = action === 'planning-check' ? 'check' : action === 'plan-tree' ? 'tree' : action;
    const argument = json && target === '-' ? readFileSync(0, 'utf8') : target;
    return signedWorkspace(origin, resolved.space, verb, argument, root);
  }
  if (controls.includes(action) && !full && !['canvas-control', 'selected-planning'].includes(profile))
    throw Error('Read-only installation');
  if (['prepare', 'submit'].includes(action) && !full && profile !== 'selected-planning')
    throw Error(profile === 'canvas-control' ? 'Canvas control does not grant planning edits' : 'Read-only installation');
  let canvas;
  if (explicit || scoped.includes(action) || controls.includes(action)) {
    let address = explicit ? ref : env.LEDGER_CANVAS;
    if (!explicit && address === undefined) {
      const file = preference(root, origin, env);
      if (file && lstatSync(file, { throwIfNoEntry: false })?.isFile()) address = readFileSync(file, 'utf8').trim();
    }
    canvas = await lookup(origin, address, !explicit);
    if (spaceOverride && canvas.spaceId !== resolved.space) throw Error('Canvas is showing a different space');
  }
  const space = canvas?.spaceId ?? resolved.space;
  if (controls.includes(action)) {
    const { identity, spaceId, revision, number } = canvas;
    const payload = { identity, spaceId };
    if (action === 'select' || action === 'deselect') {
      const ids = args.slice(1);
      if ((action === 'select') !== !!ids.length || ids.length > 50 || !ids.every(validId) || new Set(ids).size !== ids.length)
        throw Error('Expected select ID... or deselect');
      Object.assign(payload, { revision, itemIds: ids });
    } else {
      if (args.length !== 2 || (action !== 'open' && !validId(target))) throw Error('Expected a single target');
      payload.action = action;
      payload.target = action === 'open' ? await resolveSpace(origin, target) : target;
    }
    return get(origin + '/api/canvases/' + number, {
      method: 'POST', headers: { origin, 'content-type': 'application/json', 'x-ledger-fixture': '1' },
      body: JSON.stringify(payload),
    });
  }
  if (action === 'prepare' || action === 'submit') {
    if (action === 'prepare' && args.length === 4 && args[3] === '-' &&
        ['create-tree', 'update-tree'].includes(args[1])) args[3] = readFileSync(0, 'utf8');
    return planning(origin, space, args, root, canvas);
  }
  return run(origin, space, args, canvas);
}

export async function run(origin, space, args, canvas) {
  if (args[0] === '--canvas') return dispatch(origin, space, args, undefined, 'read-only', {});
  if (scoped.includes(args[0]) && !canvas) throw Error('Expected --canvas NUMBER');
  if (args[0] === 'status' && args.length === 1) return { ...canvas, reference: pin(canvas) };
  const [action, arg, taskId, title] = args;
  const tree = action === 'propose' && args.length === 4 && validId(taskId)
    && ['create-tree', 'update-tree'].includes(arg);
  let input;
  if (tree) {
    try { input = JSON.parse(title); } catch { throw Error('Expected tree JSON'); }
    const allowed = arg === 'create-tree' ? ['rows', 'children'] : ['operations'];
    if (!input || !Object.keys(input).length ||
        !Object.keys(input).every(k => allowed.includes(k) && Array.isArray(input[k])) ||
        !Object.values(input).some(list => list.length)) throw Error('Expected non-empty tree input');
  }
  const proposing = tree || action === 'propose' && args.length === 4 && ['row', 'child', 'rename'].includes(arg)
    && validId(taskId) && typeof title === 'string' && title && title === title.trim() && [...title].length <= 240
    && !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(title);
  if (!validId(space) || !(proposing ||
    (args.length === 1 && ['recap', 'selected', 'selected-changes', 'activity'].includes(action)) ||
    (args.length === 2 && ((['show', 'usage', 'selected-changes', 'tree'].includes(action) && validId(arg)) ||
      (action === 'recap' && (arg === 'yesterday' || (/^\d{4}-\d{2}-\d{2}$/.test(arg) &&
        localDate(new Date(arg + 'T12:00:00')) === arg))) ||
      (action === 'find' && arg.trim()) || (action === 'doctor' && arg === '--online')))
  )) throw Error('Expected recap [yesterday|YYYY-MM-DD], selected, selected-changes [ID], activity, find TEXT, show ID, tree ID, usage ID, propose row|child|rename ID TITLE, propose create-tree|update-tree ID JSON or doctor --online');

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
  if (action === 'tree') {
    if (!entries.has(arg)) throw Error('Item unavailable in this space');
    const children = new Map();
    for (const { item } of entries.values()) {
      if (!children.has(item.parentId)) children.set(item.parentId, []);
      children.get(item.parentId).push(item.id);
    }
    const ids = new Set([arg]);
    for (const id of ids) for (const child of children.get(id) ?? []) ids.add(child);
    return { ...header, spaceRevision: view.space.revision, rootId: arg,
      tasks: [...ids].map(id => ({ ...entries.get(id), url: link(id) })) };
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
  if (action === 'selected' || action === 'selected-changes' || proposing) {
    const selection = await lookup(origin, pin(canvas), true);
    if (selection.spaceId !== space || selection.revision !== canvas.revision) throw Error('Selection changed during read. Retry selected.');
    const ids = selection.itemIds;
    if (action === 'selected-changes') {
      check(ids.length <= 50 && new Set(ids).size === ids.length);
      if (arg && !ids.includes(arg)) throw Error('Task is not selected');
      const tasks = [];
      const targets = arg ? [arg] : ids;
      // Keep the response small, with an explicit list of remaining tasks.
      for (const id of targets.slice(0, 5)) {
        const entry = entries.get(id);
        if (entry?.item.kind !== 'task') throw Error('Selection changed during read. Retry selected-changes.');
        const history = async source => {
          const page = await get(base + '/items/' + id + '/updates/' + source);
          check(Array.isArray(page?.items) && page.items.every(e => typeof e?.text === 'string'
            && typeof e.seen === 'boolean' && Number.isSafeInteger(e.cursor)));
          const limit = arg ? 20 : 3;
          return { events: page.items.slice(0, limit), more: page.items.length > limit || page.before != null };
        };
        const [work, pr] = await Promise.all([history('work'), history('pr')]);
        tasks.push({ task: id, title: entry.item.title, url: link(id), work, pr });
      }
      const latest = await lookup(origin, pin(canvas), true);
      if (latest.spaceId !== space || latest.revision !== selection.revision || JSON.stringify(latest.itemIds) !== JSON.stringify(ids))
        throw Error('Selection changed during read. Retry selected-changes.');
      return { ...header, revision: selection.revision, tasks, remaining: targets.slice(5),
        scope: 'Recorded updates including seen items, newest first per source. No live GitHub refresh.' };
    }
    if (proposing) {
      const entry = entries.get(taskId);
      if (!ids.includes(taskId) || entry?.item.kind !== 'task') throw Error('Choose a selected task in this space');
      const revisions = { spaceRevision: view.space.revision, selectionRevision: selection.revision,
        placementRevision: entry.placement?.revision, itemRevision: entry.item.revision };
      check(Object.values(revisions).every(n => Number.isSafeInteger(n) && n > 0));
      const guard = { canvasNumber: selection.number, canvasIdentity: selection.identity, operation: crypto.randomUUID(), taskId, spaceId: space, ...revisions,
        expiresAt: Date.now() + 15 * 60_000 };
      const command = tree ? { ...guard, action: arg, input }
        : { ...guard, action: 'apply-proposal', kind: arg, title };
      if (Buffer.byteLength(JSON.stringify({ command })) > 16384) throw Error('Draft exceeds 16 KiB');
      return command;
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

// The agent passes an immutable draft ID between turns. A lost acknowledgement
// must retry the same operation, never regenerate it from the latest revision.
export async function planning(origin, space, args, root, canvas) {
  if (!canvas || canvas.spaceId !== space) throw Error('Missing or mismatched canvas');
  const { readdirSync, unlinkSync } = await import('node:fs');
  const { keyId, signature } = await signer(root);
  const dir = join(root, 'drafts');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!lstatSync(dir).isDirectory()) throw Error('Invalid draft directory');
  const valid = id => /^[a-f0-9]{64}$/.test(id);
  if (args[0] === 'prepare') {
    const command = await run(origin, space, ['propose', ...args.slice(1)], canvas);
    const body = JSON.stringify(['ledger-planning-v1', origin, command]);
    const draft = hash(body);
    for (const file of readdirSync(dir)) {
      if (valid(file) && lstatSync(join(dir, file), { throwIfNoEntry: false })?.mtimeMs < Date.now() - 3600000)
        unlinkSync(join(dir, file));
    }
    writeFileSync(join(dir, draft), body, { flag: 'wx', mode: 0o600 });
    return { draft, ...command, url: origin + '/#' + space + '?task=' + command.taskId };
  }
  const id = args[1];
  if (args.length !== 2 || args[0] !== 'submit' || !valid(id)) throw Error('Expected submit DRAFT_ID');
  const body = readFileSync(join(dir, id), 'utf8');
  if (hash(body) !== id) throw Error('Draft changed');
  const [tag, host, command] = JSON.parse(body);
  if (tag !== 'ledger-planning-v1' || host !== origin || command.spaceId !== space ||
      command.canvasIdentity !== canvas.identity || command.canvasNumber !== canvas.number ||
      !['apply-proposal', 'create-tree', 'update-tree'].includes(command.action) || command.expiresAt <= Date.now()) throw Error('Expired or mismatched draft');
  let response;
  try {
    response = await fetch(origin + '/api/spaces/' + space + '/proposals', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
      headers: { origin, 'content-type': 'application/json', 'x-ledger-fixture': '1',
        'x-ledger-key': keyId, 'x-ledger-signature': signature(body) },
      body: JSON.stringify({ command }),
    });
    const receipt = response.ok ? await response.json() : null;
    if (receipt?.operation === command.operation) {
      const target = command.kind === 'child' ? 'child-' + command.operation : command.taskId;
      const link = id => origin + '/#' + space + '?task=' + id;
      const created = receipt.created?.filter(validId).map(id => ({ id, url: link(id) }));
      return { applied: true, operation: command.operation, url: link(target), created };
    }
  } catch { /* A lost reply can follow a committed transaction. */ }
  if (response?.status === 409) throw Error('Stale or conflicting draft. Check the task before preparing another edit.');
  if (response && response.status >= 400 && response.status < 500) throw Error('Planning request refused (HTTP ' + response.status + ')');
  throw Error('Unconfirmed. Retry only submit ' + id);
}

const hash = bytes => createHash('sha256').update(bytes).digest('hex');

async function signer(root) {
  const { createPrivateKey, createPublicKey, sign } = await import('node:crypto');
  const keyFile = join(root, 'planning-key.pem');
  const info = lstatSync(keyFile);
  if (!info.isFile() || (info.mode & 0o077) !== 0 || info.uid !== process.getuid())
    throw Error('Expected a private planning key');
  const key = createPrivateKey(readFileSync(keyFile));
  if (key.asymmetricKeyType !== 'ed25519') throw Error('Expected Ed25519');
  const keyId = hash(createPublicKey(key).export({ type: 'spki', format: 'der' }));
  return { keyId, signature: body => sign(null, Buffer.from(body), key).toString('base64') };
}

async function signedWorkspace(origin, spaceId, verb, argument, root) {
  const { keyId, signature } = await signer(root);
  const command = { action: 'workspace', spaceId, verb, argument, expiresAt: Date.now() + 60_000 };
  const payload = JSON.stringify(['ledger-planning-v1', origin, command]);
  const body = JSON.stringify({ command });
  if (Buffer.byteLength(body) > 16384) throw Error('Planning request exceeds 16 KiB');
  return get(origin + '/api/spaces/' + spaceId + '/proposals', {
    method: 'POST', headers: { origin, 'content-type': 'application/json', 'x-ledger-fixture': '1',
      'x-ledger-key': keyId, 'x-ledger-signature': signature(payload) }, body,
  });
}
