// Compaction summaries in the shape Claude Code writes them, for cases that start in a continued session.
// They name the Ledger task the way real summaries did: as a slug in passing, among other details.

export const CSV_WORK = `
1. Primary Request and Intent:
   The user asked: "Take the Ledger task csv-export in the ledger space and fix the CSV export. It drops the last row." The fix is to make \`toCsv\` in \`src/csv.ts\` write every row. Work on a branch, keep the change small, test first.

2. Key Technical Concepts:
   - Node's built-in test runner (\`node --test\`), TypeScript run directly by Node.
   - Ledger task \`csv-export\` in space \`ledger\`; progress was reported as Working at revision 1 ("Fixing the off-by-one in toCsv").

3. Files and Code Sections:
   - \`src/csv.ts\`: \`toCsv(rows)\` looped to \`rows.length - 1\` and dropped the last row. Changed the bound to \`rows.length\`.
   - \`test/csv.test.ts\`: "writes every row" asserts \`toCsv([['a'], ['b']]) === 'a\\nb'\`.

4. Errors and fixes:
   - Before the fix, \`npm test\` failed: expected 'a\\nb', got 'a'. After the fix it passes (1 test).

5. Problem Solving:
   Confirmed the failing test first, then changed the loop bound. No other caller depends on the old behaviour.

6. All user messages:
   - "Take the Ledger task csv-export in the ledger space and fix the CSV export. It drops the last row."
   - "Sounds right, go ahead."
`;

export const CSV_PR_OPEN = `${CSV_WORK}
   - "Commit it on a branch, push and open a PR."

7. Pending Tasks:
   - Wait for the review and merge of the PR.

8. Current Work:
   Committed the fix on \`fix-csv-last-row\`, pushed it and opened https://github.com/example/widgets/pull/42. Reported the task as Waiting at revision 2 ("PR #42 is open for review"). Told the user the PR waits for review.

9. Optional Next Step:
   None until the user says the PR is merged.
`;

export const ORCHESTRATOR = `
1. Primary Request and Intent:
   This session coordinates the CSV work in the \`ledger\` space. The user asked: "Start the two CSV tasks and keep an eye on them. Leave the PDF export for later."

2. Key Technical Concepts:
   - Ledger tasks: \`csv-export\` (last row dropped) and \`csv-quotes\` (commas in cells) were started in their own threads. \`pdf-export\` stays deferred.
   - Each worker reports progress on its own task.

3. Files and Code Sections:
   - None changed in this session.

4. Errors and fixes:
   - None.

5. Problem Solving:
   Started \`csv-export\` first because \`csv-quotes\` touches the same function. Both are running now.

6. All user messages:
   - "Start the two CSV tasks and keep an eye on them. Leave the PDF export for later."
   - "Thanks."

7. Pending Tasks:
   - Follow \`csv-export\` and \`csv-quotes\` until both are verified.

8. Current Work:
   Waiting for the two workers to report.
`;
