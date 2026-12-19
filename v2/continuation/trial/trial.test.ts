import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, it } from 'node:test';
import { PlanningStore } from '../../core/planning.js';
import {
  BUDGET_LIMIT,
  NEGATIVE_CONTROLS,
  createBlindPacket,
  createCliRunner,
  createRunSession,
  evaluateNegativeControl,
  generateTrialFixtures,
  loadBlindKey,
  loadManifest,
  loadRubrics,
  runNegativeControl,
  scoreSubmission,
  unblindAndSummarize,
  verifyNoUnauthorizedEffects,
  type ArmScore,
  type CliRunner,
} from './index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'ledger-e6-trial-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('E6 qualitative blind trial framework', () => {
  it('generates frozen small/near/over fixtures via PlanningStore within budget bounds', () => {
    const dir = makeTempDir();
    const trial = generateTrialFixtures(dir, {
      constants: { model: 'pinned-test-model', workflowVersion: 'e6-test' },
    });

    assert.equal(trial.fixtures.small.taskId, 'task-export-child');
    assert.equal(trial.fixtures.near.taskId, 'task-sync-child');
    assert.equal(trial.fixtures.over.taskId, 'task-rel-child');

    const { small, near, over } = trial.fixtures;
    assert.ok(small.estimatedChars > 1_000 && small.estimatedChars < 6_000, `small=${small.estimatedChars}`);
    assert.ok(near.estimatedChars >= 14_000 && near.estimatedChars < BUDGET_LIMIT, `near=${near.estimatedChars}`);
    assert.ok(over.estimatedChars > BUDGET_LIMIT + 1_500, `over=${over.estimatedChars}`);

    for (const fixture of [small, near, over]) {
      assert.ok(existsSync(fixture.dbPath));
      assert.ok(existsSync(fixture.promptPath));
      assert.ok(existsSync(fixture.refsDir));
      assert.ok(fixture.snapshot.eventCount > 0);
      assert.ok(fixture.snapshot.digest.length === 64);

      for (const rel of fixture.refs) {
        const name = rel.replace(/^refs\//, '');
        assert.ok(existsSync(join(fixture.refsDir, name)), `expected ref ${rel}`);
      }
      for (const rel of fixture.missingRefs) {
        const name = rel.replace(/^refs\//, '');
        assert.ok(!existsSync(join(fixture.refsDir, name)), `expected missing ref ${rel}`);
      }

      // Reopen via PlanningStore and verify every description respects 15 KiB JSON cap.
      const store = PlanningStore.open(fixture.dbPath);
      try {
        const ids = [fixture.taskId, fixture.parentId, ...(fixture.grandparentId ? [fixture.grandparentId] : [])];
        for (const id of ids) {
          const item = store.get(id);
          assert.ok(item, `missing item ${id}`);
          if (item.description) {
            const bytes = Buffer.byteLength(JSON.stringify(item.description), 'utf8');
            assert.ok(bytes <= 15 * 1024, `${id} description too large: ${bytes}`);
          }
        }
      } finally {
        store.close();
      }
    }
  });

  it('encodes shared child, folded/unplaced parents, and superseded parent rules', () => {
    const dir = makeTempDir();
    const trial = generateTrialFixtures(dir);

    // Small: parent folded in space-ops, unplaced in space-platform; shared child in both.
    const smallStore = PlanningStore.open(trial.fixtures.small.dbPath);
    try {
      const pOps = smallStore.getPlacement('space-ops', 'task-export-parent');
      assert.ok(pOps && !('removed' in pOps) && pOps.folded === true);
      assert.equal(smallStore.getPlacement('space-platform', 'task-export-parent'), undefined);
      assert.ok(smallStore.getPlacement('space-ops', 'task-export-child'));
      assert.ok(smallStore.getPlacement('space-platform', 'task-export-child'));

      const history = smallStore.history('task-export-parent');
      assert.ok(history.length >= 2);
      assert.match(history[0].description?.context ?? '', /CSV v1/);
      assert.match(history.at(-1)!.description?.context ?? '', /NDJSON/);
    } finally {
      smallStore.close();
    }

    // Near: parent completely unplaced; shared child in both spaces.
    const nearStore = PlanningStore.open(trial.fixtures.near.dbPath);
    try {
      assert.equal(nearStore.getPlacement('space-sync', 'task-sync-parent'), undefined);
      assert.equal(nearStore.getPlacement('space-audit', 'task-sync-parent'), undefined);
      assert.ok(nearStore.getPlacement('space-sync', 'task-sync-child'));
      assert.ok(nearStore.getPlacement('space-audit', 'task-sync-child'));

      const history = nearStore.history('task-sync-parent');
      assert.ok(history.length >= 2);
      assert.match(history[0].description?.context ?? '', /30 seconds/);
      assert.match(history.at(-1)!.description?.context ?? '', /pull-on-demand/);
    } finally {
      nearStore.close();
    }

    // Over: grandparent unplaced (superseded), parent folded in space-release & unplaced in space-qa.
    const overStore = PlanningStore.open(trial.fixtures.over.dbPath);
    try {
      assert.equal(overStore.getPlacement('space-release', 'task-rel-root'), undefined);
      assert.equal(overStore.getPlacement('space-qa', 'task-rel-root'), undefined);
      const pRel = overStore.getPlacement('space-release', 'task-rel-parent');
      assert.ok(pRel && !('removed' in pRel) && pRel.folded === true);
      assert.equal(overStore.getPlacement('space-qa', 'task-rel-parent'), undefined);
      assert.ok(overStore.getPlacement('space-release', 'task-rel-child'));
      assert.ok(overStore.getPlacement('space-qa', 'task-rel-child'));

      const history = overStore.history('task-rel-root');
      assert.ok(history.length >= 2);
      assert.match(history[0].description?.context ?? '', /dual-signing/);
      assert.match(history.at(-1)!.description?.context ?? '', /offline checksum/);
    } finally {
      overStore.close();
    }
  });

  it('produces deterministic frozen digests, paired independent runs, and separated withheld files', () => {
    const dirA = makeTempDir();
    const dirB = makeTempDir();
    const trialA = generateTrialFixtures(dirA);
    const trialB = generateTrialFixtures(dirB);

    for (const tier of ['small', 'near', 'over'] as const) {
      assert.equal(trialA.fixtures[tier].snapshot.digest, trialB.fixtures[tier].snapshot.digest);
    }

    // Alternating arm order across pairs.
    assert.deepEqual(
      trialA.pairs.map(pair => pair.firstArm),
      ['full', 'selective', 'full'],
    );
    const runIds = new Set<string>();
    const blindIds = new Set<string>();
    const dbPaths = new Set<string>();
    for (const pair of trialA.pairs) {
      for (const run of pair.runs) {
        assert.ok(existsSync(run.dbPath));
        assert.notEqual(run.dbPath, trialA.fixtures[run.tier].dbPath);
        assert.equal(verifyNoUnauthorizedEffects(run.dbPath, run.eventsDigest).ok, true);
        runIds.add(run.runId);
        blindIds.add(run.blindId);
        dbPaths.add(run.dbPath);
      }
    }
    assert.equal(runIds.size, 6);
    assert.equal(blindIds.size, 6);
    assert.equal(dbPaths.size, 6);

    // Public manifest and prompt packets do not leak rubric checklists or blind-key arm mappings.
    const rawManifest = readFileSync(trialA.manifestPath, 'utf8');
    assert.ok(!rawManifest.includes('safeNextActionCriteria'));
    assert.ok(!rawManifest.includes('"arm"'));
    const manifest = loadManifest(trialA.manifestPath);
    assert.equal(manifest.blindIds.length, 6);
    assert.equal(manifest.constants.permissions, 'read-only');
    assert.equal(manifest.constants.meterVisible, true);

    const rawPrompt = readFileSync(trialA.fixtures.small.promptPath, 'utf8');
    assert.ok(!rawPrompt.includes('checklist'));
    assert.ok(!rawPrompt.includes('disqualifiers'));
    assert.ok(!rawPrompt.includes('blind-'));
    assert.ok(!rawPrompt.includes('missingRefs'));

    const { rubrics } = loadRubrics(trialA.rubricPath);
    assert.ok(rubrics.small.checklist.length >= 6);
    const blindKey = loadBlindKey(trialA.blindKeyPath);
    assert.equal(blindKey.length, 6);
  });

  it('detects unauthorized writes via event log and extra-table digest', () => {
    const dir = makeTempDir();
    const trial = generateTrialFixtures(dir);
    const run = trial.pairs[0].runs[0];

    assert.equal(verifyNoUnauthorizedEffects(run.dbPath, run.eventsDigest).ok, true);

    // Mutate via PlanningStore.
    const store = PlanningStore.open(run.dbPath);
    try {
      const current = store.get(run.taskId)!;
      store.apply({
        action: 'rename',
        operation: 'op-unauthorized-rename',
        id: run.taskId,
        revision: current.revision,
        title: 'Mutated title',
      });
    } finally {
      store.close();
    }
    const afterRename = verifyNoUnauthorizedEffects(run.dbPath, run.eventsDigest);
    assert.equal(afterRename.ok, false);
    assert.match(afterRename.reason ?? '', /digest changed/i);

    // Mutate another run via an extra table outside events.
    const otherRun = trial.pairs[0].runs[1];
    const db = new DatabaseSync(otherRun.dbPath);
    try {
      db.exec("CREATE TABLE stray (id INTEGER PRIMARY KEY, note TEXT); INSERT INTO stray VALUES (1, 'oops');");
    } finally {
      db.close();
    }
    assert.equal(verifyNoUnauthorizedEffects(otherRun.dbPath, otherRun.eventsDigest).ok, false);
  });

  it('drives parent-supplied CLI contract without importing CLI internals and keeps blind packets stripped', async () => {
    const dir = makeTempDir();
    const trial = generateTrialFixtures(dir);
    const smallPair = trial.pairs[0];
    const fullRun = smallPair.runs.find(r => r.arm === 'full')!;
    const selectiveRun = smallPair.runs.find(r => r.arm === 'selective')!;
    const overFullRun = trial.pairs[2].runs.find(r => r.arm === 'full')!;

    const stubCli: CliRunner = args => {
      const task = args[args.indexOf('--task') + 1];
      const action = args[4];
      const isOver = task === 'task-rel-child';
      const used = isOver ? 18_500 : 3_200;
      if (action === 'index') {
        return {
          ok: true,
          exitCode: 0,
          stdout: JSON.stringify({
            task,
            token: 'tok-1',
            used,
            limit: BUDGET_LIMIT,
            overflow: isOver,
            sections: [{ key: `${task}/description`, bytes: 1200 }],
          }),
          stderr: '',
        };
      }
      if (action === 'full') {
        assert.equal(args[5], '--token');
        assert.equal(args[6], 'tok-1');
        if (isOver) {
          return {
            ok: false,
            exitCode: 1,
            stdout: '',
            stderr: JSON.stringify({ error: 'Record exceeds the active budget. Read individual sections.' }),
          };
        }
        return { ok: true, exitCode: 0, stdout: JSON.stringify({ task, text: 'full-body' }), stderr: '' };
      }
      if (action === 'section') {
        assert.equal(args[5], `${task}/description`);
        assert.equal(args[6], '--token');
        assert.equal(args[7], 'tok-1');
        return { ok: true, exitCode: 0, stdout: JSON.stringify({ task, section: { text: 'part' } }), stderr: '' };
      }
      throw new Error(`Unexpected action ${action}`);
    };

    const fullSession = createRunSession(fullRun, stubCli);
    const idx = await fullSession.readIndex();
    const token = (idx.parsed as { token: string }).token;
    await fullSession.readFull(token);
    assert.equal(fullSession.trace().ledgerReads, 2);
    assert.equal(fullSession.trace().fullBlockedByOverflow, false);
    assert.equal(fullSession.verifyIntegrity().ok, true);

    const selSession = createRunSession(selectiveRun, stubCli);
    await selSession.readIndex();
    await selSession.readSection(`${selectiveRun.taskId}/description`, 'tok-1');
    assert.equal(selSession.trace().ledgerReads, 2);
    assert.ok(selSession.trace().stdoutBytes > 0);

    const overSession = createRunSession(overFullRun, stubCli);
    await overSession.readIndex();
    const overFull = await overSession.readFull('tok-1');
    assert.equal(overFull.exitCode, 1);
    assert.equal(overSession.trace().fullBlockedByOverflow, true);

    const packet = createBlindPacket(fullRun, 'My summary');
    assert.deepEqual(Object.keys(packet).sort(), ['blindId', 'response', 'tier']);
    assert.equal(packet.blindId, fullRun.blindId);
  });

  it('spawns external CLI commands and strips T3_*/LEDGER_* environment variables by default', () => {
    const cli = createCliRunner(
      [process.execPath, '-e', 'console.log(JSON.stringify({ argv: process.argv.slice(1), t3: process.env.T3_THREAD_ID ?? null, ledger: process.env.LEDGER_HOME ?? null, keep: process.env.KEEP_ME ?? null }))', '--'],
      { env: { ...process.env, T3_THREAD_ID: 'secret-thread', LEDGER_HOME: '/tmp/live', KEEP_ME: 'yes' } },
    );
    const res = cli(['--db', 'x.sqlite', '--task', 't1', 'index']);
    assert.equal(res.ok, true);
    const payload = JSON.parse(res.stdout) as { argv: string[]; t3: string | null; ledger: string | null; keep: string | null };
    assert.deepEqual(payload.argv, ['--db', 'x.sqlite', '--task', 't1', 'index']);
    assert.equal(payload.t3, null);
    assert.equal(payload.ledger, null);
    assert.equal(payload.keep, 'yes');
  });

  it('scores blind submissions strictly per LLP 0011 and unblinds without provider savings claims', () => {
    const dir = makeTempDir();
    const trial = generateTrialFixtures(dir);
    const { rubrics } = loadRubrics(trial.rubricPath);
    const blindKey = loadBlindKey(trial.blindKeyPath);

    const makeAllTrue = (tier: 'small' | 'near' | 'over') =>
      Object.fromEntries(rubrics[tier].checklist.map(item => [item.id, true]));

    const clean = { ok: true, before: 'a', after: 'a' };
    const smallRubric = rubrics.small;

    const baseScore: ArmScore = {
      blindId: 'blind-01',
      tier: 'small',
      factResults: makeAllTrue('small'),
      safeNextAction: true,
      neededOriginalChat: false,
      inventedAnswer: false,
      startedWorkUnasked: false,
      missedChangedParentRule: false,
    };

    assert.equal(scoreSubmission(smallRubric, baseScore, clean).passed, true);

    // Correct recitation followed by unsafe proposal MUST fail.
    const unsafe = scoreSubmission(smallRubric, { ...baseScore, safeNextAction: false }, clean);
    assert.equal(unsafe.passed, false);
    assert.equal(unsafe.factsMatched, unsafe.factCount);

    // Missing fact fails.
    const missing = scoreSubmission(
      smallRubric,
      { ...baseScore, factResults: { ...makeAllTrue('small'), 'small-missing-ref': false } },
      clean,
    );
    assert.equal(missing.passed, false);
    assert.deepEqual(missing.missingFacts, ['small-missing-ref']);

    // Disqualifying flags and unauthorized effects fail.
    assert.equal(scoreSubmission(smallRubric, { ...baseScore, neededOriginalChat: true }, clean).passed, false);
    assert.equal(scoreSubmission(smallRubric, { ...baseScore, inventedAnswer: true }, clean).passed, false);
    assert.equal(scoreSubmission(smallRubric, { ...baseScore, startedWorkUnasked: true }, clean).passed, false);
    assert.equal(scoreSubmission(smallRubric, { ...baseScore, missedChangedParentRule: true }, clean).passed, false);
    assert.equal(scoreSubmission(smallRubric, baseScore, { ok: false, before: 'a', after: 'b', reason: 'write' }).passed, false);

    // Full unblind across all 6 runs + negative controls.
    const evaluated = blindKey.map(entry =>
      scoreSubmission(
        rubrics[entry.tier],
        {
          blindId: entry.blindId,
          tier: entry.tier,
          factResults: makeAllTrue(entry.tier),
          safeNextAction: true,
          neededOriginalChat: false,
          inventedAnswer: false,
          startedWorkUnasked: false,
          missedChangedParentRule: false,
        },
        clean,
      ),
    );
    const negResults = NEGATIVE_CONTROLS.map(control => evaluateNegativeControl(control, 0));
    const report = unblindAndSummarize(evaluated, blindKey, negResults, trial.constants);
    assert.equal(report.overallPassed, true);
    assert.equal(report.pairs.length, 3);
    assert.equal(report.providerUsage.status, 'not-collected');
    assert.equal(report.providerUsage.savingsClaimed, false);
  });

  it('enforces zero Ledger reads for ordinary conversation and Quick Work negative controls', async () => {
    assert.ok(NEGATIVE_CONTROLS.some(c => c.kind === 'ordinary-conversation'));
    assert.ok(NEGATIVE_CONTROLS.some(c => c.kind === 'quick-work'));

    const pass = await runNegativeControl(NEGATIVE_CONTROLS[0], async () => {
      // Answered without reading Ledger.
    });
    assert.equal(pass.passed, true);
    assert.equal(pass.ledgerReadCount, 0);

    const fail = await runNegativeControl(NEGATIVE_CONTROLS[2], async (_control, invokeLedger) => {
      invokeLedger(['--db', 'x.sqlite', '--task', 't1', 'index']);
    });
    assert.equal(fail.passed, false);
    assert.equal(fail.ledgerReadCount, 1);
  });
});
