# LLP 0007: A pool of Claude accounts

**Type:** Decision
**Status:** Draft
**Systems:** ledger CLI (dispatch, settings), ledger-t3 mod (launch, clear point), statusline hook
**Author:** Christian Falch / Claude
**Date:** 2026-12-15
**Related:** LLP 0000, LLP 0004, LLP 0006

## Summary

Ledger starts every T3 thread on one Claude subscription, the one that
`dispatch.provider` names. That account runs out of its 5-hour or weekly
quota while the operator's other accounts sit idle.

This LLP adds an optional pool of accounts. Each account is one T3 provider
instance of the Claude provider, with its own `CLAUDE_CONFIG_DIR`, so its
own login. Ledger picks the account with the most usable quota at two
moments only:

- when it launches a thread for a task;
- when a task reaches a clear point, the moment the session is cleared and
  the task continues with a fresh context.

A running turn never moves to another account. Every request still goes
through the official `claude` binary that T3 runs under that account's own
login. Ledger never relays requests, pools tokens or calls an API with a
borrowed token.

With no pool, or a pool of one account, nothing changes: every launch
passes the same provider it passes today, `dispatch.provider` or none at
all, which leaves T3's default.

## What T3 allows (T3 Code v0.1.16)

These findings decide the design. They come from the T3 sources at tag
`v0.1.16`, the version installed on 2026-12-15.

- **`t3_thread_send` cannot switch the account.** Its input has no
  `modelSelection` (`packages/contracts/src/orchestratorMcp.ts:616-634`).
  The internal send accepts one, but MCP does not pass it on.
- **`t3_thread_configure` can switch the account, but not during a turn.**
  A change of instance becomes a `provider.switch`, which starts a new
  session under the other instance's `CLAUDE_CONFIG_DIR`. T3 refuses it
  while the thread has an active run (`Orchestrator.ts` ~5290,
  `OrchestratorProviderSelectionBusyError`). A clear point is always
  reached inside a running turn, so the thread cannot switch itself there.
- **T3 gives no per-account usage over MCP or the CLI.** The pull requests
  that tried to add it were all closed without a merge:
  [#28212](https://github.com/pingdotgg/t3code/pull/28212),
  [#31644](https://github.com/pingdotgg/t3code/pull/31644) and
  [#36478](https://github.com/pingdotgg/t3code/pull/36478).
- **Instance ids belong to one machine.** An id is a slug key in that
  machine's `~/.t3/userdata/settings.json`, made from the label the operator
  types and the order the instances were added. Nothing syncs them between
  machines, and an id does not say which login it holds.
- **The operator can switch a thread's account from the T3 composer.** So
  Ledger cannot trust the account it launched a thread on. It reads the
  thread's current instance when it needs it, from `t3_thread_read`, or
  `t3 thread configure <thread>` with no flags.
- **The `t3` CLI takes an instance id.** `t3 thread start --provider` is a
  provider instance id, passed with `--model`.
- **The Claude statusline does not run under T3.** The statusline usage
  snapshot on the operator's machine was last written on 2026-11-28, and T3 sessions
  run through the Agent SDK. A statusline writer alone gives no usage data
  under T3.

## Settings

The pool lives under `dispatch.accounts` in Ledger's settings:

| key | default | meaning |
|---|---|---|
| `pool` | none | T3 instance ids of the Claude accounts, in order of preference |
| `usageFile` | `~/.claude/state/account-usage.json` | where usage readings are read from |
| `block5h` | `95` | an account whose 5-hour use is at or above this percentage is not picked |
| `block7d` | `98` | an account whose weekly use is at or above this percentage is not picked |
| `soonMinutes` | `20` | a 5-hour window that resets within this many minutes counts as free |
| `switchAtClearPoint` | `true` | whether a clear point may move a task to a better account |
| `configDirs` | none | instance id → its `CLAUDE_CONFIG_DIR`, for the statusline fallback writer |

`dispatch.hosts.<host>.accounts.pool` overrides `pool` for one machine.
Since instance ids belong to one machine, a machine with ids that differ
from the shared pool needs this override.

Each bad value fails to parse with a message that names the key.

A pool that is missing or empty, or that has one entry, means today's
behaviour: `dispatch.provider`. A pool of two or more takes the place of
`dispatch.provider` only when `dispatch.model` is a Claude model. The pool
replaces the instance id alone; the model stays `dispatch.model`.

Settings cannot see a machine's T3 instances, so the check that each entry
is a Claude instance runs at pick time, on the machine that picks, against
its T3 settings. An entry that fails the check is skipped, and the pick's
reason names it. With fewer than two entries left, the pick is today's
behaviour.

## The usage file

```json
{
  "writtenAt": "2026-12-15T09:00:00Z",
  "accounts": {
    "<instance id>": {
      "five_hour": { "used_percentage": 42, "resets_at": 1797336000 },
      "seven_day": { "used_percentage": 61, "resets_at": 1797800000 }
    }
  }
}
```

The field names match the statusline's `.rate_limits`: `used_percentage`
is 0 to 100, and `resets_at` is in epoch seconds. Each account may also carry
its own `writtenAt`; it wins over the file's.

- **Who writes it.** The operator's own usage tracker writes the file. The
  statusline writer is a fallback for plain `claude` CLI sessions: it merges
  its own `.rate_limits` under the instance id that `configDirs` maps its
  `CLAUDE_CONFIG_DIR` to, and leaves `usage-snapshot.json` as it is.
- **Stale readings.** A 5-hour reading older than 15 minutes is unknown. A
  weekly reading older than 12 hours is unknown.
- **Bad files.** A missing, unreadable or malformed file makes every
  account unknown. Reading it never throws.

## Scoring

`pickAccount(pool, readings, now, limits)` in `tools/ledger/accounts.ts` is
a pure function. It returns `{ instanceId, reason, ranked }`.

1. **Blocked.** An account is blocked when its 5-hour use is at or above
   `block5h`, unless that window resets within `soonMinutes`, or when its
   weekly use is at or above `block7d`. One known reading over its limit
   blocks the account, even when the other reading is unknown.
2. **Score.** For each account that is not blocked and has both readings:

   `score = (100 - u7d) / max(h7d, 1) × (0.25 + 0.75 × (100 - u5h) / 100)`

   Here `u7d` and `u5h` are the used percentages, and `h7d` is the hours
   until the weekly window resets. The first factor favours weekly quota
   that must be used soon. The 5-hour factor counts as 1 when the 5-hour
   window resets within `soonMinutes`. A reading whose `resets_at` has
   already passed is unknown.
3. **Order.** The ranking has three groups, in this order:
   - accounts with both readings known and not blocked, highest score
     first; equal scores keep pool order;
   - accounts that are not blocked but have an unknown reading, in pool
     order;
   - blocked accounts, earliest reset first, with the reset defined as in
     step 4.

   The pick is the first account of the ranking.
4. **All blocked.** Only when every account is blocked, the pick is the
   blocked account whose blocking window resets earliest, with the reason
   `all limited`. For an account blocked by both windows, the later of the
   two resets counts.

## Where the pick happens

**Thread launch.** After the machine pick, Ledger picks the account from
that machine's pool. The pick runs where the usage file is. A launch on
this machine reads this machine's file. A launch on another machine through
its mailbox is picked there, when that machine's `ledger serve` starts the
thread (LLP 0004). A launch with no readings at all, such as the MCP
fallback to another machine, takes the first entry of that machine's pool. The pick goes
into `modelSelection.instanceId` of `t3_thread_launch`, and into the
`t3` CLI's `--provider` for a launch through the CLI. The launch message
names the account and the reason, and `ledger dispatch pick --json`
carries an `account` field.

**Clear point.** The clear point picks from the pool of the machine the
thread runs on. When the thread's current account is not in that pool, the
operator chose it, and the task stays on it. When `switchAtClearPoint` is
on and the best account is not the thread's current account, the task
continues in a new thread:

1. Ledger launches a new thread on the better account with
   `t3_thread_launch`, in the same project and worktree, with the message
   `go <slug>`. The task's claims pass to the new thread, as `ledger task
   arrive` does for a start.
2. Ledger does not queue the fresh run in the old thread. After the
   launch, the old turn does no further work: it ends with one short note
   that names the new thread and the account, and the old thread then
   stays idle.
3. A child task moves the same way. Its arrival in the new thread records
   the new thread for the task, as `ledger task arrive` does for any
   start, so its parent's messages and the retire wake reach the new
   thread.

When the launch fails or times out, the clear point falls back to today's
path on the current account (`queueInFreshT3Run`), and the claims stay
with the old thread. When the best account is the current one, or the
switch is off, the clear point also runs as today. The old thread does no
further work once the new thread is launched.

**Never move a running turn.** The old turn runs to its end on its own
account; only the next turn starts on the new one. There is no switch at
all while subagents run, or for a parent thread that has open children.
Those cases stay on the current account. T3 bugs
[#34665](https://github.com/pingdotgg/t3code/issues/34665) and
[#41100](https://github.com/pingdotgg/t3code/issues/41100) showed account
switches failing in those states. Both are closed now, and the rule holds
anyway: a switch there gains little and risks a stuck thread.

## Alternatives not taken

- **Switch through `t3_thread_send` with a `modelSelection`.** MCP does not
  take one, and an unknown key is likely dropped without an error.
- **`t3_thread_configure` at the clear point, then a fresh-context send.**
  T3 refuses the configure while the turn runs, and the clear point runs
  inside the turn. Doing it from outside would need a resident watcher that
  waits for the turn to end; a new thread needs none.
- **Read usage from T3.** T3 has no usage over MCP or the CLI.
- **Read usage with the account's OAuth token.** It would call an API with
  a borrowed token, which this design rules out.
- **The statusline as the only writer.** It does not run under T3.
