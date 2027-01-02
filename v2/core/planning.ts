import { addImage, editImage, imageReferenced, readImages, spaceImages, storageError, ImageFiles, type AddImage, type ImageEdit, type ImageReceipt, type StoredBytes, type TaskImage, type Upload } from './images.js';
import { readSaved, saveText, spaceSaved, type SaveText, type SavedSummary } from './saved.js';
import { readHandled, type Handled } from './handled.js';
import { RoundLog } from '../rounds/journal.js';
import { RunIndex } from '../procedures/history.js';
import { assertStepEditable, assertStepReport, decideStep, projectSteps, stepAskedAt, hasNewSkip, settleSkips, registerRun, validateStep, type StepRule, type StepState } from './step.js';
import { applyOrder, readOrders, targetKey, validateOrders, type OrderCommand, type DeliveryStep } from './delivery-order.js';
import { deliveryResolver } from './delivery-steps.js';
import { llpResolver, type LlpReference } from './llp.js';
import { applyNpmRequirement, readNpmRequirements, hasNpmLinks, type NpmCommand, type NpmEvidence } from './npm-requirements.js';
import { coordinatorSnapshot, guardReport, reportRoot } from './report-owner.js';
import { CanvasRegistry } from './canvas-registry.js';
import { validateProposal, validateScope, type TreeProposal, type Proposal } from './proposal.js';
import { ensureEventTimes, hasEventTimes } from './event-time.js';
import { description, validateLink, type Description } from './description.js';
import { applyPrRequirement, readPrEvents, readPrRequirements, type PrCommand } from './pr-requirements.js';
import { deliveries, type Delivery } from './pr-delivery.js';
import { projectPrNodes } from './pr-graph.js';
import type { Followed } from '../follow/store.js';
import type { PrLink } from './pr-requirements.js';
import * as graph from './graph-attention.js';
import { automaticReports, prepareCompletions, writeCompletions } from './settlement.js';
import { asksOperator, parentProgress } from './parent-progress.js';
import { effectiveStage, inFinishedRun, isFinished } from './completion.js';
import { asking, asks, operatorDelivery, type Ask } from './asks.js';
import { templateTrees } from '../procedures/templates.js';
import { homes, taskEvents, type Span } from './activity-feed.js';
import { markDone, readyDismissed, readyKey, reasonDone, undoDone, type InboxKey, type Reason } from './inbox.js';
import { audit, report, recent, type Update } from './progress.js';
import { requirements } from './requirements.js';
import { createHash } from 'node:crypto';
import { closeSync, openSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite';
import { visibleTaskIds } from './visibility.js';
import * as dispatch from './dispatch.js';
import { provesEditSafe, validateGraph, type DependencyEdge, type GraphEdit } from '../graph/index.js';

export class PlanningGraphError extends Error {}

export type Item = {
  description?: Description;
  requirements?: string[];
  containerOnly?: boolean;
  step?: StepRule;
  id: string; kind: 'idea' | 'task'; title: string; revision: number;
  parentId?: string; sourceRowId?: string; link?: string | null; completed?: boolean;
};
export type InlineRow = {
  rowId: string; parentId: string; position: number; revision: number;
  title: string; link: string | null; completed: boolean; promoted: boolean; childId?: string;
};
export type RowPromotion = { row: InlineRow; child: Item };
// GitHub accounts. Comments by `own` are history, not news. PRs by either list
// are internal to this space's rounds. Neither grants access to anything.
// The first of `reviewBots` is asked for reviews. A decision counts only from one of them.
export type SpaceLogins = { own?: string[]; internal?: string[]; reviewBots?: string[] };
export const isInternal = (space: Pick<Space, 'logins'> | undefined, author: string) =>
  [...(space?.logins?.own ?? []), ...(space?.logins?.internal ?? [])].includes(author.toLowerCase());
export type Space = { logins?: SpaceLogins; parentSpaceId?: string; repositories?: string[]; id: string; title: string; revision: number };
export type Position = { x: number; y: number };
export type Layout = { position: Position | null; folded: boolean; bookmarked: boolean };
type PlacementKey = { spaceId: string; itemId: string };
export type Placement = PlacementKey & Layout & { revision: number };
export type RemovedPlacement = PlacementKey & { revision: number; removed: true };
export type Dependency = DependencyEdge & { revision: number; removed?: never };
export type RemovedDependency = DependencyEdge & { revision: number; removed: true };
type SpaceEntry = {
  repeatableId?: string;
  // Display only. A saved workflow's source tree with no work recorded on it.
  template?: 'root' | 'step';
  // `owner` is the placed task that lists this run as a row.
  run?: { startedAt: string; machine?: string; repo?: string; number?: number; owner?: string };
  reviewSubject?: {trackingTaskId:string; runId:string; head:string; terminal:boolean; superseded:boolean};
  workflowRun?: boolean;
  stepState?: StepState;
  missingDependency?: boolean;
  deliverySteps?: DeliveryStep[];
  completion?: import('./completion.js').Completion;
  llps?: LlpReference[];
  missingLlps?: string[];
  updates?: Update[];
  delivery?: Delivery;
  npmLinks?: NpmEvidence[];
  images?: TaskImage[];
  saved?: SavedSummary;
  /** All that a task inside a folded one shows of its state. */
  foldedState?: { stage?: import('./completion.js').Completion['stage']; ready?: boolean; asks?: Ask[] };
  // From the host's full planning data, folded tasks included. The canvas
  // reads these and never works them out. @ref LLP 0023#which-tasks-get-start
  startable?: boolean;
  getsStart?: boolean;
  unmetPrerequisites?: number;
  /** Everything before it is done and no work is reported. The card and the inbox read it. */
  ready?: boolean;
  /** What Ledger observed that needs the operator, from the host. @ref LLP 0014#reasons */
  observed?: { why: string; at: number; url?: string };
  /** Attempts of dispatched starts on this task, from the host. @ref LLP 0026#the-base-lead */
  start?: import('./dispatch-text.js').StartState;
  childrenProgress?: { templates?: number; ready?: boolean; verified: number; skipped?: number; total: number; incomplete?: boolean; inherited?: Update['stage'] | 'Skipped' };
  item: Item;
  placement: Placement;
  rows?: InlineRow[];
  dependencyIds?: string[];
  dependencyRevisions?: Record<string, number>;
};
export type StartPrepare = {
  observe?: (links: PrLink[]) => Followed[];
  runs?: (view: SpaceView) => void;
  templates?: (view: SpaceView) => void;
};
export type AgentSelections = { revision: number; itemIds: string[] };
export type AgentSelection = { revision: number; itemId: string | null };
export type WorkerActivity = { id: string; run: string; until: number; model?: string; machine?: string };
export type SpaceView = { issueNodes?: (import('../follow/issues.js').IssueLink & {taskIds:string[]})[]; workers?: WorkerActivity[]; space: Space; entries: SpaceEntry[]; prNodes?: import('./pr-graph.js').PrNode[] };

// `saves` counts the revisions of one edit session that an entry stands for.
export type ActivityEntry = { sequence: number; itemId: string; revision: number; saves?: number } & (
  | { action: 'set-description' }
  | { action: 'set-container' | 'set-step' }
  | { action: 'set-requirements' }
  | { action: 'create' | 'rename' | 'promote'; kind: Item['kind']; title: string }
  | { action: 'reparent'; parentId: string; rowId: string }
  | { action: 'create-row' | 'edit-row' | 'delete-row'; rowId: string; title: string; completed: boolean }
  | { action: 'promote-row'; rowId: string; childId: string }
  | { action: 'add-dependency' | 'remove-dependency'; dependsOn: string }
);
export type ActivityQuery = { before?: number; limit?: number };
export type ActivityPage = { entries: ActivityEntry[]; nextBefore?: number };

export type ItemCommand = { operation: string; id: string } & (
  | { action: 'create'; kind: Item['kind']; title: string; description?: Description }
  | { action: 'set-description'; revision: number; description: Description }
  | { action: 'set-step'; revision: number; step: StepRule | null }
  | { action: 'set-container'; revision: number; containerOnly: boolean }
  | { action: 'set-requirements'; revision: number; requirements: string[] }
  | { action: 'rename'; revision: number; title: string }
  | { action: 'promote'; revision: number }
  | { action: 'reparent'; revision: number; parentId: string; rowId: string; parentRevision?: number }
);
export type SpaceCommand = { logins?: SpaceLogins; parentSpaceId?: string | null; repositories?: string[]; operation: string; spaceId: string; title: string } & (
  | { action: 'create-space' }
  | { action: 'rename-space'; revision: number }
);
type PlacementEdit = { operation: string; revision: number } & PlacementKey;
export type PlacementCommand = PlacementEdit & (
  // Use revision 0 for a new pair, or the removal revision to re-add it.
  | { action: 'add-placement' }
  // Supply the full layout. A null position leaves placement to the canvas.
  | ({ action: 'update-placement' } & Layout)
  | { action: 'remove-placement' }
);
type RowEdit = { operation: string; parentId: string; rowId: string; revision: number };
type RowFields = { title: string; link: string | null; completed: boolean };
export type RowCommand = RowEdit & (
  | ({ action: 'create-row'; title: string } & Partial<Omit<RowFields, 'title'>>)
  | { action: 'delete-row' }
  | ({ action: 'edit-row' } & Partial<RowFields>)
  | { action: 'promote-row'; childId: string }
);
export type DependencyCommand = DependencyEdge & { operation: string; revision: number } & (
  | { action: 'add-dependency' }
  | { action: 'remove-dependency' }
);
export type Command = ItemCommand | SpaceCommand | PlacementCommand | RowCommand | DependencyCommand;
type Result = Item | Space | Placement | RemovedPlacement | InlineRow | RowPromotion | Dependency | RemovedDependency;

function canonical(input: Command): Command {
  const { operation, action } = input;
  let command: Command;
  switch (action) {
    case 'create': command = { operation, id: input.id, action, kind: input.kind, title: input.title,
      ...(input.description === undefined ? {} : { description: description(input.description) }) }; break;
    case 'set-description':
      command = { operation, id: input.id, action, revision: input.revision, description: description(input.description) };
      break;
    case 'set-step':
      command = { operation, id: input.id, action, revision: input.revision, step: validateStep(input.step) };
      break;
    case 'set-container':
      if (typeof input.containerOnly !== 'boolean') throw Error('set-container: containerOnly must be a boolean');
      command = { operation, id: input.id, action, revision: input.revision, containerOnly: input.containerOnly };
      break;
    case 'set-requirements':
      command = { operation, id: input.id, action, revision: input.revision, requirements: requirements(input.requirements) };
      break;
    case 'rename': command = { operation, id: input.id, action, revision: input.revision, title: input.title }; break;
    case 'promote': command = { operation, id: input.id, action, revision: input.revision }; break;
    case 'reparent':
      command = {
        operation, id: input.id, action, revision: input.revision, parentId: input.parentId, rowId: input.rowId,
        ...(input.parentRevision === undefined ? {} : { parentRevision: input.parentRevision }),
      };
      break;
    case 'create-space': command = { operation, spaceId: input.spaceId, action, title: input.title }; break;
    case 'rename-space':
      command = { operation, spaceId: input.spaceId, action, revision: input.revision, title: input.title };
      break;
    case 'add-placement':
    case 'remove-placement':
      command = { operation, spaceId: input.spaceId, itemId: input.itemId, action, revision: input.revision };
      break;
    case 'update-placement':
      command = {
        operation, spaceId: input.spaceId, itemId: input.itemId, action, revision: input.revision,
        position: canonicalPosition(input.position), folded: input.folded, bookmarked: input.bookmarked,
      };
      if (typeof command.folded !== 'boolean' || typeof command.bookmarked !== 'boolean') {
        throw Error('Invalid layout flags');
      }
      break;
    case 'create-row':
      command = {
        operation, action, parentId: input.parentId, rowId: input.rowId, revision: input.revision,
        title: input.title, link: input.link === undefined ? null : input.link,
        completed: input.completed === undefined ? false : input.completed,
      };
      break;
    case 'delete-row':
      command = { operation, action, parentId: input.parentId, rowId: input.rowId, revision: input.revision };
      break;
    case 'edit-row':
      command = {
        operation, action, parentId: input.parentId, rowId: input.rowId, revision: input.revision,
        title: input.title, link: input.link, completed: input.completed,
      };
      break;
    case 'promote-row':
      command = { operation, action, parentId: input.parentId, rowId: input.rowId, revision: input.revision, childId: input.childId };
      break;
    case 'add-dependency':
    case 'remove-dependency':
      command = { operation, action, taskId: input.taskId, dependsOn: input.dependsOn, revision: input.revision };
      break;
    default: throw Error('Invalid action');
  }
  if ((input.action === 'create-space' || input.action === 'rename-space') && input.repositories !== undefined) {
    const repos = input.repositories;
    if (!Array.isArray(repos) || repos.length > 64 || repos.some(r => typeof r !== 'string' ||
        !/^[a-zA-Z0-9][a-zA-Z0-9._-]*\/[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(r))) throw Error('Invalid repositories: expected up to 64 owner/name strings');
    (command as SpaceCommand).repositories = [...new Set(repos)];
  }
  if ((input.action === 'create-space' || input.action === 'rename-space') && input.parentSpaceId !== undefined) {
    const parent = input.parentSpaceId;
    if (parent !== null && (typeof parent !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(parent)))
      throw Error('Invalid ID: parentSpaceId');
    (command as SpaceCommand).parentSpaceId = parent;
  }
  if ((input.action === 'create-space' || input.action === 'rename-space') && input.logins !== undefined)
    (command as SpaceCommand).logins = parseLogins(input.logins);
  const extra = Object.keys(input).find(key => !Object.hasOwn(command, key));
  if (extra !== undefined) throw Error('Unexpected field' + (/^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(extra) ? ': ' + extra : ''));
  for (const [key, value] of Object.entries(command)) {
    if (['operation','id','spaceId','itemId','parentId','rowId','childId','taskId','dependsOn'].includes(key) &&
        (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(value))) throw Error('Invalid ID: ' + key);
  }
  if ('title' in command && !(action === 'edit-row' && command.title === undefined) && (typeof command.title !== 'string' ||
      !command.title.trim() || /[\uD800-\uDFFF]/u.test(command.title) || command.title.includes('\0'))) throw Error('Invalid title');
  if ('link' in command && command.link !== undefined && command.link !== null) {
    validateLink(command.link);
  }
  if ('completed' in command && command.completed !== undefined && typeof command.completed !== 'boolean') {
    throw Error('Invalid completion');
  }
  if (command.action === 'create' && command.kind !== 'idea' && command.kind !== 'task') throw Error('Invalid kind');
  const firstRevision = action === 'add-placement' || action === 'create-row' || action === 'add-dependency' ? 0 : 1;
  if ('revision' in command && (!Number.isSafeInteger(command.revision) || command.revision < firstRevision)) {
    throw Error('Invalid revision: expected an integer >= ' + firstRevision);
  }
  if ('parentRevision' in command && command.parentRevision !== undefined &&
      (!Number.isSafeInteger(command.parentRevision) || command.parentRevision < 1)) {
    throw Error('Invalid revision');
  }
  return command;
}

function parseLogins(input: unknown): SpaceLogins {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.entries(input).some(([key, list]) => !['own', 'internal', 'reviewBots'].includes(key) || !Array.isArray(list) || list.length > 64 ||
        list.some(login => typeof login !== 'string' || !/^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,38})$/.test(login))))
    throw Error('Invalid logins: expected up to 64 GitHub logins in own, internal or reviewBots');
  return Object.fromEntries(Object.entries(input as Record<string, string[]>)
    .map(([key, list]) => [key, [...new Set(list.map(login => login.toLowerCase()))]]));
}

function canonicalPosition(position: Position | null): Position | null {
  if (position === null) return null;
  if (typeof position !== 'object' || !position) throw Error('Invalid position');
  const { x, y } = position;
  if (!Number.isFinite(x) || !Number.isFinite(y) || Object.keys(position).some(key => key !== 'x' && key !== 'y')) {
    throw Error('Invalid position');
  }
  return { x: x === 0 ? 0 : x, y: y === 0 ? 0 : y };
}

function activityFromRow(row: Record<string, SQLOutputValue>): ActivityEntry {
  const event = {
    sequence: row.sequence as number,
    itemId: row.itemId as string,
    revision: row.revision as number,
  };
  const { action } = row;
  switch (action) {
    case 'set-description':
    case 'set-step': case 'set-container': case 'set-requirements': return { ...event, action };
    case 'create':
    case 'rename':
    case 'promote':
      return { ...event, action, kind: row.kind as Item['kind'], title: row.title as string };
    case 'reparent':
      return { ...event, action, parentId: row.parentId as string, rowId: row.targetRowId as string };
    case 'create-row':
    case 'delete-row':
    case 'edit-row':
      return { ...event, action, rowId: row.rowId as string, title: row.title as string, completed: row.completed === 1 };
    case 'promote-row':
      return { ...event, action, rowId: row.rowId as string, childId: row.childId as string };
    case 'add-dependency':
    case 'remove-dependency':
      return { ...event, action, dependsOn: row.dependsOn as string };
    default: throw Error('Unexpected activity action');
  }
}

function placementFromRow(row: Record<string, SQLOutputValue>): Placement {
  return {
    spaceId: row.spaceId as string,
    itemId: row.itemId as string,
    revision: row.revision as number,
    position: row.x === null ? null : { x: row.x as number, y: row.y as number },
    folded: row.folded === 1,
    bookmarked: row.bookmarked === 1,
  };
}

function inlineRowFromRow(row: Record<string, SQLOutputValue>): InlineRow {
  return {
    rowId: row.rowId as string,
    parentId: row.parentId as string,
    position: row.position as number,
    revision: row.rowRevision as number,
    title: row.rowTitle as string,
    link: row.link as string | null,
    completed: row.completed === 1,
    promoted: row.promoted === 1,
    ...(row.childId === null ? {} : { childId: row.childId as string }),
  };
}

function itemFromRow(row: Record<string, SQLOutputValue>): Item {
  return {
    id: row.itemId as string,
    kind: row.kind as Item['kind'],
    title: row.title as string,
    revision: row.itemRevision as number,
    ...(row.description == null ? {} : { description: JSON.parse(String(row.description)) as Description }),
    ...(row.step == null ? {} : { step: JSON.parse(String(row.step)) as StepRule }),
    ...(row.containerOnly == null ? {} : { containerOnly: row.containerOnly === 1 }),
    ...(row.requirements == null ? {} : { requirements: requirements(JSON.parse(String(row.requirements))) }),
    ...(row.originId === null ? {} : { link: row.originLink as string | null, completed: row.originCompleted === 1 }),
    ...(row.originParentId === null ? {} : { parentId: row.originParentId as string, sourceRowId: row.originId as string }),
  };
}

// Like requirements, descriptions live in the existing SQLite item event stream.
// Older fixtures have no matching event and retain their original item shape.
const descriptionColumn = `(SELECT json_extract(e.result, '$.description') FROM events e
  WHERE e.item=i.id AND e.space IS NULL AND e.rowId IS NULL AND e.dependsOn IS NULL
    AND json_extract(e.request, '$.action') IN ('create','set-description')
  ORDER BY e.revision DESC LIMIT 1) AS description`;

const stepColumn = `(SELECT json_extract(e.result, '$.step') FROM events e
  WHERE e.item=i.id AND e.space IS NULL AND e.rowId IS NULL AND e.dependsOn IS NULL
    AND json_extract(e.request, '$.action')='set-step'
  ORDER BY e.revision DESC LIMIT 1) AS step`;

const containerColumn = `(SELECT json_extract(e.result, '$.containerOnly') FROM events e
  WHERE e.item=i.id AND e.space IS NULL AND e.rowId IS NULL AND e.dependsOn IS NULL
    AND json_extract(e.request, '$.action')='set-container'
  ORDER BY e.revision DESC LIMIT 1) AS containerOnly`;

// The canvas saves while the operator types. Each save is a full event, and its
// operation names the edit session: typing-UUID-N. Lists show a run of saves
// from one session once, as its last save.
const typingSession = (row: string) => `CASE WHEN ${row}.operation LIKE 'typing-%' THEN substr(${row}.operation, 1, 43) END`;
const itemEvent = (row: string) => `${row}.space IS NULL AND ${row}.rowId IS NULL AND ${row}.dependsOn IS NULL`;

// The columns above ask for the last event of one action. Most tasks never had
// that event, so without this index each read walks the whole history of the
// task, and every save while typing makes it longer. The expression is exactly
// the one in those columns. Earlier programs use and maintain the index too.
const actionIndex = `CREATE INDEX IF NOT EXISTS item_event_action ON events(item, json_extract(request, '$.action'), revision)
  WHERE space IS NULL AND rowId IS NULL AND dependsOn IS NULL`;

const fixtureVersion = 4;
const busyTimeout = 'PRAGMA busy_timeout = 500';

// Synthetic planning fixtures only. No binding to the installed Ledger home.
export class PlanningStore {
  readonly #db: DatabaseSync;
  // SQLite's data_version when the full graph check last passed. It changes when
  // any other connection commits, so then the graph is unknown again.
  #graphValid?: number;
  // An in-memory plan keeps no files.
  readonly #files?: ImageFiles;

  static create(file: string) {
    closeSync(openSync(file, 'wx', 0o600));
    return new PlanningStore(file, true);
  }

  static openReadOnly(file: string) { return new PlanningStore(file, false, true); }

  static open(file: string) {
    const probe = new DatabaseSync(file, { readOnly: true });
    try {
      probe.exec(busyTimeout);
      PlanningStore.#verify(probe);
    } finally {
      probe.close();
    }
    return new PlanningStore(file, false);
  }

  // Internal trusted fixture access. Read commands use a read-only connection
  // so a continuation lookup cannot provision a database or change its mode.
  static withSnapshot<T>(file: string, write: boolean, run: (db: DatabaseSync) => T): T {
    const store = write ? PlanningStore.open(file) : PlanningStore.openReadOnly(file);
    try {
      return store.#transaction(() => run(store.#db), write ? 'write' : 'read');
    } finally {
      store.close();
    }
  }

  static memory() { return new PlanningStore(':memory:', true); }

  static #verify(db: DatabaseSync) {
    if (db.prepare('PRAGMA application_id').get()?.application_id !== 0x4c563250 ||
        db.prepare('PRAGMA user_version').get()?.user_version !== fixtureVersion)
      throw Error('Expected a v2 planning fixture');
  }

  private constructor(file: string, create: boolean, readOnly = false) {
    this.#db = new DatabaseSync(file, { readOnly, enableForeignKeyConstraints: true });
    if (file !== ':memory:') this.#files = new ImageFiles(join(dirname(file), 'images'));
    try {
      this.#db.exec(busyTimeout);
      if (!create) PlanningStore.#verify(this.#db);
      if (readOnly) return;
      if (file !== ':memory:' &&
          this.#db.prepare('PRAGMA journal_mode=WAL').get()?.journal_mode !== 'wal')
        throw Error('Planning fixtures require SQLite WAL on local disk');
      this.#db.exec('PRAGMA synchronous=FULL');
      this.#db.function('ledger_review_writer', () => 1);
      // An older program lacks this or gives a lower number, and cannot overwrite a round in the present order.
      this.#db.function('ledger_round_order', () => 3);
      if (!create) {
        const index = this.runIndex();
        if (!index.exists() && index.exists('repeatable_records')) this.#transaction(() => {
          if (index.exists()) return;
          // Runs from before conditional steps may predate the membership index.
          const hasTasks=index.exists('workflow_run_tasks');
          for (const row of this.#db.prepare("SELECT operator,id,body FROM repeatable_records WHERE kind='run'").all()) {
            if (!hasTasks || !this.#db.prepare('SELECT 1 FROM workflow_run_tasks WHERE run=?').get(row.id))
              registerRun(this.#db, String(row.operator), JSON.parse(String(row.body)));
          }
          index.migrate();
        });
        if (index.needsMachineIndex()) this.#transaction(() => index.migrateMachines());
        return;
      }
      this.#transaction(() => {
        this.#db.exec(`
          PRAGMA application_id = 0x4c563250;
          PRAGMA user_version = ${fixtureVersion};
          CREATE TABLE items (
            id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL, revision INTEGER NOT NULL
          ) STRICT;
          CREATE TABLE spaces (
            id TEXT PRIMARY KEY, title TEXT NOT NULL, revision INTEGER NOT NULL
          ) STRICT;
          CREATE TABLE placements (
            spaceId TEXT NOT NULL REFERENCES spaces(id),
            itemId TEXT NOT NULL REFERENCES items(id),
            revision INTEGER NOT NULL, x REAL, y REAL,
            folded INTEGER NOT NULL CHECK (folded IN (0, 1)),
            bookmarked INTEGER NOT NULL CHECK (bookmarked IN (0, 1)),
            removed INTEGER NOT NULL CHECK (removed IN (0, 1)),
            PRIMARY KEY (spaceId, itemId),
            CHECK ((x IS NULL) = (y IS NULL)),
            CHECK (removed = 0 OR (x IS NULL AND folded = 0 AND bookmarked = 0))
          ) STRICT;
          CREATE TABLE inline_rows (
            id TEXT PRIMARY KEY, parentId TEXT NOT NULL REFERENCES items(id),
            position INTEGER NOT NULL, revision INTEGER NOT NULL,
            title TEXT NOT NULL, link TEXT, completed INTEGER NOT NULL CHECK (completed IN (0, 1)),
            childId TEXT UNIQUE REFERENCES items(id),
            UNIQUE (parentId, position), UNIQUE (parentId, id),
            CHECK (parentId != childId)
          ) STRICT;
          CREATE TABLE dependencies (
            taskId TEXT NOT NULL REFERENCES items(id),
            dependsOn TEXT NOT NULL REFERENCES items(id),
            revision INTEGER NOT NULL, removed INTEGER NOT NULL CHECK (removed IN (0, 1)),
            PRIMARY KEY (taskId, dependsOn)
          ) STRICT;
          CREATE TABLE events (
            sequence INTEGER PRIMARY KEY, operation TEXT UNIQUE NOT NULL,
            item TEXT REFERENCES items(id), space TEXT REFERENCES spaces(id),
            rowId TEXT, dependsOn TEXT, revision INTEGER NOT NULL,
            request TEXT NOT NULL, result TEXT NOT NULL, at INTEGER,
            CHECK (item IS NOT NULL OR space IS NOT NULL),
            CHECK (rowId IS NULL OR (space IS NULL AND item IS NOT NULL)),
            CHECK (dependsOn IS NULL OR (space IS NULL AND rowId IS NULL AND item IS NOT NULL)),
            FOREIGN KEY (space, item) REFERENCES placements(spaceId, itemId),
            FOREIGN KEY (item, rowId) REFERENCES inline_rows(parentId, id),
            FOREIGN KEY (item, dependsOn) REFERENCES dependencies(taskId, dependsOn)
          ) STRICT;
          CREATE UNIQUE INDEX item_event_revision ON events(item, revision)
            WHERE space IS NULL AND rowId IS NULL AND dependsOn IS NULL;
          CREATE UNIQUE INDEX row_event_revision ON events(rowId, revision) WHERE rowId IS NOT NULL;
          CREATE UNIQUE INDEX dependency_event_revision ON events(item, dependsOn, revision) WHERE dependsOn IS NOT NULL;
          CREATE UNIQUE INDEX space_event_revision ON events(space, revision) WHERE item IS NULL;
          CREATE UNIQUE INDEX placement_event_revision ON events(space, item, revision)
            WHERE space IS NOT NULL AND item IS NOT NULL;
        `);
      });
    } catch (error) {
      this.close();
      throw error;
    }
  }

  #inTransaction = false;
  readonly #reportLocks = new Map<string, DatabaseSync>();

  // Append-only workflow records share the transaction that creates a run.
  // Scope every query to the authenticated operator. No definition or run
  // metadata is part of an ordinary board or cross-operator task read.
  // Board refreshes only need the current source markers, never whole trees.
  roundLog() { return new RoundLog(this.#db); }
  runIndex() { return new RunIndex(this.#db); }
  workflowEntries(space: string, roots: string[], observe?: (links: PrLink[]) => Followed[]) {
    return this.#view(space, false, observe, 'all', roots)?.entries ?? [];
  }

  /** The source task of each saved workflow, for one operator or for all. */
  workflowSources(operator: string | undefined, space: string) {
    const sources = new Map<string, string>();
    if (!this.#db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='repeatable_records'").get()) return sources;
    const rows = this.#db.prepare(`SELECT owner, json_extract(body,'$.sourceId') AS source
      FROM repeatable_records WHERE rowid IN (
        SELECT max(rowid) FROM repeatable_records WHERE (? IS NULL OR operator=?) AND kind='version' GROUP BY operator, owner
      ) AND json_extract(body,'$.spaceId')=? AND json_extract(body,'$.retired') IS NOT TRUE`).all(operator ?? null,operator ?? null,space);
    for (const row of rows) if (typeof row.source === 'string') sources.set(row.source, String(row.owner));
    return sources;
  }

  workflowRecords(operator: string, kind: 'version' | 'run' | 'receipt' | 'draft' | 'dismissed', owner?: string) {
    if (!this.#db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='repeatable_records'").get()) return [];
    const select = 'SELECT body FROM repeatable_records WHERE operator=? AND kind=?';
    if (kind === 'version' && owner === undefined)
      return this.#db.prepare(select + ' AND rowid IN (SELECT max(rowid) FROM repeatable_records WHERE operator=? AND kind=? GROUP BY owner) ORDER BY rowid')
        .all(operator,kind,operator,kind).map(row => row.body as string);
    const args = owner === undefined ? [operator, kind] : [operator, kind, owner];
    return this.#db.prepare(select + (owner === undefined ? '' : ' AND owner=?') + ' ORDER BY rowid')
      .all(...args).map(row => row.body as string);
  }

  // A draft belongs to an existing definition. Only one candidate is live.
  setWorkflowDraft(operator: string, owner: string, draft?: import('../procedures/types.js').Proposal) {
    if (!this.#inTransaction) throw Error('Expected workflow transaction');
    this.#db.prepare("DELETE FROM repeatable_records WHERE operator=? AND kind='draft' AND owner=?").run(operator, owner);
    if (draft) this.#db.prepare("INSERT INTO repeatable_records VALUES(?,'draft',?,?,?)")
      .run(operator, owner, draft.digest, JSON.stringify(draft));
  }

  appendWorkflow(operator: string, kind: 'version' | 'run' | 'receipt' | 'dismissed', owner: string, id: string, value: unknown) {
    if (!this.#inTransaction) throw Error('Expected workflow transaction');
    this.#db.exec(`CREATE TABLE IF NOT EXISTS repeatable_records(
      operator TEXT NOT NULL, kind TEXT NOT NULL, owner TEXT NOT NULL, id TEXT NOT NULL, body TEXT NOT NULL,
      PRIMARY KEY(operator,kind,owner,id)) STRICT`);
    this.#db.prepare('INSERT INTO repeatable_records VALUES(?,?,?,?,?)').run(operator, kind, owner, id, JSON.stringify(value));
    if (kind === 'run') {
      const run = value as import('../procedures/types.js').Run;
      registerRun(this.#db, operator, run);
      this.runIndex().insert(operator, run);
    }
  }

  // Checkpoints share the planning transaction with approved task creation.
  roundCheckpoint(scope: string, next?: string): string | undefined {
    if (next !== undefined) {
      if (!this.#inTransaction) throw Error('Round updates require a planning batch');
      this.#db.exec('CREATE TABLE IF NOT EXISTS on_call_rounds(scope TEXT PRIMARY KEY, body TEXT NOT NULL) STRICT');
      this.#db.prepare('INSERT OR REPLACE INTO on_call_rounds VALUES(?,?)').run(scope, next);
      return;
    }
    if (!this.#db.prepare("SELECT 1 FROM sqlite_schema WHERE name='on_call_rounds'").get()) return;
    return this.#db.prepare('SELECT body FROM on_call_rounds WHERE scope=?').get(scope)?.body as string | undefined;
  }

  // Reserve the writer before checking guards. Keep the original command
  // receipts so retries (including previously committed prefixes) still replay.
  writeBatch<T>(execute: () => T extends PromiseLike<unknown> ? never : T): T {
    return this.#transaction(() => {
      const result = execute();
      if (typeof (result as PromiseLike<unknown> | null)?.then === 'function') {
        throw Error('Expected a synchronous batch');
      }
      return result;
    });
  }

  // Run the real writer, including guards and receipts, in a rollback-only transaction.
  preview<T>(execute: () => T) {
    return this.#transaction(() => {
      const result = execute();
      if (typeof (result as PromiseLike<unknown> | null)?.then === 'function') throw Error('Expected synchronous preview');
      return { dryRun: true, result };
    }, 'preview');
  }

  #transaction<T>(execute: () => T, mode: 'read' | 'write' | 'preview' = 'write'): T {
    const nested = this.#inTransaction;
    if (nested && mode === 'read') return execute();
    // A nested command can write multiple rows before failing. Preserve its
    // atomicity even if the batch callback catches the error.
    this.#db.exec(nested ? 'SAVEPOINT command' : mode === 'read' ? 'BEGIN' : 'BEGIN IMMEDIATE');
    this.#inTransaction = true;
    const graphValid = this.#graphValid;
    try {
      const result = execute();
      if (!nested && mode === 'write') this.runIndex().flush(this);
      if (mode === 'preview') {
        this.#graphValid = graphValid;
        this.#db.exec(nested ? 'ROLLBACK TO command; RELEASE command' : 'ROLLBACK');
      }
      else this.#db.exec(nested ? 'RELEASE command' : 'COMMIT');
      return result;
    } catch (error) {
      // The check may have passed only because of what is now rolled back.
      this.#graphValid = graphValid;
      try {
        this.#db.exec(nested ? 'ROLLBACK TO command; RELEASE command' : 'ROLLBACK');
      } catch { // SQLite may already have rolled back.
      }
      throw error;
    } finally {
      this.#inTransaction = nested;
      if (!nested) {
        for (const lock of this.#reportLocks.values()) lock.close();
        this.#reportLocks.clear();
      }
    }
  }

  prReceipt(operation:string, spaceId:string, taskId:string) {
    if (!this.#db.prepare("SELECT 1 FROM sqlite_schema WHERE name='pr_events'").get()) return;
    const row=this.#db.prepare("SELECT result FROM pr_events WHERE operation=? AND taskId=? AND json_extract(request,'$.spaceId')=? AND edge!='handoff'").get(operation,taskId,spaceId);
    if(row) return JSON.parse(String(row.result)) as import('./pr-requirements.js').PrLink;
  }

  applyDeliveryOrder(command: OrderCommand) {
    return this.#transaction(() => applyOrder(this.#db, command));
  }

  get imageFiles() {
    if (!this.#files) throw Error('Image storage unavailable');
    return this.#files;
  }

  // Bytes and record appear together. The write lock keeps another process
  // from adopting these bytes while a failed save takes them back.
  addImage(input: AddImage, upload: Upload, permit?: (file: StoredBytes) => void): ImageReceipt {
    let fresh: string | undefined;
    try {
      const file = upload.finish();
      return this.#transaction(() => {
        permit?.(file);
        return addImage(this.#db, input, file, () => { if (upload.keep(file.sha256)) fresh = file.sha256; });
      });
    } catch (error) {
      const orphan = fresh;
      if (orphan) this.#transaction(() => {
        if (!imageReferenced(this.#db, orphan)) rmSync(this.imageFiles.path(orphan), { force: true });
      });
      throw storageError(error);
    } finally {
      upload.discard();
    }
  }

  editImage(input: ImageEdit) { return this.#transaction(() => editImage(this.#db, input)); }

  readImages(spaceId: string, taskId: string) {
    return this.#transaction(() => readImages(this.#db, spaceId, taskId), 'read');
  }

  saveText(input: SaveText) { return this.#transaction(() => saveText(this.#db, input)); }

  readSaved(spaceId: string, taskId: string, history: boolean | number = false) {
    return this.#transaction(() => readSaved(this.#db, spaceId, taskId, history), 'read');
  }

  applyNpmRequirement(command: NpmCommand) {
    return this.#transaction(() => {
      const result = applyNpmRequirement(this.#db, command);
      this.runIndex().dirty(command.taskId);
      validateOrders(this.#db);
      graph.reconcileEdits(this.#db, null, id => this.#gates(id));
      return result;
    });
  }

  readNpmRequirements(spaceId: string, taskId: string) {
    return this.#transaction(() => readNpmRequirements(this.#db, spaceId, taskId), 'read');
  }

  applyPrRequirement(command: PrCommand, verify?: Parameters<typeof applyPrRequirement>[2]) {
    return this.#transaction(() => {
      const receipt = applyPrRequirement(this.#db, command, verify);
      this.runIndex().dirty(command.taskId);
      validateOrders(this.#db);
      graph.reconcileEdits(this.#db, null, id => this.#gates(id));
      return receipt;
    });
  }

  // Read task-scoped evidence in one snapshot, including folded reports.
  // A shared placement never grants access to an unplaced parent.
  handoffSnapshot(spaceId: string, taskId: string, observe?: (links: PrLink[]) => Followed[]) {
    return this.#transaction(() => {
      const pr = readPrRequirements(this.#db, spaceId, taskId);
      const npmLinks = readNpmRequirements(this.#db, spaceId, taskId);
      const { images } = readImages(this.#db, spaceId, taskId);
      const task = this.get(taskId)!;
      const placed = (id: string) => {
        const placement = this.getPlacement(spaceId, id);
        return placement && !('removed' in placement) ? this.get(id) : undefined;
      };
      const parent = task.parentId ? placed(task.parentId) : undefined;
      const entries = this.#view(spaceId, false, observe, 'all')!.entries;
      const { completion, deliverySteps, stepState } = entries.find(e => e.item.id === taskId)!;
      const parentStage = parent && entries.find(e => e.item.id === parent.id)?.completion?.stage;
      const references = llpResolver(id => id === task.parentId ? parent : placed(id));
      const reports = recent(this.#db, spaceId, new Set(parent ? [taskId, parent.id] : [taskId]));
      function summary(item: Item) {
        const report = reports.get(item.id)?.[0];
        return { taskId: item.id, title: item.title, stage: report?.stage ?? 'Planned', reportRevision: report?.revision ?? 0 };
      }
      return { spaceId, ...summary(task), ...references(task), report: reports.get(taskId)?.[0] ?? null,
        completion, ...(task.step && {step: task.step}), ...(stepState && {stepState}), ...(deliverySteps && {deliverySteps}), parent: parent ? { ...summary(parent), stage: parentStage ?? summary(parent).stage } : null,
        acceptanceCriteria: task.description?.acceptanceCriteria, ...(images.length && { images }), pr, npmLinks };
    }, 'read');
  }

  readPrRequirements(spaceId: string, taskId?: string) {
    return this.#transaction(() => readPrRequirements(this.#db, spaceId, taskId), 'read');
  }

  apply(input: ItemCommand): Item;
  apply(input: SpaceCommand): Space;
  apply(input: Exclude<PlacementCommand, { action: 'remove-placement' }>): Placement;
  apply(input: Extract<PlacementCommand, { action: 'remove-placement' }>): RemovedPlacement;
  apply(input: PlacementCommand): Placement | RemovedPlacement;
  apply(input: Extract<RowCommand, { action: 'promote-row' }>): RowPromotion;
  apply(input: Extract<RowCommand, { action: 'delete-row' }>): InlineRow & { deleted: true };
  apply(input: Exclude<RowCommand, { action: 'promote-row' }>): InlineRow;
  apply(input: RowCommand): InlineRow | RowPromotion;
  apply(input: Extract<DependencyCommand, { action: 'add-dependency' }>): Dependency;
  apply(input: Extract<DependencyCommand, { action: 'remove-dependency' }>): RemovedDependency;
  apply(input: DependencyCommand): Dependency | RemovedDependency;
  apply(input: Command): Result;
  apply(input: Command): Result {
    const command = canonical(input);
    return this.#transaction(() => this.#record(command));
  }

  get canvases() { return new CanvasRegistry(this.#db, Date.now, id => this.#archived(id)); }

  #checkProposal(p: Proposal | TreeProposal, replay: boolean) {
    let selection;
    try { selection = this.canvases.read(p.canvasNumber); }
    catch { throw Error('Stale revision for proposal'); }
    const placement = this.getPlacement(p.spaceId, p.taskId);
    const task = this.get(p.taskId);
    if (selection.identity !== p.canvasIdentity || selection.spaceId !== p.spaceId ||
        selection.revision !== p.selectionRevision || !selection.itemIds.includes(p.taskId) ||
        this.listSpaces().find(space => space.id === p.spaceId)?.revision !== p.spaceRevision ||
        !placement || 'removed' in placement || placement.revision !== p.placementRevision ||
        task?.kind !== 'task' || (!replay && task.revision !== p.itemRevision)) {
      throw Error('Stale revision for proposal');
    }
  }

  #treeGuard?: (command: Command) => void;

  // A receipt covers the whole tree, including its guards. Never reuse an
  // individual command receipt as evidence for a new signed batch.
  applyTreeProposal(p: TreeProposal, execute: () => void) {
    return this.writeBatch(() => {
      validateScope(p);
      const digest = createHash('sha256').update(JSON.stringify(p)).digest('hex');
      this.#db.exec('CREATE TABLE IF NOT EXISTS tree_receipts (operation TEXT PRIMARY KEY, digest TEXT NOT NULL, created TEXT NOT NULL) STRICT');
      const prior = this.#db.prepare('SELECT digest,created FROM tree_receipts WHERE operation=?').get(p.operation);
      this.#checkProposal(p, !!prior);
      if (prior) {
        if (prior.digest !== digest) throw Error('Operation reused with different inputs');
        return { operation: p.operation, created: JSON.parse(String(prior.created)) as string[] };
      }
      if (this.#db.prepare('SELECT 1 FROM events WHERE operation=?').get('proposal-' + p.operation))
        throw Error('Operation reused with different inputs');
      const created = new Set<string>();
      const check = (id: string) => {
        const seen = new Set<string>();
        while (id !== p.taskId) {
          if (seen.has(id)) throw Error('Outside selected subtree');
          seen.add(id);
          const placement = this.getPlacement(p.spaceId, id);
          const parent = this.get(id)?.parentId;
          if (!placement || 'removed' in placement || !parent) throw Error('Outside selected subtree');
          id = parent;
        }
      };
      // Guard resolved IDs after compilation, including nested refs and
      // dependency aliases. Check both sides of each edge.
      this.#treeGuard = command => {
        switch (command.action) {
          case 'rename': case 'set-description': case 'set-step': case 'set-container': case 'set-requirements': return check(command.id);
          case 'create-row': case 'edit-row': case 'delete-row': return check(command.parentId);
          case 'reparent':
            if (command.id === p.taskId) break;
            check(command.id);
            return check(command.parentId);
          case 'promote-row':
            check(command.parentId);
            created.add(command.childId);
            return;
          case 'add-dependency': case 'remove-dependency':
            check(command.taskId);
            return check(command.dependsOn);
          case 'add-placement':
            if (command.spaceId === p.spaceId && created.has(command.itemId) && command.revision === 0) return;
            break;
          case 'update-placement':
            if (command.spaceId === p.spaceId && command.itemId !== p.taskId) return check(command.itemId);
        }
        throw Error('Outside selected subtree');
      };
      try { execute(); } finally { this.#treeGuard = undefined; }
      this.#db.prepare('INSERT INTO tree_receipts VALUES (?,?,?)').run(p.operation, digest, JSON.stringify([...created]));
      return { operation: p.operation, created: [...created] };
    });
  }

  applyProposal(input: Proposal) {
    return this.writeBatch(() => {
      const p = validateProposal(input);
      const operation = 'proposal-' + p.operation;
      if (this.#db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='tree_receipts'").get() &&
          this.#db.prepare('SELECT 1 FROM tree_receipts WHERE operation=?').get(p.operation))
        throw Error('Operation reused with different inputs');
      this.#checkProposal(p, !!this.#db.prepare('SELECT 1 FROM events WHERE operation=?').get(operation));
      const digest = createHash('sha256').update(JSON.stringify(p)).digest('hex');
      const rowId = 'row-' + p.operation;
      this.#record(canonical(p.kind === 'rename'
        ? { action: 'rename', operation, id: p.taskId, revision: p.itemRevision, title: p.title }
        : { action: 'create-row', operation, parentId: p.taskId, rowId, revision: 0, title: p.title }), digest);
      if (p.kind === 'child') {
        this.promoteAndPlace({ action: 'promote-row', operation: operation + '-promote',
          parentId: p.taskId, rowId, revision: 1, childId: 'child-' + p.operation },
        p.spaceId, operation + '-place');
      }
      return { operation: p.operation };
    });
  }

  arrange(operation: string, spaceId: string, moves: Omit<Placement, 'spaceId'>[]) {
    if (!Array.isArray(moves) || !moves.length) throw Error('Expected placements');
    const seen = new Set<string>();
    const commands = moves.map((move, index) => {
      if (seen.has(move.itemId)) throw Error('Duplicate placement');
      seen.add(move.itemId);
      return canonical({ ...move, action: 'update-placement', spaceId,
        operation: index ? createHash('sha256').update(operation + ':' + index).digest('hex') : operation });
    });
    // Bind every receipt to the full drawing without storing N copies of it.
    const batch = createHash('sha256').update(JSON.stringify(commands)).digest('hex');
    return this.#transaction(() => commands.map(command => this.#record(command, batch)));
  }

  createAndPlace(input: Extract<ItemCommand, { action: 'create' }>, spaceId: string, placementOperation: string): Item {
    const creation = canonical(input);
    if (creation.action !== 'create') throw Error('Expected creation');
    return this.#applyAndPlace(creation, creation.id, spaceId, placementOperation) as Item;
  }

  promoteAndPlace(input: Extract<RowCommand, { action: 'promote-row' }>, spaceId: string, placementOperation: string): RowPromotion {
    const promotion = canonical(input);
    if (promotion.action !== 'promote-row') throw Error('Expected promotion');
    return this.#applyAndPlace(promotion, promotion.childId, spaceId, placementOperation) as RowPromotion;
  }

  #applyAndPlace(
    command: Extract<ItemCommand, { action: 'create' }> | Extract<RowCommand, { action: 'promote-row' }>,
    itemId: string,
    spaceId: string,
    placementOperation: string,
  ): Result {
    const placement = canonical({
      action: 'add-placement', operation: placementOperation, itemId, spaceId, revision: 0,
    });
    return this.#transaction(() => {
      const result = this.#record(command, placement);
      this.#record(placement, command);
      return result;
    });
  }

  #record(command: Command, paired?: Command | string): Result {
    // Both receipts bind the complete pair so a retry cannot change the destination
    // or reuse a standalone create or promotion to place an existing item.
    const request = JSON.stringify(paired ? { ...command, paired } : command);
    const { operation } = command;
    const prior = this.#db.prepare('SELECT request, result FROM events WHERE operation=?').get(operation);
    this.#treeGuard?.(command);
    if (prior) {
      if (this.#treeGuard || prior.request !== request) throw Error('Operation reused with different inputs');
      return JSON.parse(String(prior.result)) as Result;
    }
    if ('spaceId' in command && this.#archived(command.spaceId)) throw Error('Space removed');
    let item: string | null = null;
    let space: string | null = null;
    let rowId: string | null = null;
    let dependsOn: string | null = null;
    let result: Result;
    if ('id' in command) {
      item = command.id;
      result = this.#applyItem(command);
    } else if ('itemId' in command) {
      item = command.itemId;
      space = command.spaceId;
      result = this.#applyPlacement(command);
    } else if ('rowId' in command) {
      item = command.parentId;
      rowId = command.rowId;
      result = this.#applyRow(command);
    } else if ('taskId' in command) {
      item = command.taskId;
      dependsOn = command.dependsOn;
      result = this.#applyDependency(command);
    } else {
      space = command.spaceId;
      result = this.#applySpace(command);
    }
    ensureEventTimes(this.#db, 'events');
    // On the first edit, under its write lock, so opening an older store changes nothing.
    this.#db.exec(actionIndex);
    this.#db.prepare('INSERT INTO events(operation,item,space,rowId,dependsOn,revision,request,result,at) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(operation, item, space, rowId, dependsOn, 'row' in result ? result.row.revision : result.revision,
        request, JSON.stringify(result), Date.now());
    if (['add-dependency','add-placement','reparent','promote-row'].includes(command.action))
      validateOrders(this.#db);
    if (['add-dependency','remove-dependency','remove-placement','add-placement','reparent',
        'create-row','delete-row','promote-row','set-step','set-container','set-requirements'].includes(command.action))
      graph.reconcileEdits(this.#db, space, id => this.#gates(id));
    return result;
  }

  #applyItem(command: ItemCommand): Item {
    const { id } = command;
    const before = this.get(id);
    if (command.action === 'create') {
      if (before) throw Error('Item already exists');
      const item = { id, kind: command.kind, title: command.title, revision: 1,
        ...(command.description ? { description: command.description } : {}) };
      this.#db.prepare('INSERT INTO items VALUES (?,?,?,?)').run(id, item.kind, item.title, item.revision);
      return item;
    }
    if (!before) throw Error('Unknown item');
    if (before.revision !== command.revision) throw Error('Stale revision');
    if (command.action === 'promote' && before.kind !== 'idea') throw Error('Expected an idea');
    if (command.action === 'reparent') return this.#reparentItem(before, command);
    const item = { ...before, revision: before.revision + 1 };
    if (command.action === 'rename') item.title = command.title;
    else if (command.action === 'set-description') item.description = command.description;
    else if (command.action === 'set-step') {
      if (before.kind !== 'task') throw Error('Expected a task');
      assertStepEditable(this.#db, id);
      if (command.step) item.step = command.step;
      else delete item.step;
    } else if (command.action === 'set-container') {
      if (before.kind !== 'task') throw Error('Expected a task');
      item.containerOnly = command.containerOnly;
    } else if (command.action === 'set-requirements') {
      if (before.kind !== 'task') throw Error('Expected a task');
      item.requirements = command.requirements;
    } else {
      // An idea's rows join the graph without a check, as before. The next
      // graph edit must check the whole graph again.
      if (before.kind !== 'task') this.#graphValid = undefined;
      item.kind = 'task';
    }
    this.#db.prepare('UPDATE items SET kind=?, title=?, revision=? WHERE id=?')
      .run(item.kind, item.title, item.revision, id);
    return item;
  }

  #hasDetachedRows(): boolean {
    return Boolean(this.#db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='detached_rows'").get());
  }

  #isDetachedRow(rowId: string): boolean {
    return this.#hasDetachedRows() &&
      Boolean(this.#db.prepare('SELECT 1 FROM detached_rows WHERE rowId=?').get(rowId));
  }

  #detachRow(rowId: string) {
    this.#db.exec('CREATE TABLE IF NOT EXISTS detached_rows (rowId TEXT PRIMARY KEY REFERENCES inline_rows(id)) STRICT');
    this.#db.prepare('INSERT INTO detached_rows (rowId) VALUES (?)').run(rowId);
  }

  #reparentItem(before: Item, command: Extract<ItemCommand, { action: 'reparent' }>): Item {
    const { id, parentId, rowId, parentRevision } = command;
    if (before.kind !== 'task') throw Error('Expected a task');
    const parent = this.get(parentId);
    if (parent?.kind !== 'task') throw Error('Expected a parent task');
    if (parentRevision !== undefined && parent.revision !== parentRevision) throw Error('Stale revision');
    if (parentId === id) {
      throw new PlanningGraphError(`Invalid planning graph. Parent cycle: ${id}:parent -> ${id}:parent [parent]`);
    }
    if (reportRoot(this.#db, id) !== reportRoot(this.#db, parentId))
      throw Error('Cannot move tasks across report ownership boundaries');
    if (before.parentId === parentId) throw Error('Task already has this parent');
    if (this.#db.prepare('SELECT 1 FROM inline_rows WHERE id=?').get(rowId)) throw Error('Row already exists');

    let link: string | null = null;
    let completed = 0;
    const oldRow = this.#db.prepare('SELECT id, link, completed FROM inline_rows WHERE childId=?').get(id);
    if (oldRow) {
      link = oldRow.link as string | null;
      completed = oldRow.completed as number;
      this.#db.prepare('UPDATE inline_rows SET childId=NULL WHERE id=?').run(oldRow.id as string);
      this.#detachRow(oldRow.id as string);
    }

    this.#db.prepare(`
      INSERT INTO inline_rows (id, parentId, position, revision, title, link, completed, childId)
      SELECT ?, ?, COALESCE(MAX(position), 0) + 1, 1, ?, ?, ?, ?
      FROM inline_rows WHERE parentId=?
    `).run(rowId, parentId, before.title, link, completed, id, parentId);

    const revision = before.revision + 1;
    this.#db.prepare('UPDATE items SET revision=? WHERE id=?').run(revision, id);
    this.#validateGraph({ kind: 'moved', taskId: id, parentId });
    return { ...before, revision, parentId, sourceRowId: rowId, link, completed: completed === 1 };
  }

  // @ref LLP 0013 — the last space event already holds its metadata. Legacy
  // receipts without a parent remain roots, including in read-only stores.
  #spaceMetadata(id: string): Pick<Space, 'repositories' | 'parentSpaceId' | 'logins'> {
    const row = this.#db.prepare(
      'SELECT result FROM events WHERE space=? AND item IS NULL ORDER BY revision DESC LIMIT 1'
    ).get(id);
    if (!row) return {};
    const { repositories, parentSpaceId, logins } = JSON.parse(String(row.result)) as Space;
    return { ...(repositories?.length && { repositories }), ...(parentSpaceId && { parentSpaceId }), ...(logins && { logins }) };
  }

  #checkSpaceParent(id: string, parent: string) {
    const seen = new Set([id]);
    const exists = this.#db.prepare('SELECT 1 FROM spaces WHERE id=?');
    let cursor: string | undefined = parent;
    while (cursor) {
      if (seen.has(cursor)) throw Error('A space cannot have itself or a descendant as parent');
      if (!exists.get(cursor) || this.#archived(cursor)) throw Error('Parent space is missing or removed');
      seen.add(cursor);
      cursor = this.#spaceMetadata(cursor).parentSpaceId;
    }
  }

  #applySpace(command: SpaceCommand): Space {
    const { spaceId: id, title } = command;
    const before = this.#db.prepare('SELECT revision FROM spaces WHERE id=?').get(id);
    if (command.action === 'create-space') {
      if (before) throw Error('Space already exists');
    } else {
      if (!before) throw Error('Unknown space');
      if (before.revision !== command.revision) throw Error('Stale revision');
    }
    const prior = this.#spaceMetadata(id);
    const repositories = command.repositories ?? prior.repositories;
    const parentSpaceId = command.parentSpaceId === undefined ? prior.parentSpaceId : command.parentSpaceId;
    if (parentSpaceId && parentSpaceId !== prior.parentSpaceId) this.#checkSpaceParent(id, parentSpaceId);
    // Lists left out of an edit keep their value. An empty list clears one.
    const logins = Object.fromEntries(Object.entries({ ...prior.logins, ...command.logins }).filter(([, list]) => list.length));
    const revision = command.action === 'create-space' ? 1 : command.revision + 1;
    if (command.action === 'create-space') this.#db.prepare('INSERT INTO spaces VALUES (?,?,1)').run(id, title);
    else this.#db.prepare('UPDATE spaces SET title=?, revision=? WHERE id=?').run(title, revision, id);
    return { id, title, revision, ...(repositories?.length && { repositories }), ...(parentSpaceId && { parentSpaceId }),
      ...(Object.keys(logins).length && { logins }) };
  }

  #applyPlacement(command: PlacementCommand): Placement | RemovedPlacement {
    const { spaceId, itemId } = command;
    const before = this.getPlacement(spaceId, itemId);
    if ((before?.revision ?? 0) !== command.revision) throw Error('Stale revision');
    const revision = command.revision + 1;
    if (command.action === 'add-placement') {
      if (before && !('removed' in before)) throw Error('Placement already exists');
      if (!this.#db.prepare('SELECT 1 FROM spaces WHERE id=?').get(spaceId)) throw Error('Unknown space');
      if (!this.get(itemId)) throw Error('Unknown item');
      this.#db.prepare(`
        INSERT INTO placements VALUES (?,?,?,NULL,NULL,0,0,0)
        ON CONFLICT (spaceId, itemId) DO UPDATE SET revision=excluded.revision, removed=0
      `).run(spaceId, itemId, revision);
      return { spaceId, itemId, revision, position: null, folded: false, bookmarked: false };
    }
    if (!before || 'removed' in before) throw Error('Unknown placement');
    if (command.action === 'remove-placement') {
      this.#db.prepare(`
        UPDATE placements SET revision=?, x=NULL, y=NULL, folded=0, bookmarked=0, removed=1
        WHERE spaceId=? AND itemId=?
      `).run(revision, spaceId, itemId);
      return { spaceId, itemId, revision, removed: true };
    }
    const { position, folded, bookmarked } = command;
    this.#db.prepare(`
      UPDATE placements SET revision=?, x=?, y=?, folded=?, bookmarked=? WHERE spaceId=? AND itemId=?
    `).run(revision, position?.x ?? null, position?.y ?? null, Number(folded), Number(bookmarked), spaceId, itemId);
    return { spaceId, itemId, revision, position, folded, bookmarked };
  }

  #applyRow(command: RowCommand): InlineRow | (InlineRow & { deleted: true }) | RowPromotion {
    const { parentId, rowId } = command;
    if (this.get(parentId)?.kind !== 'task') throw Error('Expected a parent task');
    const stored = this.#db.prepare(`
      SELECT id AS rowId, parentId, position, revision AS rowRevision, title AS rowTitle,
             link, completed, childId, childId IS NOT NULL AS promoted
      FROM inline_rows WHERE id=?
    `).get(rowId);
    if (command.action === 'create-row') {
      if ((stored?.rowRevision ?? 0) !== command.revision) throw Error('Stale revision');
      if (stored) throw Error('Row already exists');
      const { title, link = null, completed = false } = command;
      const inserted = this.#db.prepare(`
        INSERT INTO inline_rows (id, parentId, position, revision, title, link, completed)
        SELECT ?, ?, COALESCE(MAX(position), 0) + 1, 1, ?, ?, ?
        FROM inline_rows WHERE parentId=?
        RETURNING position
      `).get(rowId, parentId, title, link, Number(completed), parentId);
      return { rowId, parentId, position: inserted!.position as number, revision: 1, title, link, completed, promoted: false };
    }
    if (!stored || stored.parentId !== parentId || this.#isDetachedRow(rowId)) throw Error('Unknown row');
    const before = inlineRowFromRow(stored);
    if (before.revision !== command.revision) throw Error('Stale revision');
    if (before.promoted) throw Error(command.action === 'promote-row' ? 'Row already promoted' :
      `${command.action}: rowId is promoted to a child task. Update the child task instead.`);
    const revision = before.revision + 1;
    if (command.action === 'delete-row') {
      // The history FK keeps the original row and reserves its ID across retries.
      this.#db.prepare('UPDATE inline_rows SET revision=? WHERE id=?').run(revision, rowId);
      this.#detachRow(rowId);
      return { ...before, revision, deleted: true };
    }
    if (command.action === 'promote-row') {
      const { childId } = command;
      const { title, link, completed } = before;
      const item = this.#applyItem({ action: 'create', operation: command.operation, id: childId, kind: 'task', title });
      this.#db.prepare('UPDATE inline_rows SET childId=?, revision=? WHERE id=?').run(childId, revision, rowId);
      this.#validateGraph({ kind: 'new-child', taskId: childId, parentId });
      return {
        row: { ...before, revision, promoted: true, childId },
        child: { ...item, parentId, sourceRowId: rowId, link, completed },
      };
    }
    const { title = before.title, link = before.link, completed = before.completed } = command;
    this.#db.prepare('UPDATE inline_rows SET title=?, link=?, completed=?, revision=? WHERE id=?')
      .run(title, link, Number(completed), revision, rowId);
    return { ...before, title, link, completed, revision };
  }

  #applyDependency(command: DependencyCommand): Dependency | RemovedDependency {
    const { taskId, dependsOn } = command;
    const before = this.getDependency(taskId, dependsOn);
    if ((before?.revision ?? 0) !== command.revision) throw Error('Stale revision');
    const revision = command.revision + 1;
    const removed = command.action === 'remove-dependency';
    const active = before && !before.removed;
    if (removed && !active) throw Error('Unknown dependency');
    if (!removed && active) throw Error('Dependency already exists');
    if (!before) {
      if (this.get(taskId)?.kind !== 'task') throw Error(`Expected dependency consumer task "${taskId}"`);
      if (this.get(dependsOn)?.kind !== 'task') throw Error(`Expected dependency target task "${dependsOn}"`);
    }
    this.#db.prepare(`
      INSERT INTO dependencies (taskId, dependsOn, revision, removed) VALUES (?,?,?,?)
      ON CONFLICT (taskId, dependsOn) DO UPDATE SET revision=excluded.revision, removed=excluded.removed
    `).run(taskId, dependsOn, revision, Number(removed));
    this.#validateGraph(removed ? { kind: 'dependency-removed' } : { kind: 'dependency-added', taskId, dependsOn });
    const dependency = { taskId, dependsOn, revision };
    return removed ? { ...dependency, removed: true } : dependency;
  }

  // The full check loads every task and words the rejection. Skip it only when
  // the graph was valid before this edit and the edit is proven to keep it so.
  // The first edit of a connection, and the first after a commit by another
  // connection, always runs it.
  #validateGraph(edit: GraphEdit) {
    const version = Number(this.#db.prepare('PRAGMA data_version').get()!.data_version);
    if (this.#graphValid === version && provesEditSafe(this.#db, edit)) return;
    this.#graphValid = undefined;
    // Row completion records planning progress. Graph satisfaction needs verified completion.
    const tasks = this.#db.prepare(`
      SELECT i.id, r.parentId FROM items i
      LEFT JOIN inline_rows r ON r.childId=i.id WHERE i.kind='task'
    `).all().map(row => ({ id: row.id as string, parentId: row.parentId as string | null }));
    const dependencies = this.#db.prepare('SELECT taskId, dependsOn FROM dependencies WHERE removed=0')
      .all().map(row => ({ taskId: row.taskId as string, dependsOn: row.dependsOn as string }));
    const result = validateGraph({ tasks, dependencies });
    if (!result.ok) {
      const issues = [...result.errors.map(error => error.message), ...result.cycles.map(cycle => cycle.summary)];
      throw new PlanningGraphError(`Invalid planning graph. ${issues.join(' ')}`);
    }
    this.#graphValid = version;
  }

  get(id: string): Item | undefined {
    const row = this.#db.prepare(`
      SELECT i.id AS itemId, i.kind, i.title, i.revision AS itemRevision,
             ${descriptionColumn}, ${containerColumn}, ${stepColumn},
             (SELECT json_extract(e.result, '$.requirements') FROM events e
               WHERE e.item=i.id AND e.space IS NULL AND e.rowId IS NULL AND e.dependsOn IS NULL
                 AND json_extract(e.request, '$.action')='set-requirements'
               ORDER BY e.revision DESC LIMIT 1) AS requirements,
             origin.id AS originId, origin.parentId AS originParentId,
             origin.link AS originLink, origin.completed AS originCompleted
      FROM items i LEFT JOIN inline_rows origin ON origin.childId=i.id WHERE i.id=?
    `).get(id);
    return row && itemFromRow(row);
  }

  // Immutable historical evidence is separate from live reports and execution authority.
  importedHistory(space: string, id: string, insert?: unknown): unknown {
    return this.#transaction(() => {
      if (insert !== undefined) {
        this.#db.exec('CREATE TABLE IF NOT EXISTS imported_history (space TEXT, item TEXT, source TEXT NOT NULL, PRIMARY KEY(space,item)) STRICT');
        this.#db.prepare('INSERT INTO imported_history VALUES(?,?,?)').run(space,id,JSON.stringify(insert));
      } else if (!this.#db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='imported_history'").get()) return null;
      const row = this.#db.prepare('SELECT source FROM imported_history WHERE space=? AND item=?').get(space,id);
      return row ? JSON.parse(String(row.source)) : null;
    }, insert === undefined ? 'read' : 'write');
  }

  history(id: string): Item[] {
    // The final event for a promoted row is also the child's creation event,
    // even if the task was later moved under another parent.
    return this.#db.prepare(`
      SELECT result, sequence FROM events WHERE item=? AND space IS NULL AND rowId IS NULL AND dependsOn IS NULL
      UNION ALL
      SELECT result, sequence FROM events WHERE rowId IS NOT NULL
        AND json_extract(request, '$.action')='promote-row'
        AND json_extract(request, '$.childId')=?
      ORDER BY sequence
    `).all(id, id).map(row => {
      const result = JSON.parse(String(row.result)) as Item | RowPromotion;
      return 'child' in result ? result.child : result;
    });
  }

  /** Revisions saved while typing, with the edit session each belongs to. */
  typingSessions(id: string) {
    return new Map(this.#db.prepare(`SELECT revision, ${typingSession('events')} AS typing FROM events
      WHERE item=? AND ${itemEvent('events')} AND typing IS NOT NULL`).all(id).map(row => [Number(row.revision), String(row.typing)]));
  }

  activitySnapshot(spaceId: string) {
    return this.#transaction(() => {
      const view = this.view(spaceId);
      if (!view) return;
      const visible = visibleTaskIds(view.entries);
      const cards = view.entries.filter(e => e.item.kind === 'idea' || visible.has(e.item.id));
      const ids = JSON.stringify(cards.map(e => e.item.id));
      const at = hasEventTimes(this.#db, 'events') ? 'at' : 'NULL AS at';
      const spaceEvents = this.#db.prepare(`
        SELECT sequence, item, revision, ${at}, json_extract(request, '$.action') AS action FROM events
        WHERE space=? AND (item IS NULL OR item IN (SELECT value FROM json_each(?))
          OR json_extract(request, '$.action')='remove-placement')
        ORDER BY sequence DESC LIMIT 60
      `).all(spaceId, ids);
      const edits = this.activity(spaceId, { limit: 100 })!.entries;
      // Keep times out of ActivityEntry, which other clients read.
      const times = new Map(this.#db.prepare(`SELECT sequence, ${at} FROM events
        WHERE sequence IN (SELECT value FROM json_each(?))`).all(JSON.stringify(edits.map(e => e.sequence)))
        .map(row => [Number(row.sequence), row.at as number | null]));
      return { cards, spaceEvents, edits, times, prEvents: readPrEvents(this.#db, ids) };
    }, 'read');
  }

  activity(spaceId: string, { before, limit = 50 }: ActivityQuery = {}, root?: string): ActivityPage | undefined {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw Error('Invalid activity limit');
    if (before !== undefined && (!Number.isSafeInteger(before) || before < 1)) throw Error('Invalid activity cursor');

    // Read placements, folds and events from the same SQLite snapshot.
    return this.#transaction(() => {
      const view = this.view(spaceId);
      if (!view) return undefined;
      const visible = visibleTaskIds(view.entries);
      for (const { item } of view.entries) if (item.kind === 'idea') visible.add(item.id);
      if (!visible.size) return { entries: [] };

      // Scope event subjects to the current subtree. Related endpoints can
      // still be elsewhere in this space, subject to the same visibility rules.
      let subjects = visible;
      if (root !== undefined) {
        if (!visible.has(root)) return undefined;
        const nodes = new Map(view.entries.map(e => [e.item.id, e]));
        subjects = new Set([root]);
        for (const id of subjects) {
          for (const row of nodes.get(id)?.rows ?? []) {
            if (row.childId && visible.has(row.childId)) subjects.add(row.childId);
          }
        }
      }

      // Filter both ends before taking the extra event that proves another page exists.
      const rows = this.#db.prepare(`
        WITH visible(id) AS (SELECT value FROM json_each(?))
        SELECT sequence, item AS itemId, revision, rowId, dependsOn,
               json_extract(request, '$.action') AS action, json_extract(request, '$.childId') AS childId,
               json_extract(request, '$.parentId') AS parentId, json_extract(request, '$.rowId') AS targetRowId,
               json_extract(result, '$.kind') AS kind, json_extract(result, '$.title') AS title,
               json_extract(result, '$.completed') AS completed, ${typingSession('events')} AS typing
        FROM events
        WHERE sequence <= ? AND space IS NULL AND item IN (SELECT value FROM json_each(?))
          AND (dependsOn IS NULL OR dependsOn IN visible)
          AND (childId IS NULL OR childId IN visible)
          AND (action != 'reparent' OR parentId IN visible)
          AND (typing IS NULL OR NOT EXISTS (SELECT 1 FROM events later WHERE later.item=events.item
            AND later.revision=events.revision+1 AND ${itemEvent('later')} AND ${typingSession('later')}=${typingSession('events')}))
        ORDER BY sequence DESC LIMIT ?
      `).all(JSON.stringify([...visible]), before === undefined ? Number.MAX_SAFE_INTEGER : before - 1, JSON.stringify([...subjects]), limit + 1);
      const run = this.#db.prepare(`SELECT ? - COALESCE(MAX(revision), 0) AS saves FROM events earlier
        WHERE item=? AND revision<? AND ${itemEvent('earlier')} AND ${typingSession('earlier')} IS NOT ?`);
      const entries = rows.slice(0, limit).map(row => {
        const saves = row.typing === null ? 1 : Number(run.get(row.revision, row.itemId, row.revision, row.typing)!.saves);
        return { ...activityFromRow(row), ...(saves > 1 && { saves }) };
      });
      return rows.length > limit ? { entries, nextBefore: entries.at(-1)!.sequence } : { entries };
    }, 'read');
  }

  // Provision lazily on write so opening an older fixture remains read-only.
  preferences(space: string, viewer: string, update?: import('./preferences.js').Preferences) {
    return this.#transaction(() => {
      if (this.#archived(space) || !this.#db.prepare('SELECT 1 FROM spaces WHERE id=?').get(space)) return undefined;
      if (update) {
        this.#db.exec(`CREATE TABLE IF NOT EXISTS view_preferences (
          space TEXT NOT NULL REFERENCES spaces(id), viewer TEXT NOT NULL,
          value TEXT NOT NULL, PRIMARY KEY(space, viewer)
        ) STRICT`);
        this.#db.prepare(`INSERT INTO view_preferences VALUES (?, ?, ?)
          ON CONFLICT(space, viewer) DO UPDATE SET value=excluded.value`).run(space, viewer, JSON.stringify(update));
        return update;
      }
      if (!this.#db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='view_preferences'").get()) return null;
      const row = this.#db.prepare('SELECT value FROM view_preferences WHERE space=? AND viewer=?').get(space, viewer);
      return row ? JSON.parse(String(row.value)) : null;
    }, update ? 'write' : 'read');
  }

  // Keep archived placements intact so restoring a space also restores its layout.
  // Older schema-4 stores may be opened read-only before the first removal.
  #archiveExists() {
    return !!this.#db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='removed_spaces'").get();
  }

  #archived(id: string) {
    return this.#archiveExists() && !!this.#db.prepare('SELECT 1 FROM removed_spaces WHERE id=?').get(id);
  }

  removedSpaces() {
    return this.#transaction(() => this.#archiveExists() ? this.#db.prepare(
      'SELECT id,title,revision FROM spaces JOIN removed_spaces USING(id) ORDER BY title,id'
    ).all().map(row => ({ id: String(row.id), title: String(row.title), revision: Number(row.revision), ...this.#spaceMetadata(String(row.id)) })) : [], 'read');
  }

  setSpaceRemoved(id: string, revision: number, removed: boolean) {
    return this.#transaction(() => {
      if (this.#archived(id) === removed ||
          !this.#db.prepare('UPDATE spaces SET revision=revision+1 WHERE id=? AND revision=?').run(id, revision).changes)
        throw Error('Stale revision');
      if (removed && this.listSpaces().some(space => space.parentSpaceId === id))
        throw Error('Move or remove child spaces first');
      const parent = this.#spaceMetadata(id).parentSpaceId;
      if (!removed && parent && this.#archived(parent)) throw Error('Restore the parent space first');
      this.#db.exec('CREATE TABLE IF NOT EXISTS removed_spaces(id TEXT PRIMARY KEY REFERENCES spaces(id)) STRICT');
      this.#db.prepare(removed ? 'INSERT INTO removed_spaces VALUES (?)' : 'DELETE FROM removed_spaces WHERE id=?').run(id);
      if (!removed) validateOrders(this.#db);
      return { id, revision: revision + 1, removed };
    });
  }

  listSpaces(): Space[] {
    return this.#transaction(() => this.#db.prepare(`SELECT id, title, revision FROM spaces
      ${this.#archiveExists() ? 'WHERE id NOT IN (SELECT id FROM removed_spaces)' : ''} ORDER BY id`).all()
      .map(row => ({ ...row, ...this.#spaceMetadata(row.id as string) }) as Space), 'read');
  }

  /**
   * The spaces with how many items each holds, as many as `view` has entries,
   * without building the views. One read, so a space and its first placement
   * written together are never seen apart.
   */
  listSpacesWithCounts(): (Space & { itemCount: number })[] {
    return this.#transaction(() => {
      const counts = new Map(this.#db.prepare(`SELECT p.spaceId, COUNT(*) AS items FROM placements p
        JOIN items i ON i.id=p.itemId WHERE p.removed=0 GROUP BY p.spaceId`).all()
        .map(row => [row.spaceId as string, row.items as number]));
      return this.listSpaces().map(space => ({ ...space, itemCount: counts.get(space.id) ?? 0 }));
    }, 'read');
  }

  trackingContext(spaceId: string, itemId: string) {
    return this.#transaction(() => {
      const placement = this.getPlacement(spaceId, itemId);
      if (!placement || 'removed' in placement) return;
      const context = this.get(itemId)?.description?.context;
      const reports = (recent(this.#db, spaceId, new Set([itemId])).get(itemId) ?? [])
        .map(({ stage, note, at }) => ({ stage, note, at }));
      return { context: context?.slice(0, 1000), reports };
    }, 'read');
  }

  reportHistory(spaceId: string, itemId: string) {
    return this.#transaction(() => {
      if (this.#archived(spaceId)) throw Error('Space removed');
      const task = this.#db.prepare(`SELECT 1 FROM placements p JOIN items i ON i.id=p.itemId
        WHERE p.spaceId=? AND p.itemId=? AND p.removed=0 AND i.kind='task'`).get(spaceId, itemId);
      if (!task) throw Error('Expected a placed task');
      return audit(this.#db, spaceId, itemId);
    }, 'read');
  }

  #gates(space: string) {
    if (this.#archived(space)) return new Map<string, never>();
    // Compare recorded transitions without consulting the forge or its cache.
    return graph.gates(this.#db, space, () => this.#view(space, false, () => [], 'journal')!);
  }

  // Read-only signals that an observed GitHub event was already dealt with.
  handled(): Handled {
    return this.#transaction(() => readHandled(this.#db), 'read');
  }

  attention(space?: string) {
    return this.#transaction(() => graph.attention(this.#db, space), 'read');
  }

  acknowledgeAttention(task: string, ids: number[], space?: string) {
    return this.#transaction(() => graph.acknowledgeAttention(this.#db, task, ids, space));
  }

  restoreAttention(space: string, ids: number[]) {
    this.#transaction(() => graph.restoreAttention(this.#db, space, ids));
  }

  // One consistent read of every space, from the projection that its canvas uses.
  // @ref LLP 0014#operator-inbox
  inbox(observe?: (links: PrLink[]) => Followed[]) {
    return this.#transaction(() => {
      const spaces = this.listSpaces();
      const signals = graph.signals(this.#db).filter(s => s.own);
      const ready = new Map(signals.filter(s => s.kind === 'ready').map(s => [s.space + ':' + s.task, s]));
      const busy = dispatch.busyTasks(this.#db, Date.now());
      // The rows need the titles of other cards too. Reading each task again would cost more than the views.
      const items = new Map<string, { title: string; revision: number }>();
      const found = spaces.map(({ id: space }) => {
        const entries = new Map(this.#view(space, false, observe, 'inbox')!.entries.map(e => [e.item.id, e]));
        for (const { item } of entries.values()) items.set(item.id, item);
        const listed = [...entries.values()].flatMap(entry => {
          const report = entry.updates?.[0], needs = asks(entry, entries);
          const stuck = report?.stage === 'Blocked' && !asksOperator(report) && !isFinished(effectiveStage(entry)) && !inFinishedRun(entry, entries);
          return needs.length || entry.ready || stuck ? [{ entry, needs, report, stuck }] : [];
        });
        const runs = this.runIndex().membership(listed.map(({ entry }) => entry.item.id));
        const sources = listed.some(({ entry }) => entry.ready) ? [...this.workflowSources(undefined, space).keys()] : [];
        const templates = new Set([...templateTrees(sources.filter(id => !entries.get(id)?.workflowRun), entries).values()].flatMap(tree => [...tree]));
        return listed.map(({ entry, needs, report, stuck }) => {
          const task = entry.item.id, run = runs.get(task), signal = ready.get(space + ':' + task);
          const done = entry.ready && readyKey(this.#db, task, signal?.id);
          const about = { space, task, title: entry.item.title, run };
          const turn = needs.some(n => n === 'Merge' || n === 'Publish') ? operatorDelivery(entry) : undefined;
          return {
            reports: needs.includes('Report') ? [{ ...about, report: report! }] : [],
            stuck: stuck ? [{ ...about, report: report! }] : [],
            steps: needs.filter(n => n === 'Decision' || n === 'Approval').map(n => ({ ...about, needs: n, at: stepAskedAt(this.#db, task),
              text: n === 'Decision' ? entry.item.step?.when : entry.stepState?.request?.summary })),
            deliveries: turn ? [{ ...about, ...turn, at: graph.raisedAt(this.#db, space, task, 'order:' + targetKey(turn.source)) }] : [],
            // A ready step of a pinned review belongs to its run and its round. @ref LLP 0014#evidence-and-delivery
            ready: done && !busy.has(task) && !templates.has(task) && !run?.repoId && !readyDismissed(this.#db, space, task, done)
              ? [{ ...about, done, at: signal?.at, start: entry.getsStart, approved: entry.stepState?.approval === 'approved' && !entry.dependencyIds?.length,
                  skipped: !!entry.dependencyIds?.some(id => effectiveStage(entries.get(id)!) === 'Skipped') }] : [],
          };
        });
      }).flat();
      return { spaces, items, signals: signals.filter(s => !s.seen).map(({ id, space, task }) => ({ id, space, task })),
        reports: found.flatMap(f => f.reports), stuck: found.flatMap(f => f.stuck), steps: found.flatMap(f => f.steps),
        deliveries: found.flatMap(f => f.deliveries), ready: found.flatMap(f => f.ready) };
    }, 'read');
  }

  // Tasks and their recorded events, from one space or from all. Folded tasks
  // are included, since an event says what happened then and not the state now.
  activityFeed(space: string | undefined, span: Span) {
    return this.#transaction(() => {
      const spaces = this.listSpaces().map(s => s.id).filter(id => !space || id === space);
      if (space && !spaces.length) return;
      const tasks = homes(this.#db, spaces);
      return { spaces, tasks, events: taskEvents(this.#db, spaces, tasks, span) };
    }, 'read');
  }

  latestReports(space: string, tasks: string[]) {
    return this.#transaction(() => [...recent(this.#db, space, new Set(tasks), 1)]
      .map(([task, reports]) => ({ task, report: reports[0] })), 'read');
  }

  reasonDone(reason: Pick<Reason, 'space' | 'task' | 'key'>) {
    return this.#transaction(() => reasonDone(this.#db, reason), 'read');
  }

  markInboxDone(entry: InboxKey) {
    return this.#transaction(() => {
      if (this.#archived(entry.space)) throw Error('Inbox entry changed');
      return markDone(this.#db, entry);
    });
  }

  undoInboxDone(entry: InboxKey, attention: number[]) {
    this.#transaction(() => undoDone(this.#db, entry, attention));
  }

  // Host tick only. Re-read all gates under the same writer lock as the
  // journal entry. A stale fetch, replay or a concurrent edit cannot release work.
  settleCompletion(spaceId: string, observe: (links: PrLink[]) => Followed[]) {
    return this.#transaction(() => {
      const view = this.#view(spaceId, false, observe, 'all');
      if (!view) return 0;
      graph.deliveryAttention(this.#db, view);
      const changes = prepareCompletions(this.#db, view);
      if (!changes.length && !view.entries.some(hasNewSkip)) return 0;
      const before = this.#gates(spaceId);
      settleSkips(this.#db, view);
      writeCompletions(this.#db, changes);
      for (const change of changes) this.runIndex().dirty(change.input.itemId);
      const after = graph.gates(this.#db, spaceId, () => view);
      const last = this.#lastSignal();
      graph.reportBatch(this.#db, spaceId, changes.map(change => change.input), before, after);
      this.#propose(spaceId, last, observe);
      return changes.length;
    });
  }

  settleNpm(spaceId: string, observe: (links: PrLink[]) => Followed[]) {
    return this.settleCompletion(spaceId, observe);
  }

  decideStep(operator: string, space: string, raw: unknown, channel: 'agent' | 'operator',
    observe?: (links: PrLink[]) => Followed[]) {
    return this.writeBatch(() => {
      const view = this.#view(space, false, observe, 'all');
      if (!view) throw Error('Unknown space');
      const before = this.#gates(space);
      const result = decideStep(this.#db, view, operator, raw, channel);
      const last = this.#lastSignal();
      if ('stepState' in result) graph.reportBatch(this.#db, space, [], before, this.#gates(space));
      this.#propose(space, last, observe);
      return result;
    });
  }

  report(input: Parameters<typeof guardReport>[2], observe?: (links: PrLink[]) => Followed[]) {
    return this.#transaction(() => {
      if (this.#archived(input.spaceId)) throw Error('Space removed');
      guardReport(this.#db, this.#reportLocks, input);
      assertStepReport(this.#db, input, () => this.#view(input.spaceId, false, observe, 'all')!);
      const previous = recent(this.#db, input.spaceId, new Set([input.itemId])).get(input.itemId)?.[0];
      if (input.stage === 'Verified' && previous?.stage !== 'Verified' && hasNpmLinks(this.#db)) {
        const required = readNpmRequirements(this.#db, input.spaceId, input.itemId)
          .filter(link => !link.removed && link.kind === 'delivery');
        if (required.length && !readPrRequirements(this.#db, input.spaceId, input.itemId).handoffs[0]?.localWorkComplete)
          throw Error('Mark local work complete before verifying an npm release');
        const missing = required.find(link => link.status !== 'published');
        if (missing) throw Error('Expected fresh publication evidence for ' + missing.name + '@' + missing.version);
      }
      const changed = input.stage !== previous?.stage ||
        (input.stage === 'Review' && (input.review?.check !== previous.review?.check ||
          input.review?.reviewer !== previous.review?.reviewer)) ||
        (input.stage === 'Blocked' && input.note !== previous.note);
      const before = changed ? this.#gates(input.spaceId) : undefined;
      const revision = report(this.#db, input);
      this.runIndex().dirty(input.itemId);
      if (before && revision !== previous?.revision) {
        const last = this.#lastSignal();
        graph.reported(this.#db, input, before, this.#gates(input.spaceId));
        this.#propose(input.spaceId, last, observe);
      }
      return revision;
    });
  }

  view(spaceId: string): SpaceView | undefined {
    return this.#transaction(() => this.#view(spaceId), 'read');
  }

  // Trusted operator only. A partial placement must never reveal another
  // space's worker state. Check the full canonical subtree in one read.
  coordinatorInSpace(spaceId: string, root: string) {
    return this.#transaction(() => {
      if (reportRoot(this.#db, root) !== root) return;
      const view = this.#view(spaceId);
      if (!view) return;
      const visible = visibleTaskIds(view.entries);
      const nodes = this.#db.prepare(`WITH RECURSIVE tree(id) AS (
        SELECT ? UNION SELECT childId FROM inline_rows JOIN tree ON parentId=tree.id WHERE childId IS NOT NULL
      ) SELECT id FROM tree`).all(root);
      if (nodes.some(node => !visible.has(String(node.id)))) return;
      return coordinatorSnapshot(this.#db, root);
    }, 'read');
  }

  // `prepare` marks display data on the placed items before folded branches
  // lose their details. It must not write.
  canvasSnapshot(spaceId: string, observe: (links: PrLink[]) => Followed[], prepare?: (view: SpaceView) => void) {
    return this.#transaction(() => this.#view(spaceId, false, observe, 'canvas', undefined, prepare), 'read');
  }

  // Search finds folded tasks too, so it needs their state and links.
  searchSnapshot(observe: (links: PrLink[]) => Followed[], prepare?: (view: SpaceView) => void) {
    return this.#transaction(() => this.listSpaces().map(space => this.#view(space.id, false, observe, 'all', undefined, prepare)!), 'read');
  }

  // Tree previews compare placed tasks irrespective of presentation folds.
  // Keep reports and delivery evidence out of the structural comparison.
  planningStructure(spaceId: string): SpaceEntry[] {
    return this.#transaction(() => this.#view(spaceId, false, undefined, 'structure')!.entries, 'read');
  }

  // A planning edit replaces the whole description. Never let a folded canvas
  // hide fields that the planner needs to preserve at the observed revision.
  planningSnapshot(spaceId: string, observe?: (links: PrLink[]) => Followed[]) {
    return this.#transaction(() => this.#view(spaceId, false, observe, 'planning'), 'read');
  }

  // Trusted planners must see outstanding requests even under a folded parent.
  // Keep ordinary canvas projections and historical reports scoped as before.
  reviewSnapshot(spaceId: string) {
    return this.#transaction(() => this.#view(spaceId, true), 'read');
  }

  #view(spaceId: string, pending = false, observe?: (links: PrLink[]) => Followed[], projection: 'canvas' | 'planning' | 'all' | 'inbox' | 'journal' | 'structure' = 'canvas', roots?: string[], prepare?: (view: SpaceView) => void): SpaceView | undefined {
    if (this.#archived(spaceId)) return undefined;
    const activeRowFilter = this.#hasDetachedRows() ? ' AND r.id NOT IN (SELECT rowId FROM detached_rows)' : '';
    const rows = this.#db.prepare(`
      SELECT s.id AS spaceId, s.title AS spaceTitle, s.revision AS spaceRevision,
             i.id AS itemId, i.kind, i.title, i.revision AS itemRevision,
             ${descriptionColumn}, ${containerColumn}, ${stepColumn},
             (SELECT json_extract(e.result, '$.requirements') FROM events e
               WHERE e.item=i.id AND e.space IS NULL AND e.rowId IS NULL AND e.dependsOn IS NULL
                 AND json_extract(e.request, '$.action')='set-requirements'
               ORDER BY e.revision DESC LIMIT 1) AS requirements,
             p.revision, p.x, p.y, p.folded, p.bookmarked,
             r.id AS rowId, r.parentId, r.position, r.revision AS rowRevision,
             r.title AS rowTitle, r.link, r.completed, r.childId IS NOT NULL AS promoted,
             child.itemId AS childId, parent.itemId AS originParentId,
             origin.id AS originId, origin.link AS originLink, origin.completed AS originCompleted,
             (SELECT json_group_array(json_array(target.itemId, d.revision, d.removed) ORDER BY d.dependsOn)
              FROM dependencies d LEFT JOIN placements target
                ON target.spaceId=s.id AND target.itemId=d.dependsOn AND target.removed=0
              WHERE d.taskId=i.id AND (target.itemId IS NOT NULL OR d.removed=0)) AS dependencies
      FROM spaces s
      LEFT JOIN placements p ON p.spaceId=s.id AND p.removed=0
        ${roots ? `AND p.itemId IN (WITH RECURSIVE selected(id) AS (
          SELECT value FROM json_each(?) UNION SELECT childId FROM inline_rows JOIN selected ON parentId=selected.id WHERE childId IS NOT NULL
          UNION SELECT dependsOn FROM dependencies JOIN selected ON taskId=selected.id WHERE removed=0
        ) SELECT id FROM selected)` : ''}
      LEFT JOIN items i ON i.id=p.itemId
      LEFT JOIN inline_rows r ON r.parentId=i.id${activeRowFilter}
      LEFT JOIN inline_rows origin ON origin.childId=i.id
      LEFT JOIN placements child ON child.spaceId=s.id AND child.itemId=r.childId AND child.removed=0
      LEFT JOIN placements parent ON parent.spaceId=s.id AND parent.itemId=origin.parentId AND parent.removed=0
      WHERE s.id=? ORDER BY i.id, r.position
    `).all(...(roots ? [JSON.stringify(roots), spaceId] : [spaceId]));
    const first = rows[0];
    if (!first) return undefined;
    const space: Space = { ...this.#spaceMetadata(spaceId), id: spaceId, title: first.spaceTitle as string, revision: first.spaceRevision as number };
    const entries = new Map<string, SpaceEntry>();
    const dependencies = new Map<string, string>();
    for (const row of rows) {
      if (row.itemId === null) continue;
      const id = row.itemId as string;
      let entry = entries.get(id);
      if (!entry) {
        entry = { item: itemFromRow(row), placement: placementFromRow(row) };
        if (row.dependencies !== '[]') dependencies.set(id, row.dependencies as string);
        entries.set(id, entry);
      }
      if (row.rowId !== null) (entry.rows ??= []).push(inlineRowFromRow(row));
    }
    const view: SpaceView = { space, entries: [...entries.values()] };
    prepare?.(view);
    if (projection === 'structure') {
      for (const [id, json] of dependencies) {
        const pairs = JSON.parse(json) as [string | null, number, number][];
        if (pairs.some(([target,,removed]) => target === null && !removed)) entries.get(id)!.missingDependency = true;
        entries.get(id)!.dependencyIds = pairs.flatMap(([target, , removed]) => target && !removed ? [target] : []);
      }
      return view;
    }
    // The inbox takes the same facts for every card. It leaves out only what no answer depends on.
    const lean = projection === 'inbox';
    const references = llpResolver(id => entries.get(id)?.item);
    if (!lean) for (const entry of view.entries) Object.assign(entry, references(entry.item));
    const visible = projection === 'all' || lean || projection === 'journal' ? new Set(entries.keys()) : visibleTaskIds(view.entries);
    for (const { item } of view.entries) {
      if (projection !== 'planning' && item.kind === 'task' && !visible.has(item.id)) delete item.description;
    }
    // Images are part of the description and hide with it.
    if (projection !== 'journal' && !lean) for (const [id, images] of spaceImages(this.#db, spaceId)) {
      const entry = entries.get(id);
      if (entry && (projection === 'planning' || entry.item.kind !== 'task' || visible.has(id))) entry.images = images;
    }
    if (projection !== 'journal') for (const [id, saved] of spaceSaved(this.#db, spaceId))
      if (projection === 'planning' || visible.has(id)) entries.get(id)!.saved = saved;
    const reports = recent(this.#db, spaceId, new Set(entries.keys()), lean ? 1 : undefined);
    const npm = hasNpmLinks(this.#db) ? readNpmRequirements(this.#db, spaceId).filter(link => !link.removed && entries.has(link.taskId)) : [];
    const requirements = readPrRequirements(this.#db, spaceId);
    if (roots) {
      requirements.links = requirements.links.filter(l => entries.has(l.taskId));
      requirements.handoffs = requirements.handoffs.filter(l => entries.has(l.taskId));
    }
    const hasDelivery = requirements.links.length || requirements.handoffs.length || npm.length;
    const records = hasDelivery ? observe?.(requirements.links) ?? [] : [];
    if (hasDelivery) {
      const now = Date.now();
      // Display only, so a teammate listed on any space counts on every card.
      if (observe && !lean) {
        const spaces = this.listSpaces();
        const nodes = projectPrNodes(requirements.links.filter(link => visible.has(link.taskId)), records, now,
          login => spaces.some(space => isInternal(space, login)));
        if (nodes.length) view.prNodes = nodes;
      }
      for (const [id, delivery] of deliveries(requirements, records, now)) entries.get(id)!.delivery = delivery;
      const handoffs = new Map(requirements.handoffs.map(h => [h.taskId, h.localWorkComplete]));
      for (const h of requirements.handoffs) {
        entries.get(h.taskId)!.delivery ??= { localWorkComplete: h.localWorkComplete, requirements: [] };
      }
      for (const link of npm) {
        const entry = entries.get(link.taskId)!;
        (entry.npmLinks ??= []).push(link);
        if (link.kind === 'delivery') entry.delivery ??= {
          localWorkComplete: handoffs.get(link.taskId) === true, requirements: [],
        };
      }
    }
    const orders = projection === 'journal' ? [] : readOrders(this.#db, spaceId);
    const identities = new Map<string, string[]>();
    const linkProof = new Map<string, string>();
    for (const link of [...requirements.links, ...npm]) {
      if (link.removed || link.kind !== 'delivery') continue;
      const keys = identities.get(link.taskId) ?? [];
      keys.push(JSON.stringify('pr' in link
        ? ['pr', link.pr.repoId, link.pr.number, link.condition, link.base, link.revision, ...(link.stacked ? ['stacked'] : [])]
        : ['npm', link.name, link.version, link.revision]));
      identities.set(link.taskId, keys);
      if (orders.length) linkProof.set(targetKey('pr' in link
        ? { type: 'pr', taskId: link.taskId, repoId: link.pr.repoId, number: link.pr.number }
        : { type: 'npm', taskId: link.taskId, name: link.name, version: link.version }), keys.at(-1)!);
    }
    // A past verification can bridge stale evidence only for the same gates.
    // Follow delivery targets independently of unrelated work on their tasks.
    const rules = new Map(orders.map(rule => [targetKey(rule.source), rule]));
    for (const [source, rule] of rules) {
      if (!rule.prerequisites.length || !linkProof.has(source)) continue;
      const keys = identities.get(rule.source.taskId)!;
      const reachable = new Set([source]);
      for (const key of reachable) {
        const targets = rules.get(key)?.prerequisites.map(targetKey).sort() ?? [];
        keys.push(JSON.stringify(['order', key, linkProof.get(key), targets]));
        for (const target of targets) if (linkProof.has(target)) reachable.add(target);
      }
    }
    const proofs = new Map([...identities].map(([id, keys]) =>
      [id, createHash('sha256').update(JSON.stringify(keys.sort())).digest('hex')]));
    projectSteps(this.#db, view, requirements.links, records);
    parentProgress(view.entries, reports, visible, dependencies, projection === 'journal' ? undefined : {
      resolve: deliveryResolver(orders, entries, requirements.links, visible),
      reports: automaticReports(this.#db, spaceId), proofs, protectedTask: id => !!reportRoot(this.#db, id),
    }, projection === 'journal');
    if (projection !== 'journal') this.#markStartable(view, reports, dependencies);
    for (const entry of view.entries) if (!visible.has(entry.item.id)) {
      if (projection !== 'planning') delete entry.stepState;
      delete entry.delivery;
      delete entry.npmLinks;
      delete entry.deliverySteps;
    }
    for (const [id, updates] of reports) {
      if (visible.has(id)) entries.get(id)!.updates = updates;
      else if (pending && updates[0]?.stage === 'Review') entries.get(id)!.updates = [updates[0]];
    }
    for (const [id, json] of dependencies) {
      if (!visible.has(id)) continue;
      const entry = entries.get(id)!;
      const pairs = JSON.parse(json) as [string | null, number, number][];
      if (projection === 'all' && pairs.some(([target,,removed]) => target === null && !removed)) entry.missingDependency = true;
      const scoped = pairs.filter((pair): pair is [string, number, number] => pair[0] !== null && visible.has(pair[0]));
      if (!scoped.length) continue;
      // Removed pairs still need their last revision for a subsequent add.
      entry.dependencyRevisions = Object.fromEntries(scoped.map(([target, revision]) => [target, revision]));
      const active = scoped.filter(([, , removed]) => !removed).map(([target]) => target);
      if (active.length) entry.dependencyIds = active;
    }
    return view;
  }

  // What a card can do and asks, before folded tasks lose their reports and prerequisites.
  #markStartable(view: SpaceView, reports: Map<string, Update[]>, dependencies: Map<string, string>) {
    const byId = new Map(view.entries.map(e => [e.item.id, e]));
    const stage = (e: SpaceEntry) => e.completion?.stage ?? e.foldedState?.stage ?? 'Planned';
    const busy = dispatch.busyTasks(this.#db, Date.now());
    const reported = (id: string, seen = new Set<string>()): boolean => !seen.has(id) && !!seen.add(id) &&
      (!!reports.get(id)?.length || !!byId.get(id)?.rows?.some(row => row.childId && reported(row.childId, seen)));
    for (const entry of view.entries) {
      const pairs = JSON.parse(dependencies.get(entry.item.id) ?? '[]') as [string | null, number, number][];
      const { startable, unmet } = dispatch.startable({
        kind: entry.item.kind, stage: stage(entry), reported: !!reports.get(entry.item.id)?.length,
        subtasks: entry.rows?.filter(row => row.promoted).length ?? 0, checkedOff: entry.item.completed === true,
        prerequisites: pairs.filter(([, , removed]) => !removed).map(([id]) => {
          const target = id === null ? undefined : byId.get(id);
          return target && stage(target);
        }),
        template: !!entry.template, workflowStep: !!entry.item.step, runStep: !!entry.workflowRun || !!entry.run,
      });
      entry.startable = startable;
      entry.getsStart = startable && !busy.has(entry.item.id);
      if (entry.item.kind !== 'task') continue;
      entry.unmetPrerequisites = unmet;
      if (entry.foldedState) {
        const needs = asking(entry, byId, reports.get(entry.item.id)?.[0]);
        if (needs.length) entry.foldedState.asks = needs;
      }
      if (stage(entry) === 'Planned' && !unmet && !entry.item.completed && (!entry.stepState || entry.stepState.status === 'ready') &&
          (pairs.some(([, , removed]) => !removed) || entry.stepState?.approval === 'approved') &&
          !reported(entry.item.id) && !inFinishedRun(entry, byId)) entry.ready = true;
    }
  }

  // The highest ready signal so far, to find the ones a write raises.
  #lastSignal() {
    if (!this.#db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='graph_attention'").get()) return 0;
    return Number(this.#db.prepare('SELECT coalesce(max(id),0) AS n FROM graph_attention').get()!.n);
  }

  // A startable task that gains a ready signal gets a proposed start action.
  // Waiting tasks, parents and run steps get none. Attention never calls this.
  // @ref LLP 0023#triggers
  #propose(space: string, after: number, observe?: (links: PrLink[]) => Followed[]) {
    const raised = graph.signals(this.#db, space).filter(s => s.id > after && s.kind === 'ready' && s.own);
    if (!raised.length) return;
    const entries = new Map(this.#view(space, false, observe, 'all')!.entries.map(e => [e.item.id, e]));
    for (const signal of raised) {
      const entry = entries.get(signal.task);
      if (entry?.startable) dispatch.propose(this.#db, space, signal.task, signal, entry.item.revision);
    }
  }

  // The Start sheet, dispatch and the operator's answers. The canvas host's
  // routes call these. `prepare` adds what only the host knows, such as runs
  // and workflow templates, to the view that decides startability.
  // @ref LLP 0023#dispatch
  #startView(space: string, observe?: (links: PrLink[]) => Followed[], prepare?: StartPrepare) {
    const view = this.#view(space, false, observe, 'all', undefined, prepare?.runs);
    if (!view) throw Error('Unknown space');
    prepare?.templates?.(view);
    dispatch.withholdTemplates(view);
    return new Map(view.entries.map(e => [e.item.id, e]));
  }

  #taskInfo(task: string) {
    const item = this.get(task);
    if (!item || item.kind !== 'task') throw Error('Unknown task');
    return { title: item.title, description: item.description, revision: item.revision };
  }

  #selected(space: string, task: string) {
    return this.agentSelections(space)?.itemIds.includes(task) ?? false;
  }

  openStartSheet(space: string, task: string, sheet: string, prepare?: StartPrepare, now = Date.now()) {
    return this.#transaction(() => {
      if (this.#archived(space)) throw Error('Unknown space');
      const entry = this.#startView(space, prepare?.observe, prepare).get(task);
      if (!entry || entry.item.kind !== 'task') throw Error('Unknown task');
      return dispatch.openSheet(this.#db, { space, task, sheet, getsStart: !!entry.getsStart, info: this.#taskInfo(task),
        selected: this.#selected(space, task), now });
    });
  }

  editStartNote(input: { space: string; task: string; action: string; sheet: string; revision: number; note: string }, now = Date.now()) {
    return this.#transaction(() => {
      const action = dispatch.readAction(this.#db, input.action, now);
      if (!action || action.space !== input.space || action.task !== input.task) throw Error('Unknown action');
      return dispatch.editNote(this.#db, { ...input, info: this.#taskInfo(input.task), selected: this.#selected(input.space, input.task), now });
    });
  }

  closeStartSheet(input: { action: string; sheet: string }, now = Date.now()) {
    return this.#transaction(() => dispatch.closeSheet(this.#db, { ...input, now }));
  }

  // Check 4 reads the dispatchers' offers unless a caller replaces it.
  dispatchStart(input: dispatch.DispatchInput & { space: string; task: string }, offers?: (choice: dispatch.Choice) => boolean,
    prepare?: StartPrepare, now = Date.now()) {
    return this.#transaction(() => {
      const action = dispatch.readAction(this.#db, input.action, now);
      if (action && (action.space !== input.space || action.task !== input.task)) throw Error('Unknown action');
      const entries = action ? this.#startView(action.space, prepare?.observe, prepare) : new Map<string, SpaceEntry>();
      return dispatch.dispatch(this.#db, input, { now, offers: offers ?? (choice => dispatch.offered(this.#db, choice, now)), startable: task => !!entries.get(task)?.startable,
        selected: (space, task) => this.#selected(space, task), info: task => this.#taskInfo(task) });
    });
  }

  // Startability for claim check 2, from every space the task's actions are in.
  #claimStartable(prepare?: StartPrepare) {
    const views = new Map<string, Map<string, SpaceEntry>>();
    return (task: string) => {
      const spaces = this.#db.prepare('SELECT DISTINCT space FROM dispatch_actions WHERE task=?').all(task).map(r => String(r.space));
      return spaces.some(space => {
        if (!views.has(space)) views.set(space, this.#archived(space) ? new Map() : this.#startView(space, prepare?.observe, prepare));
        return !!views.get(space)!.get(task)?.startable;
      });
    };
  }

  // For the signed claim route, after its signature and clock checks.
  claimStarts(installation: string, prepare?: StartPrepare, now = Date.now(), space?: string) {
    return this.#transaction(() => dispatch.claim(this.#db, installation, now, this.#claimStartable(prepare), space));
  }

  // The signed dispatcher poll: the clock check on its key, then deadline
  // events, lookup answers and the claim, in one transaction.
  // @ref LLP 0023#delivery
  pollStarts(key: string, sentAt: unknown, installation: string, input: { lookups?: dispatch.LookupReply[]; offer?: unknown; space?: string },
    prepare?: StartPrepare, now = Date.now()) {
    return this.#transaction(() => {
      dispatch.acceptSentAt(this.#db, key, sentAt, now);
      return dispatch.poll(this.#db, installation, input, now, this.#claimStartable(prepare));
    });
  }

  // The signed result route. Deadline events wait for the next claim or poll.
  dispatcherResult(key: string, sentAt: unknown, installation: string, input: dispatch.ResultInput, space?: string, now = Date.now()) {
    return this.#transaction(() => {
      dispatch.acceptSentAt(this.#db, key, sentAt, now);
      return dispatch.recordResult(this.#db, installation, input, now, space);
    });
  }

  // Each dispatcher's latest offer and last contact, for Machines and the Start sheet.
  dispatchers(now = Date.now()) {
    return dispatch.dispatchers(this.#db, now);
  }

  requestStartLookup(action: string, attempt: number, by: string, now = Date.now()) {
    return this.#transaction(() => dispatch.requestLookup(this.#db, action, attempt, by, now));
  }

  recordStartDeadlines(now = Date.now()) {
    return this.#transaction(() => dispatch.recordDeadlines(this.#db, now));
  }

  recordStartResult(installation: string, input: dispatch.ResultInput, now = Date.now()) {
    return this.#transaction(() => dispatch.recordResult(this.#db, installation, input, now));
  }

  answerStart(action: string, attempt: number, input: dispatch.Answer, by: string, now = Date.now()) {
    return this.#transaction(() => dispatch.answer(this.#db, action, attempt, input, by, now));
  }

  recordCopy(space: string, task: string, control: string, now = Date.now()) {
    return this.#transaction(() => {
      const placement = this.getPlacement(space, task);
      if (!placement || 'removed' in placement) throw Error('Unknown task');
      dispatch.recordCopy(this.#db, space, task, control, now);
    });
  }

  startActions(filter: { space?: string; task?: string }, now = Date.now()) {
    return this.#transaction(() => dispatch.listActions(this.#db, filter, now), 'read');
  }

  startBusyTasks(now = Date.now()) {
    return this.#transaction(() => dispatch.busyTasks(this.#db, now), 'read');
  }

  startReasons(spaces: string[], now = Date.now()) {
    return this.#transaction(() => dispatch.dispatchReasons(this.#db, spaces, now), 'read');
  }

  agentSelection(spaceId: string, update?: AgentSelection): AgentSelection | undefined {
    const result = this.#selection(spaceId, update && {
      revision: update.revision, itemIds: update.itemId === null ? [] : [update.itemId],
    }, true);
    return result && { revision: result.revision, itemId: result.itemIds.length === 1 ? result.itemIds[0] : null };
  }

  agentSelections(spaceId: string, update?: AgentSelections): AgentSelections | undefined {
    return this.#selection(spaceId, update, false);
  }

  #selection(spaceId: string, update: AgentSelections | undefined, legacy: boolean): AgentSelections | undefined {
    return this.#transaction(() => {
      if (this.#archived(spaceId) || !this.#db.prepare('SELECT 1 FROM spaces WHERE id=?').get(spaceId)) return undefined;
      const exists = this.#db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='agentSelections'").get();
      const row = exists && this.#db.prepare('SELECT revision, itemId FROM agentSelections WHERE spaceId=?').get(spaceId);
      const revision = (row?.revision as number | undefined) ?? 0;
      const multi = this.#db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='agentSelectionMembers'").get();
      const current = row?.itemId ? [row.itemId as string] : multi ? this.#db.prepare(
        'SELECT itemId FROM agentSelectionMembers WHERE spaceId=? ORDER BY position'
      ).all(spaceId).map(r => r.itemId as string) : [];
      if (update === undefined) return { revision, itemIds: current };
      if (update.revision !== revision) throw Error('Stale revision for agent selection');
      if (legacy && current.length > 1) throw Error('Stale revision for agent selection: use multi-selection');
      if (!Array.isArray(update.itemIds) || update.itemIds.length > 50) throw Error('Expected at most 50 tasks');
      const itemIds = [...update.itemIds];
      if (new Set(itemIds).size !== itemIds.length) throw Error('Expected distinct tasks');
      const placed = this.#db.prepare(`
        SELECT 1 FROM placements p JOIN items i ON i.id=p.itemId
        WHERE p.spaceId=? AND p.itemId=? AND p.removed=0 AND i.kind='task'
      `);
      if (itemIds.some(id => typeof id !== 'string' || !placed.get(spaceId, id)))
        throw Error('Expected a task placed in this space');

      // Install on first write. The trigger also handles removals from older clients.
      if (!exists) this.#db.exec(`
        CREATE TABLE agentSelections (
          spaceId TEXT PRIMARY KEY REFERENCES spaces(id),
          revision INTEGER NOT NULL,
          itemId TEXT,
          FOREIGN KEY (spaceId, itemId) REFERENCES placements(spaceId, itemId)
        ) STRICT;
        CREATE TRIGGER clearAgentSelection AFTER UPDATE OF removed ON placements
        WHEN NEW.removed=1 BEGIN
          UPDATE agentSelections SET revision=revision+1, itemId=NULL
          WHERE spaceId=NEW.spaceId AND itemId=NEW.itemId;
        END;
      `);
      // Keep zero/one selections in the original column. Only a multi-selection
      // needs member rows. Legacy upserts cannot replace an invisible group.
      if (!multi && itemIds.length > 1) this.#db.exec(`
        CREATE TABLE agentSelectionMembers (
          spaceId TEXT NOT NULL REFERENCES agentSelections(spaceId),
          itemId TEXT NOT NULL,
          position INTEGER NOT NULL,
          PRIMARY KEY(spaceId, itemId),
          FOREIGN KEY (spaceId, itemId) REFERENCES placements(spaceId, itemId)
        ) STRICT;
        CREATE TRIGGER guardAgentGroup BEFORE INSERT ON agentSelections
        WHEN EXISTS (SELECT 1 FROM agentSelectionMembers WHERE spaceId=NEW.spaceId)
        BEGIN SELECT RAISE(ABORT, 'Use multi-selection'); END;
        CREATE TRIGGER removeAgentMember AFTER UPDATE OF removed ON placements
        WHEN NEW.removed=1 AND EXISTS (
          SELECT 1 FROM agentSelectionMembers WHERE spaceId=NEW.spaceId AND itemId=NEW.itemId
        ) BEGIN
          DELETE FROM agentSelectionMembers WHERE spaceId=NEW.spaceId AND itemId=NEW.itemId;
          UPDATE agentSelections SET revision=revision+1, itemId=(
            SELECT min(itemId) FROM agentSelectionMembers WHERE spaceId=NEW.spaceId HAVING count(*)=1
          ) WHERE spaceId=NEW.spaceId;
          DELETE FROM agentSelectionMembers WHERE spaceId=NEW.spaceId
            AND itemId=(SELECT itemId FROM agentSelections WHERE spaceId=NEW.spaceId);
        END;
      `);
      if (multi) this.#db.prepare('DELETE FROM agentSelectionMembers WHERE spaceId=?').run(spaceId);
      this.#db.prepare(`
        INSERT INTO agentSelections (spaceId, revision, itemId) VALUES (?,?,?)
        ON CONFLICT(spaceId) DO UPDATE SET revision=excluded.revision, itemId=excluded.itemId
      `).run(spaceId, revision + 1, itemIds.length === 1 ? itemIds[0] : null);
      if (itemIds.length > 1) {
        const insert = this.#db.prepare('INSERT INTO agentSelectionMembers(spaceId,itemId,position) VALUES (?,?,?)');
        itemIds.forEach((id, position) => insert.run(spaceId, id, position));
      }
      return { revision: revision + 1, itemIds };
    }, update === undefined ? 'read' : 'write');
  }

  // Removed placements retain their last revision so re-adds can reject stale writes.
  getPlacement(spaceId: string, itemId: string): Placement | RemovedPlacement | undefined {
    if (this.#archived(spaceId)) return undefined;
    const row = this.#db.prepare(`
      SELECT spaceId, itemId, revision, x, y, folded, bookmarked, removed
      FROM placements WHERE spaceId=? AND itemId=?
    `).get(spaceId, itemId);
    if (!row) return undefined;
    if (row.removed === 1) return { spaceId, itemId, revision: row.revision as number, removed: true };
    return placementFromRow(row);
  }

  getDependency(taskId: string, dependsOn: string): Dependency | RemovedDependency | undefined {
    const row = this.#db.prepare('SELECT revision, removed FROM dependencies WHERE taskId=? AND dependsOn=?')
      .get(taskId, dependsOn);
    if (!row) return undefined;
    const dependency = { taskId, dependsOn, revision: row.revision as number };
    return row.removed === 1 ? { ...dependency, removed: true } : dependency;
  }

  /**
   * Names the committed state that this connection reads. It changes with every
   * write here and with every commit elsewhere, also when nothing visible changed.
   * Undefined inside a transaction, where the state is not final.
   */
  changeMark() {
    if (this.#db.isTransaction) return undefined;
    // data_version counts only the commits of other connections.
    const others = Object.values(this.#db.prepare('PRAGMA data_version').get()!)[0];
    const schema = Object.values(this.#db.prepare('PRAGMA schema_version').get()!)[0];
    return { own: this.#ownChanges(), others: others + '.' + schema };
  }

  #ownChanges() { return Number(this.#db.prepare('SELECT total_changes() AS n').get()!.n); }

  /** Runs one write and says how many changes it made on this connection. */
  countChanges<T>(write: () => T): { result: T; changes: number } {
    const before = this.#ownChanges();
    const result = write();
    return { result, changes: this.#ownChanges() - before };
  }

  close() { this.#db.close(); }
}
