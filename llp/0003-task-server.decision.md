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
open pages with Server-Sent Events, and makes a small set of writes. It also
hosts the task graph, the board, graph and tree views that vllp showed before.
vllp is no longer the viewer, and the server stays local only.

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
when a PR poll changes a task's review state, or when a task board alone has
changed. The server reads the worktrees and LLP documents again at each store
change, each pull and each PR poll, so a change to a worktree or a document
reaches open pages at the next of these, even when no task changed. It runs
`gh pr list` again only at each PR poll, every 3 minutes; a store change or a
pull builds the boards again from the last list it read, so a change to the
repo's PR list reaches open pages at the next PR poll. [observed]
(tools/ledger/serve.ts)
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
operator's browser. [observed] (tools/ledger/serve.ts)

One Mac can be the hub for the operator's other devices, through Tailscale
Serve. Tailscale answers `https://<hub name>` on the tailnet and forwards to
the server; nothing is open to the LAN or the internet. The setting
`serve.hub` holds the hub's tailnet name and the logins it lets in.
[observed] (operator chose Tailscale Serve and the login check, 2026-12-07)

Tailscale Serve uses https port 443 unless the operator picks another with
`ledger serve install --tailscale --https-port <n>`, for a hub whose 443
already serves another app. `serve.hub.httpsPort` stores that port, and only
when it is not 443, so a 443 hub's settings are unchanged; a missing one reads
as 443. A rerun without the flag keeps the stored port. On another port the
hub address is `https://<hub name>:<port>`; on 443 it stays
`https://<hub name>`. Below, "the https port" means this port. [confirmed]
(tests/ledger-serve-agent.test.ts, tests/ledger-serve-hub.test.ts)

While `serve.hub` is valid, the server opens a second listener on 127.0.0.1,
the hub port: `serve.hubPort`, by default `<port>+1`. Tailscale Serve forwards
only to the hub port. Every request there needs the Host of the hub address
(`<hub name>`, `:443` allowed, on 443; exactly `<hub name>:<port>` on another
https port) and a `Tailscale-User-Login` header that names an allowed login,
and a write also needs the hub address as its Origin; anything else gets 403. The
local port answers as before, with no login, but refuses any request that
carries a `Tailscale-User-*` or `X-Forwarded-*` header. The listener, not the
Host header, decides which rule applies: Tailscale Serve passes the client's
Host through, so a tailnet client could send `Host: localhost:<port>`, and a
Host-based split let it skip the login check. [confirmed] (review of the
serve-hub branch, 2026-12-07; tests/ledger-serve-hub.test.ts) The hub port
opens only when the server starts, so a hand edit of `serve.hub` or
`serve.hubPort` takes effect at the next start. [observed]
(tools/ledger/serve.ts)

`ledger serve install --tailscale` checks everything before it changes
anything. It refuses a hub with no host label, a tagged hub, a handler on the
https port that forwards anywhere but its own address, and Funnel on
`<hub name>:<https port>`, since Funnel would open the page to the internet,
and a hub port that another program holds. Other https ports, 443 too when it
is not the chosen one, are not its concern. It also refuses an https port
other than the one the marker below notes while it is set: the earlier forward
would stay on with nothing to turn it off, so `ledger serve uninstall` must
run first. Then it writes `serve.hub`, writes the plist and loads the
agent, restarting it unless our server already holds the hub port. It waits,
up to 5 s of wall-clock time, until our server holds the hub port. Only then
does it run `tailscale serve --bg --https=<https port> http://127.0.0.1:<hub port>`,
write the marker, write `serveHub` on the host record and set `linkBase`. So
at install, Tailscale Serve never forwards to a port our server does not
hold, and while our server holds it, no other program can bind it.
[confirmed] (tests/ledger-serve-agent.test.ts, call-order test; operator chose
this order 2026-12-07 after review 4) The guarantee holds only while the
server runs. When it crashes, launchd waits about 10 s before it starts it
again, and in that window a local program can bind the hub port while Serve
still forwards to it. This is an accepted limit: closing it would need Serve
to check the backend, which it cannot. [inferred] (operator accepted
2026-12-07 after review 5)

The operating system, not the listener, decides who holds the hub port:
`lsof -nP -w -iTCP:<hub port> -sTCP:LISTEN -t` must list exactly one process
id, equal to the id in `~/.claude/ledger-server.lock`, and that process must
be running. The lock also records the ports the server was started with, and
the port must be its hub port, not its local port, which checks no login. No
lock, another id, several ids, a line that is not a plain number, an `lsof`
failure, or a result that arrives after the 5 s deadline count as not ours. Install never sends a request to the port, so neither a proxy nor a
foreign listener sees the hub name or a login. [confirmed]
(tests/ledger-serve-hub.test.ts) A process of the same user that gets a stale
lock's reused id would pass; such a process can read the tasks anyway.
Without root, `lsof` does not see other users' listeners, so the preflight
misses them, but the wait then fails and nothing is forwarded. [inferred]

When the wait fails, install exits 1 and names the port and any holder. It
leaves the agent loaded, so a slow start recovers on a rerun; it changes
nothing in Tailscale Serve and writes no marker, `serveHub` or `linkBase`.
When `tailscale serve` itself fails, no marker or `serveHub` is written.
[confirmed] The settings `serve.tailscaleServe` and `serve.tailscaleServePort`
are the marker: the address install forwarded to, and the https port it
turned on, written in the same write and only when it is not 443, so a marker
from before the option reads as 443. Uninstall reads the port from the
marker, not from `serve.hub`, so a hand edit or a broken `serve.hub` cannot
make it turn off the wrong port or block it. [confirmed]
(tests/ledger-serve-agent.test.ts) Install treats the https port as its own
when it forwards only to the hub port or to that marker, so a rerun after a
change of `serve.hubPort` moves the forward. [observed]
(tools/ledger/serve-agent.ts, tests/ledger-serve-agent.test.ts)

Uninstall clears `serveHub`, runs `tailscale serve --https=<https port> off`,
for the port the marker notes, only while that port still forwards to the
marker address, and only then boots the agent out, so the server holds the
hub port for as long as Serve forwards to it. It never runs
`tailscale serve reset`, which would remove handlers that are not ours, and
touches no other https port. When turning the forward off fails, uninstall exits 1, keeps the marker and
leaves the agent running, so a rerun tries again. `serve.hub` and `linkBase` stay. [observed]
(tools/ledger/serve-agent.ts)

This reverses the drop of Tailscale on 2026-12-02. That plan matched the
hub's own Tailscale user, and the hub then was a tagged device on a company
tailnet, so no person could be matched. The Mac mini M5 hub is a device of the
operator's own login, and the check now names the login of the device that
asks, which Tailscale Serve sends. Install refuses a tagged hub, whose login
is the shared `tagged-devices` user. A token is still not used: a browser's
`EventSource` cannot send headers, so a token would sit in URLs and logs.
[observed] (tailscale status, 2026-12-07) The check trusts that Tailscale Serve
replaces a `Tailscale-User-Login` header a client sends; this is to be checked
on the hub. [inferred]

A label edit is a `POST` with a JSON body and an `X-Ledger-Request` header.
A page from another site cannot send that header without the server's
permission, which it never gives, so such a page cannot change labels in the
operator's browser. A label edit whose `Origin` header is not
`http://127.0.0.1:<port>` or `http://localhost:<port>` on the local port, or
the hub address on the hub port, also gets 403.

### The task graph

The server builds the task board of each repo with a live task in-process.
Its sources are the rows of `ledger list --json`, the server's own PR poll,
one `gh pr list` per GitHub repo, the changes in each live task's worktree,
and the LLP documents in the repo's checkouts. The `gh pr list` runs once at
start, even when it fails, and then only on the 3-minute PR timer; a store
change reuses it but reads the worktrees and documents again. A refresh of the
`gh pr list` that fails keeps the last list that was read. A source that
fails is left out of that repo's board. [observed]
(tools/ledger/board-sources.ts)

Two limits are accepted. A PR found only by the task's branch, not recorded
on the task, can move the task to Ready for review but never to In review,
because the server's poll reads review state only for recorded PRs. A store change sends
the new task list only once every board's sources are read, so a slow `git`
delays it. [observed] (tools/ledger/board.ts, tools/ledger/serve.ts)

`hello` and `snapshot` carry `boards`, each repo's board by its key, beside
`tasks`. [observed] (tools/ledger/serve.ts)

`GET /` serves the page. The first request builds it with the checkout's own
Vite into `~/.cache/ledger/web/<hash>/`. The hash covers `web/`,
`vite.config.ts` and `package-lock.json`, so a change to any of them builds
again. A build of the newest sources removes the older pages and the
unfinished builds of processes that are gone. A build that fails gives 500 with a
one-line reason. Vite needs Node 20.19+ or 22.12+, so the package's `engines`
range is raised to match for the whole CLI: one supported Node range is simpler
than a CLI that installs but whose page cannot build. [observed]
(tools/ledger/web-build.ts)

The graph's Re-layout button tries each row width and picks the one whose
graph shape is nearest the shape of the pane. It then lays the graph out
fresh and fits the view to it. The width also wraps the rows inside open
nests: the sibling nests and the cards in each level row. The width stays
through data refreshes. A filter change or a page reload drops it. A resize
alone changes nothing.
[observed] (web/src/taskgraph.ts, web/src/taskgraph.tsx)

In every layout but the wide one, the graph keeps the height of the page. A
toolbar above it holds, in this order, the search box, a Filters button that
counts the ticked chips, the "N of M done" bar, the problems chip, the parent
chip, Re-layout and the done fold. The parent chip shows only the parent's slug
and a ×. Its label for screen readers reads "Only <slug> and its children.
Show every task", and its tooltip reads "Show every task". The toolbar wraps to more rows when one does not hold them, and a
slug too long for a row is cut short. The state, column and label filters
open from the Filters button as a drawer over the graph, and the problems
list opens the same way, so the pane does not change size. Either closes on
Escape, on its button, and on a click or the focus anywhere else: the graph,
the search box and every other toolbar button close it. Only the drawer or
list itself and the two buttons that open them keep it open. A phone's
toolbar has no room for the "N of M done" bar, so its drawer shows it. When
the panel opens over the selected card, the view moves the card back into the
pane and does not zoom; a window that changes size moves nothing. The wide
layout keeps every control in a row above the graph.
The search box keeps its focus and its caret when the layout changes between
the wide one and another.
[observed] (web/src/taskgraph.tsx, web/src/taskgraph.ts, web/src/layout.tsx)

The detail panel, with the selected task or Next up, starts hidden in every
layout and every view when nothing is selected, and hiding it leaves nothing
of it on screen. A button
in the top bar, beside the theme switch, shows and hides it. Selecting a task
shows it. Without a `panel` key, the address opens the panel when it names a
task and hides it otherwise, so a plain task link opens on the task. The
address writes the key only where the panel differs from that: `panel=closed`
for a hidden panel on a task, and `panel=open` for a shown panel with no task.
So a reload or a shared link opens the panel as it was. Any other value reads
as no key.
[observed] (web/src/layout.tsx, web/src/taskapp.tsx, web/src/urlstate.ts)

### Kept running by launchd

`ledger serve install` writes `~/Library/LaunchAgents/ledger.serve.plist` and
loads it, so launchd starts the server at login and starts it again when it
stops. The plist runs the main checkout's `bin/ledger serve` in that folder,
with the `PATH` of the install, so retiring a worktree never breaks the job.
When the agent was loaded, install boots it out and retries the bootstrap once
after a pause, as launchd can refuse a bootstrap that comes too soon.
`ledger serve uninstall` removes it, and `ledger serve status` says whether it
is loaded. `ledger serve` by hand still works. [observed]
(tools/ledger/serve-agent.ts, 2026-12-06)

A `ledger deploy --latest` that moves main restarts a loaded agent with
`launchctl kickstart -k`, as the server holds the old code in memory until it
stops. The page needs no restart: it builds again on its own when the `web/`
sources change. A kickstart that fails does not fail the deploy; it adds a
warning that names the command to run by hand. [observed]
(tools/ledger/deploy-latest.ts, tools/ledger/web-build.ts)

One hub Mac runs the server for every device. `install --tailscale` writes
the hub address, `https://<hub name>` with `:<https port>` when that is not
443, as `serveHub` on the hub's host record
in the git store, so every Mac finds it with no setup of its own; uninstall
clears it. The server still shows the tasks of every Mac through the git
store. Only a Mac writes its own host record. Its writers read, merge and
write that record under the lock `~/.claude/ledger-host-record.lock`, so a
concurrent session-start note cannot drop `serveHub`. `ledger serve status`
shows the hub name, the hub port and the link base taken from the host
records. [observed] (operator approved the serve-hub plan, 2026-12-07; this
replaces one server per Mac, chosen 2026-12-06)

### Task links

A task link is `<linkBase>/?repo=<repo key>&tab=graph&task=<slug>`. The page
opens on that task in that repo. The link always carries the repo key, because
a slug is unique only within its repo. `linkBase` is a key in
`~/.claude/ledger-settings.json`. `ledger serve install` sets it to
`http://localhost:<port>` when it is empty, and `install --tailscale` to the
hub address, `https://<hub name>` or `https://<hub name>:<https port>`.
`install --tailscale` also replaces a `linkBase` that is exactly
`https://<hub name>` or `https://<hub name>:<n>` for this hub's own name and
differs from the new address, as after an uninstall on one https port and an
install on another; the old address may now belong to another app. It prints
the change from the old value to the new one. Any other `linkBase`, such as
`http://localhost:<port>` or another host, stays. [confirmed]
(tests/ledger-serve-agent.test.ts) A Mac with no `linkBase` uses the one `serveHub` in the
host records; with none there are no links, and two hubs are an error that
names both hosts. [observed] (tools/ledger/task-link.ts,
web/src/tasklink.test.ts, tests/ledger-serve-hub.test.ts)

With `linkBase` set, `ledger link <slug>` prints the link as Markdown.
`ledger list`, `ledger show` and the session-start report then write task names
as links, and `--json` gains a `link` field. Without `linkBase`, the output does
not change. A `linkBase` that is not a valid address makes `ledger list`,
`ledger show` and the session-start report fall back to plain names, so a bad
setting cannot break `ledger serve`. The session-start report also logs the
problem. `ledger link` fails on it with exit 1; a missing `linkBase` gives
exit 3. [observed] (tests/ledger-link.test.ts)

With a hub, links open on every device on the operator's tailnet, the phone
included. Whether T3 on iOS opens such a link from chat is not checked yet.
[inferred]
