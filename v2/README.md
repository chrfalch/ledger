# Ledger v2 development journal

See [Ledger Everywhere](everywhere/README.md) for agent deployment profiles and the [v2.0 review](../docs/ledger-v2-readiness-2026-12-19.md) for the trusted planning scope.

Use [LLP 0011](../llp/0011-ledger-v2-implementation.plan.md) for task IDs.
Keep implementation branches based on `feature/ledger-v2`. The integration
PR stays in draft. The lab has no access to the installed CLI or task store
through its API. Use synthetic inputs and a private temporary directory.

Use `npm run test:v2:fast` while iterating. It skips the slow two-host Git
baseline replay. Run `npm run test:v2` for full verification, including
that replay, and `npm run smoke:v2` for the canvas.

## Try the planning canvas

Run `npm run canvas:v2` from the repository root. Open the printed
loopback URL. Each launch creates a fresh private temporary directory.
To reopen the same schema 4 fixture, keep its directory and run
`npm run canvas:v2 -- --fixture-dir /path/to/fixture`. Older schemas
are rejected. Stop the process with Ctrl+C. Use synthetic tasks only.
This server has no user authentication or production execution route.

Use the magnifying glass or Cmd/Ctrl+K to search every space for tasks,
ideas, spaces, pull requests and issues. Words match in any order, in a
title, an ID or a subtask. Paste a PR, issue or link to see the tasks that
have it. **This space** narrows the search. Before you type, the tasks you
opened last in this browser are listed.

Use the arrow keys and Enter to open a result, or Escape to cancel. Hidden
and folded matches open in the details sheet without changing saved folds,
positions or state filters. Cmd/Ctrl+C copies the marked task for an agent
when no text is selected. Under **Do**, search opens pages such as Inbox and
Machines. Cmd/Ctrl+Enter opens the new task window with your text as the title.

Everything is matched in the browser, and nothing you type is sent anywhere.
Opening search reads `GET /api/search` once: titles, IDs, subtask names,
states and PR and issue references of every space. Other links are sent as a
hash, because an address can hold a token. Only the operator can read it, and
signed agents are refused. Until it arrives, search covers the open space.

Rename the shared card in Canvas workshop, fold it, then switch to v2
release planning. The title follows the task. Folding, position and
bookmarks belong to each space. Removing a card preserves its task.
**Where this task runs** in a task shows its repository, branch, needs and the
other spaces it is shown in. Each can be changed there.

To clean up, open the space chooser, then **Manage**, **Space settings** and
**Remove space…**. Confirm the name and item count. Other spaces keep their shared cards. Choose
**Manage** → **Removed spaces** → **Restore** to recover the layout and tasks, including
items unique to that space. Shared items show their latest edits. Removal
does not erase data, reclaim disk space or stop running work.

Open any card to see its read-only **History** section: it loads only
the selected item's recorded revisions (`revision`, `kind`, `title`) from
`GET /api/spaces/:spaceId/items/:itemId/history`, showing title and
promotion changes without timestamps, unsupported events or linked
origin/attachment fields.

Open **Activity** to follow what happened. Two switches, kept per browser, choose **All spaces** or
**This space** and **Summary** or **Raw log**. Reading either one marks nothing
as seen and never starts a remote check. Opening a task goes to its space.
Closing it, or Back, returns to the same place in the list.

**Summary** has plain sentences, newest first, under a heading for each local
day and grouped by task. It covers agent reports, subtasks that were checked
off, workflow requests and decisions, what Ledger raised itself, notices,
changes of pull requests and issues, and each event of a dispatched start:
the press, the claim, the result, the arrival and the operator's answers. A second line is the agent's own note or
a recorded fact. Comment changes, new commits and progress of the same kind on
one task and day share an entry with a count. Failures, requests to the
operator and finished work always have their own. “Failed again” needs a
stored failure before it without a pass in between. The time of a pull request
change is when Ledger saw it. Edits of the plan, and events without a recorded
time, are only in the raw log. New activity waits behind **Show new
activity**, so the list never moves by itself.

`GET /api/activity` and `GET /api/activity/:spaceId` return one page of about
50 events. Pass `nextBefore` as `?before=` for the next one. Events of the same
millisecond are never split over two pages. Signed agent requests are refused,
as for search.

**Raw log** is a terminal view of the same journals, newest last. It reads
them every two seconds while visible, or every five seconds for all spaces.
Filter by task, agent, PR or text, and use **Pause scroll** to read earlier
lines.

`GET /api/spaces/:spaceId/diagnostics` returns a bounded snapshot of visible
plan edits, placements, PR link edits, progress, notices, recorded PR and
issue changes, and latest PR and npm release checks. Each line shows its local
date and time, one icon for its subject, and its text. Plan edits and notices
made before times were recorded show a placeholder instead. Its tooltip gives
the journal sequence number. Undated lines come first in journal order, then
dated lines by time. `GET /api/diagnostics` merges the logs of all spaces, names
the space of each line and keeps the last 400. After the initial snapshot, new lines appear in discovery order. Unchanged checks replace the
previous latest result. This log is for inspection and does not guarantee
a complete audit trail.

Choose **Plan history** in the raw log for the newest recorded changes to
visible cards. Each entry uses the card's current name. Earlier names
and subtask details come from the recorded change. Select a change to
center and focus its card, or press Escape to close the panel. **Load older**
appends up to 12 more changes. Switching spaces or refreshing clears the
panel. A folded card stays visible while its descendants drop out.

`GET /api/spaces/:spaceId/activity?limit=12&before=42` returns the
[planning activity page](core/README.md#space-activity). Both parameters
are optional. Use `nextBefore` as the exclusive cursor for the next page.
The server accepts a limit of 1–100 (default 50) and a positive safe
integer cursor. Invalid, duplicate or unknown parameters return HTTP 400.
An unknown space returns 404. The canvas echoes the space GET's
`X-Ledger-View` header on each page request. A mismatch returns 409,
clears the list and offers a canvas refresh. Plan history pauses polling.
The planning journal supplies order only. Plan history omits timestamps, links, layout
edits and execution events.

**Add item** opens one window for the title, goal, done when, context,
images, links, parent and prerequisites. Only the title is needed. The task,
its place, text and prerequisites are created together or not at all, with one
`create-tree` command to `POST /api/commands`. After a lost reply the window
sends the same command again, so it cannot make a second task. Images and
pull request links follow and can be retried on their own. A half-written task
is kept in this browser when the window closes or the page reloads. Its images
are not.

A pasted GitHub PR link offers **Merging it finishes this task** and **Just
follow it**. Without a choice it stays a plain link. The first also marks the
task's own work as finished, so the merge is all that is left. Both need the
repository on the space.

The box at the end of a task adds everything else. Type or paste, then choose
with the arrow keys and Enter. It reads a PR or issue address or `owner/repo#n`,
an npm `name@version`, any other link, an image and the name of a task in this
space (**Start after**, **Start before**). Other words become a subtask. A bare
`owner/repo#n` offers both a PR and an issue unless Ledger already knows which
it is. Typing sends nothing. GitHub or npm is only asked after a choice.

**This task is done when #n is merged** in this box leaves the task's own work
open, unlike the new-task window, because an existing task can have more to do.
**Mark local work complete** says when the rest is done. A choice is saved in
the background. If its reply is lost, **Retry** sends the same change again, or
first reads whether it is there, so nothing is added twice.

A task opens with one line on what it waits for or who acts next, one
sentence and at most one button. What only you can do comes first, then what
blocks the task, then what it waits for. The button opens a PR, a release,
another task, the control below, the Start sheet or the attempt in **Run &
details**. It never approves, merges, publishes or dispatches. The
words come from the same code as **Waiting and approval**. Old or missing
evidence is called unknown, with the time of the last check. Each PR has one
card with its state, failed checks by name, how many passed, reviews and the time of its last
check. **Then starts** lists the tasks that wait for this one. **Activity** and
**Run & details** start closed. A task inside a folded one shows its state, but
nothing else is claimed about it until you unfold the other task.

**Waiting and approval** in a task shows its rules as sentences: which tasks
come first, what a merge or release waits for and who does it, when a step is
skipped, when to ask first and what the machine needs. Choose a word to change
it. **Add rule** offers only what this task can have. Each choice is saved at
once, with **Undo** for the last one. Ledger is read before every save, so a
newer rule is shown and never overwritten. The canvas sends one
`replace-dependency` command to change a prerequisite, so the task never has
neither or both. The rules of a workflow run are read-only. A rule never gives
an agent permission to merge or publish.

Click a title, goal, done when or context to edit it there. Links in the text
still open. Text is saved three seconds after the last key, and at once when
you leave the field, the task or the page. Until Ledger confirms it, it is kept
in this browser and sent again. Esc finishes and saves. **Undo** puts back the
text from before the last edit. If someone else changed the same field, choose
theirs, yours or both. Changes to other fields are merged while you type.

Every save is a revision in the journal. Saves from one edit of a field share
an operation prefix, `typing-<session>-`, and Activity, Plan history and
History show them as one change with the number of saves.

Use **Promote to child task** on an inline subtask to place it below
its parent in the active space. Other spaces show **Outside space**.
The canvas sends one `promote-and-place` command to `POST /api/commands`.
Promotion and placement commit together. **Retry** resends the same
child ID, destination and both operation IDs. Changing the destination
on replay returns HTTP 409. Standalone `promote-row` still
creates a child without placing it.

Flow arranges visible work from top to bottom. Solid arrows show what
comes next. Parallel branches can sit side by side. PRs appear beside
their tasks, with dashed arrows pointing to required PRs.
Hover over or tap the arrow to see the condition. Dotted lines show tracking only.
Hover over or tap a PR title for details and the last check time. Open the
PR number to visit GitHub. Frames group tasks under their parents.
Type the name of a visible task in the box of a task to add a prerequisite.
**Waits for** lists them, each with a button to remove it.
Hover to inspect a line, or tap to pin its tooltip. Tap again or outside to dismiss. Changes apply across spaces.
Folding hides links to descendants until you unfold the branch.

Run `npm run smoke:v2` with Playwright Chromium installed. The first
test simulates network faults. The second serves the built app on an
ephemeral port and verifies the same disk fixture after a server restart.
Both close their browsers and servers on exit.

## 2026-12-16 · Integration checkpoint

- F2 persists layout, ordered rows, promotion and cycle-checked task
  dependencies. Add, edit or complete a subtask on a task card. Promote the row to a
  connected child in the active space. Folding hides descendants without
  removing their placements. Edit prerequisites in task details.
- B1 and R1 matched 14 synthetic placement cases. Account selection on
  the target and admission under real contention still need R2 proof.
- P1 exercises authenticated HTTP over loopback with restart and lost
  replies. [Snapshot recovery](inbox/README.md) now covers four points
  from before acceptance through acknowledgement. Stop the old hub and
  workers first. Missing or conflicting journal evidence keeps the
  disposable hub frozen. A [two-machine rehearsal](inbox/README.md#two-machine-rehearsal)
  verified pickup and receipt recovery over Tailscale. Pass `--fleet-file`
  with the path to the pilot's `fleet.json` to show last sightings and note
  transitions in Machines. The file is a snapshot once the pilot exits.
  Persistent enrollment and production fencing remain open.

## 2026-12-16 · First planning fixture

Run `npm run test:v2`, `npm run typecheck:v2` and `npm run llp` from the
repository root. Use a Node build with built-in SQLite enabled.

- F1 implements creation, renaming and promotion. Each command carries
  a caller-generated operation ID. Replay returns the original snapshot.
  `PlanningStore.memory()` is disposable. For disk tests call
  `PlanningStore.create(path)` on a fresh path, close it and use
  `PlanningStore.open(path)` to verify and reopen. Never use production
  files. No network interface or durable off-host acknowledgement yet.
- S1 remains blocked for private data. In the T3 0.1.16 configuration
  examined, thread metadata was visible internally but no independently
  verified caller identity was demonstrated for external MCP. A full-access
  agent can also reach the operator's browser or local files. Keep canvas
  edits direct until both the identity and isolation tests pass.
- W1 remains unproven. The installed CLI lacks explicit runtime selection
  for starts and a generic send may answer a question. Native T3 tools
  expose a client request ID, explicit runtime and queue mode. Verify actual
  enforcement, replay under the same caller after a lost response, and
  pending-question behaviour on isolated machines before enabling launches.
  The capability survey sent no live launches or wakes.

## Optional trusted Tailscale Serve trial

Run the fixture on a dedicated loopback port with both
`--serve-host <machine.tailnet.ts.net:port>` and `--serve-login <login>`.
Point a separate tailnet-only HTTPS Serve route at that port. Leave the
v1 route intact. This mode checks the forwarded host, login and browser
origin. It trusts the local host because local processes can supply the
same headers. Use only sample plans. Disable the Serve route before
releasing the loopback port to another application.

## Layout and navigation

Flow opens tall graphs at the top, sized to the available width.
Pan by dragging anywhere on the graph, including over task cards.
Pinch to zoom around the midpoint of your fingers. A swipe glides
to a stop unless reduced motion is enabled. Touch again to stop it.
Scroll on either axis to pan. Hold Ctrl or Command while scrolling
vertically to zoom at the pointer.

Flow places tasks automatically. Zooming and panning leave the layout
unchanged. Filters change which tasks participate in the layout.
Verified cards stay green and retain their status chip at every zoom level.
Working is violet, Waiting blue, Review yellow and Blocked red.

Side-by-side branches show where work can proceed independently. A blue
outline marks a recent worker claim or progress update. The parent counts
distinct active runs on direct children and lists other Working and Waiting
tasks separately. The outline expires after two minutes without a fresh
signal. It pulses three times when work starts and then stays steady. With
reduced motion it is steady from the start.

Archived records have no confirmed outcome. Abandoned records have evidence
that work stopped. Both are hidden by default. Choose either in Task state
to explore history, or Reset to return to the default view. Unread updates
still override filters. Deferred work stays visible for later planning.
The verification count covers direct children even when folded or filtered.
A parent with only promoted rows, no requirements and no report of its own
inherits its children's display state. All children must be placed in the
space and verified for it to turn green. Reopening a child updates the
parent. This display rule never records a report or releases dependencies.

The filter button in the top bar shows a set of tasks:

- **Active**: every state in which work can still go on, so not Verified,
  Skipped, Archived or Abandoned.
- **Needs me**: the tasks that the inbox lists under **Needs you**. A run shows
  on its owner, and a folded parent shows when it holds one. Unread changes do
  not add cards here.
- **Done**: Verified and Skipped.
- **Everything**: every state.
- **Choose states…**: any other choice, and **Reset** to the default view.

**Needs me** belongs to this tab and space. The chosen states are kept for later.

The space title in the top bar opens the space menu. **Go to space** finds a
space by a part of its name, and Enter opens the first one. **Recent** has the
spaces last open in this browser. **Manage** has the space
settings, where a space can also be removed, new subspaces and the removed
spaces. A short list without subspaces has no search and no Recent.

The top bar also has the canvas number, the state filter, search, Inbox, Activity,
Machines and **Add**. **More options** (•••) holds Workflows, Bookmarks, Mark all as
seen, How agents work with me, Refresh and Theme. It also says so when the
server runs on a fixture or a copy. Opening a list leaves the graph in place.

On a phone, up to 680 px wide, a bar at the bottom has Board, Inbox, Add,
Search and Activity. The canvas number, the state filter and Machines are then
in More options. A filter that hides tasks also shows in the top bar. A dot on
More options means that unread changes could not be read, or that Machines is open.

Times read like *3 min ago* and stay current while the page is open. Point at
one, tap it or press Enter for the exact time. PR cards on the graph show it in
their tooltip. The raw log shows exact times.

Share a space with `#SPACE` or a task with `#SPACE?task=ITEM`. Back and
Forward navigate spaces and task sheets. Returning to a space restores its
last open task or idea if still placed there. Explicit task links take
precedence. Closing the sheet clears the remembered selection. The canvas ignores legacy view
parameters. Pan, zoom, state filters, related-task focus and the
active Machines drawer are stored in SQLite per space and
tab. The browser holds a random key in session storage. This key
is a preference partition only and grants no permissions. Blocking storage
limits the key to the current page. Settings load when entering a space,
so updates from another open tab cannot move your view during polling.
Folds and bookmarks stay shared. Flow ignores legacy manual positions.

Zooming keeps card details and inline rows visible. Fold cards to hide their
details. Links follow smooth curves and fade behind parent containers.
Open a task and choose **Focus on related tasks** to see its parent, direct
children, prerequisites and dependents within the active filter. **Back to
graph** restores the prior viewport. Focus never rearranges saved positions.

Card chips show the item kind, checked rows and visible prerequisites.
The latest coordinator report determines the task color. Working is
periwinkle, Review is amber, Blocked has a dashed red outline and Verified
has a muted green accent. Tasks without reports stay teal and ideas stay
violet. Checking a row updates the checklist count independently of the
reported state. Neither signal confirms delivery or a merge.

### Coordinator updates

On the trusted planning host, use the same local client as for `show`.
The first report takes revision zero. For subsequent updates read the newest
`updates[0].revision` with `show`. A stale edit fails, and repeating the latest
identical report with the same input revision is safe.

```sh
"$plan" report '{"itemId":"task-id","revision":0,"agent":"Codex","stage":"Working","note":"Checking restart behaviour"}'
```

Reports are manual observations for one space. Working, Review, Blocked and
Verified describe the reported work and have no effect on task completion,
execution rights or prerequisites. The badge shows the latest report. Task
details show the five most recent notes with local timestamps. The active
canvas and open details poll every two seconds. Reports do not change plan
revisions or appear in the planning Activity list. There is no HTTP write
route for reports. The first local report adds a progress table to the v2
fixture. Keep credentials, transcripts and sensitive details out of notes.

### Links to canvas tasks

Open a card and copy the browser address to share its detail sheet.
The fragment `#SPACE?task=ITEM` uses the space and item IDs. Opening a
link checks membership in the named space. Closing the sheet returns
to the space URL. The link carries no credentials or permission grants.

### Images on tasks

Paste, drop or pick images in a task sheet, while editing its text or while
adding an item. They upload at once and appear as thumbnails that open at full
size. A link to an image on the same canvas host is shown too. Any other link
stays a link. See
[LLP 0022](../llp/0022-task-images.decision.md).

### Drafts and decisions on tasks

When an agent saved a draft, the task sheet shows it in full, with a **Copy**
button that copies the Markdown. Nothing in it is run or loaded: HTML stays
text and a picture becomes a link. Nothing is hidden either: words after a code
fence, invisible characters and the full address of every link are shown. If a
newer draft cannot be loaded, the sheet says so, offers **Retry** and does not
show the old one. Below it are the decisions you made, newest
first. A task with neither shows nothing. See
[LLP 0012](../llp/0012-agent-owned-execution.decision.md#save-drafts-and-decisions-on-the-task).

### Choose tasks for an agent

Opening a task from the graph selects it for agents and replaces the previous
selection. Closing the sheet keeps it. Opening a link or restoring a saved
sheet leaves selection alone. Shift-click to toggle individual tasks, or
choose **Select more** on the Agent badge, tap cards and press **Done**.
The sheet edits one task.
The canvas shows the selected count and marks each selected card. Remove one
task in its sheet or clear the whole selection from the canvas badge. Up to
50 tasks can be selected in this tab. Changing spaces clears its selection.

Give the agent the number in the top bar, for example “Use canvas 042”. On a
phone it is in **More options**. The
[CLI](everywhere/README.md#address-one-tab) remembers a conversation target
where available. Opening another tab creates an independent address. Reload
retains it with session storage and Web Locks. The server considers a tab
unavailable after 20 seconds without a browser update. Bring it back into
view to resume. After 24 hours offline its number may be reused. A saved
reference rejects a replacement tab, even with the same number.

Ask an agent to inspect changes on those tasks. The trusted [planning CLI](client/README.md#selected-task-follow-up)
can retrieve updates even after the red badges clear. A selection conveys
intent only. It does not start work, grant access or approve changes.

### On-demand follow-up and usage

**Inbox** covers all spaces. Its number counts tasks that need you. The panel
lists those first, then tasks that are ready to start and tasks that are
stuck. A request goes away when its step is skipped or its task or run is
finished. A card says "Needs you" exactly when the inbox lists it. Cards about
one pull request can share a row, which then links to the requests on the other
cards. Other unread updates are behind **Everything**. **Done** applies to one
report, and agents can see it. Done, Dismiss, **Mark seen** and the ✓✓ button
offer Undo. Use the arrow keys, Enter and Escape. See
[LLP 0014](../llp/0014-actionable-attention.decision.md#operator-inbox).

The red numbers in the space menu count the inbox rows under **Needs you**. The
space button has a red dot exactly when the menu has such a number. A small grey
dot means other unseen changes. A folded space shows a dot for the spaces in it.
Task cards retain numbered badges.
Unread badges override the state filter until acknowledged. A folded parent
shows its children’s badge without unfolding. The saved filter stays intact. To acknowledge all changes in the current space,
use **Mark all as seen** in **More options**. The notice says how many it marked.
Its Undo brings back exactly those.
**Past updates** in task details includes earlier PR and work notices,
unanswered questions and conversations, even after acknowledgement. Folded
parents signal updates inside. Opening a task displays **What’s new** and
marks that snapshot seen. Shared placements use one receipt per task.
Questions still require an answer. **Needs me** includes seen questions
without answers. **Conversations** shows explicit delivery and application
receipts alongside recorded send and answer times. An acknowledgement
does not mean that a worker applied a decision.

**Task tree history** pages through planning edits on this task and its
currently visible descendants in the space. **Since last visit** shows newer
planning edits using the previous opening of that view on this browser.
The first visit shows available history. The visit marker is independent
of unread badges. Use the full tree history to revisit older pages.

The canvas checks cached changes while visible. It never contacts GitHub.
Use the [follow and changes CLIs](follow/README.md) with `pr-inbox.sqlite`
and `work-inbox.sqlite` alongside the planning database. Standalone PRs
remain available through the CLI without a canvas indicator.

Expand **Usage** on a task to read `meter-hub.sqlite` in the same directory.
Tree totals include descendants across spaces. The HTTP view omits attempt
and descendant identifiers. Missing data is shown explicitly. No transcript
scanning or automatic upload is enabled.

See the [offline on-call round rehearsal](rounds/README.md) for B.13 and its transfer limits.
