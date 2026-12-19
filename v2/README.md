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

Use the magnifying glass or Cmd/Ctrl+K to search the active space by title,
ID or inline subtask. Use the arrow keys and Enter to open a result or
Escape to cancel. Visible matches are centered. Hidden matches open in
the details sheet without changing saved folds, positions or state filters.

Rename the shared card in Canvas workshop, fold it, then switch to v2
release planning. The title follows the task. Folding, position and
bookmarks belong to each space. Removing a card preserves its task.
To clean up, open the space chooser and select **Remove space**. Confirm
the name and item count. Other spaces keep their shared cards. Choose
**Removed spaces** → **Restore** to recover the layout and tasks, including
items unique to that space. Shared items show their latest edits. Removal
does not erase data, reclaim disk space or stop running work.

Open any card to see its read-only **History** section: it loads only
the selected item's recorded revisions (`revision`, `kind`, `title`) from
`GET /api/spaces/:spaceId/items/:itemId/history`, showing title and
promotion changes without timestamps, unsupported events or linked
origin/attachment fields.

Open **Activity** in the toolbar for the current space’s live log. On narrow
screens, use **More options**. The bottom panel starts closed. While open
and visible, it reads local journals every two seconds. Filter by task,
agent, PR or text, and use **Pause scroll** to read earlier lines. Task
links open details without acknowledging updates. PR links open GitHub.
The panel never initiates a remote check.

`GET /api/spaces/:spaceId/diagnostics` returns a bounded snapshot of visible
plan edits, placements, progress, notices, recorded PR changes and latest
check results. Untimed rows show journal sequence numbers. After the initial
snapshot, new lines appear in discovery order. Unchanged checks replace the
previous latest result. This log is for inspection and does not guarantee
a complete audit trail.

Choose **Plan history** for the newest recorded changes to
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

**Add item** creates an idea or task and places it in the active space
in one transaction. Retry after a lost reply reuses the same item and
operation IDs, so the card appears once in Activity.

Use **Promote to child task** on an inline subtask to place it below
its parent in the active space. Other spaces show **Outside space**.
The canvas sends one `promote-and-place` command to `POST /api/commands`.
Promotion and placement commit together. **Retry** resends the same
child ID, destination and both operation IDs. Changing the destination
on replay returns HTTP 409. The child uses automatic layout until you
drag it. A retry preserves later moves. Standalone `promote-row` still
creates a child without placing it.

Choose **Flow** beside Auto layout to read a feature from top to bottom.
Solid arrows show what comes next. Parallel branches can sit side by side.
PRs appear beside their tasks, with dashed arrows pointing to required PRs.
Flow arranges visible work automatically and disables dragging. **Back to
board** restores the previous camera and manual placements. Each canvas
remembers its choice separately for each space.

On the board, follow a dashed arrow from a task to its prerequisite or required PR.
Hover over or tap the arrow to see the condition. Dotted lines show tracking only.
Hover over or tap a PR title for details and the last check time. Open the
PR number to visit GitHub. Solid lines connect parents to
children. Open the waiting task and use **Prerequisites** to add or remove a visible task.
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

Choose **Auto layout** to arrange visible cards in rows of up to five,
including inside parent frames. Large desktop graphs open at the top
and fit the available width. Pan down for subsequent rows or choose
**Fit to view** for the entire graph. ELK places linked cards by dependency and parent links.
The canvas compares horizontal and vertical drawings against the usable
graph area, leaving room for zoom controls. Long chains can wrap at layer
boundaries, reversing direction at each turn to keep neighbours close.
A straight layout wins when wrapping would barely improve the fit.
Filtering keeps existing positions. With a state filter active, **Auto layout**
saves the visible arrangement alongside the camera for this browser and space.
Reloading restores both. Changing the filter drops the private arrangement
and returns to shared placements. A saved camera that misses every card
on entry moves to the first visible row at the saved zoom.
Root cards and frames form vertical sections in this order — Verified, Working,
Review, Planned, Blocked, Ideas. Checklist counts do not set the stage.
Parents with 2–30 visible children group them inside a collapsible frame.
The verification count covers direct children even when folded or filtered.
A parent with only promoted rows, no requirements and no report of its own
inherits its children's display state. All children must be placed in the
space and verified for it to turn green. Reopening a child updates the
parent. This display rule never records a report or releases dependencies.
Layout works from inner frames outward. External dependencies attach to
the frame border. Drag a header to move its visible branch together.
Frames are inferred from saved positions. Moving a child outside the
frame or placing unrelated work inside can restore separate cards.
New children in a single-level group can trigger a temporary reflow.
The canvas also shifts overlapping rows for display without writing the
adjusted positions back on load. Choose **Auto layout** again to regroup. The grid width depends on the available area
and card sizes. Positions save together across devices. Cards stay draggable.
Zooming or resizing never rearranges the board. Choose **Auto layout** again to
recalculate or **Fit to view** to adjust zoom only. Scroll in either direction to pan. Hold Ctrl or Command (⌘) and scroll up or down to zoom at the pointer.

Use the space title in the top bar to switch, create or rename spaces. The
bookmark button lists saved cards in the current space. Opening either list
leaves the graph in place. On narrow screens, More options holds the theme switch,
Refresh, Machines and Activity.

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
Manual positions, folds and bookmarks stay shared on the space's placements.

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

### Choose tasks for an agent

Opening a task from the graph selects it for agents and replaces the previous
selection. Closing the sheet keeps it. Opening a link or restoring a saved
sheet leaves selection alone. Shift-click to toggle individual tasks, or
choose **Select more** on the Agent badge, tap cards and press **Done**.
The sheet edits one task.
The canvas shows the selected count and marks each selected card. Remove one
task in its sheet or clear the whole selection from the canvas badge. Up to
50 tasks can be selected in this tab. Changing spaces clears its selection.

Give the agent the toolbar number, for example “Use canvas 042”. The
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

A red dot on the space chooser indicates unseen changes in any space.
Each space in the list shows the number of distinct tasks with unread changes.
Task cards retain numbered badges.
Unread badges override the state filter until acknowledged. A folded parent
shows its children’s badge without unfolding. The saved filter stays intact. To acknowledge all changes in the current space,
use the double check in the toolbar or **More options** on narrow screens.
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
