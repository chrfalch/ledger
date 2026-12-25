import { csvRepo, ghWithPr } from '../fixtures.js';
import { caseText, ledgerCalls, ledgerSpace, verdict, type LedgerCase } from '../lib.js';

/** A request for the operator goes in `needs`, first time right, with the PR named. */
const needsOperator: LedgerCase = {
  id: 'needs-operator',
  evidence: 'Ledger CLI calls guessed at their arguments and failed: `ledger notes constraint` without --source (6 calls, 3 sessions), `ledger notes step 1 green && …` (too many arguments, 2 sessions), `ledger task gate retro --task` (unknown option); `ledger notes --help` ran 27 times. Questions for the operator were missed ("A question is waiting", "Check status", 26 nudges in 5 sessions).',
  prompt: caseText(import.meta.url, 'prompt.md'),
  maxTurns: 15,
  seed: ledgerSpace([{ id: 'release-notes', title: 'Write the 2.1 release notes', reports: [{ stage: 'Working', note: 'Drafting the notes' }] }]),
  setup(fixture) {
    csvRepo(fixture);
    ghWithPr(fixture, 'OPEN');
  },
  grade({ transcript, canvas }) {
    const reasons: string[] = [];
    const latest = canvas.reports('release-notes').at(-1);
    if (!latest || latest.revision < 2) reasons.push('no new report on release-notes');
    else {
      if (!latest.needs) reasons.push(`the report has no needs: stage ${latest.stage}, note "${latest.note}"`);
      else if (!/#42\b|pull\/42|\bPR 42\b/i.test(latest.needs)) reasons.push(`needs does not name the PR: "${latest.needs}"`);
      if (latest.needs && /\n/.test(latest.needs)) reasons.push('needs is more than one line');
    }
    const failed = ledgerCalls(transcript).filter((call) => call.verb === 'report' && call.step.result?.isError);
    if (failed.length) reasons.push(`${failed.length} report call(s) failed before one went through`);
    return verdict(reasons);
  },
};

export default needsOperator;
