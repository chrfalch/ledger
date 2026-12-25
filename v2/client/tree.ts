import { validateStep, type StepRule, type StepState } from '../core/step.js';
import { description } from '../core/description.js';
import { createHash } from 'node:crypto';
import {
  PlanningGraphError,
  type InlineRow,
  type Item,
  type Layout,
  type Placement,
  type PlanningStore,
  type Position,
  type Space,
  type SpaceView,
} from '../core/planning.js';
import { requirements as normalizeRequirements } from '../core/requirements.js';
import { validateGraph } from '../graph/index.js';
import { applyFixtureCommand, type FixtureCommand } from '../server/commands.js';

const ID_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/;

export const FORBIDDEN_LAUNCH_ACTIONS = new Set([
  'launch', 'dispatch', 'start', 'run', 'execute', 'exec',
  'admit', 'consume', 'claim', 'deliver', 'decide', 'wake', 'delegate', 'pickup', 'spawn',
]);

export function assertNoLaunchAction(action: string) {
  if (FORBIDDEN_LAUNCH_ACTIONS.has(action.trim().toLowerCase())) {
    throw Error(`Action "${action}" is not allowed: this planning CLI does not launch or execute tasks`);
  }
}

function validId(value: unknown, label: string): string {
  if (typeof value !== 'string' || !ID_PATTERN.test(value)) throw Error(`Invalid ${label} ID`);
  return value;
}

function assertNoExtraKeys(value: Record<string, unknown>, allowed: readonly string[], label: string) {
  const allow = new Set(allowed);
  for (const key of Object.keys(value)) {
    if (!allow.has(key)) throw Error(`Unexpected field "${key}" in ${label}. Allowed fields are ${allowed.join(', ')}`);
  }
}

function assertObject(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error(`Expected an object for ${label}`);
  return value as Record<string, unknown>;
}

function assertNonEmptyTitle(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim() || /[\uD800-\uDFFF]/u.test(value) || value.includes('\0')) {
    throw Error(`Invalid ${label} title`);
  }
  return value;
}

function assertNonNegativeRevision(value: unknown, label: string, min = 0): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min) {
    throw Error(`Expected an integer revision >= ${min} for ${label}`);
  }
  return value;
}

function assertValidRowLink(value: unknown, label: string): string | null {
  if (value === null) return null;
  if (typeof value !== 'string' || /[\uD800-\uDFFF\s\u0000-\u001f\u007f]/u.test(value)) {
    throw Error(`Invalid link at ${label}`);
  }
  const parsed = URL.parse(value);
  if (!parsed || !['https:', 'http:', 't3-thread:'].includes(parsed.protocol)) {
    throw Error(`Invalid link at ${label}`);
  }
  return value;
}

function assertValidPosition(value: unknown, label: string): Position | null {
  if (value === null) return null;
  const obj = assertObject(value, `${label}.position`);
  assertNoExtraKeys(obj, ['x', 'y'], `${label}.position`);
  if (typeof obj.x !== 'number' || !Number.isFinite(obj.x) || typeof obj.y !== 'number' || !Number.isFinite(obj.y)) {
    throw Error(`Invalid position at ${label}`);
  }
  return { x: obj.x === 0 ? 0 : obj.x, y: obj.y === 0 ? 0 : obj.y };
}

function assertValidDescription(value: unknown, label: string): NonNullable<Item['description']> {
  try {
    return description(value);
  } catch (error) {
    throw Error(`${label}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function deriveId(prefix: string, operation: string, path: string, length = 32): string {
  const hash = createHash('sha256').update(`${operation}\0${prefix}\0${path}`).digest('hex');
  return `${prefix}-${hash.slice(0, length)}`;
}

function escapeMarkdownLabel(label: string): string {
  return label.replace(/[\r\n\t]+/g, ' ').replace(/([\\[\]])/g, '\\$1').trim();
}

export function normalizeCanvasUrl(raw?: string): string | undefined {
  if (raw === undefined || raw === '') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const parsed = URL.parse(trimmed);
  if (!parsed || !['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw Error('Canvas URL must be an http(s) URL without credentials');
  }
  parsed.hash = '';
  return parsed.href;
}

export type SpaceLink = {
  spaceId: string;
  fragment: string;
  url?: string;
  markdown?: string;
};

export type TaskLink = {
  spaceId: string;
  itemId: string;
  fragment: string;
  url?: string;
  markdown?: string;
};

export function formatSpaceLink(space: Pick<Space, 'id' | 'title'>, canvasUrl?: string): SpaceLink {
  const base = normalizeCanvasUrl(canvasUrl);
  const fragment = '#' + encodeURIComponent(space.id);
  if (!base) return { spaceId: space.id, fragment };
  const url = base + fragment;
  return { spaceId: space.id, fragment, url, markdown: `[${escapeMarkdownLabel(space.title)}](${url})` };
}

export function formatTaskLink(spaceId: string, itemId: string, title?: string, canvasUrl?: string): TaskLink {
  const base = normalizeCanvasUrl(canvasUrl);
  const fragment = '#' + encodeURIComponent(spaceId) + '?task=' + encodeURIComponent(itemId);
  if (!base) return { spaceId, itemId, fragment };
  const url = base + fragment;
  return {
    spaceId,
    itemId,
    fragment,
    url,
    ...(title ? { markdown: `[${escapeMarkdownLabel(title)}](${url})` } : {}),
  };
}

export type SpaceSummary = Space & {
  itemCount: number;
  link: SpaceLink;
};

export function listSpaces(store: PlanningStore, canvasUrl?: string): SpaceSummary[] {
  const base = normalizeCanvasUrl(canvasUrl);
  const counts = store.placedCounts();
  return store.listSpaces().map(space => ({
    ...space,
    itemCount: counts.get(space.id) ?? 0,
    link: formatSpaceLink(space, base),
  }));
}

function formatCandidates(items: { id: string; title: string }[]): string {
  return items.map(item => `${item.id} (${item.title})`).join(', ');
}

export function resolveSpace(store: PlanningStore, ref: string): Space {
  const trimmed = ref?.trim();
  if (!trimmed) throw Error('Unknown workspace');
  const spaces = store.listSpaces();
  const exactId = spaces.find(space => space.id === ref);
  if (exactId) return exactId;

  const lower = trimmed.toLowerCase();
  const ciId = spaces.filter(space => space.id.toLowerCase() === lower);
  if (ciId.length === 1) return ciId[0];
  if (ciId.length > 1) throw Error(`Ambiguous workspace "${ref}": ${formatCandidates(ciId)}`);

  const exactTitle = spaces.filter(space => space.title.trim().toLowerCase() === lower);
  if (exactTitle.length === 1) return exactTitle[0];
  if (exactTitle.length > 1) throw Error(`Ambiguous workspace "${ref}": ${formatCandidates(exactTitle)}`);

  const partial = spaces.filter(space =>
    space.title.toLowerCase().includes(lower) || space.id.toLowerCase().includes(lower));
  if (partial.length === 1) return partial[0];
  if (partial.length > 1) throw Error(`Ambiguous workspace "${ref}": ${formatCandidates(partial)}`);

  throw Error(`Unknown workspace: ${ref}`);
}

export type SpaceEntry = SpaceView['entries'][number];

export function resolveItem(view: SpaceView, ref: string): SpaceEntry {
  const trimmed = ref?.trim();
  if (!trimmed) throw Error('Select an item placed in this workspace');
  const exactId = view.entries.find(entry => entry.item.id === ref);
  if (exactId) return exactId;

  const lower = trimmed.toLowerCase();
  const ciId = view.entries.filter(entry => entry.item.id.toLowerCase() === lower);
  if (ciId.length === 1) return ciId[0];
  if (ciId.length > 1) {
    throw Error(`Ambiguous item "${ref}" in workspace "${view.space.id}": ${formatCandidates(ciId.map(e => e.item))}`);
  }

  const exactTitle = view.entries.filter(entry => entry.item.title.trim().toLowerCase() === lower);
  if (exactTitle.length === 1) return exactTitle[0];
  if (exactTitle.length > 1) {
    throw Error(`Ambiguous item "${ref}" in workspace "${view.space.id}": ${formatCandidates(exactTitle.map(e => e.item))}`);
  }

  const partial = view.entries.filter(entry => entry.item.title.toLowerCase().includes(lower));
  if (partial.length === 1) return partial[0];
  if (partial.length > 1) {
    throw Error(`Ambiguous item "${ref}" in workspace "${view.space.id}": ${formatCandidates(partial.map(e => e.item))}`);
  }

  throw Error(`Select an item placed in this workspace: ${ref}`);
}

export type TreeNode = {
  id: string;
  kind: Item['kind'];
  title: string;
  revision: number;
  parentId?: string;
  sourceRowId?: string;
  itemLink?: string | null;
  completed?: boolean;
  requirements?: string[];
  step?: StepRule;
  description?: Item['description'];
  images?: SpaceEntry['images'];
  deliverySteps?: SpaceEntry['deliverySteps'];
  completion?: SpaceEntry['completion'];
  stepState?: StepState;
  llps?: SpaceEntry['llps'];
  missingLlps?: SpaceEntry['missingLlps'];
  link: TaskLink;
  placement: Placement;
  dependencyIds?: string[];
  dependencyRevisions?: Record<string, number>;
  updates?: SpaceEntry['updates'];
  containerOnly?: boolean;
  delivery?: SpaceEntry['delivery'];
  childrenProgress?: SpaceEntry['childrenProgress'];
  rows: InlineRow[];
  children: TreeNode[];
};

export type TreeInspection = {
  space: Space;
  spaceLink: SpaceLink;
  ancestors?: { id: string; title: string; link: TaskLink }[];
  root?: TreeNode;
  roots?: TreeNode[];
  nodeCount: number;
  links: TaskLink[];
};

export function inspectTree(store: PlanningStore, spaceRef: string, rootRef?: string, canvasUrl?: string,
  observe?: Parameters<PlanningStore['canvasSnapshot']>[1]): TreeInspection {
  const base = normalizeCanvasUrl(canvasUrl);
  const space = resolveSpace(store, spaceRef);
  const view = store.planningSnapshot(space.id, observe)!;
  const byId = new Map(view.entries.map(entry => [entry.item.id, entry]));
  const childMap = new Map<string, SpaceEntry[]>();

  for (const entry of view.entries) {
    const parentId = entry.item.parentId;
    if (!parentId || !byId.has(parentId)) continue;
    let list = childMap.get(parentId);
    if (!list) {
      list = [];
      childMap.set(parentId, list);
    }
    list.push(entry);
  }

  for (const [parentId, children] of childMap) {
    const parent = byId.get(parentId);
    const order = new Map<string, number>();
    parent?.rows?.forEach((row, idx) => {
      if (row.childId) order.set(row.childId, idx);
    });
    children.sort((a, b) => {
      const pa = order.get(a.item.id) ?? Number.MAX_SAFE_INTEGER;
      const pb = order.get(b.item.id) ?? Number.MAX_SAFE_INTEGER;
      return pa !== pb ? pa - pb : a.item.id.localeCompare(b.item.id);
    });
  }

  const links: TaskLink[] = [];
  let nodeCount = 0;

  function build(entry: SpaceEntry, visiting: Set<string>): TreeNode {
    nodeCount++;
    const link = formatTaskLink(space.id, entry.item.id, entry.item.title, base);
    links.push(link);
    const nextVisiting = new Set(visiting);
    nextVisiting.add(entry.item.id);
    const children = (childMap.get(entry.item.id) ?? [])
      .filter(child => !nextVisiting.has(child.item.id))
      .map(child => build(child, nextVisiting));

    return {
      id: entry.item.id,
      kind: entry.item.kind,
      title: entry.item.title,
      revision: entry.item.revision,
      ...(entry.item.parentId ? { parentId: entry.item.parentId } : {}),
      ...(entry.item.sourceRowId ? { sourceRowId: entry.item.sourceRowId } : {}),
      ...(entry.item.link !== undefined ? { itemLink: entry.item.link } : {}),
      ...(entry.item.completed !== undefined ? { completed: entry.item.completed } : {}),
      ...(entry.item.containerOnly === undefined ? {} : { containerOnly: entry.item.containerOnly }),
      ...(entry.item.requirements ? { requirements: entry.item.requirements } : {}),
      ...(entry.item.step && { step: entry.item.step }),
      ...(entry.stepState && { stepState: entry.stepState }),
      ...(entry.deliverySteps && { deliverySteps: entry.deliverySteps }),
      ...(entry.completion && { completion: entry.completion }),
      ...(entry.llps && { llps: entry.llps }),
      ...(entry.missingLlps && { missingLlps: entry.missingLlps }),
      ...(entry.item.description ? { description: entry.item.description } : {}),
      ...(entry.images && { images: entry.images }),
      link,
      placement: entry.placement,
      ...(entry.dependencyIds ? { dependencyIds: entry.dependencyIds } : {}),
      ...(entry.dependencyRevisions ? { dependencyRevisions: entry.dependencyRevisions } : {}),
      ...(entry.updates ? { updates: entry.updates } : {}),
      ...(entry.delivery ? { delivery: entry.delivery } : {}),
      ...(entry.childrenProgress ? { childrenProgress: entry.childrenProgress } : {}),
      rows: entry.rows ?? [],
      children,
    };
  }

  const spaceLink = formatSpaceLink(space, base);
  if (rootRef !== undefined) {
    const target = resolveItem(view, rootRef);
    const ancestors: { id: string; title: string; link: TaskLink }[] = [];
    const seen = new Set<string>([target.item.id]);
    let currentParentId = target.item.parentId;
    while (currentParentId && byId.has(currentParentId) && !seen.has(currentParentId)) {
      seen.add(currentParentId);
      const ancestor = byId.get(currentParentId)!;
      ancestors.unshift({
        id: ancestor.item.id,
        title: ancestor.item.title,
        link: formatTaskLink(space.id, ancestor.item.id, ancestor.item.title, base),
      });
      currentParentId = ancestor.item.parentId;
    }
    const root = build(target, new Set());
    return { space, spaceLink, ancestors, root, nodeCount, links };
  }

  const roots = view.entries
    .filter(entry => !entry.item.parentId || !byId.has(entry.item.parentId))
    .map(entry => build(entry, new Set()));
  return { space, spaceLink, roots, nodeCount, links };
}

export type FindMatch = {
  step?: StepRule;
  deliverySteps?: SpaceEntry['deliverySteps'];
  completion?: SpaceEntry['completion'];
  stepState?: StepState;
  id: string;
  kind: Item['kind'];
  title: string;
  revision: number;
  parentId?: string;
  matchedOn: ('id' | 'title' | 'row')[];
  matchedRows?: { rowId: string; title: string; revision: number; completed: boolean; promoted: boolean; childId?: string }[];
  link: TaskLink;
};

export function findItems(store: PlanningStore, spaceRef: string, query: string, canvasUrl?: string,
  observe?: Parameters<PlanningStore['canvasSnapshot']>[1]) {
  const trimmed = query?.trim();
  if (!trimmed) throw Error('Expected a non-empty search query');
  const base = normalizeCanvasUrl(canvasUrl);
  const space = resolveSpace(store, spaceRef);
  const view = observe ? store.canvasSnapshot(space.id, observe)! : store.view(space.id)!;
  const lower = trimmed.toLowerCase();
  const matches: FindMatch[] = [];

  for (const entry of view.entries) {
    const matchedOn: ('id' | 'title' | 'row')[] = [];
    if (entry.item.id.toLowerCase().includes(lower)) matchedOn.push('id');
    if (entry.item.title.toLowerCase().includes(lower)) matchedOn.push('title');
    const matchedRows = (entry.rows ?? [])
      .filter(row => row.title.toLowerCase().includes(lower) || row.rowId.toLowerCase().includes(lower))
      .map(row => ({
        rowId: row.rowId,
        title: row.title,
        revision: row.revision,
        completed: row.completed,
        promoted: row.promoted,
        ...(row.childId ? { childId: row.childId } : {}),
      }));
    if (matchedRows.length) matchedOn.push('row');
    if (!matchedOn.length) continue;
    matches.push({
      id: entry.item.id,
      kind: entry.item.kind,
      title: entry.item.title,
      revision: entry.item.revision,
      ...(entry.item.parentId ? { parentId: entry.item.parentId } : {}),
      ...(entry.item.step && { step: entry.item.step }),
      ...(entry.stepState && { stepState: entry.stepState }),
      ...(entry.deliverySteps && { deliverySteps: entry.deliverySteps }),
      ...(entry.completion && { completion: entry.completion }),
      matchedOn,
      ...(matchedRows.length ? { matchedRows } : {}),
      link: formatTaskLink(space.id, entry.item.id, entry.item.title, base),
    });
  }

  return { space, spaceLink: formatSpaceLink(space, base), query: trimmed, matches };
}

export function itemLinkInfo(store: PlanningStore, spaceRef: string, itemRef: string, canvasUrl?: string) {
  const base = normalizeCanvasUrl(canvasUrl);
  const space = resolveSpace(store, spaceRef);
  const view = store.view(space.id)!;
  const entry = resolveItem(view, itemRef);
  const link = formatTaskLink(space.id, entry.item.id, entry.item.title, base);
  const children = view.entries
    .filter(candidate => candidate.item.parentId === entry.item.id)
    .map(child => ({
      id: child.item.id,
      title: child.item.title,
      ...formatTaskLink(space.id, child.item.id, child.item.title, base),
    }));
  return {
    spaceId: space.id,
    spaceTitle: space.title,
    itemId: entry.item.id,
    title: entry.item.title,
    kind: entry.item.kind,
    fragment: link.fragment,
    ...(link.url ? { url: link.url } : {}),
    ...(link.markdown ? { markdown: link.markdown } : {}),
    ...(children.length ? { children } : {}),
  };
}

export type InlineRowSpec = {
  rowId?: string;
  title: string;
  link?: string | null;
  completed?: boolean;
};

export type TreeNodeSpec = {
  id?: string;
  ref?: string;
  kind?: Item['kind'];
  title: string;
  link?: string | null;
  completed?: boolean;
  requirements?: string[];
  step?: StepRule;
  description?: Item['description'];
  bookmarked?: boolean;
  folded?: boolean;
  position?: Position | null;
  dependsOn?: string[];
  rows?: InlineRowSpec[];
  children?: ChildTaskSpec[];
};

export type ChildTaskSpec = Omit<TreeNodeSpec, 'kind'> & {
  rowId?: string;
};

export type CreateTreeInput = {
  operation: string;
  spaceId?: string;
  spaceRevision?: number;
  root?: TreeNodeSpec;
  parentId?: string;
  parentRevision?: number;
  rows?: InlineRowSpec[];
  children?: ChildTaskSpec[];
};

type CompiledPlan = {
  commands: FixtureCommand[];
  guards: {
    spaceRevision?: number;
    itemGuards: Map<string, number>;
  };
};

type ShadowItem = { kind: Item['kind']; revision: number; parentId: string | null };
type ShadowRow = { parentId: string; revision: number; promoted: boolean; childId?: string };

function executeGuardedPlan(store: PlanningStore, space: Space, plan: CompiledPlan) {
  const view = store.view(space.id);
  if (!view) throw Error(`Unknown workspace: ${space.id}`);

  if (plan.guards.spaceRevision !== undefined && view.space.revision !== plan.guards.spaceRevision) {
    throw Error(`Stale space revision for "${space.id}": expected ${plan.guards.spaceRevision}, current ${view.space.revision}`);
  }

  // Track which items are mutated by this batch so guards on untouched items remain strict even on replay.
  const mutatedItemFirstRev = new Map<string, number>();
  for (const cmd of plan.commands) {
    if (cmd.action === 'rename' || cmd.action === 'promote' || cmd.action === 'set-container' || cmd.action === 'set-step' || cmd.action === 'set-requirements' ||
        cmd.action === 'set-description' || cmd.action === 'reparent') {
      if (!mutatedItemFirstRev.has(cmd.id)) mutatedItemFirstRev.set(cmd.id, cmd.revision);
    }
  }

  const items = new Map<string, ShadowItem>();
  const placed = new Set<string>();
  const rows = new Map<string, ShadowRow>();
  const deps = new Map<string, { revision: number; removed: boolean }>();
  const placementRevs = new Map<string, { revision: number; removed: boolean }>();

  // Load all spaces to give cycle detection complete visibility into cross-space tasks & dependencies.
  for (const other of store.listSpaces()) {
    const otherView = other.id === space.id ? view : store.view(other.id);
    if (!otherView) continue;
    for (const entry of otherView.entries) {
      if (!items.has(entry.item.id)) {
        const stored = store.get(entry.item.id);
        items.set(entry.item.id, {
          kind: entry.item.kind,
          revision: stored?.revision ?? entry.item.revision,
          parentId: stored?.parentId ?? entry.item.parentId ?? null,
        });
      }
      if (other.id === space.id) {
        placed.add(entry.item.id);
        placementRevs.set(entry.item.id, { revision: entry.placement.revision, removed: false });
        for (const row of entry.rows ?? []) {
          rows.set(row.rowId, {
            parentId: row.parentId,
            revision: row.revision,
            promoted: row.promoted,
            childId: row.childId,
          });
        }
      }
      for (const target of entry.dependencyIds ?? []) {
        const key = `${entry.item.id}\0${target}`;
        if (!deps.has(key)) {
          const d = store.getDependency(entry.item.id, target);
          if (d) deps.set(key, { revision: d.revision, removed: Boolean(d.removed) });
        }
      }
    }
  }

  const getItem = (id: string) => {
    let item = items.get(id);
    if (!item) {
      const stored = store.get(id);
      if (stored) {
        item = { kind: stored.kind, revision: stored.revision, parentId: stored.parentId ?? null };
        items.set(id, item);
      }
    }
    return item;
  };

  const getPlacementState = (itemId: string) => {
    let state = placementRevs.get(itemId);
    if (!state) {
      const stored = store.getPlacement(space.id, itemId);
      state = stored ? { revision: stored.revision, removed: Boolean('removed' in stored) } : { revision: 0, removed: true };
      placementRevs.set(itemId, state);
    }
    return state;
  };

  const getDepState = (taskId: string, dependsOn: string) => {
    const key = `${taskId}\0${dependsOn}`;
    let state = deps.get(key);
    if (!state) {
      const stored = store.getDependency(taskId, dependsOn);
      state = stored ? { revision: stored.revision, removed: Boolean(stored.removed) } : { revision: 0, removed: true };
      deps.set(key, state);
    }
    return state;
  };

  for (const [itemId, expectedRev] of plan.guards.itemGuards) {
    if (!placed.has(itemId)) throw Error(`Select an item placed in this workspace: ${itemId}`);
    const current = getItem(itemId)!;
    const firstMutatedRev = mutatedItemFirstRev.get(itemId);
    if (firstMutatedRev === undefined) {
      if (current.revision !== expectedRev) {
        throw Error(`Stale revision for item "${itemId}": expected ${expectedRev}, current ${current.revision}`);
      }
    } else if (firstMutatedRev !== expectedRev) {
      throw Error(`Conflicting revision guard for item "${itemId}": guard ${expectedRev}, operation ${firstMutatedRev}`);
    } else if (current.revision < expectedRev) {
      throw Error(`Stale revision for item "${itemId}": expected ${expectedRev}, current ${current.revision}`);
    }
  }

  // Ensure every operation ID inside the plan is unique.
  const seenOps = new Set<string>();
  const registerOp = (op: string) => {
    validId(op, 'operation');
    if (seenOps.has(op)) throw Error(`Duplicate operation ID in batch: ${op}`);
    seenOps.add(op);
  };

  let inFreshPhase = false;
  let graphChanged = false;

  for (const cmd of plan.commands) {
    registerOp(cmd.operation);
    if ('placementOperation' in cmd) registerOp(cmd.placementOperation);
    if ('spaceId' in cmd && cmd.spaceId !== space.id) throw Error(`Wrong workspace: expected "${space.id}"`);

    switch (cmd.action) {
      case 'create-and-place': {
        const existing = getItem(cmd.id);
        if (!existing) {
          inFreshPhase = true;
          items.set(cmd.id, { kind: cmd.kind, revision: 1, parentId: null });
          placed.add(cmd.id);
          placementRevs.set(cmd.id, { revision: 1, removed: false });
        } else if (inFreshPhase) {
          throw Error(`Item already exists: ${cmd.id}`);
        }
        break;
      }
      case 'rename':
      case 'promote':
      case 'set-container':
      case 'set-step':
      case 'set-requirements':
      case 'set-description': {
        if (!placed.has(cmd.id)) throw Error(`Select an item placed in this workspace: ${cmd.id}`);
        const cur = getItem(cmd.id)!;
        if ((cmd.action === 'set-container' || cmd.action === 'set-step' || cmd.action === 'set-requirements') && cur.kind !== 'task') {
          throw Error(`Expected a task: ${cmd.id}`);
        }
        if (cur.revision === cmd.revision) {
          if (cmd.action === 'promote' && cur.kind !== 'idea') throw Error(`Expected an idea: ${cmd.id}`);
          inFreshPhase = true;
          cur.revision += 1;
          if (cmd.action === 'promote') cur.kind = 'task';
        } else if (cur.revision < cmd.revision || inFreshPhase) {
          throw Error(`Stale revision for item "${cmd.id}": expected ${cmd.revision}, current ${cur.revision}`);
        }
        break;
      }
      case 'reparent': {
        if (!placed.has(cmd.id)) throw Error(`Select an item placed in this workspace: ${cmd.id}`);
        if (!placed.has(cmd.parentId)) throw Error(`Select an item placed in this workspace: ${cmd.parentId}`);
        const cur = getItem(cmd.id)!;
        const parent = getItem(cmd.parentId);
        if (cur.kind !== 'task') throw Error(`Expected a task: ${cmd.id}`);
        if (parent?.kind !== 'task') throw Error(`Expected a parent task: ${cmd.parentId}`);
        if (cur.revision === cmd.revision) {
          if (cmd.parentId === cmd.id) {
            throw new PlanningGraphError(`Invalid planning graph. Parent cycle: ${cmd.id}:parent -> ${cmd.id}:parent [parent]`);
          }
          if (cmd.parentRevision !== undefined && parent.revision !== cmd.parentRevision) {
            throw Error(`Stale revision for item "${cmd.parentId}": expected ${cmd.parentRevision}, current ${parent.revision}`);
          }
          if (cur.parentId === cmd.parentId) throw Error(`Task already has this parent: ${cmd.id}`);
          if (rows.has(cmd.rowId)) throw Error(`Row already exists: ${cmd.rowId}`);
          inFreshPhase = true;
          graphChanged = true;
          cur.revision += 1;
          cur.parentId = cmd.parentId;
          for (const [existingRowId, row] of rows) {
            if (row.childId === cmd.id) {
              rows.delete(existingRowId);
              break;
            }
          }
          rows.set(cmd.rowId, { parentId: cmd.parentId, revision: 1, promoted: true, childId: cmd.id });
        } else if (cur.revision < cmd.revision || inFreshPhase) {
          throw Error(`Stale revision for item "${cmd.id}": expected ${cmd.revision}, current ${cur.revision}`);
        }
        break;
      }
      case 'create-row': {
        if (!placed.has(cmd.parentId)) throw Error(`Select an item placed in this workspace: ${cmd.parentId}`);
        const parent = getItem(cmd.parentId);
        if (parent?.kind !== 'task') throw Error(`Expected a parent task: ${cmd.parentId}`);
        const existing = rows.get(cmd.rowId);
        if (!existing) {
          inFreshPhase = true;
          rows.set(cmd.rowId, { parentId: cmd.parentId, revision: 1, promoted: false });
        } else if (inFreshPhase) {
          throw Error(`Row already exists: ${cmd.rowId}`);
        } else if (existing.parentId !== cmd.parentId) {
          throw Error(`Row "${cmd.rowId}" already belongs to another parent`);
        }
        break;
      }
      case 'delete-row':
      case 'edit-row': {
        if (!placed.has(cmd.parentId)) throw Error(`Select an item placed in this workspace: ${cmd.parentId}`);
        const parent = getItem(cmd.parentId);
        if (parent?.kind !== 'task') throw Error(`Expected a parent task: ${cmd.parentId}`);
        const row = rows.get(cmd.rowId);
        // A previously deleted row is absent during retry. Let the atomic writer
        // check its exact operation receipt and reject any unknown row.
        if (!row && !inFreshPhase) break;
        if (!row || row.parentId !== cmd.parentId) throw Error(`Unknown row: ${cmd.rowId}`);
        if (row.revision === cmd.revision) {
          if (row.promoted) throw Error(`${cmd.action}: rowId is promoted to a child task. Update the child task instead.`);
          inFreshPhase = true;
          if (cmd.action === 'delete-row') rows.delete(cmd.rowId);
          else row.revision += 1;
        } else if (row.revision < cmd.revision || inFreshPhase) {
          throw Error(`Stale revision for row "${cmd.rowId}": expected ${cmd.revision}, current ${row.revision}`);
        }
        break;
      }
      case 'promote-and-place': {
        if (!placed.has(cmd.parentId)) throw Error(`Select an item placed in this workspace: ${cmd.parentId}`);
        const parent = getItem(cmd.parentId);
        if (parent?.kind !== 'task') throw Error(`Expected a parent task: ${cmd.parentId}`);
        const row = rows.get(cmd.rowId);
        if (!row || row.parentId !== cmd.parentId) throw Error(`Unknown row: ${cmd.rowId}`);
        if (row.revision === cmd.revision) {
          if (row.promoted) throw Error(`Row already promoted: ${cmd.rowId}`);
          if (getItem(cmd.childId)) throw Error(`Item already exists: ${cmd.childId}`);
          inFreshPhase = true;
          graphChanged = true;
          row.revision += 1;
          row.promoted = true;
          row.childId = cmd.childId;
          items.set(cmd.childId, { kind: 'task', revision: 1, parentId: cmd.parentId });
          placed.add(cmd.childId);
          placementRevs.set(cmd.childId, { revision: 1, removed: false });
        } else if (row.revision < cmd.revision || inFreshPhase) {
          throw Error(`Stale revision for row "${cmd.rowId}": expected ${cmd.revision}, current ${row.revision}`);
        }
        break;
      }
      case 'add-dependency':
      case 'remove-dependency': {
        if (!placed.has(cmd.taskId)) throw Error(`Select an item placed in this workspace: ${cmd.taskId}`);
        if (!placed.has(cmd.dependsOn)) throw Error(`Select an item placed in this workspace: ${cmd.dependsOn}`);
        if (getItem(cmd.taskId)?.kind !== 'task') throw Error(`Expected dependency consumer task "${cmd.taskId}"`);
        if (getItem(cmd.dependsOn)?.kind !== 'task') throw Error(`Expected dependency target task "${cmd.dependsOn}"`);
        const cur = getDepState(cmd.taskId, cmd.dependsOn);
        const active = cur.revision > 0 && !cur.removed;
        if (cur.revision === cmd.revision) {
          if (cmd.action === 'add-dependency' && active) throw Error(`Dependency already exists: ${cmd.taskId} -> ${cmd.dependsOn}`);
          if (cmd.action === 'remove-dependency' && !active) throw Error(`Unknown dependency: ${cmd.taskId} -> ${cmd.dependsOn}`);
          inFreshPhase = true;
          graphChanged = true;
          deps.set(`${cmd.taskId}\0${cmd.dependsOn}`, {
            revision: cur.revision + 1,
            removed: cmd.action === 'remove-dependency',
          });
        } else if (cur.revision < cmd.revision || inFreshPhase) {
          throw Error(`Stale revision for dependency "${cmd.taskId}" -> "${cmd.dependsOn}": expected ${cmd.revision}, current ${cur.revision}`);
        }
        break;
      }
      case 'add-placement': {
        if (!getItem(cmd.itemId)) throw Error(`Unknown item: ${cmd.itemId}`);
        const cur = getPlacementState(cmd.itemId);
        const active = cur.revision > 0 && !cur.removed;
        if (cur.revision === cmd.revision) {
          if (active) throw Error(`Placement already exists: ${cmd.itemId}`);
          inFreshPhase = true;
          placementRevs.set(cmd.itemId, { revision: cur.revision + 1, removed: false });
          placed.add(cmd.itemId);
        } else if (cur.revision < cmd.revision || inFreshPhase) {
          throw Error(`Stale revision for placement "${cmd.itemId}": expected ${cmd.revision}, current ${cur.revision}`);
        }
        break;
      }
      case 'update-placement':
      case 'remove-placement': {
        const cur = getPlacementState(cmd.itemId);
        if (cur.revision === cmd.revision) {
          if (!placed.has(cmd.itemId)) throw Error(`Select an item placed in this workspace: ${cmd.itemId}`);
          inFreshPhase = true;
          const removed = cmd.action === 'remove-placement';
          placementRevs.set(cmd.itemId, { revision: cur.revision + 1, removed });
          if (removed) placed.delete(cmd.itemId);
        } else if (cur.revision < cmd.revision || inFreshPhase) {
          if (!placed.has(cmd.itemId) && cur.revision === 0) {
            throw Error(`Select an item placed in this workspace: ${cmd.itemId}`);
          }
          throw Error(`Stale revision for placement "${cmd.itemId}": expected ${cmd.revision}, current ${cur.revision}`);
        }
        break;
      }
      default:
        throw Error(`Unsupported planning operation: ${(cmd as { action: string }).action}`);
    }
  }

  if (inFreshPhase && graphChanged) {
    const graphTasks = [...items.entries()]
      .filter(([, item]) => item.kind === 'task')
      .map(([id, item]) => ({ id, parentId: item.parentId }));
    const graphDeps = [...deps.entries()]
      .filter(([, state]) => state.revision > 0 && !state.removed)
      .map(([key]) => {
        const [taskId, dependsOn] = key.split('\0');
        return { taskId, dependsOn };
      });
    const check = validateGraph({ tasks: graphTasks, dependencies: graphDeps });
    if (!check.ok) {
      const issues = [...check.errors.map(e => e.message), ...check.cycles.map(c => c.summary)];
      throw new PlanningGraphError(`Invalid planning graph. ${issues.join(' ')}`);
    }
  }

  return plan.commands.map(cmd => ({ action: cmd.action, operation: cmd.operation, receipt: applyFixtureCommand(store, cmd) }));
}

function validateInlineRowSpec(raw: unknown, path: string): InlineRowSpec {
  const obj = assertObject(raw, path);
  assertNoExtraKeys(obj, ['rowId', 'title', 'link', 'completed'], path);
  if (obj.rowId !== undefined) validId(obj.rowId, `${path}.rowId`);
  const title = assertNonEmptyTitle(obj.title, path);
  if (obj.completed !== undefined && typeof obj.completed !== 'boolean') throw Error(`Invalid completed flag at ${path}`);
  const link = obj.link !== undefined ? assertValidRowLink(obj.link, path) : undefined;
  return {
    ...(obj.rowId !== undefined ? { rowId: obj.rowId as string } : {}),
    title,
    ...(link !== undefined ? { link } : {}),
    ...(obj.completed !== undefined ? { completed: obj.completed as boolean } : {}),
  };
}

function compileTreeNode(
  raw: unknown,
  path: string,
  operation: string,
  spaceId: string,
  parentContext: { parentId: string; rowId?: string } | null,
  commands: FixtureCommand[],
  refs: Map<string, string>,
  allocatedItemIds: Set<string>,
  allocatedRowIds: Set<string>,
  pendingDeps: { taskId: string; dependsOnRef: string; path: string }[],
  createdMeta: { id: string; ref?: string; kind: Item['kind']; title: string; parentId?: string; sourceRowId?: string }[],
) {
  const obj = assertObject(raw, path);
  const allowed = parentContext
    ? ['id', 'ref', 'rowId', 'title', 'link', 'completed', 'step', 'requirements', 'description', 'bookmarked', 'folded', 'position', 'dependsOn', 'rows', 'children']
    : ['id', 'ref', 'kind', 'title', 'step', 'requirements', 'description', 'bookmarked', 'folded', 'position', 'dependsOn', 'rows', 'children'];
  assertNoExtraKeys(obj, allowed, path);

  const kind: Item['kind'] = parentContext ? 'task' : (obj.kind === undefined ? 'task' : obj.kind as Item['kind']);
  if (kind !== 'task' && kind !== 'idea') throw Error(`Invalid kind at ${path}`);
  const title = assertNonEmptyTitle(obj.title, path);
  const id = obj.id !== undefined ? validId(obj.id, `${path}.id`) : deriveId('item', operation, path);
  if (allocatedItemIds.has(id)) throw Error(`Duplicate item ID "${id}" in tree`);
  allocatedItemIds.add(id);

  let ref: string | undefined;
  if (obj.ref !== undefined) {
    if (typeof obj.ref !== 'string' || !obj.ref.trim()) throw Error(`Invalid ref at ${path}`);
    ref = obj.ref.trim();
    if (refs.has(ref)) throw Error(`Duplicate node ref "${ref}" in tree`);
    refs.set(ref, id);
  }

  let sourceRowId: string | undefined;
  if (parentContext) {
    sourceRowId = obj.rowId !== undefined ? validId(obj.rowId, `${path}.rowId`) : deriveId('row', operation, `${path}:src`);
    if (allocatedRowIds.has(sourceRowId)) throw Error(`Duplicate row ID "${sourceRowId}" in tree`);
    allocatedRowIds.add(sourceRowId);
    if (obj.completed !== undefined && typeof obj.completed !== 'boolean') throw Error(`Invalid completed flag at ${path}`);
    const rowLink = obj.link !== undefined ? assertValidRowLink(obj.link, path) : undefined;

    commands.push({
      action: 'create-row',
      operation: deriveId('op', operation, `${path}:create-row`, 48),
      parentId: parentContext.parentId,
      rowId: sourceRowId,
      revision: 0,
      title,
      ...(rowLink !== undefined ? { link: rowLink } : {}),
      ...(obj.completed !== undefined ? { completed: obj.completed as boolean } : {}),
    });
    commands.push({
      action: 'promote-and-place',
      operation: deriveId('op', operation, `${path}:promote`, 48),
      placementOperation: deriveId('op', operation, `${path}:place`, 48),
      spaceId,
      parentId: parentContext.parentId,
      rowId: sourceRowId,
      revision: 1,
      childId: id,
    });
  } else {
    commands.push({
      action: 'create-and-place',
      operation: deriveId('op', operation, `${path}:create`, 48),
      placementOperation: deriveId('op', operation, `${path}:place`, 48),
      spaceId,
      id,
      kind,
      title,
    });
  }

  createdMeta.push({
    id,
    ...(ref ? { ref } : {}),
    kind,
    title,
    ...(parentContext ? { parentId: parentContext.parentId, sourceRowId } : {}),
  });

  let itemRevision = 1;
  if (obj.step !== undefined) {
    if (kind !== 'task') throw Error(`Only tasks support step rules (${path})`);
    const step = validateStep(obj.step);
    if (!step) throw Error('Omit step to create an unconditional task');
    commands.push({
      action: 'set-step',
      operation: deriveId('op', operation, `${path}:step`, 48),
      id,
      revision: itemRevision++,
      step,
    });
  }
  if (obj.requirements !== undefined) {
    if (kind !== 'task') throw Error(`Only tasks support requirements (${path})`);
    commands.push({
      action: 'set-requirements',
      operation: deriveId('op', operation, `${path}:req`, 48),
      id,
      revision: itemRevision++,
      requirements: normalizeRequirements(obj.requirements),
    });
  }

  if (obj.description !== undefined) {
    commands.push({
      action: 'set-description',
      operation: deriveId('op', operation, `${path}:desc`, 48),
      id,
      revision: itemRevision++,
      description: assertValidDescription(obj.description, path),
    });
  }

  if (obj.position !== undefined || obj.folded !== undefined || obj.bookmarked !== undefined) {
    if (obj.folded !== undefined && typeof obj.folded !== 'boolean') throw Error(`Invalid folded flag at ${path}`);
    if (obj.bookmarked !== undefined && typeof obj.bookmarked !== 'boolean') throw Error(`Invalid bookmarked flag at ${path}`);
    const position = obj.position !== undefined ? assertValidPosition(obj.position, path) : null;
    commands.push({
      action: 'update-placement',
      operation: deriveId('op', operation, `${path}:layout`, 48),
      spaceId,
      itemId: id,
      revision: 1,
      position,
      folded: (obj.folded ?? false) as boolean,
      bookmarked: (obj.bookmarked ?? false) as boolean,
    });
  }

  if (obj.dependsOn !== undefined) {
    if (kind !== 'task') throw Error(`Only tasks support dependsOn (${path})`);
    if (!Array.isArray(obj.dependsOn)) throw Error(`Expected dependsOn array at ${path}`);
    obj.dependsOn.forEach((dep, index) => {
      if (typeof dep !== 'string' || !dep.trim()) throw Error(`Invalid dependsOn entry at ${path}.dependsOn[${index}]`);
      pendingDeps.push({ taskId: id, dependsOnRef: dep.trim(), path: `${path}:dep:${index}` });
    });
  }

  if (obj.rows !== undefined) {
    if (kind !== 'task') throw Error(`Only tasks support rows (${path})`);
    if (!Array.isArray(obj.rows)) throw Error(`Expected rows array at ${path}`);
    obj.rows.forEach((rawRow, index) => {
      const row = validateInlineRowSpec(rawRow, `${path}.rows[${index}]`);
      const rowId = row.rowId ?? deriveId('row', operation, `${path}:row:${index}`);
      if (allocatedRowIds.has(rowId)) throw Error(`Duplicate row ID "${rowId}" in tree`);
      allocatedRowIds.add(rowId);
      commands.push({
        action: 'create-row',
        operation: deriveId('op', operation, `${path}:row:${index}`, 48),
        parentId: id,
        rowId,
        revision: 0,
        title: row.title,
        ...(row.link !== undefined ? { link: row.link } : {}),
        ...(row.completed !== undefined ? { completed: row.completed } : {}),
      });
    });
  }

  if (obj.children !== undefined) {
    if (kind !== 'task') throw Error(`Only tasks support children (${path})`);
    if (!Array.isArray(obj.children)) throw Error(`Expected children array at ${path}`);
    obj.children.forEach((rawChild, index) => {
      compileTreeNode(
        rawChild,
        `${path}.children[${index}]`,
        operation,
        spaceId,
        { parentId: id },
        commands,
        refs,
        allocatedItemIds,
        allocatedRowIds,
        pendingDeps,
        createdMeta,
      );
    });
  }

  return id;
}

export function createTree(store: PlanningStore, spaceRef: string, rawInput: unknown, canvasUrl?: string) {
  return store.writeBatch(() => createTreeInTransaction(store, spaceRef, rawInput, canvasUrl));
}

function createTreeInTransaction(store: PlanningStore, spaceRef: string, rawInput: unknown, canvasUrl?: string) {
  const base = normalizeCanvasUrl(canvasUrl);
  const input = assertObject(rawInput, 'create-tree');
  assertNoExtraKeys(input, ['operation', 'spaceId', 'spaceRevision', 'root', 'parentId', 'parentRevision', 'rows', 'children'], 'create-tree');

  const operation = validId(input.operation, 'operation');
  const space = resolveSpace(store, spaceRef);
  if (input.spaceId !== undefined && input.spaceId !== space.id) {
    throw Error(`Wrong workspace: expected "${space.id}"`);
  }

  const guards: CompiledPlan['guards'] = { itemGuards: new Map() };
  if (input.spaceRevision !== undefined) {
    guards.spaceRevision = assertNonNegativeRevision(input.spaceRevision, 'spaceRevision', 1);
  }

  const hasRoot = input.root !== undefined;
  const hasParent = input.parentId !== undefined;
  if (hasRoot === hasParent) {
    throw Error('Provide either "root" (for a new root tree) or "parentId" (to attach under an existing task)');
  }

  const commands: FixtureCommand[] = [];
  const refs = new Map<string, string>();
  const allocatedItemIds = new Set<string>();
  const allocatedRowIds = new Set<string>();
  const pendingDeps: { taskId: string; dependsOnRef: string; path: string }[] = [];
  const createdMeta: { id: string; ref?: string; kind: Item['kind']; title: string; parentId?: string; sourceRowId?: string }[] = [];

  let inspectRootId: string;
  if (hasRoot) {
    if (input.parentRevision !== undefined || input.rows !== undefined || input.children !== undefined) {
      throw Error('Use "rows" and "children" inside "root" when creating a new root tree');
    }
    inspectRootId = compileTreeNode(
      input.root, 'root', operation, space.id, null,
      commands, refs, allocatedItemIds, allocatedRowIds, pendingDeps, createdMeta,
    );
  } else {
    const parentId = validId(input.parentId, 'parentId');
    inspectRootId = parentId;
    if (input.parentRevision !== undefined) {
      guards.itemGuards.set(parentId, assertNonNegativeRevision(input.parentRevision, 'parentRevision', 1));
    }
    const rawRows = input.rows;
    const rawChildren = input.children;
    if (rawRows === undefined && rawChildren === undefined) {
      throw Error('Expected "rows" and/or "children" when attaching to an existing parentId');
    }
    if (rawRows !== undefined) {
      if (!Array.isArray(rawRows)) throw Error('Expected "rows" to be an array');
      rawRows.forEach((rawRow, index) => {
        const row = validateInlineRowSpec(rawRow, `rows[${index}]`);
        const rowId = row.rowId ?? deriveId('row', operation, `attach:row:${index}`);
        if (allocatedRowIds.has(rowId)) throw Error(`Duplicate row ID "${rowId}" in tree`);
        allocatedRowIds.add(rowId);
        commands.push({
          action: 'create-row',
          operation: deriveId('op', operation, `attach:row:${index}`, 48),
          parentId,
          rowId,
          revision: 0,
          title: row.title,
          ...(row.link !== undefined ? { link: row.link } : {}),
          ...(row.completed !== undefined ? { completed: row.completed } : {}),
        });
      });
    }
    if (rawChildren !== undefined) {
      if (!Array.isArray(rawChildren)) throw Error('Expected "children" to be an array');
      rawChildren.forEach((rawChild, index) => {
        compileTreeNode(
          rawChild, `children[${index}]`, operation, space.id, { parentId },
          commands, refs, allocatedItemIds, allocatedRowIds, pendingDeps, createdMeta,
        );
      });
    }
    if (!commands.length) throw Error('Expected at least one row or child to create');
  }

  for (const dep of pendingDeps) {
    const dependsOn = refs.get(dep.dependsOnRef) ?? validId(dep.dependsOnRef, `${dep.path}.dependsOn`);
    commands.push({
      action: 'add-dependency',
      operation: deriveId('op', operation, dep.path, 48),
      taskId: dep.taskId,
      dependsOn,
      revision: 0,
    });
  }

  const receipts = executeGuardedPlan(store, space, { commands, guards });
  const inspected = inspectTree(store, space.id, inspectRootId, base);

  return {
    space: inspected.space,
    spaceLink: inspected.spaceLink,
    operation,
    created: createdMeta.map(meta => ({
      ...meta,
      link: formatTaskLink(space.id, meta.id, meta.title, base),
    })),
    applied: receipts.length,
    tree: inspected.root!,
    links: inspected.links,
  };
}

export type UpdateTreeInput = {
  operation: string;
  spaceId?: string;
  spaceRevision?: number;
  rootId?: string;
  rootRevision?: number;
  operations: Record<string, unknown>[];
};

export function updateTree(store: PlanningStore, spaceRef: string, rawInput: unknown, canvasUrl?: string) {
  return store.writeBatch(() => updateTreeInTransaction(store, spaceRef, rawInput, canvasUrl));
}

function updateTreeInTransaction(store: PlanningStore, spaceRef: string, rawInput: unknown, canvasUrl?: string) {
  const base = normalizeCanvasUrl(canvasUrl);
  const input = assertObject(rawInput, 'update-tree');
  assertNoExtraKeys(input, ['operation', 'spaceId', 'spaceRevision', 'rootId', 'rootRevision', 'operations'], 'update-tree');

  const operation = validId(input.operation, 'operation');
  const space = resolveSpace(store, spaceRef);
  if (input.spaceId !== undefined && input.spaceId !== space.id) {
    throw Error(`Wrong workspace: expected "${space.id}"`);
  }

  const guards: CompiledPlan['guards'] = { itemGuards: new Map() };
  if (input.spaceRevision !== undefined) {
    guards.spaceRevision = assertNonNegativeRevision(input.spaceRevision, 'spaceRevision', 1);
  }
  const rootId = input.rootId !== undefined ? validId(input.rootId, 'rootId') : undefined;
  if (input.rootRevision !== undefined) {
    if (!rootId) throw Error('Specify "rootId" when using "rootRevision"');
    guards.itemGuards.set(rootId, assertNonNegativeRevision(input.rootRevision, 'rootRevision', 1));
  }

  if (!Array.isArray(input.operations) || !input.operations.length) {
    throw Error('Expected a non-empty "operations" array');
  }

  const commands: FixtureCommand[] = [];
  const refs = new Map<string, string>();
  const allocatedItemIds = new Set<string>();
  const allocatedRowIds = new Set<string>();
  const pendingDeps: { taskId: string; dependsOnRef: string; path: string }[] = [];
  const affectedItemIds = new Set<string>();
  if (rootId) affectedItemIds.add(rootId);

  const registerGuard = (itemId: string, revision: number) => {
    const existing = guards.itemGuards.get(itemId);
    if (existing !== undefined && existing !== revision) {
      throw Error(`Conflicting revision guards for item "${itemId}"`);
    }
    guards.itemGuards.set(itemId, revision);
  };

  input.operations.forEach((rawStep, index) => {
    const label = `operations[${index}]`;
    const step = assertObject(rawStep, label);
    const action = step.action;
    if (typeof action !== 'string' || !action.trim()) throw Error(`Missing action at ${label}`);
    assertNoLaunchAction(action);

    const stepOp = step.operation !== undefined
      ? validId(step.operation, `${label}.operation`)
      : deriveId('op', operation, `step:${index}`, 48);

    switch (action) {
      case 'create-and-place': {
        assertNoExtraKeys(
          step,
          ['action', 'operation', 'placementOperation', 'spaceId', 'id', 'ref', 'kind', 'title', 'description'],
          label,
        );
        if (step.spaceId !== undefined && step.spaceId !== space.id) throw Error(`Wrong workspace at ${label}`);
        const kind: Item['kind'] = step.kind === undefined ? 'task' : step.kind as Item['kind'];
        if (kind !== 'task' && kind !== 'idea') throw Error(`Invalid kind at ${label}`);
        const title = assertNonEmptyTitle(step.title, label);
        const id = step.id !== undefined ? validId(step.id, `${label}.id`) : deriveId('item', operation, `step:${index}`);
        if (allocatedItemIds.has(id)) throw Error(`Duplicate item ID "${id}" in update-tree`);
        allocatedItemIds.add(id);
        if (step.ref !== undefined) {
          if (typeof step.ref !== 'string' || !step.ref.trim()) throw Error(`Invalid ref at ${label}`);
          const ref = step.ref.trim();
          if (refs.has(ref)) throw Error(`Duplicate node ref "${ref}" in update-tree`);
          refs.set(ref, id);
        }
        const placementOperation = step.placementOperation !== undefined
          ? validId(step.placementOperation, `${label}.placementOperation`)
          : deriveId('op', operation, `step:${index}:place`, 48);
        commands.push({
          action: 'create-and-place',
          operation: stepOp,
          placementOperation,
          spaceId: space.id,
          id,
          kind,
          title,
          ...(step.description !== undefined ? { description: assertValidDescription(step.description, label) } : {}),
        });
        affectedItemIds.add(id);
        break;
      }
      case 'reparent': {
        assertNoExtraKeys(step, ['action', 'operation', 'id', 'revision', 'parentId', 'parentRevision', 'rowId'], label);
        const id = validId(step.id, `${label}.id`);
        const revision = assertNonNegativeRevision(step.revision, `${label}.revision`, 1);
        const parentId = typeof step.parentId === 'string' && refs.has(step.parentId)
          ? refs.get(step.parentId)! : validId(step.parentId, `${label}.parentId`);
        const parentRevision = step.parentRevision !== undefined
          ? assertNonNegativeRevision(step.parentRevision, `${label}.parentRevision`, 1)
          : undefined;
        const rowId = step.rowId !== undefined
          ? validId(step.rowId, `${label}.rowId`)
          : deriveId('row', operation, `step:${index}:row`);
        if (allocatedRowIds.has(rowId)) throw Error(`Duplicate row ID "${rowId}" in update-tree`);
        allocatedRowIds.add(rowId);
        commands.push({
          action: 'reparent',
          operation: stepOp,
          id,
          revision,
          parentId,
          rowId,
          ...(parentRevision !== undefined ? { parentRevision } : {}),
        });
        affectedItemIds.add(parentId);
        affectedItemIds.add(id);
        break;
      }
      case 'rename': {
        assertNoExtraKeys(step, ['action', 'operation', 'id', 'revision', 'title'], label);
        const id = validId(step.id, `${label}.id`);
        const revision = assertNonNegativeRevision(step.revision, `${label}.revision`, 1);
        const title = assertNonEmptyTitle(step.title, label);
        commands.push({ action: 'rename', operation: stepOp, id, revision, title });
        affectedItemIds.add(id);
        break;
      }
      case 'promote': {
        assertNoExtraKeys(step, ['action', 'operation', 'id', 'revision'], label);
        const id = validId(step.id, `${label}.id`);
        const revision = assertNonNegativeRevision(step.revision, `${label}.revision`, 1);
        commands.push({ action: 'promote', operation: stepOp, id, revision });
        affectedItemIds.add(id);
        break;
      }
      case 'set-step': {
        assertNoExtraKeys(step, ['action', 'operation', 'id', 'revision', 'step'], label);
        const id = validId(step.id, `${label}.id`);
        const revision = assertNonNegativeRevision(step.revision, `${label}.revision`, 1);
        commands.push({ action: 'set-step', operation: stepOp, id, revision, step: validateStep(step.step) });
        affectedItemIds.add(id);
        break;
      }
      case 'set-container': {
        assertNoExtraKeys(step, ['action', 'operation', 'id', 'revision', 'containerOnly'], label);
        const id = validId(step.id, `${label}.id`);
        const revision = assertNonNegativeRevision(step.revision, `${label}.revision`, 1);
        if (typeof step.containerOnly !== 'boolean') throw Error('set-container: containerOnly must be a boolean');
        commands.push({ action: 'set-container', operation: stepOp, id, revision, containerOnly: step.containerOnly });
        affectedItemIds.add(id);
        break;
      }
      case 'set-requirements': {
        assertNoExtraKeys(step, ['action', 'operation', 'id', 'revision', 'requirements'], label);
        const id = validId(step.id, `${label}.id`);
        const revision = assertNonNegativeRevision(step.revision, `${label}.revision`, 1);
        commands.push({ action: 'set-requirements', operation: stepOp, id, revision, requirements: normalizeRequirements(step.requirements) });
        affectedItemIds.add(id);
        break;
      }
      case 'set-description': {
        assertNoExtraKeys(step, ['action', 'operation', 'id', 'revision', 'description'], label);
        const id = validId(step.id, `${label}.id`);
        const revision = assertNonNegativeRevision(step.revision, `${label}.revision`, 1);
        commands.push({
          action: 'set-description',
          operation: stepOp,
          id,
          revision,
          description: assertValidDescription(step.description, label),
        });
        affectedItemIds.add(id);
        break;
      }
      case 'create-row': {
        assertNoExtraKeys(step, ['action', 'operation', 'parentId', 'parentRevision', 'rowId', 'title', 'link', 'completed'], label);
        const parentId = validId(step.parentId, `${label}.parentId`);
        if (step.parentRevision !== undefined) {
          registerGuard(parentId, assertNonNegativeRevision(step.parentRevision, `${label}.parentRevision`, 1));
        }
        const rowId = step.rowId !== undefined ? validId(step.rowId, `${label}.rowId`) : deriveId('row', operation, `step:${index}`);
        if (allocatedRowIds.has(rowId)) throw Error(`Duplicate row ID "${rowId}" in update-tree`);
        allocatedRowIds.add(rowId);
        const title = assertNonEmptyTitle(step.title, label);
        if (step.completed !== undefined && typeof step.completed !== 'boolean') throw Error(`Invalid completed flag at ${label}`);
        const rowLink = step.link !== undefined ? assertValidRowLink(step.link, label) : undefined;
        commands.push({
          action: 'create-row',
          operation: stepOp,
          parentId,
          rowId,
          revision: 0,
          title,
          ...(rowLink !== undefined ? { link: rowLink } : {}),
          ...(step.completed !== undefined ? { completed: step.completed as boolean } : {}),
        });
        affectedItemIds.add(parentId);
        break;
      }
      case 'delete-row': {
        assertNoExtraKeys(step, ['action', 'operation', 'parentId', 'rowId', 'revision'], label);
        const parentId = validId(step.parentId, `${label}.parentId`);
        const rowId = validId(step.rowId, `${label}.rowId`);
        const revision = assertNonNegativeRevision(step.revision, `${label}.revision`, 1);
        commands.push({ action: 'delete-row', operation: stepOp, parentId, rowId, revision });
        affectedItemIds.add(parentId);
        break;
      }
      case 'edit-row': {
        assertNoExtraKeys(step, ['action', 'operation', 'parentId', 'rowId', 'revision', 'title', 'link', 'completed'], label);
        const parentId = validId(step.parentId, `${label}.parentId`);
        const rowId = validId(step.rowId, `${label}.rowId`);
        const revision = assertNonNegativeRevision(step.revision, `${label}.revision`, 1);
        if (step.title === undefined && step.link === undefined && step.completed === undefined) {
          throw Error(`Expected at least one of title, link or completed at ${label}`);
        }
        if (step.title !== undefined) assertNonEmptyTitle(step.title, label);
        if (step.completed !== undefined && typeof step.completed !== 'boolean') throw Error(`Invalid completed flag at ${label}`);
        const rowLink = step.link !== undefined ? assertValidRowLink(step.link, label) : undefined;
        commands.push({
          action: 'edit-row',
          operation: stepOp,
          parentId,
          rowId,
          revision,
          ...(step.title !== undefined ? { title: step.title as string } : {}),
          ...(rowLink !== undefined ? { link: rowLink } : {}),
          ...(step.completed !== undefined ? { completed: step.completed as boolean } : {}),
        });
        affectedItemIds.add(parentId);
        break;
      }
      case 'promote-and-place': {
        assertNoExtraKeys(step, ['action', 'operation', 'placementOperation', 'spaceId', 'parentId', 'rowId', 'revision', 'childId'], label);
        if (step.spaceId !== undefined && step.spaceId !== space.id) throw Error(`Wrong workspace at ${label}`);
        const parentId = validId(step.parentId, `${label}.parentId`);
        const rowId = validId(step.rowId, `${label}.rowId`);
        const revision = assertNonNegativeRevision(step.revision, `${label}.revision`, 1);
        const childId = step.childId !== undefined ? validId(step.childId, `${label}.childId`) : deriveId('item', operation, `step:${index}:child`);
        const placementOperation = step.placementOperation !== undefined
          ? validId(step.placementOperation, `${label}.placementOperation`)
          : deriveId('op', operation, `step:${index}:place`, 48);
        commands.push({
          action: 'promote-and-place',
          operation: stepOp,
          placementOperation,
          spaceId: space.id,
          parentId,
          rowId,
          revision,
          childId,
        });
        affectedItemIds.add(parentId);
        affectedItemIds.add(childId);
        break;
      }
      case 'add-child': {
        assertNoExtraKeys(
          step,
          ['action', 'parentId', 'parentRevision', 'id', 'ref', 'rowId', 'title', 'link', 'completed',
            'step', 'requirements', 'description', 'bookmarked', 'folded', 'position', 'dependsOn', 'rows', 'children'],
          label,
        );
        const parentId = validId(step.parentId, `${label}.parentId`);
        if (step.parentRevision !== undefined) {
          registerGuard(parentId, assertNonNegativeRevision(step.parentRevision, `${label}.parentRevision`, 1));
        }
        const { action: _action, parentId: _parentId, parentRevision: _parentRevision, ...childNode } = step;
        const createdMeta: { id: string; ref?: string; kind: Item['kind']; title: string; parentId?: string; sourceRowId?: string }[] = [];
        compileTreeNode(
          childNode, `step:${index}`, operation, space.id, { parentId },
          commands, refs, allocatedItemIds, allocatedRowIds, pendingDeps, createdMeta,
        );
        affectedItemIds.add(parentId);
        for (const item of createdMeta) affectedItemIds.add(item.id);
        break;
      }
      case 'add-dependency':
      case 'remove-dependency': {
        assertNoExtraKeys(step, ['action', 'operation', 'taskId', 'dependsOn', 'revision'], label);
        const taskId = typeof step.taskId === 'string' && refs.has(step.taskId)
          ? refs.get(step.taskId)! : validId(step.taskId, `${label}.taskId`);
        const dependsOn = typeof step.dependsOn === 'string' && refs.has(step.dependsOn)
          ? refs.get(step.dependsOn)! : validId(step.dependsOn, `${label}.dependsOn`);
        const minRev = action === 'add-dependency' ? 0 : 1;
        const revision = assertNonNegativeRevision(step.revision, `${label}.revision`, minRev);
        commands.push({ action, operation: stepOp, taskId, dependsOn, revision });
        affectedItemIds.add(taskId);
        affectedItemIds.add(dependsOn);
        break;
      }
      case 'update-placement': {
        assertNoExtraKeys(step, ['action', 'operation', 'spaceId', 'itemId', 'revision', 'position', 'folded', 'bookmarked'], label);
        if (step.spaceId !== undefined && step.spaceId !== space.id) throw Error(`Wrong workspace at ${label}`);
        const itemId = validId(step.itemId, `${label}.itemId`);
        const revision = assertNonNegativeRevision(step.revision, `${label}.revision`, 1);
        if (typeof step.folded !== 'boolean' || typeof step.bookmarked !== 'boolean') {
          throw Error(`Invalid layout flags at ${label}`);
        }
        const position = assertValidPosition(step.position, label);
        const layout: Layout = { position, folded: step.folded, bookmarked: step.bookmarked };
        commands.push({ action: 'update-placement', operation: stepOp, spaceId: space.id, itemId, revision, ...layout });
        affectedItemIds.add(itemId);
        break;
      }
      case 'add-placement':
      case 'remove-placement': {
        assertNoExtraKeys(step, ['action', 'operation', 'spaceId', 'itemId', 'revision'], label);
        if (step.spaceId !== undefined && step.spaceId !== space.id) throw Error(`Wrong workspace at ${label}`);
        const itemId = validId(step.itemId, `${label}.itemId`);
        const minRev = action === 'add-placement' ? 0 : 1;
        const revision = assertNonNegativeRevision(step.revision, `${label}.revision`, minRev);
        commands.push({ action, operation: stepOp, spaceId: space.id, itemId, revision });
        if (action === 'add-placement') affectedItemIds.add(itemId);
        break;
      }
      default:
        throw Error(`Unsupported update-tree action "${action}" at ${label}`);
    }
  });

  for (const dep of pendingDeps) {
    const dependsOn = refs.get(dep.dependsOnRef) ?? validId(dep.dependsOnRef, `${dep.path}.dependsOn`);
    commands.push({
      action: 'add-dependency',
      operation: deriveId('op', operation, dep.path, 48),
      taskId: dep.taskId,
      dependsOn,
      revision: 0,
    });
  }

  const receipts = executeGuardedPlan(store, space, { commands, guards });
  const freshView = store.view(space.id)!;
  const links = [...affectedItemIds]
    .map(id => freshView.entries.find(e => e.item.id === id))
    .filter((entry): entry is SpaceEntry => Boolean(entry))
    .map(entry => formatTaskLink(space.id, entry.item.id, entry.item.title, base));

  const tree = rootId && freshView.entries.some(e => e.item.id === rootId)
    ? inspectTree(store, space.id, rootId, base).root
    : undefined;

  return {
    space: freshView.space,
    spaceLink: formatSpaceLink(freshView.space, base),
    operation,
    applied: receipts.length,
    receipts,
    links,
    ...(tree ? { tree } : {}),
  };
}
