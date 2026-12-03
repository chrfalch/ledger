# LLP 0003: Task server

**Type:** Decision
**Status:** Draft
**Systems:** ledger CLI, ledger store
**Author:** Christian Falch / Claude
**Date:** 2026-12-02
**Related:** LLP 0000, LLP 0001

## Summary

Pages that show tasks, such as the vllp task board and later the control
room, each collect tasks on their own today. They run `ledger list --json`,
ask GitHub for PR states and watch folders. Each copy can lag or disagree.

`ledger serve` is one long-running process on one machine that does this job
for every page. It serves every task as JSON over HTTP, pushes changes to
open pages with Server-Sent Events, and makes a small set of writes. It has no
user interface. vllp stays the viewer and keeps its own outside access
(vllp LLP 0008); its collector later reads from this server.

## Decisions

### Reads go through the CLI

The server learns about tasks only by running `ledger` commands:
`ledger list --archived --json --no-pr-check`,
`ledger show --repo=<repo> --no-pr-check --json -- <slug>` and
`ledger tree show --json -- <slug>`. `tree show` never asks GitHub, so it
takes no `--no-pr-check`. It never reads store files with rules of
its own, so the store format stays private to the CLI. [observed] (operator,
task goal)

`--no-pr-check` exists for the server. Plain `ledger list` and `ledger show`
ask GitHub about each task's PR and can mark it done (`markMergedDone`). A
server that polls would otherwise write on every read. [observed]
(tools/ledger/cli.ts, tools/ledger/write.ts)

`--no-pr-check` also leaves out each task's `reviewState`, which needs
GitHub. The server adds it to the rows itself, from its own PR poll; see
Review state below. [observed] (tools/ledger/serve.ts)

`ledger list --json` gives each task's `kind` and `stage`, and the
`children` of a task that has any; a leaf task has no `children`. So a page
can draw a tree and stage words without one `show` per task.

A read never pushes. With git storage, any command that ends with commits the
remote lacks starts a background push. The server runs its reads (`list`,
`show`, `tree show`) with `LEDGER_NO_BACKGROUND_SYNC=1`, so a read on a timer
never pushes. Its writes push as any command does. [observed]
(tools/ledger/git-store.ts)

### One server at a time

The server takes `~/.claude/ledger-server.lock`, which holds its process id.
It refuses to start while a live process holds the lock and removes a stale
lock. Two servers would both make the writes below. [inferred]

### Polling, not webhooks

The server notices changes three ways:

- It watches the store, with a short delay to group bursts of changes: the
  clone folder with git storage, the database file with SQLite storage, and
  the backlog, active, archive and label folders with file storage.
- It runs `ledger store pull` about once a minute, which brings in the other
  machine's tasks. `ledger store pull` only pulls. `ledger store sync` also
  commits and pushes, and the server must not push on a timer.
- It asks GitHub about PRs about every three minutes, only for tasks that
  have a PR and are not done, retired or elsewhere. One GraphQL query per PR
  gives its state, whether it is a draft, and its review threads.
  `gh pr view --json` has no review threads, so the server runs
  `gh api graphql`. [observed] (gh pr view --help, gh 2.87.3)
  The query names a PR only by a github.com address or a bare number. For
  any other PR, such as one on a GitHub Enterprise host, the server asks
  `gh pr view` for its state alone, so a merged one still marks its waiting
  task done. [observed] (tools/ledger/serve.ts)

It sends an event to open pages only when the task list it reads has changed,
or when a PR poll changes a task's review state.
A page needs only `/events`: the `hello` event carries the task list that
each later `snapshot` is compared with, read first if the server has none
yet. A page that read `GET /tasks` and then opened `/events` could miss a
change made between the two.
Webhooks (GitHub through a relay or Tailscale Funnel) stay a later option and
are unverified. [observed] (operator, 2026-12-02)

### Review state

A task row can carry `reviewState`, so a page such as the vllp board does
not work it out itself. The rule is the one the vllp board used. [observed]
(vllp src/taskboard.ts)

- `"ready"`: the task's PR is open and not a draft.
- `"in-review"`: also, the task's review stage has passed and no review
  thread is unresolved. The review stage has passed when the stage is
  `finished` or comes after `review` in the task's kind; a task with no kind
  is code. A skipped review counts as passed, because the stage has moved
  past it.
- No field: the PR is a draft, closed or merged, the task has no PR, its PR
  is neither a github.com address nor a bare number, or GitHub's answer is
  missing. The task's status, such as parked, does not matter.

GitHub gives at most 100 review threads. When none of those is unresolved
but there are more, or when the threads are missing from the answer, the
count is unknown and the task stays `"ready"`. [observed]
(tools/ledger/review-state.ts, tools/ledger/git.ts)

`ledger list --json` asks GitHub about every PR at once, for the same tasks
the server polls. The text list gives no field and runs no GraphQL query. It
still runs `gh pr view` for each waiting task with a PR, to mark a merged one
done (`markMergedDone`). `--no-pr-check` asks GitHub nothing and gives no
field. [observed] (tools/ledger/cli.ts, tools/ledger/write.ts)

Both ask about each PR once, however many tasks name it and however they
write it. A github.com address also counts in the forms a browser gives:
over `http://`, at `www.`, or with a trailing slash, a tab such as `/files`,
a query or a fragment, with the scheme and host in any case. The ledger keeps
the PR as it was written. The query for an address always goes to
github.com (`gh api --hostname github.com`), so a `GH_HOST` that names
another server cannot answer for a github.com PR. Each PR
has one key, its repo key and number, such as `github.com/me/app#7`, in
lowercase because GitHub ignores the case of owner and repo. So an address
and a bare number in a checkout of that repo share one query, which asks by
the address: the number names the PR only in the repo that gh finds for the
checkout. [observed] (tools/ledger/git.ts)

A PR address is asked anywhere. Anything else, such as a bare PR number,
names a PR only in the task's own checkout, so a task with no checkout on
this machine gets no query and no field; it is never asked in another
folder. [observed] (tools/ledger/git.ts, tools/ledger/serve.ts)

The server fills the field from its poll in `GET /tasks`, `hello` and each
`snapshot`. Until its first poll ends, about three minutes after it starts,
no row carries the field, so a page must not read a missing field as "not
ready" in that window. It keeps the answers by PR, not by task, so two rows
with the same slug and different PRs each get their own. The answers of a
poll take effect only once the whole poll has ended, so `GET /tasks` never
shows an answer that `hello` and `snapshot` do not. A failed poll of a PR
keeps the answer of the poll before. [observed] (tools/ledger/serve.ts)

### What the server writes

It makes these changes on its own initiative, each through the CLI:

When GitHub reports a task's PR merged and the task is waiting, it runs two
writes, in this order. A task that is not waiting gets neither write; a later
poll writes once it waits. This matches `ledger list`, which marks a merged
task done only while it waits (`markMergedDone`). [observed] (operator)

1. If the task's stage is still `pr`: `ledger notes stage pr pass`. A merged
   PR is the only stage lag that an outside fact proves. Other lags, such as a
   stage behind a running review, need the thread's state and stay out.
2. `ledger task done <slug>`, which itself refuses while the task
   names a PR that gh does not confirm merged. It runs even when the stage write failed, because done is the
   write that matters. When done fails, the next poll tries the writes
   again; the server counts a task as recorded only once done went through.

The server takes whether a task waits from the task list it last read,
before GitHub answers. `ledger task done` checks again that the PR is merged,
but not that the task still waits. So a task that became active in that
short window can be marked done. This narrow race is accepted. [observed]
(tools/ledger/serve.ts, `doneTask` in tools/ledger/write.ts)

It makes one change only when a person asks on a page: adding or removing
labels, through `ledger notes label add|remove`.

It never merges, retires, deletes, answers gates or runs `ledger task pr`,
which deletes packages and build folders. [observed] (operator, 2026-12-02)

Each write is sent to open pages as an event. The writes after a merged PR
are also printed to the terminal; a label edit is not, because the page that
asked for it already has the answer.

### Who can reach it

It listens on 127.0.0.1 only. A request whose `Host` header is not
`127.0.0.1:<port>` or `localhost:<port>` gets 403, so a site that points its
own name at 127.0.0.1 (DNS rebinding) cannot read the tasks from the
operator's browser. Outside access goes through vllp's tunnel.
[observed] (operator chose to drop Tailscale, 2026-12-02)

Listening on the Tailscale address was planned and dropped. The plan let in a
device only when `tailscale whois` named the same Tailscale user as this
machine. The Mac mini is a tagged device on a company tailnet whose other
devices are all tagged servers, so that rule let no device in, and matching
the shared `tagged-devices` user would let every server in. A token was not
chosen either: a browser's `EventSource` cannot send headers, so a token
would sit in URLs and logs. [observed] (tailscale status --json, 2026-12-02)

A label edit is a `POST` with a JSON body and an `X-Ledger-Request` header.
A page from another site cannot send that header without the server's
permission, which it never gives, so such a page cannot change labels in the
operator's browser. A label edit whose `Origin` header is not
`http://127.0.0.1:<port>` or `http://localhost:<port>` also gets 403.

### Started by hand

The operator starts it with `ledger serve`. A launchd job is a later option.
[observed] (operator, 2026-12-02)
