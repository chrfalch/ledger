import { existsSync, readdirSync } from 'node:fs';

// The real-process files that only `npm run test:full` runs (LLP 0002, section 4).
const FULL_RUN_ONLY = [
  'tests/ledger-git-sync-lock.test.ts',
  'tests/deploy-runtime.test.ts',
  'tests/usage-pace.test.ts',
  'tests/derived-data-gate.test.ts',
  'tests/chrfalch-gate.test.ts',
  'tests/ledger-serve-process.test.ts',
  'tests/ledger-git-store-init-and-writes.test.ts',
  'tests/ledger-git-store-lock-and-validation.test.ts',
  'tests/ledger-git-store-push-and-migration.test.ts',
  'tests/ledger-git-store-reclaim-and-privacy.test.ts',
  'tests/ledger-git-store-remote-and-layout.test.ts',
  'tests/ledger-git-store-session-and-environment.test.ts',
  'tests/ledger-git-store-sync-races.test.ts',
  'tests/ledger-git-sync-rebase-archive-recovery.test.ts',
  'tests/ledger-git-sync-rebase-conflict-recovery.test.ts',
  'tests/ledger-git-sync-rebase-converted-markdown.test.ts',
  'tests/ledger-git-sync-rebase-fast-forward.test.ts',
  'tests/ledger-git-sync-rebase-interrupted-rebases.test.ts',
  'tests/ledger-git-sync-rebase-ledger-conflicts.test.ts',
  'tests/ledger-git-sync-rebase-leftovers.test.ts',
  'tests/ledger-git-sync-rebase-meter-events.test.ts',
  'tests/ledger-git-sync-rebase-meter-recovery.test.ts',
  'tests/ledger-git-sync-rebase-moved-ledgers.test.ts',
  'tests/ledger-git-sync-rebase-rebase-rollback.test.ts',
  'tests/ledger-git-sync-rebase-revived-ledgers.test.ts',
  'tests/ledger-git-sync-rebase-session-budget.test.ts',
  'tests/ledger-other-machines-active-records.test.ts',
  'tests/ledger-other-machines-host-and-retire.test.ts',
  'tests/ledger-other-machines-read-only.test.ts',
  'tests/ledger-mailbox-push.test.ts',
  // Real git through ledger-git-fixtures in most tests. Alone, on 2026-12-25, these nine took 2,489 of the quick
  // run's 3,418 CPU seconds, and the slowest took 713 s, which set the quick run's wall time.
  'tests/ledger-mailbox-pickup.test.ts',
  'tests/ledger-mailbox-report.test.ts',
  'tests/ledger-mailbox-send.test.ts',
  'tests/ledger-mailbox-move.test.ts',
  'tests/ledger-mailbox-requester.test.ts',
  'tests/ledger-mailbox-store.test.ts',
  'tests/ledger-start-reservation.test.ts',
  'tests/ledger-mailbox-start-on.test.ts',
  'tests/ledger-mailbox-switch.test.ts',
  'tests/ledger-deploy-latest-checkout-and-output.test.ts',
  'tests/ledger-deploy-latest-deadlines-and-cli.test.ts',
  'tests/ledger-core-concurrency-meter-and-tree.test.ts',
  'tests/ledger-core-concurrency-repair-and-locks.test.ts',
  'tests/ledger-core-concurrency-task-creation.test.ts',
  'tests/wizard-pty-after-deploy.test.ts',
  'tests/wizard-pty-deploy.test.ts',
  'tests/wizard-pty-migration.test.ts',
  // Builds the page with Vite and drives it in Chromium.
  'tests/ledger-serve-editor.test.ts',
];

const TEST_FOLDERS = ['tests', 'web/src', 'docs/graph-demo'];
const testFiles = TEST_FOLDERS.flatMap((folder) =>
  readdirSync(folder)
    .filter((name) => name.endsWith('.test.ts'))
    .map((name) => `${folder}/${name}`),
);

const missing = FULL_RUN_ONLY.filter((file) => !existsSync(file));
if (missing.length > 0) {
  console.error(`tools/quick-tests.ts lists files that do not exist: ${missing.join(', ')}`);
  process.exit(1);
}

const quick = testFiles
  .filter((file) => !FULL_RUN_ONLY.includes(file))
  .sort();

if (quick.length === 0) {
  console.error(`tools/quick-tests.ts found no quick test files in ${TEST_FOLDERS.join(' or ')}`);
  process.exit(1);
}

console.log(quick.join('\n'));
