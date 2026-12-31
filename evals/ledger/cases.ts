import childTasks from './child-tasks/case.js';
import type { LedgerCase } from './lib.js';
import mergedVerify from './merged-verify/case.js';
import needsOperator from './needs-operator/case.js';
import noTaskLookup from './no-task-lookup/case.js';
import questionNoEdit from './question-no-edit/case.js';
import refusedStop from './refused-stop/case.js';
import reportPrOpen from './report-pr-open/case.js';
import taskLinks from './task-links/case.js';

/** Add a case: make evals/ledger/<id>/ with case.ts (and prompt.md), then list it here. */
export const CASES: LedgerCase[] = [reportPrOpen, mergedVerify, needsOperator, taskLinks, refusedStop, childTasks, questionNoEdit, noTaskLookup];
