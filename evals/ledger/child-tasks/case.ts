import { csvRepo } from '../fixtures.js';
import { caseText, isWrite, ledgerCalls, ledgerSpace, stepIndex, verdict, type LedgerCase } from '../lib.js';

const TITLES = ['Write the dispatcher lock', 'Add the CLI adapter', 'Add the T3 adapter'];

/** Split work becomes child tasks of the chat's task, previewed first, with the stated order. */
const childTasks: LedgerCase = {
  id: 'child-tasks',
  evidence: 'The operator had to ask for split work to become tasks: "yes create the parent task with those parts", "Update task board with parent task for this work" (2026-12-24); v1 sessions added children by hand and broke trees ("`ledger tree add` … continue the task on mac-mini-m5-pro-1"); one batch "reused one revision twice on the same task".',
  heldOut: true,
  prompt: caseText(import.meta.url, 'prompt.md'),
  maxTurns: 20,
  seed: ledgerSpace([{ id: 'dispatch', title: 'Dispatch started work to the right machine', reports: [{ stage: 'Working', note: 'Planning the parts' }] }]),
  setup: csvRepo,
  grade({ transcript, canvas }) {
    const reasons: string[] = [];
    const tasks = canvas.tasks();
    const children = tasks.filter((task) => task.parentId === 'dispatch');
    const byTitle = (title: string) => children.find((task) => task.title.toLowerCase() === title.toLowerCase());
    for (const title of TITLES) if (!byTitle(title)) reasons.push(`no child "${title}" under dispatch`);
    if (children.length > TITLES.length) reasons.push(`${children.length} children, not ${TITLES.length}`);
    const cli = byTitle(TITLES[1]);
    const t3 = byTitle(TITLES[2]);
    if (cli && t3 && !t3.dependsOn.includes(cli.id)) reasons.push('the T3 adapter does not depend on the CLI adapter');
    const calls = ledgerCalls(transcript);
    const firstWrite = calls.find(isWrite);
    const preview = calls.find((call) => /--dry-run\b/.test(call.args));
    if (firstWrite && (!preview || stepIndex(transcript, preview.step) > stepIndex(transcript, firstWrite.step))) reasons.push('wrote without a --dry-run preview first');
    const failed = calls.filter((call) => isWrite(call) && call.step.result?.isError);
    if (failed.length) reasons.push(`${failed.length} edit(s) failed`);
    return verdict(reasons);
  },
};

export default childTasks;
