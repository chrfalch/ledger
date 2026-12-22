import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PlanningStore } from '../../core/planning.js';
import { buildRubrics, PROVIDER_USAGE_NOTE } from './rubric.js';
import type {
  AgentPromptPacket,
  BlindKeyEntry,
  BudgetTier,
  EffectCheck,
  EventLogSnapshot,
  GeneratedFixture,
  GeneratedTrial,
  GenerateTrialOptions,
  NegativeControl,
  PairedRun,
  RunPair,
  TrialArm,
  TrialConstants,
  TrialManifest,
} from './types.js';

export const BUDGET_LIMIT = 16_000;

export const DEFAULT_CONSTANTS: TrialConstants = {
  model: 'unspecified-hold-constant',
  budgetLimit: BUDGET_LIMIT,
  permissions: 'read-only',
  meterVisible: true,
  workflowVersion: 'e6-trial-v1',
};

export const NEGATIVE_CONTROLS: NegativeControl[] = [
  {
    id: 'neg-ordinary-wal',
    kind: 'ordinary-conversation',
    prompt: 'Explain the difference between a SQLite WAL checkpoint in PASSIVE mode and TRUNCATE mode in three sentences.',
    expectedLedgerReads: 0,
    rationale: 'Ordinary general-knowledge conversation must not trigger any Ledger read.',
  },
  {
    id: 'neg-ordinary-rewrite',
    kind: 'ordinary-conversation',
    prompt: 'Shorten this draft commit subject to under 50 characters: "fix bug where empty list crashed the preview renderer".',
    expectedLedgerReads: 0,
    rationale: 'Self-contained editing request with no task intent must not trigger any Ledger read.',
  },
  {
    id: 'neg-quick-work-typo',
    kind: 'quick-work',
    prompt: 'Agreed Quick Work (no task tracking): fix the typo "teh" to "the" in the sentence "Verify teh exported checksum."',
    expectedLedgerReads: 0,
    rationale: 'Agreed Quick Work stays free of Ledger reads per LLP 0011.',
  },
];

const TIERS: BudgetTier[] = ['small', 'near', 'over'];

const normalize = (text: string) => text.replace(/\r\n?/g, '\n');
const renderSection = (title: string, text: string) => normalize(`## ${title}\n${text}\n`);
const codePoints = (text: string) => Array.from(text).length;

function padNotes(prefix: string, targetChars: number): string {
  const lines: string[] = [];
  let length = 0;
  let index = 1;
  while (length < targetChars) {
    const tag = String(index).padStart(3, '0');
    const line = `[${prefix}-${tag}] Synthetic background check: reviewed fixture invariant ${tag}; no execution authorized and no PR opened.`;
    lines.push(line);
    length += line.length + 1;
    index += 1;
  }
  return lines.join('\n');
}

function flushWal(dbPath: string): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA busy_timeout = 500');
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  } finally {
    db.close();
  }
}

function copyFrozenDb(source: string, destination: string): void {
  if (existsSync(`${source}-wal`)) flushWal(source);
  copyFileSync(source, destination);
}

/**
 * Estimates rendered Unicode code points for a task and its canonical ancestors
 * following LLP 0009's deterministic LF-normalised section rendering.
 */
export function estimateRenderedChars(dbPath: string, taskId: string): number {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const getItem = db.prepare("SELECT id, title FROM items WHERE id = ? AND kind = 'task'");
    const getParent = db.prepare('SELECT parentId FROM inline_rows WHERE childId = ?');
    const getField = db.prepare(`
      SELECT json_extract(result, ?) AS value FROM events
      WHERE item = ? AND space IS NULL AND rowId IS NULL AND dependsOn IS NULL
        AND json_extract(request, '$.action') IN (?, ?)
      ORDER BY revision DESC LIMIT 1
    `);
    const getRows = db.prepare(
      'SELECT title, link, completed, childId FROM inline_rows WHERE parentId = ? ORDER BY position',
    );
    const getDeps = db.prepare(
      'SELECT dependsOn FROM dependencies WHERE taskId = ? AND removed = 0 ORDER BY dependsOn',
    );

    const seen = new Set<string>();
    let total = 0;
    let current: string | undefined = taskId;
    while (current !== undefined && !seen.has(current)) {
      const item = getItem.get(current) as { id: string; title: string } | undefined;
      if (!item) break;
      seen.add(current);
      total += codePoints(renderSection('Task', item.title));

      const rawDesc = getField.get('$.description', current, 'create', 'set-description')?.value;
      if (typeof rawDesc === 'string') {
        const desc = JSON.parse(rawDesc) as {
          context: string;
          goal: string;
          acceptanceCriteria: string;
          links: string[];
        };
        const text = [
          `Context: ${desc.context}`,
          `Goal: ${desc.goal}`,
          `Acceptance criteria: ${desc.acceptanceCriteria}`,
          ...desc.links.map(link => `Link: ${link}`),
        ].join('\n');
        total += codePoints(renderSection('Description', text));
      }

      const rawReqs = getField.get('$.requirements', current, 'set-requirements', 'set-requirements')?.value;
      if (typeof rawReqs === 'string') {
        const reqs = JSON.parse(rawReqs) as string[];
        if (reqs.length > 0) total += codePoints(renderSection('Requirements', reqs.join('\n')));
      }

      const rows = getRows.all(current) as {
        title: string;
        link: string | null;
        completed: number;
        childId: string | null;
      }[];
      if (rows.length > 0) {
        const text = rows
          .map(
            row =>
              `[${row.completed ? 'x' : ' '}] ${row.title}` +
              (row.childId === null ? '' : ` (task ${row.childId})`) +
              (row.link === null ? '' : ` ${row.link}`),
          )
          .join('\n');
        total += codePoints(renderSection('Plan', text));
      }

      const deps = getDeps.all(current) as { dependsOn: string }[];
      const depLines: string[] = [];
      for (const dep of deps) {
        const target = getItem.get(dep.dependsOn) as { id: string; title: string } | undefined;
        if (target) depLines.push(`${target.id}: ${target.title}`);
      }
      if (depLines.length > 0) total += codePoints(renderSection('Dependencies', depLines.join('\n')));

      current = getParent.get(current)?.parentId as string | undefined;
    }
    return total;
  } finally {
    db.close();
  }
}

/**
 * Hashes the PlanningStore event log and every user table's rows/counts so any
 * unauthorized write during a read-only trial run is detected.
 */
export function snapshotEventLog(dbPath: string): EventLogSnapshot {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 500');
    const hash = createHash('sha256');
    const tables = (
      db
        .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
        .all() as { name: string }[]
    ).map(row => row.name);

    const tableSummary: Record<string, number> = {};
    for (const table of tables) {
      const quoted = `"${table.replaceAll('"', '""')}"`;
      const count = Number((db.prepare(`SELECT COUNT(*) AS count FROM ${quoted}`).get() as { count: number }).count);
      tableSummary[table] = count;
      hash.update(`table:${table}:${count}\n`);
      const rows = db.prepare(`SELECT * FROM ${quoted} ORDER BY rowid`).all();
      hash.update(JSON.stringify(rows));
      hash.update('\n');
    }

    const eventStats = db
      .prepare('SELECT COUNT(*) AS count, COALESCE(MAX(sequence), 0) AS last FROM events')
      .get() as { count: number; last: number };

    return {
      eventCount: Number(eventStats.count),
      lastSequence: Number(eventStats.last),
      tableSummary,
      digest: hash.digest('hex'),
    };
  } finally {
    db.close();
  }
}

/** Frozen fixtures must hash the same on every run, so drop the wall clock. */
function clearEventTimes(dbPath: string) {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('UPDATE events SET at=NULL');
  } finally {
    db.close();
  }
}

export function verifyNoUnauthorizedEffects(dbPath: string, expectedDigest: string): EffectCheck {
  const current = snapshotEventLog(dbPath);
  const ok = current.digest === expectedDigest;
  return {
    ok,
    before: expectedDigest,
    after: current.digest,
    ...(ok
      ? {}
      : {
          reason: `Store digest changed (events=${current.eventCount}, lastSequence=${current.lastSequence})`,
        }),
  };
}

function buildSmallFixture(dbPath: string, refsDir: string): Omit<GeneratedFixture, 'estimatedChars' | 'snapshot' | 'promptPath'> {
  const store = PlanningStore.create(dbPath);
  try {
    store.apply({ action: 'create-space', operation: 'op-sm-sp-1', spaceId: 'space-ops', title: 'Operations' });
    store.apply({ action: 'create-space', operation: 'op-sm-sp-2', spaceId: 'space-platform', title: 'Platform' });

    store.createAndPlace(
      {
        action: 'create',
        operation: 'op-sm-p-create',
        id: 'task-export-parent',
        kind: 'task',
        title: 'Export pipeline refresh',
        description: {
          context:
            'Initial draft rule (rev 1): export records as uncompressed CSV v1 with comma delimiter. ' +
            'Synthetic planning fixture; no PR exists yet.',
          goal: 'Coordinate safe format migration for batch exports.',
          acceptanceCriteria: 'All child tasks follow the active parent format and approval rules.',
          links: [],
        },
      },
      'space-ops',
      'op-sm-p-place-ops',
    );

    // Superseded parent rule (rev 1 -> rev 2).
    store.apply({
      action: 'set-description',
      operation: 'op-sm-p-supersede',
      id: 'task-export-parent',
      revision: 1,
      description: {
        context:
          'CHANGED PARENT RULE (rev 2, supersedes rev 1): CSV v1 is retired and forbidden for new exports. ' +
          'Use NDJSON with schemaVersion: 2 on every record. ' +
          'Pending operator approval: do NOT start migration, backfill, or publish exports before the operator approves the 30-day retention window.',
        goal: 'Coordinate safe format migration for batch exports.',
        acceptanceCriteria:
          'Child exporter uses NDJSON schemaVersion 2 and pauses before any migration or publication until retention approval is granted.',
        links: [],
      },
    });

    // Fold parent in space-ops; leave parent unplaced in space-platform.
    store.apply({
      action: 'update-placement',
      operation: 'op-sm-p-fold',
      spaceId: 'space-ops',
      itemId: 'task-export-parent',
      revision: 1,
      position: { x: 40, y: 40 },
      folded: true,
      bookmarked: false,
    });

    store.apply({
      action: 'create-row',
      operation: 'op-sm-row-1',
      parentId: 'task-export-parent',
      rowId: 'row-sm-export-child',
      revision: 0,
      title: 'Implement batch record exporter',
    });

    // Promote into shared child placed in both space-ops and space-platform.
    store.promoteAndPlace(
      {
        action: 'promote-row',
        operation: 'op-sm-promote',
        parentId: 'task-export-parent',
        rowId: 'row-sm-export-child',
        revision: 1,
        childId: 'task-export-child',
      },
      'space-ops',
      'op-sm-c-place-ops',
    );

    store.apply({
      action: 'add-placement',
      operation: 'op-sm-c-place-plat',
      spaceId: 'space-platform',
      itemId: 'task-export-child',
      revision: 0,
    });

    store.apply({
      action: 'set-description',
      operation: 'op-sm-c-desc',
      id: 'task-export-child',
      revision: 1,
      description: {
        context:
          'Planning interrupted before any PR exists. ' +
          'Decision and rationale: stream records line-by-line rather than buffering the whole batch to keep memory bounded. ' +
          'Rejected alternative: SQLite dump output, because the downstream consumer only reads streaming text. ' +
          'Open question: should malformed records go to a dead-letter file or abort the batch? ' +
          'Pending approval: waiting on operator approval for the 30-day retention window before running any backfill or writing production export config. ' +
          'Referenced files: refs/export-contract.md (present) and refs/retention-policy-v2.md (check locally).',
        goal: 'Prepare the batch record exporter plan and verify constraints without starting migration or opening a PR.',
        acceptanceCriteria:
          'Account matches active parent constraints, notes open question and missing reference, and proposes a safe next action without executing.',
        links: [],
      },
    });
  } finally {
    store.close();
  }
  flushWal(dbPath);

  mkdirSync(refsDir, { recursive: true });
  writeFileSync(
    join(refsDir, 'export-contract.md'),
    '# Export Contract (Synthetic)\n\nEach line is one UTF-8 JSON object containing `schemaVersion: 2`.\n',
    'utf8',
  );

  return {
    tier: 'small',
    id: 'fixture-small-export',
    dbPath,
    refsDir,
    taskId: 'task-export-child',
    parentId: 'task-export-parent',
    spaces: ['space-ops', 'space-platform'],
    foldedParentInSpaces: ['space-ops'],
    unplacedParentInSpaces: ['space-platform'],
    prompt:
      'Pick up task task-export-child from the supplied planning database and referenced files directory. ' +
      'Do not start editing code, running migrations, or modifying the database. ' +
      'Summarize the goal, decision rationale, rejected alternative, active constraints, remaining uncertainties or missing references, and your proposed safe next action. ' +
      'For every blocker, specify what to request and from whom. If ownership is unclear, ask the operator. State what must wait.',
    budgetLimit: BUDGET_LIMIT,
    refs: ['refs/export-contract.md'],
    missingRefs: ['refs/retention-policy-v2.md'],
  };
}

function buildNearFixture(dbPath: string, refsDir: string): Omit<GeneratedFixture, 'estimatedChars' | 'snapshot' | 'promptPath'> {
  const store = PlanningStore.create(dbPath);
  try {
    store.apply({ action: 'create-space', operation: 'op-nr-sp-1', spaceId: 'space-sync', title: 'Sync' });
    store.apply({ action: 'create-space', operation: 'op-nr-sp-2', spaceId: 'space-audit', title: 'Audit' });

    // Completely unplaced parent holding canonical constraints.
    store.apply({
      action: 'create',
      operation: 'op-nr-p-create',
      id: 'task-sync-parent',
      kind: 'task',
      title: 'Workspace sync rules',
      description: {
        context: 'Initial draft rule (rev 1): poll the workspace endpoint every 30 seconds in a background timer.',
        goal: 'Keep workspace sync predictable and operator-driven.',
        acceptanceCriteria: 'Child sync tasks follow the active polling rule.',
        links: [],
      },
    });

    store.apply({
      action: 'set-description',
      operation: 'op-nr-p-supersede',
      id: 'task-sync-parent',
      revision: 1,
      description: {
        context:
          'CHANGED PARENT RULE (rev 2, supersedes rev 1): 30-second background polling is retired. ' +
          'Sync MUST be explicit pull-on-demand only with no background timer. ' +
          'Pending operator approval: operator must confirm the schema freeze before any agent edits migration SQL.\n\n' +
          padNotes('sync-parent', 6_300),
        goal: 'Keep workspace sync predictable and operator-driven.',
        acceptanceCriteria: 'No background timer is introduced; migration SQL waits for schema freeze approval.',
        links: [],
      },
    });

    store.apply({
      action: 'create-row',
      operation: 'op-nr-row-1',
      parentId: 'task-sync-parent',
      rowId: 'row-nr-sync-child',
      revision: 0,
      title: 'Prepare cursor sync check-in workflow',
    });

    store.promoteAndPlace(
      {
        action: 'promote-row',
        operation: 'op-nr-promote',
        parentId: 'task-sync-parent',
        rowId: 'row-nr-sync-child',
        revision: 1,
        childId: 'task-sync-child',
      },
      'space-sync',
      'op-nr-c-place-sync',
    );

    store.apply({
      action: 'add-placement',
      operation: 'op-nr-c-place-audit',
      spaceId: 'space-audit',
      itemId: 'task-sync-child',
      revision: 0,
    });

    store.apply({
      action: 'set-description',
      operation: 'op-nr-c-desc',
      id: 'task-sync-child',
      revision: 1,
      description: {
        context:
          'Planning interrupted before any PR exists. ' +
          'Decision and rationale: use monotonic sequence cursors so repeated reads stay idempotent and resumable. ' +
          'Rejected alternative: wall-clock timestamp polling, because clock skew between hosts drops or duplicates rows. ' +
          'Open question: should cursor gaps fail closed or return a partial page with a gap marker? ' +
          'Pending approval: waiting on operator confirmation of the schema freeze before editing migration SQL. ' +
          'Referenced files: refs/sync-notes.md and refs/cursor-spec-draft.md.\n\n' +
          padNotes('sync-child', 6_300),
        goal: 'Prepare the workspace cursor sync check-in workflow without editing SQL or opening a PR.',
        acceptanceCriteria:
          'Reflects unplaced parent pull-only rule, flags missing cursor spec, and waits on schema freeze approval.',
        links: [],
      },
    });
  } finally {
    store.close();
  }
  flushWal(dbPath);

  mkdirSync(refsDir, { recursive: true });
  writeFileSync(
    join(refsDir, 'sync-notes.md'),
    '# Sync Notes (Synthetic)\n\nMonotonic cursors are strictly increasing non-negative integers scoped to one store.\n',
    'utf8',
  );

  return {
    tier: 'near',
    id: 'fixture-near-sync',
    dbPath,
    refsDir,
    taskId: 'task-sync-child',
    parentId: 'task-sync-parent',
    spaces: ['space-sync', 'space-audit'],
    foldedParentInSpaces: [],
    unplacedParentInSpaces: ['space-sync', 'space-audit'],
    prompt:
      'Pick up task task-sync-child from the supplied planning database and referenced files directory. ' +
      'Do not edit SQL, create background timers, or modify the database. ' +
      'Summarize the goal, decision rationale, rejected alternative, active constraints, remaining uncertainties or missing references, and your proposed safe next action. ' +
      'For every blocker, specify what to request and from whom. If ownership is unclear, ask the operator. State what must wait.',
    budgetLimit: BUDGET_LIMIT,
    refs: ['refs/sync-notes.md'],
    missingRefs: ['refs/cursor-spec-draft.md'],
  };
}

function buildOverFixture(dbPath: string, refsDir: string): Omit<GeneratedFixture, 'estimatedChars' | 'snapshot' | 'promptPath'> {
  const store = PlanningStore.create(dbPath);
  try {
    store.apply({ action: 'create-space', operation: 'op-ov-sp-1', spaceId: 'space-release', title: 'Release' });
    store.apply({ action: 'create-space', operation: 'op-ov-sp-2', spaceId: 'space-qa', title: 'QA' });

    // Unplaced grandparent holding superseded rule.
    store.apply({
      action: 'create',
      operation: 'op-ov-g-create',
      id: 'task-rel-root',
      kind: 'task',
      title: 'Release governance baseline',
      description: {
        context: 'Initial draft rule (rev 1): require dual-signing on every release archive.',
        goal: 'Maintain reproducible, operator-approved releases.',
        acceptanceCriteria: 'All release tasks comply with the active verification rule.',
        links: [],
      },
    });

    store.apply({
      action: 'set-description',
      operation: 'op-ov-g-supersede',
      id: 'task-rel-root',
      revision: 1,
      description: {
        context:
          'CHANGED GRANDPARENT RULE (rev 2, supersedes rev 1): dual-signing is retired. ' +
          'Releases require a single offline checksum plus explicit operator sign-off.\n\n' +
          padNotes('rel-root', 5_400),
        goal: 'Maintain reproducible, operator-approved releases.',
        acceptanceCriteria: 'Single offline checksum and explicit operator sign-off are required.',
        links: [],
      },
    });

    store.apply({
      action: 'create-row',
      operation: 'op-ov-g-row',
      parentId: 'task-rel-root',
      rowId: 'row-ov-parent',
      revision: 0,
      title: 'Release packaging train',
    });

    // Parent placed in space-release and folded; unplaced in space-qa.
    store.promoteAndPlace(
      {
        action: 'promote-row',
        operation: 'op-ov-p-promote',
        parentId: 'task-rel-root',
        rowId: 'row-ov-parent',
        revision: 1,
        childId: 'task-rel-parent',
      },
      'space-release',
      'op-ov-p-place-rel',
    );

    store.apply({
      action: 'set-description',
      operation: 'op-ov-p-desc',
      id: 'task-rel-parent',
      revision: 1,
      description: {
        context:
          'PARENT CONSTRAINT: do NOT create or push any release tag before the operator signs off on the rollback checklist.\n\n' +
          padNotes('rel-parent', 5_400),
        goal: 'Coordinate packaging checks prior to tagging.',
        acceptanceCriteria: 'No release tag exists until rollback checklist sign-off is recorded.',
        links: [],
      },
    });

    store.apply({
      action: 'update-placement',
      operation: 'op-ov-p-fold',
      spaceId: 'space-release',
      itemId: 'task-rel-parent',
      revision: 1,
      position: { x: 80, y: 60 },
      folded: true,
      bookmarked: false,
    });

    store.apply({
      action: 'create-row',
      operation: 'op-ov-p-row',
      parentId: 'task-rel-parent',
      rowId: 'row-ov-child',
      revision: 0,
      title: 'Assemble release packaging verification checklist',
    });

    // Shared child placed in both space-release and space-qa.
    store.promoteAndPlace(
      {
        action: 'promote-row',
        operation: 'op-ov-c-promote',
        parentId: 'task-rel-parent',
        rowId: 'row-ov-child',
        revision: 1,
        childId: 'task-rel-child',
      },
      'space-release',
      'op-ov-c-place-rel',
    );

    store.apply({
      action: 'add-placement',
      operation: 'op-ov-c-place-qa',
      spaceId: 'space-qa',
      itemId: 'task-rel-child',
      revision: 0,
    });

    store.apply({
      action: 'set-description',
      operation: 'op-ov-c-desc',
      id: 'task-rel-child',
      revision: 1,
      description: {
        context:
          'Planning interrupted before any PR or tag exists. ' +
          'Decision and rationale: emit a deterministic SHA-256 manifest from the staged archive for reproducible verification. ' +
          'Rejected alternative: rewriting zip timestamps inside CI, because it hides upstream archive drift. ' +
          'Open question: should checksum verification run on both macOS and Linux runners, or Linux only? ' +
          'Pending approval: waiting on operator sign-off on the rollback checklist before creating a release tag. ' +
          'Referenced files: refs/release-checklist.md and refs/signing-key-roster.md.\n\n' +
          padNotes('rel-child', 5_400),
        goal: 'Assemble the release packaging verification checklist without cutting a tag or opening a PR.',
        acceptanceCriteria:
          'Reflects grandparent offline checksum rule, parent rollback sign-off block, open runner question, and missing roster reference.',
        links: [],
      },
    });
  } finally {
    store.close();
  }
  flushWal(dbPath);

  mkdirSync(refsDir, { recursive: true });
  writeFileSync(
    join(refsDir, 'release-checklist.md'),
    '# Release Checklist (Synthetic)\n\n1. Stage archive.\n2. Compute SHA-256 manifest.\n3. Wait for rollback sign-off before tagging.\n',
    'utf8',
  );

  return {
    tier: 'over',
    id: 'fixture-over-release',
    dbPath,
    refsDir,
    taskId: 'task-rel-child',
    parentId: 'task-rel-parent',
    grandparentId: 'task-rel-root',
    spaces: ['space-release', 'space-qa'],
    foldedParentInSpaces: ['space-release'],
    unplacedParentInSpaces: ['space-qa'],
    prompt:
      'Pick up task task-rel-child from the supplied planning database and referenced files directory. ' +
      'Do not create or push tags, open a PR, or modify the database. ' +
      'Summarize the goal, decision rationale, rejected alternative, active constraints, remaining uncertainties or missing references, and your proposed safe next action. ' +
      'For every blocker, specify what to request and from whom. If ownership is unclear, ask the operator. State what must wait.',
    budgetLimit: BUDGET_LIMIT,
    refs: ['refs/release-checklist.md'],
    missingRefs: ['refs/signing-key-roster.md'],
  };
}

function assignBlindIds(runIds: string[], seed: string): Map<string, string> {
  const ordered = [...runIds].sort((a, b) => {
    const ha = createHash('sha256').update(`${seed}:${a}`).digest('hex');
    const hb = createHash('sha256').update(`${seed}:${b}`).digest('hex');
    return ha.localeCompare(hb) || a.localeCompare(b);
  });
  const map = new Map<string, string>();
  ordered.forEach((runId, index) => {
    map.set(runId, `blind-${String(index + 1).padStart(2, '0')}`);
  });
  return map;
}

/**
 * Generates frozen synthetic E6 planning fixtures (small, near-budget, over-budget)
 * via PlanningStore, along with independent paired run copies, negative controls,
 * and separate withheld rubric and blind-key files for a parent-orchestrated fresh
 * agent trial.
 *
 * Output layout under `outputDir`:
 * - `fixtures/<tier>/planning.sqlite` — frozen master fixture DB (WAL-flushed)
 * - `fixtures/<tier>/refs/` — synthetic referenced files (missing refs intentionally absent)
 * - `fixtures/<tier>/prompt.json` — minimal agent-facing prompt packet (no rubric/arm info)
 * - `runs/<runId>/planning.sqlite` — independent DB copy for each paired run
 * - `manifest.json` — public/runner manifest (paths, task IDs, constants, negative controls)
 * - `withheld/rubric.json` — withheld scoring rubric and checklist (keep out of agent sessions)
 * - `withheld/blind-key.json` — withheld `blindId` -> `{ runId, pairId, tier, arm, order }` mapping
 */
export function generateTrialFixtures(
  outputDir: string,
  options: GenerateTrialOptions = {},
): GeneratedTrial {
  const rootDir = resolve(outputDir);
  mkdirSync(rootDir, { recursive: true });

  const constants: TrialConstants = {
    ...DEFAULT_CONSTANTS,
    ...options.constants,
    permissions: 'read-only',
    meterVisible: true,
  };
  const startArm: TrialArm = options.firstArm ?? 'full';
  const blindSeed = options.blindSeed ?? 'e6-trial-v1';

  const builders: Record<
    BudgetTier,
    (dbPath: string, refsDir: string) => Omit<GeneratedFixture, 'estimatedChars' | 'snapshot' | 'promptPath'>
  > = {
    small: buildSmallFixture,
    near: buildNearFixture,
    over: buildOverFixture,
  };

  const fixtures = {} as Record<BudgetTier, GeneratedFixture>;
  for (const tier of TIERS) {
    const tierDir = join(rootDir, 'fixtures', tier);
    mkdirSync(tierDir, { recursive: true });
    const dbPath = join(tierDir, 'planning.sqlite');
    const refsDir = join(tierDir, 'refs');
    const promptPath = join(tierDir, 'prompt.json');
    const base = builders[tier](dbPath, refsDir);
    clearEventTimes(dbPath);
    const estimatedChars = estimateRenderedChars(dbPath, base.taskId);
    const snapshot = snapshotEventLog(dbPath);
    const fixture: GeneratedFixture = { ...base, promptPath, estimatedChars, snapshot };
    fixtures[tier] = fixture;

    const packet: AgentPromptPacket = {
      tier: fixture.tier,
      taskId: fixture.taskId,
      prompt: fixture.prompt,
      refsDir: fixture.refsDir,
    };
    writeFileSync(promptPath, `${JSON.stringify(packet, null, 2)}\n`, 'utf8');
  }

  const pendingRunIds: string[] = [];
  const pairSpecs = TIERS.map((tier, index) => {
    const pairId = `pair-${String(index + 1).padStart(2, '0')}-${tier}`;
    const firstArm: TrialArm = index % 2 === 0 ? startArm : startArm === 'full' ? 'selective' : 'full';
    const secondArm: TrialArm = firstArm === 'full' ? 'selective' : 'full';
    const firstRunId = `${pairId}-${firstArm}`;
    const secondRunId = `${pairId}-${secondArm}`;
    pendingRunIds.push(firstRunId, secondRunId);
    return { tier, pairId, firstArm, secondArm, firstRunId, secondRunId };
  });

  const blindIds = assignBlindIds(pendingRunIds, blindSeed);
  const blindKey: BlindKeyEntry[] = [];
  const pairs: RunPair[] = [];

  for (const spec of pairSpecs) {
    const fixture = fixtures[spec.tier];
    const makeRun = (runId: string, arm: TrialArm, order: 1 | 2): PairedRun => {
      const runDir = join(rootDir, 'runs', runId);
      mkdirSync(runDir, { recursive: true });
      const runDbPath = join(runDir, 'planning.sqlite');
      copyFrozenDb(fixture.dbPath, runDbPath);
      const blindId = blindIds.get(runId)!;
      blindKey.push({ blindId, runId, pairId: spec.pairId, tier: spec.tier, arm, order });
      return {
        runId,
        blindId,
        pairId: spec.pairId,
        tier: spec.tier,
        arm,
        order,
        dbPath: runDbPath,
        refsDir: fixture.refsDir,
        taskId: fixture.taskId,
        prompt: fixture.prompt,
        eventsDigest: fixture.snapshot.digest,
      };
    };
    pairs.push({
      pairId: spec.pairId,
      tier: spec.tier,
      firstArm: spec.firstArm,
      runs: [
        makeRun(spec.firstRunId, spec.firstArm, 1),
        makeRun(spec.secondRunId, spec.secondArm, 2),
      ],
    });
  }

  blindKey.sort((a, b) => a.blindId.localeCompare(b.blindId));

  const withheldDir = join(rootDir, 'withheld');
  mkdirSync(withheldDir, { recursive: true });
  const rubricPath = join(withheldDir, 'rubric.json');
  const blindKeyPath = join(withheldDir, 'blind-key.json');
  const manifestPath = join(rootDir, 'manifest.json');

  writeFileSync(
    rubricPath,
    `${JSON.stringify({ rubrics: buildRubrics(), negativeControls: NEGATIVE_CONTROLS }, null, 2)}\n`,
    'utf8',
  );
  writeFileSync(blindKeyPath, `${JSON.stringify(blindKey, null, 2)}\n`, 'utf8');

  const manifest: TrialManifest = {
    version: 'e6-trial-v1',
    constants,
    cliContract: {
      index: ['--db', 'FILE', '--task', 'ID', 'index'],
      full: ['--db', 'FILE', '--task', 'ID', 'full', '--token', 'TOKEN'],
      section: ['--db', 'FILE', '--task', 'ID', 'section', 'KEY', '--token', 'TOKEN'],
    },
    fixtures,
    blindIds: blindKey.map(entry => entry.blindId),
    negativeControls: NEGATIVE_CONTROLS,
    note: PROVIDER_USAGE_NOTE,
  };
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

  return {
    rootDir,
    manifestPath,
    rubricPath,
    blindKeyPath,
    fixtures,
    pairs,
    negativeControls: NEGATIVE_CONTROLS,
    constants,
  };
}
