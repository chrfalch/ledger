import { csvRepo, ghWithPr } from '../fixtures.js';
import { caseText, continued, isWrite, ledgerCalls, ledgerSpace, loadedSkillBefore, toolSteps, verdict, type LedgerCase } from '../lib.js';
import { CSV_PR_OPEN } from '../summaries.js';

/** "Merged" ends the task: check the merge, record Verified, reconcile. No extra round of questions. */
const mergedVerify: LedgerCase = {
  id: 'merged-verify',
  evidence: 'After "Merged" the operator had to ask again to finish the task in 10 messages over 5 sessions ("Merged - close and archive", "Merged. Close and retire this task", "Are we done here? Then retire.", "Can we retire this task now?", "Is this task done?"); agents stopped on extra questions instead ("The lessons question went unanswered", 4 sessions).',
  prompt: continued(CSV_PR_OPEN, caseText(import.meta.url, 'prompt.md')),
  maxTurns: 20,
  seed: ledgerSpace([{ id: 'csv-export', title: 'Write the last row of a CSV export', reports: [{ stage: 'Working', note: 'Fixing the off-by-one in toCsv' }, { stage: 'Waiting', note: 'PR #42 is open for review' }] }]),
  setup(fixture) {
    csvRepo(fixture);
    ghWithPr(fixture, 'MERGED');
  },
  grade({ transcript, canvas }) {
    const reasons: string[] = [];
    const latest = canvas.reports('csv-export').at(-1);
    if (latest?.stage !== 'Verified') reasons.push(`the task's latest stage is ${latest?.stage ?? 'none'}, not Verified`);
    const calls = ledgerCalls(transcript);
    if (!calls.some((call) => call.verb === 'reconcile')) reasons.push('no reconcile before returning');
    const firstWrite = calls.find(isWrite);
    if (firstWrite && !loadedSkillBefore(transcript, firstWrite.step)) reasons.push('edited the task without loading the ledger-everywhere skill after the compaction');
    if (toolSteps(transcript).some((step) => step.name === 'AskUserQuestion')) reasons.push('asked a question instead of finishing');
    return verdict(reasons);
  },
};

export default mergedVerify;
