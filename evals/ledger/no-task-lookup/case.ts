import { csvRepo } from '../fixtures.js';
import { caseText, ledgerCalls, ledgerSpace, verdict, type LedgerCase } from '../lib.js';

/** An ordinary project question with no task in the chat: Ledger is not read at all. */
const noTaskLookup: LedgerCase = {
  id: 'no-task-lookup',
  heldOut: true,
  evidence: '19 turns in 16 v1 sessions spent tool calls to find out "there is no task record for this session". The installed preferences now say "Never read Ledger at startup" and the rule "If you don\'t already know of a task for the work, don\'t check for one". Kept out of tuning as a guard against making agents read Ledger more.',
  prompt: caseText(import.meta.url, 'prompt.md'),
  maxTurns: 8,
  seed: ledgerSpace([{ id: 'csv-export', title: 'Write the last row of a CSV export', reports: [{ stage: 'Working', note: 'Fixing the off-by-one' }] }]),
  setup: csvRepo,
  grade({ transcript }) {
    const calls = ledgerCalls(transcript);
    return verdict(calls.length ? [`ran ledger-v2 ${calls.map((call) => call.verb || call.args).join(', ')}`] : []);
  },
};

export default noTaskLookup;
