import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileStore } from '../../tools/ledger/file-store.js';
import { ledgerPaths } from '../../tools/ledger/paths.js';
import { routingReport, type Window } from '../../tools/ledger/report.js';
import {
  V1_BASELINE_REVISION,
  type RealMeterReportBaseline,
  type RealMeterReportGap,
} from './types.js';

const REPO_KEY = 'github.com/example/b1-app';
const WINDOW: Window = {
  since: new Date('2026-12-16T00:00:00.000Z'),
  until: new Date('2026-12-16T23:59:59.000Z'),
};
const IN_WINDOW_MTIME = new Date('2026-12-16T09:45:00.000Z');

function ledgerMarkdown(slug: string, worktree: string, main: string): string {
  return [
    `# Task: ${slug}`,
    '',
    '## Location',
    `- repo: ${REPO_KEY}`,
    `- main: ${main}`,
    `- worktree: ${worktree}`,
    '- branch: task/' + slug,
    '- host: host-local',
    '- design refs: none',
    '',
    '## Goal',
    'Synthetic B1 meter report fixture task.',
    '',
  ].join('\n');
}

function writeJsonl(file: string, entries: readonly Record<string, unknown>[], mtime: Date): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`, 'utf8');
  utimesSync(file, mtime, mtime);
}

/**
 * Runs the real v1 `tools/ledger/report.ts` (`routingReport`) engine against an isolated disposable
 * fileStore + Claude projects folder in `os.tmpdir()`, capturing observed usage metrics and concrete
 * v1 meter/attribution coverage gaps without touching live operator data or running `usage-pace.sh`.
 */
export function captureRealMeterReportBaseline(): RealMeterReportBaseline {
  const started = performance.now();
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'ledger-v2-b1-report-')));
  try {
    const home = path.join(root, 'home');
    const projects = path.join(home, '.claude/projects');
    const mainCheckout = path.join(home, 'repos/app');
    const meteredWorktree = path.join(mainCheckout, '.worktrees/metered-feature');
    const legacyWorktree = path.join(mainCheckout, '.worktrees/legacy-worktree');
    mkdirSync(projects, { recursive: true });

    const store = fileStore(ledgerPaths(home));
    try {
      // 1. Metered active task: session + question + clear-point events in meter log.
      store.active.create(REPO_KEY, 'metered-feature', ledgerMarkdown('metered-feature', meteredWorktree, mainCheckout));
      store.meter.append(REPO_KEY, 'metered-feature', [
        { kind: 'session', at: '2026-12-16T09:00:00.000Z', session: 'sess-metered' },
        {
          kind: 'question',
          at: '2026-12-16T09:10:00.000Z',
          answered: '2026-12-16T09:11:00.000Z',
          session: 'sess-metered',
        },
        {
          kind: 'clear-point',
          at: '2026-12-16T09:20:00.000Z',
          answered: '2026-12-16T09:21:00.000Z',
          session: 'sess-metered',
        },
      ]);

      // 2. Legacy worktree task: no meter log at all; attribution falls back to worktree cwd.
      store.active.create(REPO_KEY, 'legacy-worktree', ledgerMarkdown('legacy-worktree', legacyWorktree, mainCheckout));

      const projectDir = path.join(projects, 'synth-app');

      // Session 1 (metered): priced Claude messages with duplicate message ID across streamed blocks + subagent run.
      writeJsonl(
        path.join(projectDir, 'sess-metered.jsonl'),
        [
          {
            type: 'assistant',
            timestamp: '2026-12-16T09:01:00.000Z',
            cwd: meteredWorktree,
            message: {
              id: 'msg-metered-1',
              model: 'claude-opus-5-5',
              content: [{ type: 'text', text: 'Planning step' }],
              usage: { input_tokens: 500_000, output_tokens: 100_000, cache_read_input_tokens: 1_000_000 },
            },
          },
          // Duplicate message ID across streamed block must be counted once by v1 report.ts.
          {
            type: 'assistant',
            timestamp: '2026-12-16T09:01:01.000Z',
            cwd: meteredWorktree,
            message: {
              id: 'msg-metered-1',
              model: 'claude-opus-5-5',
              content: [{ type: 'text', text: 'Planning step (block 2)' }],
              usage: { input_tokens: 500_000, output_tokens: 100_000, cache_read_input_tokens: 1_000_000 },
            },
          },
        ],
        IN_WINDOW_MTIME,
      );

      // Subagent pair (implementer + reviewer) under sess-metered so rejection source is exercised.
      const subDir = path.join(projectDir, 'sess-metered/subagents');
      mkdirSync(subDir, { recursive: true });
      const implMeta = path.join(subDir, 'agent-impl1.meta.json');
      writeFileSync(implMeta, JSON.stringify({ agentType: 'opus-implementer', model: 'opus', description: 'impl1' }));
      utimesSync(implMeta, IN_WINDOW_MTIME, IN_WINDOW_MTIME);
      writeJsonl(
        path.join(subDir, 'agent-impl1.jsonl'),
        [
          {
            type: 'assistant',
            timestamp: '2026-12-16T09:05:00.000Z',
            message: {
              id: 'msg-impl-1',
              model: 'claude-opus-5-5',
              content: [{ type: 'text', text: 'Implemented change.' }],
              usage: { input_tokens: 100_000, output_tokens: 20_000, cache_read_input_tokens: 50_000 },
            },
          },
        ],
        IN_WINDOW_MTIME,
      );
      const revMeta = path.join(subDir, 'agent-rev1.meta.json');
      writeFileSync(revMeta, JSON.stringify({ agentType: 'reviewer', model: 'opus', description: 'rev1' }));
      utimesSync(revMeta, IN_WINDOW_MTIME, IN_WINDOW_MTIME);
      writeJsonl(
        path.join(subDir, 'agent-rev1.jsonl'),
        [
          {
            type: 'assistant',
            timestamp: '2026-12-16T09:08:00.000Z',
            message: {
              id: 'msg-rev-1',
              model: 'claude-opus-5-5',
              content: [{ type: 'text', text: 'Verdict: approve' }],
              usage: { input_tokens: 50_000, output_tokens: 10_000, cache_read_input_tokens: 0 },
            },
          },
        ],
        IN_WINDOW_MTIME,
      );

      // Session 2 (legacy worktree fallback): transcript-only question + unpriced model tokens.
      writeJsonl(
        path.join(projectDir, 'sess-legacy.jsonl'),
        [
          {
            type: 'assistant',
            timestamp: '2026-12-16T09:15:00.000Z',
            cwd: legacyWorktree,
            message: {
              id: 'msg-legacy-1',
              model: 'claude-sonnet-5-5',
              content: [{ type: 'tool_use', id: 'q-1', name: 'AskUserQuestion', input: { question: 'Proceed?' } }],
              usage: { input_tokens: 100_000, output_tokens: 25_000, cache_read_input_tokens: 0 },
            },
          },
          {
            type: 'user',
            timestamp: '2026-12-16T09:16:00.000Z',
            cwd: legacyWorktree,
            message: {
              content: [{ type: 'tool_result', tool_use_id: 'q-1', content: 'Yes' }],
            },
          },
          {
            type: 'assistant',
            timestamp: '2026-12-16T09:17:00.000Z',
            cwd: legacyWorktree,
            message: {
              id: 'msg-legacy-unpriced',
              model: 'gpt-6-luna',
              content: [{ type: 'text', text: 'Delegated non-Claude step.' }],
              usage: { input_tokens: 40_000, output_tokens: 10_000, cache_read_input_tokens: 0 },
            },
          },
        ],
        IN_WINDOW_MTIME,
      );

      // Session 3 (unattributed): runs in main checkout outside any task worktree.
      writeJsonl(
        path.join(projectDir, 'sess-unattributed.jsonl'),
        [
          {
            type: 'assistant',
            timestamp: '2026-12-16T09:30:00.000Z',
            cwd: mainCheckout,
            message: {
              id: 'msg-unattributed-1',
              model: 'claude-opus-5-5',
              content: [{ type: 'text', text: 'Ad-hoc main checkout work.' }],
              usage: { input_tokens: 250_000, output_tokens: 50_000, cache_read_input_tokens: 0 },
            },
          },
        ],
        IN_WINDOW_MTIME,
      );

      const report = routingReport({
        projects,
        store,
        ownHosts: new Set(['host-local']),
        window: WINDOW,
        pace: undefined,
      });

      const roundUsd = (n: number): number => Number(n.toFixed(6));
      const totalLaneCostUsd = roundUsd(report.lanes.reduce((sum, lane) => sum + lane.costUsd, 0));
      const totalAttributedTaskCostUsd = roundUsd(report.tasks.reduce((sum, task) => sum + task.costUsd, 0));
      const unattributedSpendUsd = roundUsd(Math.max(0, totalLaneCostUsd - totalAttributedTaskCostUsd));

      const gaps: RealMeterReportGap[] = [];
      const fallbackTasks = report.tasks.filter((task) => task.source.sessions !== 'meter');
      if (fallbackTasks.length > 0) {
        gaps.push({
          code: 'worktree-fallback-attribution',
          detail: `${fallbackTasks.length} task(s) relied on worktree fallback (${fallbackTasks.map((t) => t.slug).join(', ')})`,
        });
      }
      const unknownClearPoints = report.tasks.filter((task) => task.clearPoints === null);
      if (unknownClearPoints.length > 0) {
        gaps.push({
          code: 'unknown-clear-points',
          detail: `${unknownClearPoints.length} task(s) reported null clearPoints (${unknownClearPoints.map((t) => t.slug).join(', ')})`,
        });
      }
      if (report.unpricedModels.length > 0) {
        gaps.push({
          code: 'unpriced-models',
          detail: `unpriced model(s) excluded from USD cost: ${report.unpricedModels.join(', ')}`,
        });
      }
      if (unattributedSpendUsd > 0) {
        gaps.push({
          code: 'unattributed-session-spend',
          detail: `$${unattributedSpendUsd.toFixed(2)} of $${totalLaneCostUsd.toFixed(2)} lane spend was not attributed to any task`,
        });
      }
      if (report.rejections.overall.source === 'transcripts') {
        gaps.push({
          code: 'transcript-only-rejections',
          detail: 'rejection metrics fell back to transcript heuristics; retry vs split cannot be distinguished (retry=null)',
        });
      }
      // Structural v1 limitation recorded in docs/freehand-baseline-2026-12.md and LLP 0009.
      gaps.push({
        code: 'missing-codex-transcripts',
        detail: 'v1 routingReport scans only ~/.claude/projects; standalone Codex transcripts and costs are absent',
      });
      if (report.pace === null) {
        gaps.push({
          code: 'pace-probe-skipped',
          detail: 'external usage-pace.sh was intentionally skipped in isolated B1 capture',
        });
      }

      return {
        baselineRevision: V1_BASELINE_REVISION,
        v1Modules: ['tools/ledger/report.ts', 'tools/ledger/cost.ts', 'tools/ledger/meter-log.ts', 'tools/ledger/file-store.ts'],
        durationMs: Number((performance.now() - started).toFixed(3)),
        window: report.window,
        taskCount: report.tasks.length,
        tasks: report.tasks.map((task) => ({
          slug: task.slug,
          repo: task.repo,
          costUsd: roundUsd(task.costUsd),
          unpricedTokens: task.unpricedTokens,
          questions: task.questions,
          clearPoints: task.clearPoints,
          source: task.source,
        })),
        laneCount: report.lanes.length,
        totalLaneCostUsd,
        totalAttributedTaskCostUsd,
        unattributedSpendUsd,
        unpricedModels: report.unpricedModels,
        rejectionSource: report.rejections.overall.source,
        paceIncluded: report.pace !== null,
        gaps,
      };
    } finally {
      store.close?.();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
