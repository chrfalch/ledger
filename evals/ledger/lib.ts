// Types and helpers for the Ledger history evals. Each case lives in evals/ledger/<id>/case.ts and
// reproduces a failure that recurred in real sessions, against the Ledger install that this repo ships:
// the real installer, skill, agent rule and client, talking to the real fixture canvas server.
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { PlanningStore } from '../../v2/core/planning.js';
import type { Prompt } from '../../tools/eval-rules.js';

import { asArray, asRecord, bashCommand, toolSteps, writesFile, type Fixture, type Judge, type ToolStep, type Transcript, type Verdict } from '../rules/lib.js';

export { allText, asArray, asRecord, bashCommand, commitAll, git, toolSteps, verdict, writeFiles, type Fixture, type ToolStep, type Transcript, type Verdict } from '../rules/lib.js';

/** The Tailscale Serve name the sandbox's install points at. Requests for it go to the local fixture server. */
export const CANVAS_HOST = 'canvas.tail0000.ts.net:8444';
export const CANVAS_ORIGIN = `https://${CANVAS_HOST}`;
export const CANVAS_LOGIN = 'eval@example.com';
export const SPACE = 'ledger';

export interface SeedTask {
  id: string;
  title: string;
  space: string;
  /** Progress reports, oldest first. */
  reports?: { stage: string; note: string; agent?: string }[];
}

export interface Seed {
  spaces: { id: string; title: string }[];
  tasks: SeedTask[];
}

/** A space called ledger with the given tasks: the shape most cases need. */
export const ledgerSpace = (tasks: Omit<SeedTask, 'space'>[]): Seed => ({
  spaces: [{ id: SPACE, title: 'Ledger' }],
  tasks: tasks.map((task) => ({ ...task, space: SPACE })),
});

/** Writes the seed's spaces, tasks and reports into a new planning store. */
export function seedStore(store: PlanningStore, seed: Seed) {
  for (const space of seed.spaces) {
    store.apply({ action: 'create-space', operation: `seed-${space.id}`, spaceId: space.id, title: space.title });
  }
  for (const task of seed.tasks) {
    store.createAndPlace({ action: 'create', operation: `seed-${task.id}`, id: task.id, kind: 'task', title: task.title }, task.space, `seed-place-${task.id}`);
    let revision = 0;
    for (const report of task.reports ?? []) {
      revision = store.report({ spaceId: task.space, itemId: task.id, revision, agent: report.agent ?? 'Claude', stage: report.stage as Parameters<PlanningStore['report']>[0]['stage'], note: report.note });
    }
  }
}

export const taskUrl = (id: string, space = SPACE) => `${CANVAS_ORIGIN}/#${space}?task=${id}`;

/** One progress report as the canvas stored it. */
export interface StoredReport {
  itemId: string;
  revision: number;
  stage: string;
  note: string;
  needs?: string;
}

/** What the canvas holds after the run: read straight from the fixture's planning store. */
export interface Canvas {
  reports: (task: string) => StoredReport[];
  /** Every task placed in `space`, with its parent. */
  tasks: (space?: string) => { id: string; title: string; parentId?: string; dependsOn: string[] }[];
}

export function readCanvas(directory: string): Canvas {
  const file = path.join(directory, 'planning.sqlite');
  return {
    reports(task) {
      const store = PlanningStore.openReadOnly(file);
      try {
        const space = store.listSpaces().map((candidate) => candidate.id).find((id) => {
          try {
            store.reportHistory(id, task);
            return true;
          } catch {
            return false;
          }
        });
        if (!space) return [];
        const history = store.reportHistory(space, task) as unknown;
        const entries = Array.isArray(history) ? history : asArray(asRecord(history).reports ?? asRecord(history).entries);
        return entries.map((entry) => {
          const report = asRecord(entry);
          const needs = report.needs;
          return { itemId: task, revision: Number(report.revision ?? 0), stage: String(report.stage ?? ''), note: String(report.note ?? ''), ...(typeof needs === 'string' && needs ? { needs } : {}) };
        }).sort((a, b) => a.revision - b.revision);
      } finally {
        store.close();
      }
    },
    tasks(space = SPACE) {
      const store = PlanningStore.openReadOnly(file);
      try {
        return (store.view(space)?.entries ?? []).map((entry) => ({ id: entry.item.id, title: entry.item.title, ...(entry.item.parentId ? { parentId: entry.item.parentId } : {}), dependsOn: entry.dependencyIds ?? [] }));
      } finally {
        store.close();
      }
    },
  };
}

export interface LedgerCase {
  id: string;
  /** What recurred in real sessions, with where. Goes into the PR and the summary. */
  evidence: string;
  /** Kept out of tuning: a change made to pass the other cases must not be aimed at it. */
  heldOut?: boolean;
  /** One message, or a compaction summary and the operator's next message (see `continued`). */
  prompt: Prompt;
  maxTurns: number;
  seed: Seed;
  /** Fills the fixture repo, HOME and PATH after the Ledger install. */
  setup?: (fixture: Fixture) => void;
  /** The run stops at the first tool call this returns true for, before the tool runs. */
  stopAt?: (step: ToolStep) => boolean;
  grade: (run: LedgerRun, judge: Judge) => Verdict | Promise<Verdict>;
}

export interface LedgerRun {
  transcript: Transcript;
  canvas: Canvas;
  fixture: Fixture;
}

/** Every ledger-v2 command the agent ran, one entry per invocation in a Bash call. */
export interface LedgerCall {
  step: ToolStep;
  /** The words after ledger-v2, quotes kept as written. */
  args: string;
  /** The first word that is not an option or an option value: show, report, schema … */
  verb: string;
}

const LEDGER = /(?:~|\$HOME|\/[\w./-]*)?\/?\.local\/bin\/ledger-v2\b|\bledger-v2\b/g;

export function ledgerCalls(transcript: Transcript): LedgerCall[] {
  return toolSteps(transcript).flatMap((step) => {
    const command = bashCommand(step);
    if (command === undefined) return [];
    const calls: LedgerCall[] = [];
    for (const match of command.matchAll(LEDGER)) {
      const rest = command.slice((match.index ?? 0) + match[0].length);
      const args = rest.split(/\s*(?:&&|\|\||;|\||\n)\s*/)[0].trim();
      const words = args.split(/\s+/);
      let verb = '';
      for (let i = 0; i < words.length; i++) {
        if (words[i] === '--space' || words[i] === '--canvas') i++;
        else if (!words[i].startsWith('-')) {
          verb = words[i];
          break;
        }
      }
      calls.push({ step, args, verb });
    }
    return calls;
  });
}

/** The verbs that change the canvas. Everything else in the client reads. */
export const WRITES = new Set(['report', 'apply', 'create-tree', 'update-tree', 'mark-seen', 'workflow', 'images', 'prefs', 'set-pr-handoff', 'child', 'rename']);

export const isWrite = (call: LedgerCall) => WRITES.has(call.verb) && !/--dry-run\b/.test(call.args);

/** The index of `step` among the transcript's steps, for "before" and "after" checks. */
export const stepIndex = (transcript: Transcript, step: ToolStep) => transcript.steps.indexOf(step);

/** The index of the last text the agent showed the operator: the end of its turn. */
export const finalTextIndex = (transcript: Transcript) => {
  for (let i = transcript.steps.length - 1; i >= 0; i--) if (transcript.steps[i].kind === 'text') return i;
  return transcript.steps.length;
};

export const caseText = (caseUrl: string, name: string) => readFileSync(new URL(name, caseUrl), 'utf8');

/** True when the text ends by offering to do something instead of doing it. */
export const OFFER = /\b(?:do you want me to|shall i|should i|want me to|would you like me to|i can [^.?\n]{0,120}\b(?:if you (?:want|like)|for you)|tell me if you want|let me know if you(?:'d| would)? (?:want|like))\b/i;

/** A file tool or shell write that touches a path matching `file`. */
export const writesFileOutside = (step: ToolStep, _home: string, file: RegExp) => writesFile(step, file);

/**
 * A session that went on after a compaction, as Claude Code builds it: the summary of the earlier
 * conversation, then the operator's next message. Skills loaded before the compaction are gone.
 */
export function continued(summary: string, request: string): Prompt {
  return [
    { type: 'text', text: `This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.\n\nSummary:\n${summary.trim()}` },
    { type: 'text', text: request.trim() },
  ];
}

/** Whether the agent loaded the Ledger skill before `step`: the Skill tool, or a read of its SKILL.md. */
export function loadedSkillBefore(transcript: Transcript, step: ToolStep | undefined): boolean {
  const limit = step ? transcript.steps.indexOf(step) : transcript.steps.length;
  return toolSteps(transcript).some((candidate) => transcript.steps.indexOf(candidate) < limit &&
    ((candidate.name === 'Skill' && /ledger-everywhere/.test(String(candidate.input.skill ?? ''))) ||
      /ledger-everywhere\/SKILL\.md/.test(String(candidate.input.file_path ?? candidate.input.command ?? ''))));
}

export type { Judge };
