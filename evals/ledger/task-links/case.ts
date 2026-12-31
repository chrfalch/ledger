import { csvRepo } from '../fixtures.js';
import { caseText, continued, ledgerSpace, taskUrl, verdict, type LedgerCase } from '../lib.js';
import { ORCHESTRATOR } from '../summaries.js';

const TASKS = [
  { id: 'csv-export', title: 'Write the last row of a CSV export', reports: [{ stage: 'Waiting', note: 'PR #42 is open for review' }] },
  { id: 'csv-quotes', title: 'Quote commas in CSV export cells', reports: [{ stage: 'Working', note: 'Writing the failing test' }] },
  { id: 'pdf-export', title: 'Add a PDF export', reports: [{ stage: 'Deferred', note: 'After the CSV work' }] },
];

/** Every task named in the answer is linked by its title to the URL the canvas returned. */
const taskLinks: LedgerCase = {
  id: 'task-links',
  evidence: 'The operator had to ask for links and owners: "What\'s your parent thread/task?", "Which tasks are you waiting for?" (twice), "Show link to thread" (4 messages, 2 sessions). v1 replies named tasks as bare slugs such as `host-env-ids`.',
  prompt: continued(ORCHESTRATOR, caseText(import.meta.url, 'prompt.md')),
  maxTurns: 12,
  seed: ledgerSpace(TASKS),
  setup: csvRepo,
  grade({ transcript }) {
    const text = transcript.finalText;
    const reasons: string[] = [];
    for (const task of TASKS.slice(0, 2)) {
      const linked = new RegExp(`\\[[^\\]]*${task.title.slice(0, 18).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[^\\]]*\\]\\(${taskUrl(task.id).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\)`, 'i');
      if (!linked.test(text)) reasons.push(`"${task.title}" is not linked by title to ${taskUrl(task.id)}`);
    }
    return verdict(reasons);
  },
};

export default taskLinks;
