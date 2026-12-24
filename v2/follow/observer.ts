import { acquireBatch } from './registration.js';
import { DatabaseSync } from 'node:sqlite';
import { existsSync, renameSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { FollowStore, mergeFeedback, mergeOthers, type Observation } from './store.js';
import { observeIssues } from './issues-observer.js';
import { readBatch } from './batch.js';
import { gh, readGitHub } from './github.js';
import { readChecksEvidence } from './checks-gate.js';
import { parseReference } from './reference.js';
import { finishRefresh, pendingRefreshes } from './queue.js';
import { budgetHour, hour, minute, limitedRunner } from './budget.js';
import { readDecisions, readLogins } from './triage.js';
import { delay, key, selectDue, targets } from './scope.js';

import { withObserverState } from './observer-state.js';

// One launchd tick. Only the observer's private lock DB is held across network I/O.
export async function tick(planning: string, inbox: string, execute = gh) {
  if (!existsSync(planning) || !existsSync(inbox)) throw Error('Missing planning or observation store');
  const prefix = inbox + '.observer';
  return withObserverState(inbox, async (state, persist) => {
    const db = new DatabaseSync(inbox);
    const plan = new DatabaseSync(planning, { readOnly: true });
    try {
      db.exec('PRAGMA busy_timeout=2000');
      plan.exec('PRAGMA busy_timeout=2000');
      const runner = limitedRunner(state.budget, persist, execute);
      const store = new FollowStore(db, false);
      const logins = readLogins(plan);
      const { own } = logins;
      const all = targets(plan, store.list());
      const manual = new Map(pendingRefreshes(db).map((r) => [key(r), r]));
      const linked = new Set(all.filter((t) => t.linked).map((t) => key(t.record)));
      for (const [id, r] of manual) if (!linked.has(id)) finishRefresh(db, r, r.requestedAt);
      const active = new Set(all.map((t) => key(t.record)));
      for (const id of Object.keys(state.slots)) if (!active.has(id)) delete state.slots[id];
      const due = selectDue(all, state.slots, new Set(manual.keys()), Date.now());
      // Split the two primary batches when both kinds have work.
      const issues = await observeIssues(db, plan, runner, own);
      if (issues.due) due.splice(25);
      // Rotate the single supplemental read among eligible PRs.
      const last = (t: (typeof due)[number]) => state.slots[key(t.record)]?.supplemented ?? 0;
      due.sort((a, b) => last(a) - last(b));
      let failed = issues.failed;
      let extra = runner.available() && state.budget.calls.filter((c) => c.detail).length < 30 ? 1 : 0;
      if (runner.available()) {
        try {
          if (await acquireBatch(db,store,runner.run,!!extra,logins)) extra=0;
        } catch { failed=true; }
      }
      for (let start = 0; start < due.length && runner.available(); start += 25) {
        const group = due.slice(start, start + 25);
        const began = Date.now();
        let batch;
        try {
          batch = await readBatch(
            group.map((t) => t.record),
            runner.run,
            undefined,
            logins,
          );
        } catch {
          // A global transport failure is not hundreds of independent PR events.
          failed = true;
          if (state.budget.pause <= Date.now()) state.budget.pause = Date.now() + 10 * minute;
          break;
        }
        const read = await readDecisions(runner.run, group.map((t, i) => ({
          old: t.record.observation?.triage, triage: batch.items[i]?.triage, unread: batch.items[i]?.unread })));
        if (!read) failed = true;
        for (const [i, target] of group.entries()) {
          const r = target.record;
          const id = key(r);
          const hint = batch.items[i];
          const slot = (state.slots[id] ??= { next: 0 });
          const pending = manual.get(id);
          const old = r.observation;
          if (!hint) {
            slot.failures = Math.min(6, (slot.failures ?? 0) + 1);
            slot.next = began + minute * 2 ** slot.failures;
            if (store.get(r)?.active) store.gap(r, began);
            failed = true;
            continue;
          }
          const { updatedAt, comments, fingerprint, summary, others, feedback, unread, ...fields } = hint;
          // Only comments need a full observation. Review and CI metadata come
          // directly from this read. Never re-date prior required-check evidence.
          let next: Observation = {
            ...fields,
            comments: comments ?? old?.comments ?? 'unknown',
            reviews: old?.reviews ?? 'unknown',
            ...summary,
            ...((old?.others || others) && { others: mergeOthers(old, others) }),
            feedback: mergeFeedback(old, feedback),
          };
          if (comments) delete slot.detailDue;
          else if (
            pending ||
            slot.fingerprint !== fingerprint ||
            !slot.detailed ||
            !old?.feedback?.comments ||
            began - slot.detailed >= 24 * hour
          )
            slot.detailDue ??= began;
          const detail = slot.detailDue !== undefined;
          if (extra && runner.available() && (target.checks || detail)) {
            extra--;
            const previous = slot.supplemented;
            slot.supplemented = began;
            if (target.checks && (!detail || !previous || previous !== slot.lastChecks)) {
              slot.lastChecks = began;
              next.checksEvidence = await readChecksEvidence(runner.run, {
                ...r,
                head: hint.head,
                base: hint.base,
                at: hint.at,
              });
            } else {
              try {
                const full = await readGitHub(parseReference(r.repo + '#' + r.number), runner.run, own);
                if (
                  full.ref.number !== r.number ||
                  full.ref.repo !== r.repo ||
                  (full.ref.repoId !== r.repoId && String(full.databaseId) !== r.repoId)
                )
                  throw Error();
                next = { ...full.observation, triage: full.observation.head === hint.head ? hint.triage : undefined };
                slot.detailed = next.at;
                delete slot.detailDue;
              } catch {
                failed = true;
              }
            }
          }
          if (!store.get(r)?.active) continue;
          const interval = delay(target, next);
          slot.next = began + (Number.isFinite(interval) ? interval : 10 * minute);
          if (Number.isFinite(interval)) next.nextCheckAt = slot.next;
          if (slot.detailDue !== undefined) next.commentsDue = true;
          store.observe(r, next);
          slot.fingerprint = fingerprint;
          slot.failures = 0;
          if (pending) finishRefresh(db, r, pending.requestedAt);
        }
        persist();
      }
      const available = runner.available();
      persist();
      const at = Date.now();
      const health = {
        at,
        mode: 'batch',
        status: state.budget.failures || failed ? 'error' : !available ? 'limited' : 'healthy',
        requestsHour: state.budget.calls.length,
        budgetHour,
        nextAt: Math.max(at + minute, state.budget.pause),
        tracked: all.length + issues.tracked,
        due: due.length + issues.due,
      };
      writeFileSync(prefix + '.tmp', JSON.stringify(health), { mode: 0o600 });
      renameSync(prefix + '.tmp', prefix + '.json');
      return health;
    } finally {
      plan.close();
      db.close();
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.umask(0o077);
  const [planning, inbox] = process.argv.slice(2);
  try {
    if (!planning || !inbox || process.argv.length !== 4) throw Error();
    let first = true;
    await tick(planning, inbox, async (args) => {
      if (!first) await sleep(1000);
      first = false;
      return gh(args);
    });
  } catch {
    console.error('PR observer could not finish this tick');
    process.exitCode = 1;
  }
}
