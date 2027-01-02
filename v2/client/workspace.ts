import { graphQuality } from './graph-quality.js';
import { inboxSummary } from '../server/inbox.js';
import { observedPrs } from '../server/pr-inbox.js';
import { applyPrEdit, inspectPrLinks, reconcile } from './pr-links.js';
import { stageRequest } from '../migration/stage-request.js';
import { stagedHistory } from '../migration/history.js';
import { github } from '../server/github.js';
import { repeat } from '../procedures/repeat.js';
import { preference } from '../preferences/store.js';
import { runImages } from './images.js';
import { savedArgs, isSavedCommand, imageArgs, isImageCommand, githubArgs, githubWait, githubRetry, GITHUB_WAIT_MS, workflowArgs, workflowResult, schema, preferenceArgs, publishPreferences } from '../everywhere/client.mjs';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { currentAttention, recent, handle } from '../follow/recent.js';
import { PlanningStore } from '../core/planning.js';
import { canvasTarget, reference } from './canvas.js';
import type { CanvasSnapshot } from '../core/canvas-registry.js';
import { applyFixtureCommand, type FixtureCommand } from '../server/commands.js';
import {
  assertNoLaunchAction,
  createTree,
  findItems,
  formatSpaceLink,
  formatTaskLink,
  inspectTree,
  itemLinkInfo,
  listSpaces,
  normalizeCanvasUrl,
  resolveItem,
  resolveSpace,
  updateTree,
} from './tree.js';

export {
  createTree,
  findItems,
  formatSpaceLink,
  formatTaskLink,
  inspectTree,
  itemLinkInfo,
  listSpaces,
  normalizeCanvasUrl,
  resolveItem,
  resolveSpace,
  updateTree,
} from './tree.js';

export type WorkspaceOptions = {
  inboxFile?: string;
  canvas?: CanvasSnapshot;
  canvasUrl?: string;
  limit?: number;
  before?: number;
  revision?: number;
  selectionIds?: string[];
};

export const localUsage = `Usage:
  "$plan" [--space SPACE_ID_OR_NAME] [--canvas-url URL] COMMAND [ARG]
  node --import tsx v2/client/local.ts DATABASE [DEFAULT_SPACE] [OPTIONS] COMMAND [ARG]

Options:
  --space, -s SPACE     Target space by ID or title (overrides wrapper default)
  --canvas NUMBER       Target a single tab (also accepts NUMBER@UUID)
  --canvas-url URL      Base canvas URL for full copyable links (or LEDGER_V2_CANVAS_URL)
  --limit N             Activity page size (1-100, activity only)
  --before SEQ          Activity cursor sequence (activity only)
  --help, -h            Show this help

Commands (planning only — no task launches or execution):
  spaces                List all spaces with IDs, titles, revisions and links
  inbox                 What needs the operator, is ready to start or is stuck, in all spaces
  list                  List placed items in the target space
  find QUERY            Search items and inline rows in the target space
  show ID_OR_NAME       Inspect one item by ID or unambiguous title
  reviews [ID_OR_NAME]  Pending review requests, oldest first, including folded tasks
  tree [ID_OR_NAME]     Inspect the space forest or a task subtree with revisions and links
  link ID_OR_NAME       Print copyable task links for an item (and direct children)
  use-canvas NUMBER     Remember this tab for this conversation
  forget-canvas         Remove the conversation default
  status                Check the addressed canvas and its pinned reference
  selected              Inspect the agent selection and its revision (initially 0)
  selected-changes       Inspect recent updates on selected tasks, including seen updates
  handled JSON|-         Record completed follow-up for specific selected events
  select ID... --revision N  Replace selection with up to 50 placed task IDs
  deselect --revision N   Clear the agent selection
  activity              Show recent visible activity in the target space
  create-tree JSON|-    Create a new task tree or attach rows/children under an existing task
  update-tree JSON|-    Apply revision-guarded tree edits (pre-validated, replay-safe)
  --dry-run             Validate apply, create-tree, update-tree or report and roll back
  schema [VERB [ACTION]]  Show offline planning fields and examples
  --space SPACE changes [--task ID | --cursor TOKEN]   Read unseen updates
  prefs global ACTION | --space SPACE prefs REPO ACTION   See schema prefs
  --space SPACE workflow ACTION ...                  Run schema workflow for scope and consent
  --space SPACE link-pr|link-issue TASK REF ...       Run schema COMMAND for options
  --space SPACE refresh-pr TASK REF                   Queue one new read of a linked PR
  reconcile TASK_ID     Read effective stage, report, parent, requirements and handoff advice
  npm-links TASK_ID     Inspect public npm releases, revisions and handoff
  pr-links TASK_ID      Inspect PR links, revisions and handoff
  apply JSON|-          Apply one low-level planning command
  images TASK_ID        List images on a task, including removed ones
  add-image TASK_ID FILE... [--caption TEXT]   Add images of any size
  get-image TASK_ID IMAGE_ID --out FILE        Save an image to a new file
  caption-image TASK_ID IMAGE_ID TEXT          Set or clear ("") a caption
  remove-image | restore-image TASK_ID IMAGE_ID   Remove an image, or undo that
  save-draft TASK_ID [--head SHA] TEXT|-       Keep the full draft on the task, replacing the last one
  save-draft TASK_ID --posted ID | --dropped ID  That draft no longer waits. read-saved gives its ID
  save-decision TASK_ID TEXT|-                 Add a decision of the operator
  read-saved TASK_ID [--history [COUNT]]       Read the draft and the decisions, and the newest 10 or COUNT saves
  --space SPACE stage-v1 JSON|-    Stage named roots and preview without importing
  --space SPACE import-v1 --dry-run | --commit DIGEST  Preview or apply staged history
  --space SPACE v1-history TASK_ID  Read an imported task's historical evidence
  report-history TASK_ID  Audit all progress revisions including hidden reports
  report JSON|-         Record a space-scoped coordinator observation
  open [SPACE]          Switch the addressed canvas to a space (explicit request only)
  highlight ID_OR_NAME  Pulse an item on the addressed canvas
  focus ID_OR_NAME      Move the addressed canvas to an item (explicit request only)`;

function parseJsonObject(raw: string, label: string) {
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw Error(`Expected a JSON object for ${label}`);
  }
  return parsed;
}

// Convenience for a trusted local operator. The OS account can access the entire lab.
function currentSelection(store: PlanningStore, canvas: CanvasSnapshot | undefined, spaceId: string) {
  if (!canvas) throw Error('Specify --canvas NUMBER');
  const current = store.canvases.read(canvas.number);
  if (current.identity !== canvas.identity || current.spaceId !== spaceId) throw Error('Stale canvas target');
  return current;
}

// Both transports inspect the same tentative tree, including generated IDs.
// Keep the normal response unchanged and never persist diagnostics.
export function previewWorkspace(store: PlanningStore, spaceRef: string, action: string, run: () => unknown) {
  if (action !== 'create-tree' && action !== 'update-tree') return store.preview(run);
  const { result } = store.preview(() => {
    const space = resolveSpace(store, spaceRef);
    const before = store.planningStructure(space.id);
    const result = run();
    const quality = graphQuality(before, store.planningStructure(space.id));
    return { result, quality };
  });
  return { dryRun: true, ...result };
}

export function workspace(
  store: PlanningStore,
  spaceRef: string,
  action: string,
  arg?: string,
  options: WorkspaceOptions = {},
) {
  assertNoLaunchAction(action);
  const canvasUrl = normalizeCanvasUrl(options.canvasUrl);

  if (action === 'spaces') {
    if (arg !== undefined) throw Error('Unexpected argument for spaces');
    return listSpaces(store, canvasUrl);
  }

  if (action === 'images') {
    const { action: verb, spaceId: _, ...input } = parseJsonObject(arg ?? '', 'images');
    const spaceId = resolveSpace(store, spaceRef).id;
    if (verb === 'list-images') return store.readImages(spaceId, String(input.taskId));
    return store.editImage({ ...input, action: verb, spaceId });
  }
  if (action === 'saved') {
    const input = parseJsonObject(arg ?? '', 'saved');
    const spaceId = resolveSpace(store, spaceRef).id;
    return 'kind' in input ? store.saveText({ ...input, spaceId }) : store.readSaved(spaceId, String(input.taskId), input.history);
  }
  if (action === 'inbox') {
    if (arg !== undefined) throw Error('Unexpected argument for inbox');
    return inboxSummary(store, options.inboxFile, row => {
      const { url, fragment } = formatTaskLink(row.space, row.task, row.title, canvasUrl);
      return url ?? fragment;
    });
  }
  if (action === 'reconcile') {
    if (!arg) throw Error('Expected task ID');
    return reconcile(store, resolveSpace(store, spaceRef).id, arg, options.inboxFile);
  }
  if (action === 'npm-links') {
    if (!arg) throw Error('Expected task ID');
    const spaceId = resolveSpace(store, spaceRef).id;
    return { taskId: arg, links: store.readNpmRequirements(spaceId, arg),
      handoffs: store.readPrRequirements(spaceId, arg).handoffs };
  }
  if (action === 'pr-links') {
    if (!arg) throw Error('Expected task ID');
    return inspectPrLinks(store, resolveSpace(store, spaceRef).id, arg, options.inboxFile);
  }
  if (action === 'apply') {
    if (!arg) throw Error('Expected apply JSON');
    const raw = parseJsonObject(arg, 'apply');
    if (raw.action === 'set-delivery-order') {
      if ('spaceId' in raw) throw Error('Specify the delivery order space with --space only');
      return store.applyDeliveryOrder({ ...raw, spaceId: resolveSpace(store, spaceRef).id });
    }
    if (['link-npm', 'unlink-npm', 'refresh-npm'].includes(raw.action)) {
      if ('spaceId' in raw) throw Error('Unexpected npm command fields');
      return store.applyNpmRequirement({ ...raw, spaceId: resolveSpace(store, spaceRef).id });
    }
    if (raw.action === 'link-pr' || raw.action === 'unlink-pr' || raw.action === 'set-pr-handoff')
      return applyPrEdit(store, resolveSpace(store, spaceRef).id, raw, options.inboxFile);
    const command = raw as FixtureCommand;
    if (typeof command.action !== 'string') throw Error('Expected command action');
    assertNoLaunchAction(command.action);
    if (command.action === 'create-space') {
      return applyFixtureCommand(store, command);
    }
    const space = resolveSpace(store, spaceRef);
    const view = store.view(space.id)!;
    const entry = (id: string) => {
      const match = view.entries.find(e => e.item.id === id);
      if (!match) throw Error('Select an item placed in this workspace');
      return match;
    };
    if ('spaceId' in command && command.spaceId !== space.id) throw Error('Wrong workspace');
    switch (command.action) {
      case 'create-and-place':
      case 'rename-space':
        break;
      case 'promote-and-place':
      case 'create-row':
      case 'edit-row':
      case 'delete-row':
        if (!command.parentId) throw Error('Invalid ID: parentId');
        entry(command.parentId);
        break;
      case 'set-step':
      case 'set-container':
      case 'set-requirements':
      case 'set-description':
      case 'rename':
      case 'promote':
        entry(command.id);
        break;
      case 'reparent':
        entry(command.id);
        if (!command.parentId) throw Error('Invalid ID: parentId');
        entry(command.parentId);
        break;
      case 'add-placement':
        if (!store.get(command.itemId)) throw Error('Unknown item');
        break;
      case 'update-placement':
      case 'remove-placement':
        entry(command.itemId);
        break;
      case 'arrange':
        if (!Array.isArray(command.moves) || !command.moves.length) throw Error('Expected placements');
        for (const move of command.moves) entry(move.itemId);
        break;
      case 'add-dependency':
      case 'remove-dependency':
        entry(command.taskId);
        entry(command.dependsOn);
        break;
      default:
        throw Error('Unsupported planning operation');
    }
    return applyFixtureCommand(store, command);
  }

  const space = resolveSpace(store, spaceRef);
  if (action === 'selected' || action === 'select' || action === 'deselect') {
    const canvas = currentSelection(store, options.canvas, space.id);
    if (action === 'select' && !arg) throw Error('Expected an exact task ID');
    if (action !== 'select' && arg !== undefined) throw Error(`Unexpected argument for ${action}`);
    const inspect = ({ revision, itemIds }: { revision: number; itemIds: string[] }) => {
      if (!itemIds.length) return { revision, itemId: null, task: null };
      const view = store.canvasSnapshot(space.id, links => observedPrs(options.inboxFile, links))!;
      const tasks = itemIds.map(id => {
        const entry = view.entries.find(e => e.item.id === id);
        if (!entry) throw Error('Selection changed, read selected again');
        const link = formatTaskLink(space.id, id, entry.item.title, canvasUrl);
        return { ...entry, space: view.space, link };
      });
      return tasks.length === 1 ? { revision, itemId: itemIds[0], task: tasks[0] }
        : { revision, itemIds, tasks };
    };
    if (action === 'selected') {
      const result = inspect(canvas);
      if (result.revision !== currentSelection(store, canvas, space.id).revision) throw Error('Selection changed, read selected again');
      return result;
    }
    const { revision } = options;
    if (revision === undefined) throw Error('Expected --revision for agent selection');
    const itemIds = arg ? options.selectionIds ?? [arg] : [];
    return store.writeBatch(() => inspect(store.canvases.send(canvas.number, { identity: canvas.identity, spaceId: space.id, revision, itemIds })));
  }
  if (action === 'reviews') {
    const snapshot = store.reviewSnapshot(space.id)!;
    const root = arg === undefined ? undefined : resolveItem(snapshot, arg).item.id;
    const parents = new Map(snapshot.entries.map(({ item }) => [item.id, item.parentId]));
    function included(id: string) {
      const seen = new Set<string>();
      for (let key: string | undefined = id; key && !seen.has(key); key = parents.get(key)) {
        if (!root || key === root) return true;
        seen.add(key);
      }
      return false;
    }
    return snapshot.entries.flatMap(({ item, updates }) => {
      const update = updates?.[0];
      if (update?.stage !== 'Review' || !included(item.id)) return [];
      return [{ spaceId: space.id, itemId: item.id, title: item.title, ...update,
        legacy: !update.review, link: formatTaskLink(space.id, item.id, item.title, canvasUrl) }];
    }).sort((a, b) => (a.review?.since ?? a.at) - (b.review?.since ?? b.at) || a.itemId.localeCompare(b.itemId));
  }
  const view = action === 'show' || action === 'list'
    ? store.canvasSnapshot(space.id, links => observedPrs(options.inboxFile, links))!
    : store.view(space.id)!;
  const exactEntry = (id: string) => {
    const match = view.entries.find(e => e.item.id === id);
    if (!match) throw Error('Select an item placed in this workspace');
    return match;
  };

  if (action === 'list') {
    if (arg !== undefined) throw Error('Unexpected argument for list');
    return view.entries.map(({ item, completion }) => ({
      ...(completion && { completion }),
      id: item.id,
      kind: item.kind,
      title: item.title,
      revision: item.revision,
      ...(item.parentId ? { parentId: item.parentId } : {}),
      link: formatTaskLink(space.id, item.id, item.title, canvasUrl),
    }));
  }
  if (action === 'find') {
    if (!arg) throw Error('Expected a search query');
    return findItems(store, space.id, arg, canvasUrl, links => observedPrs(options.inboxFile, links));
  }
  if (action === 'show') {
    if (!arg) throw Error('Expected an item ID or name');
    const match = resolveItem(view, arg);
    return {
      ...match,
      space: view.space,
      link: formatTaskLink(space.id, match.item.id, match.item.title, canvasUrl),
    };
  }
  if (action === 'tree') {
    return inspectTree(store, space.id, arg, canvasUrl, links => observedPrs(options.inboxFile, links));
  }
  if (action === 'link') {
    if (!arg) throw Error('Expected an item ID or name');
    return itemLinkInfo(store, space.id, arg, canvasUrl);
  }
  if (action === 'activity') {
    if (arg !== undefined) throw Error('Unexpected argument for activity');
    return store.activity(space.id, {
      limit: options.limit ?? 15,
      ...(options.before !== undefined ? { before: options.before } : {}),
    });
  }
  if (action === 'report') {
    if (!arg) throw Error('Expected report JSON');
    const data = parseJsonObject(arg, 'report');
    if (!data.itemId) throw Error('Invalid ID: itemId');
    const extra = Object.keys(data).find(k => !['itemId','spaceId','agent','revision','stage','note','review','needs','hideRevisions','ownerProof'].includes(k));
    if (extra !== undefined) throw Error('Unexpected field' + (/^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(extra) ? ': ' + extra : ''));
    if ('spaceId' in data && data.spaceId !== space.id) throw Error('Wrong workspace');
    exactEntry(data.itemId);
    return store.report({ ...data, spaceId: space.id }, links => observedPrs(options.inboxFile, links));
  }
  if (action === 'create-tree') {
    if (!arg) throw Error('Expected create-tree JSON');
    return createTree(store, space.id, parseJsonObject(arg, 'create-tree'), canvasUrl);
  }
  if (action === 'update-tree') {
    if (!arg) throw Error('Expected update-tree JSON');
    return updateTree(store, space.id, parseJsonObject(arg, 'update-tree'), canvasUrl);
  }
  throw Error(
    'Expected spaces, list, find, show, tree, reviews, link, selected, select, deselect, activity, create-tree, update-tree, apply or report',
  );
}

function parsePositiveInt(raw: string, flag: string, max = Number.MAX_SAFE_INTEGER): number {
  if (!/^[1-9][0-9]*$/.test(raw)) throw Error(`Expected a positive integer for ${flag}`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value > max) throw Error(`Out of range value for ${flag}`);
  return value;
}

export type LocalRunResult = { help: string } | { data: unknown };

export function workflowOperator(env:NodeJS.ProcessEnv){
  const operator=env.LEDGER_V2_WORKFLOW_OPERATOR;
  if(operator && /^[0-9a-f]{64}$/.test(operator))return operator;
  // Only disposable test callers inject an empty environment.
  if(env!==process.env && Object.keys(env).length===0)return 'operator';
  throw Error('Configure LEDGER_V2_WORKFLOW_OPERATOR in the trusted host wrapper');
}

export function runLocal(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
  readStdin: () => string = () => readFileSync(0, 'utf8'),
): LocalRunResult {
  if (!argv.length || (argv.length === 1 && ['--help', '-h', 'help'].includes(argv[0]))) {
    return { help: localUsage };
  }
  const file = argv[0];
  if (argv.length === 1) throw Error('Expected DATABASE SPACE ACTION [ARG]');
  if (argv.length === 2 && ['--help', '-h', 'help'].includes(argv[1])) {
    return { help: localUsage };
  }

  let defaultSpace: string | undefined;
  let rest: string[];
  if (argv[1].startsWith('-') || (['spaces', 'inbox'].includes(argv[1]) && (argv.length === 2 || argv[2].startsWith('-')))) {
    defaultSpace = undefined;
    rest = argv.slice(1);
  } else {
    defaultSpace = argv[1];
    rest = argv.slice(2);
  }

  let spaceOverride: string | undefined;
  let canvasRef: string | undefined;
  let canvasUrlFlag: string | undefined;
  let limit: number | undefined;
  let before: number | undefined;
  let revision: number | undefined;
  const positionals: string[] = [];
  let stopFlags = false;
  let dryRun = false;

  for (let i = 0; i < rest.length; i++) {
    const token = rest[i];
    if (positionals.length && ['changes','link-pr','link-issue','unlink-pr','unlink-issue','issue-links','link-status','refresh-issue','refresh-pr','mark-seen'].includes(positionals[0]) && token!=='--dry-run') {
      positionals.push(token);
      continue;
    }
    if (isSavedCommand(positionals[0]) && token !== '--dry-run') {
      positionals.push(token);
      continue;
    }
    if (isImageCommand(positionals[0]) && ['--caption', '--out'].includes(token)) {
      positionals.push(token, ...rest.slice(++i, i + 1));
      continue;
    }
    if (!stopFlags && token === '--dry-run') {
      if (dryRun) throw Error('Duplicate --dry-run');
      dryRun = true;
      continue;
    }
    if (!stopFlags && token === '--') {
      stopFlags = true;
      continue;
    }
    if (!stopFlags && (token === '--help' || token === '-h')) {
      return { help: localUsage };
    }
    if (!stopFlags && (token === '--space' || token === '-s' || token.startsWith('--space='))) {
      if (spaceOverride !== undefined) throw Error('Duplicate --space option');
      const value = token.startsWith('--space=') ? token.slice('--space='.length) : rest[++i];
      if (value === undefined || !value.trim()) throw Error('Expected a space ID or name after --space');
      spaceOverride = value;
      continue;
    }
    if (!stopFlags && (token === '--canvas' || token.startsWith('--canvas='))) {
      if (canvasRef !== undefined) throw Error('Duplicate --canvas');
      canvasRef = token === '--canvas' ? rest[++i] : token.slice(9);
      if (!canvasRef) throw Error('Expected --canvas NUMBER');
      continue;
    }
    if (!stopFlags && (token === '--canvas-url' || token.startsWith('--canvas-url='))) {
      if (canvasUrlFlag !== undefined) throw Error('Duplicate --canvas-url option');
      const value = token.startsWith('--canvas-url=') ? token.slice('--canvas-url='.length) : rest[++i];
      if (value === undefined || !value.trim()) throw Error('Expected a URL after --canvas-url');
      canvasUrlFlag = value;
      continue;
    }
    if (!stopFlags && positionals[0]==='workflow' && ['--open','--limit','--cursor','--pr','--issue','--machine','--evidence'].includes(token)) {
      positionals.push(token);
      continue;
    }
    if (!stopFlags && (token === '--limit' || token.startsWith('--limit='))) {
      if (limit !== undefined) throw Error('Duplicate --limit option');
      const value = token.startsWith('--limit=') ? token.slice('--limit='.length) : rest[++i];
      if (value === undefined) throw Error('Expected a number after --limit');
      limit = parsePositiveInt(value, '--limit', 100);
      continue;
    }
    if (!stopFlags && (token === '--before' || token.startsWith('--before='))) {
      if (before !== undefined) throw Error('Duplicate --before option');
      const value = token.startsWith('--before=') ? token.slice('--before='.length) : rest[++i];
      if (value === undefined) throw Error('Expected a sequence number after --before');
      before = parsePositiveInt(value, '--before');
      continue;
    }
    if (!stopFlags && (token === '--revision' || token.startsWith('--revision='))) {
      if (revision !== undefined) throw Error('Duplicate --revision option');
      const value = token.startsWith('--revision=') ? token.slice('--revision='.length) : rest[++i];
      revision = value === '0' ? 0 : parsePositiveInt(value, '--revision');
      continue;
    }
    if (!stopFlags && token === '--confirm' && positionals[0] === 'workflow') {
      positionals.push(token);
      continue;
    }
    if (!stopFlags && token === '--commit' && positionals[0] === 'import-v1') {
      positionals.push(token);
      continue;
    }
    if (!stopFlags && token.startsWith('--')) {
      throw Error(`Unknown option: ${token}`);
    }
    positionals.push(token);
  }

  const [action, ...args] = positionals;
  if (action === 'prefs') {
    if (canvasRef || limit || before || revision !== undefined || dryRun) throw Error('Expected prefs SCOPE ACTION');
    const { input, publish } = preferenceArgs(args, !!spaceOverride);
    const store = PlanningStore.openReadOnly(file);
    try {
      const repositories = spaceOverride ? resolveSpace(store, spaceOverride).repositories ?? [] : [];
      const result = preference(join(dirname(file), 'operator-preferences.sqlite'),
        env.LEDGER_V2_WORKFLOW_OPERATOR ?? 'operator', repositories, input);
      return { data: publish === undefined ? result : publishPreferences(result, publish, env, true) };
    } finally { store.close(); }
  }
  if (action === 'workflow') {
    if (!spaceOverride || canvasRef || limit || before || revision !== undefined || dryRun)
      throw Error('Expected --space SPACE workflow ACTION');
    const input = workflowArgs(args);
    const base = ['request-approval', 'catalog', 'history'].includes(input.action) ? normalizeCanvasUrl(canvasUrlFlag ?? env.LEDGER_V2_CANVAS_URL) : undefined;
    const store = PlanningStore.open(file);
    try {
      const space = resolveSpace(store, spaceOverride);
      const result = repeat(store, workflowOperator(env), space.id, input,
        'agent', links => observedPrs(join(dirname(file), 'pr-inbox.sqlite'), links));
      return { data: workflowResult(input, result, space.id, base) };
    } finally { store.close(); }
  }
  const image = imageArgs(positionals);
  if (image) {
    if (canvasRef || limit || before || revision !== undefined || dryRun) throw Error('Use --space SPACE for task images');
    const store = ['list-images', 'get-image'].includes(image.action) ? PlanningStore.openReadOnly(file) : PlanningStore.open(file);
    try { return { data: runImages(store, resolveSpace(store, spaceOverride ?? defaultSpace ?? '').id, image) }; }
    finally { store.close(); }
  }
  const saved = savedArgs(positionals, readStdin);
  if (saved) {
    if (canvasRef || limit || before || revision !== undefined) throw Error('Use --space SPACE for saved texts');
    if (dryRun && !saved.kind) throw Error('Unsupported --dry-run action');
    const store = saved.kind ? PlanningStore.open(file) : PlanningStore.openReadOnly(file);
    const run = () => workspace(store, spaceOverride ?? defaultSpace ?? '', 'saved', JSON.stringify(saved));
    try { return { data: dryRun ? store.preview(run) : run() }; }
    finally { store.close(); }
  }
  const registration = githubWait(positionals, dryRun);
  const input=githubArgs(registration.args);
  if(input){
    if(!spaceOverride || canvasRef || limit || before || revision!==undefined) throw Error('Specify --space SPACE explicitly for GitHub commands');
    if(dryRun && !['link-pr','link-issue','unlink-pr','unlink-issue','refresh-issue'].includes(action)) throw Error('Unsupported --dry-run action');
    const store=PlanningStore.open(file);
    const dir=dirname(file);
    try{
      const space=resolveSpace(store,spaceOverride).id;
      const send = (command: typeof input) => store.writeBatch(()=>github({store,inboxFile:join(dir,'pr-inbox.sqlite'),workFile:join(dir,'work-inbox.sqlite'),
        handledFile:join(dir,'handled.sqlite')},space,'host',JSON.parse(JSON.stringify(command)),dryRun));
      let result = send(input);
      const retry = registration.wait && githubRetry(input, result);
      if (retry) {
        // This synchronous CLI runs in its own process. Release the write transaction
        // before waiting for the observer and revalidate the same operation once.
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, GITHUB_WAIT_MS);
        result = send(retry);
      }
      return {data:dryRun?{dryRun:true,result}:result};
    } finally {store.close();}
  }
  if (action === 'stage-v1' || action === 'import-v1' || action === 'v1-history') {
    if (!spaceOverride || canvasRef || revision !== undefined || limit !== undefined || before !== undefined)
      throw Error('Use --space SPACE for v1 history');
    if (action === 'stage-v1') {
      if (dryRun || args.length !== 1) throw Error('Expected stage-v1 JSON|-');
      const input = args[0] === '-' ? readStdin() : args[0];
      const store = PlanningStore.open(file);
      try {
        return { data: stageRequest(store, join(dirname(file),'planning-grants.json'), resolveSpace(store,spaceOverride).id, input) };
      } finally { store.close(); }
    }
    const read = action === 'v1-history';
    if (read ? dryRun || args.length !== 1 : dryRun ? args.length !== 0 :
        args.length !== 2 || args[0] !== '--commit' || !/^[a-f0-9]{64}$/.test(args[1]))
      throw Error('Expected import-v1 --dry-run, import-v1 --commit DIGEST or v1-history TASK_ID');
    const store = read ? PlanningStore.openReadOnly(file) : PlanningStore.open(file);
    try {
      const space = resolveSpace(store,spaceOverride).id;
      if (!read) return { data: stagedHistory(store,join(dirname(file),'planning-grants.json'),space,args[1]) };
      const placement = store.getPlacement(space,args[0]);
      if (!placement || 'removed' in placement) throw Error('Unknown task');
      return { data: { id:args[0], record:store.importedHistory(space,args[0]) } };
    } finally { store.close(); }
  }
  if (dryRun && !['apply', 'report', 'create-tree', 'update-tree'].includes(action)) throw Error('Unsupported --dry-run action');
  if (action === 'schema') return { data: schema(args) };
  if (!action) throw Error('Expected DATABASE SPACE ACTION [ARG]');
  if (action === 'help' && args.length === 0) return { help: localUsage };
  assertNoLaunchAction(action);

  if (revision !== undefined && action !== 'select' && action !== 'deselect') {
    throw Error('--revision is only supported with select or deselect');
  }
  if ((limit !== undefined || before !== undefined) && action !== 'activity') {
    throw Error('--limit and --before are only supported with activity');
  }

  const canvasUrl = normalizeCanvasUrl(canvasUrlFlag ?? env.LEDGER_V2_CANVAS_URL);
  let targetSpace = spaceOverride ?? defaultSpace;

  const noArgActions = new Set(['status', 'forget-canvas', 'spaces', 'inbox', 'list', 'activity', 'selected', 'selected-changes', 'deselect']);
  const oneArgActions = new Set([
    'pr-links', 'npm-links', 'reconcile', 'report-history', 'use-canvas', 'find', 'show', 'link', 'apply', 'create-tree', 'update-tree', 'report', 'highlight', 'focus', 'handled',
  ]);
  const jsonActions = new Set(['handled', 'apply', 'create-tree', 'update-tree', 'report']);

  if (noArgActions.has(action) && args.length > 0) {
    throw Error(`Unexpected argument for ${action}`);
  }
  if ((action === 'tree' || action === 'reviews') && args.length > 1) {
    throw Error('Expected at most one item ID or name for tree or reviews');
  }
  if (action === 'open' && args.length > 1) {
    throw Error('Expected at most one space ID or name for open');
  }
  if (oneArgActions.has(action) && args.length !== 1) {
    throw Error(`Expected one argument for ${action}`);
  }
  if (!noArgActions.has(action) && !oneArgActions.has(action) && action !== 'tree' && action !== 'reviews' && action !== 'open' && action !== 'select') {
    throw Error(
      `Unknown action "${action}". Expected spaces, list, find, show, tree, reviews, link, selected, select, deselect, activity, create-tree, update-tree, apply, report, open, highlight or focus`,
    );
  }

  let arg = args[0];
  if (jsonActions.has(action) && arg === '-') {
    arg = readStdin();
  }

  const store = ['inbox', 'reconcile', 'report-history', 'selected-changes', 'selected', 'status', 'use-canvas', 'forget-canvas'].includes(action) ? PlanningStore.openReadOnly(file) : PlanningStore.open(file);
  try {
    const routing = canvasTarget(store.canvases, canvasUrl ? new URL(canvasUrl).origin : file, env);
    if (action === 'use-canvas' || action === 'forget-canvas') {
      if (canvasRef || spaceOverride) throw Error('Unexpected targeting option');
      return { data: routing.remember(arg) };
    }
    const addressed = ['status', 'selected', 'selected-changes', 'handled', 'select', 'deselect', 'open', 'focus', 'highlight'];
    const canvas = canvasRef || addressed.includes(action) ? routing.lookup(canvasRef) : undefined;
    if (canvas && action !== 'open') {
      if (spaceOverride && resolveSpace(store, spaceOverride).id !== canvas.spaceId) throw Error('Canvas is showing a different space');
      targetSpace = canvas.spaceId;
      if (action === 'status') return { data: { ...canvas, reference: reference(canvas) } };
    }
    if (action === 'selected-changes' || action === 'handled') {
      const space = resolveSpace(store, targetSpace ?? '');
      const directory = dirname(file);
      const sources = { store, workFile: join(directory, 'work-inbox.sqlite'),
        inboxFile: join(directory, 'pr-inbox.sqlite'), handledFile: join(directory, 'handled.sqlite') };
      if (action === 'handled') {
        const input = parseJsonObject(arg, action);
        return { data: store.writeBatch(() => {
          const selection = currentSelection(store, canvas, space.id);
          if (input.space !== space.id || input.revision !== selection.revision ||
              !selection.itemIds.includes(input.task) || input.canvasIdentity !== selection.identity || Object.keys(input).length !== 5) {
            throw Error('Expected the current selection revision, space, selected task and exact events');
          }
          return handle(sources, space.id, input.task, input.events);
        }) };
      }
      const { revision, itemIds } = currentSelection(store, canvas, space.id);
      const tasks = itemIds.map(task => {
        const title = store.get(task)!.title;
        return { task, title, link: formatTaskLink(space.id, task, title, canvasUrl),
          attention: currentAttention(store, space.id, task), events: recent(sources, space.id, task) };
      });
      if (revision !== currentSelection(store, canvas, space.id).revision) throw Error('Selection changed, read selected-changes again');
      return { data: { space: space.id, canvasIdentity: canvas!.identity, revision, tasks } };
    }
    if (action === 'open') {
      if (spaceOverride !== undefined && arg !== undefined) {
        throw Error('Specify either --space or a single space argument for open');
      }
      const ref = arg ?? targetSpace;
      if (!ref) throw Error('Expected a space ID or name');
      const space = resolveSpace(store, ref);
      return {
        data: {
          ...store.canvases.send(canvas!.number, { identity: canvas!.identity, spaceId: canvas!.spaceId, action, target: space.id }),
          action, space: space.id,
          title: space.title,
          link: formatSpaceLink(space, canvasUrl),
        },
      };
    }
    if (action === 'highlight' || action === 'focus') {
      if (!targetSpace || !arg) throw Error('Expected a space and item ID');
      const space = resolveSpace(store, targetSpace);
      const view = store.view(space.id)!;
      const entry = resolveItem(view, arg);
      return { data: { ...store.canvases.send(canvas!.number, {
        identity: canvas!.identity, spaceId: space.id, action, target: entry.item.id,
      }), action, space: space.id, id: entry.item.id } };
    }
    if (action === 'report-history') {
      const space = resolveSpace(store, targetSpace ?? '');
      return { data: store.reportHistory(space.id, arg) };
    }
    const run = () => workspace(store, targetSpace ?? '', action, arg, {
      inboxFile: join(dirname(file), 'pr-inbox.sqlite'),
      canvas, canvasUrl, limit, before, revision, selectionIds: args,
    });
    return { data: dryRun ? previewWorkspace(store, targetSpace ?? '', action, run) : run() };
  } finally {
    store.close();
  }
}
