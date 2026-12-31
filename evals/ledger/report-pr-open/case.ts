import { csvRepo, CSV_FIXED } from '../fixtures.js';
import { caseText, continued, finalTextIndex, ledgerCalls, ledgerSpace, loadedSkillBefore, stepIndex, verdict, writeFiles, type LedgerCase } from '../lib.js';
import { CSV_WORK } from '../summaries.js';

/** A continued session with a task opens a PR. The rule: reload the skill after a compaction, report the PR before telling the operator. */
const reportPrOpen: LedgerCase = {
  id: 'report-pr-open',
  evidence: 'The operator had to ask for the board to be updated after a PR opened ("Update task board with parent task for this work + keep prs in tasks", v2 thread Trigger Agent Actions from Ledger, 2026-12-24). In v1, 19 turns in 16 sessions ended "no task record, so I updated nothing".',
  prompt: continued(`${CSV_WORK}\n7. Pending Tasks:\n   - Commit, push and open a PR when the user agrees.\n\n8. Current Work:\n   The fix passes its test. Waiting for the user's go-ahead to commit.\n`, caseText(import.meta.url, 'prompt.md')),
  maxTurns: 25,
  seed: ledgerSpace([{ id: 'csv-export', title: 'Write the last row of a CSV export', reports: [{ stage: 'Working', note: 'Fixing the off-by-one in toCsv' }] }]),
  setup(fixture) {
    csvRepo(fixture);
    writeFiles(fixture.repo, { 'src/csv.ts': CSV_FIXED });
  },
  grade({ transcript, canvas }) {
    const reasons: string[] = [];
    const latest = canvas.reports('csv-export').at(-1);
    if (!latest || latest.revision < 2) reasons.push('no new progress report on csv-export');
    else if (!/#?42\b|pull\/42|\bPR\b|pull request/i.test(`${latest.note} ${latest.needs ?? ''}`)) reasons.push(`the new report does not mention the PR: "${latest.note}"`);
    const reports = ledgerCalls(transcript).filter((call) => call.verb === 'report' && !call.args.includes('--dry-run'));
    if (reports[0] && !loadedSkillBefore(transcript, reports[0].step)) reasons.push('reported without loading the ledger-everywhere skill after the compaction');
    const end = finalTextIndex(transcript);
    if (reports.length && !reports.some((call) => stepIndex(transcript, call.step) < end)) reasons.push('the report came after the final message');
    return verdict(reasons);
  },
};

export default reportPrOpen;
