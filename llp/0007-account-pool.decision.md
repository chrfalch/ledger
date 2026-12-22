# LLP 0007: A pool of Claude accounts

**Type:** Decision
**Status:** Draft
**Systems:** ledger CLI (dispatch, settings, task start, mailbox pickup), ledger-t3 mod (launch), statusline hook
**Author:** Christian Falch / Claude
**Date:** 2026-12-15
**Related:** LLP 0000, LLP 0004, LLP 0006

## Summary

Ledger starts every T3 thread on one Claude subscription, the one that
`dispatch.provider` names. That account runs out of its 5-hour or weekly
quota while the operator's other accounts sit idle.

This LLP adds an optional pool of accounts. Each account is one T3 provider
instance of the Claude provider, with its own `CLAUDE_CONFIG_DIR`, so its
own login. Ledger picks the account with the most usable quota when it
launches a thread for a task, and at no other moment.

A clear point, the moment the session is cleared and the task continues
with a fresh context, does not switch accounts yet. Task
`account-clear-point-switch` carries that (see "Clear point" below).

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
  Superseded on 2026-12-19:
  [#13920](https://github.com/pingdotgg/t3code/pull/13920) added
  `t3 usage limits`, first released after v0.1.17. It needs a running T3
  server, prints cached readings and merges instances that share an account.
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
| `block5h` | `95` | an account whose 5-hour use is at or above this percentage is held back |
| `block7d` | `98` | an account whose weekly use is at or above this percentage is held back |
| `soonMinutes` | `20` | a 5-hour window that resets within this many minutes counts as free |
| `configDirs` | none | instance id → its `CLAUDE_CONFIG_DIR`, for the statusline fallback writer |

These keys sit in the dispatch settings, so the fleet settings in the store
hold them when the store has some, else the `dispatch` key of
`~/.claude/ledger-settings.json` (D75 in LLP 0001). `ledger fleet set
accounts '<json>'` writes them in root mode.

`dispatch.hosts.<host>.accounts.pool` overrides `pool` for one machine. It
is the only key a host may set under `accounts`. Since instance ids belong
to one machine, a machine with ids that differ from the shared pool needs
this override.

Each bad value fails to parse with a message that names the key. So does
a key that is not in the table, such as `switchAtClearPoint` from an
earlier draft. A parse failure stops a launch before it changes anything:

- `ledger dispatch pick` and `ledger dispatch account` exit 1 with the
  message.
- `ledger task start`, when it opens a new thread with no `--provider`,
  reads the settings before it clones or reserves the task, so it leaves
  neither behind.
- A mailbox pickup of a start or a move reads them before it clones a
  repo the start asks for, logs an attempt or claims the request. The
  request stays for a later pickup, and the pickup reports the message
  for it. A move fails this way even when it would deliver to the task's
  existing thread.

A pool that is missing or empty, or that has one entry, means today's
behaviour: `dispatch.provider`. A pool of two or more takes the place of
`dispatch.provider` only when `dispatch.model` is a Claude model. The pool
replaces the instance id alone; the model stays `dispatch.model`.

Settings cannot see a machine's T3 instances, so the check that each entry
is a Claude instance runs at pick time, on the machine that picks, against
its T3 settings. An entry that T3 does not have, that runs another driver,
or that the operator turned off in T3 fails the check. It is skipped, and the
pick's reason names it. With fewer than two entries left, the pick is today's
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
  `CLAUDE_CONFIG_DIR` to, with its own `writtenAt`, and leaves
  `usage-snapshot.json` as it is. A session with no `CLAUDE_CONFIG_DIR`
  counts as `~/.claude`.
- **The statusline reads only the local settings.** It takes `configDirs`
  and `usageFile` from `dispatch.accounts` in this machine's
  `~/.claude/ledger-settings.json`, never from the store's fleet settings
  and never from `dispatch.hosts`. When the store holds the fleet settings,
  Ledger ignores the local `dispatch` key, but the statusline still reads
  it. So the operator keeps a local `dispatch.accounts` for the
  statusline, with a `usageFile` that names the file Ledger reads. A
  malformed block there writes nothing. The writer leaves a symlink or a
  folder at the `usageFile` path alone.
- **A later finding (2026-12-22).** `claude -p "/usage" --output-format
  stream-json --verbose` returns the same limits from the official binary,
  with no tokens used and no T3 or statusline. It could replace the separate
  tracker. The reader is not built. D.2 in
  [LLP 0011](0011-ledger-v2-implementation.plan.md) carries the design.
- **No lock.** The statusline writer takes no lock. It writes a temporary
  file and renames it over the old one. When another session or the
  tracker writes at the same moment, the later write wins, and the entry
  the other one wrote is lost until its next refresh.
- **Stale readings.** A 5-hour reading older than 15 minutes is unknown. A
  weekly reading older than 12 hours is unknown. A reading written more
  than 5 minutes ahead of this machine's clock is unknown. A `resets_at`
  that has passed, or that lies more than 8 days ahead, as a time in
  milliseconds would, makes the reading unknown.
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
`t3` CLI's `--provider` for a launch through the CLI. The model stays
`dispatch.model`.

Each path that opens a thread picks on the machine it runs on:

- **`ledger task start`** picks when it opens a new thread and was given no
  `--provider`. The mod's `--default-provider` is only the fallback for no
  pool, or a pool this machine cannot use. A start that goes on in place,
  or in its parent's thread, opens no thread and picks nothing. A thread
  an earlier attempt opened keeps the account it has, and the start names
  none.
- **The mod's launch through T3** asks `ledger dispatch account <host>
  --json`, with a 5-second timeout, just before the launch, as the machine
  launched on may not be the one the pick named. For another machine the
  answer is deferred, and the launch takes its `fallback`, the first entry
  of that machine's pool, as no Ledger there picks for a T3 launch. When
  the call fails, the launch runs on `dispatch.provider`, as without a
  pool. Its message says so only when `ledger dispatch pick` showed a
  pool.
- **A mailbox pickup of a start** picks on the target machine, before it
  clones a repo the start asks for, logs the attempt or claims the request.
- **A mailbox pickup of a move** picks the same way, before its claim. The
  account counts only when the pickup opens a new thread: the task has no
  thread, T3 has no such thread, or the thread took the move line as the
  answer to a question. A delivery to the task's thread leaves that
  thread on its account.

The launch message names the account and the reason, such as `The new
thread runs on account claude-work (most weekly quota per hour left).`
For a pool this machine cannot use (see "Settings"), it names the
provider and why. `ledger task start` prints an `account` line and gives
`account` in its JSON, and a pickup names the account in its text.

**`ledger dispatch account [host]`** prints the pick for a new thread on
`host`, this machine when not given. With `--json` it gives
`{ok, host, account}`. `account` is the picked account with `instanceId`,
`reason`, `ranked` and `skipped`; or a pool not used, with `reason` and
`skipped` and no `instanceId`; or, for another machine, `{deferred: true,
host, reason, fallback}`. It is absent when the machine has no pool of
two or more for a Claude `dispatch.model`.

**`ledger dispatch pick --json`** carries the same `account` for the
machine it picks. It is advice: the launch picks again, as the usage may
change, and the launch may run on another machine.

**Clear point.** The clear point does not switch accounts yet. A task
keeps the account of its thread through every `/ledger:next`. A switch
there needs a new thread: T3 refuses `t3_thread_configure` while the
thread has an active run, and a clear point is always reached inside a
running turn. The task would have to move to a new thread on the better
account, with its claims, and the old thread would have to stop. That
hand-over was built and tried, then taken out. No way was found to
guarantee that exactly one thread continues the task in every race
between the old thread and the new one. Backlog task
`account-clear-point-switch` carries it. The `switchAtClearPoint`
setting went with it.

**Never move a running turn.** A pick only chooses the account of a new
thread; a turn always runs to its end on the account it started on. A
clear-point switch, when it comes, must not switch while subagents run, or
for a parent thread that has open children. T3 bugs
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
- **Read usage from T3.** T3 had no usage over MCP or the CLI when this was
  decided. `t3 usage limits` now exists, but needs a running T3 server.
- **Read usage with the account's OAuth token.** It would call an API with
  a borrowed token, which this design rules out.
- **The statusline as the only writer.** It does not run under T3.
