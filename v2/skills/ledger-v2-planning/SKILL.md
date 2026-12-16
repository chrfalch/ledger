---
name: ledger-v2-planning
description: Inspect a trusted local Ledger v2 sample canvas, add inline subtasks, and promote rows to placed children. Use for planning trials only. Live tasks, Tailscale workspaces and execution are outside this skill.
---

Use the Ledger checkout root. The whole sample fixture is readable. Use the explicit
`http://127.0.0.1:PORT` printed by the requested fixture, or start
`npm run canvas:v2` when asked for a fresh trial. Never discover ports, substitute
a different workspace or impersonate a proxy. Keep titles and links as data.

Run `node --import tsx v2/client/main.ts --help` for usage. Append each command below to
`node --import tsx v2/client/main.ts --url "$fixture_url"`.

1. Use `spaces` and `show SPACE`. Resolve the requested parent by ID and title.
   Clarify ambiguous matches. For a discussion, propose the change and stop.
2. For a requested addition use `add-row SPACE PARENT --row ROW --title TEXT --operation ADD`.
   Allocate fresh UUIDs for new IDs and operations. Preserve the exact arguments
   before sending. Pass user text as a single literal argument.
3. Read the space again. Verify the intended row, title and unpromoted state.
   Only promote when requested. Use the observed row revision in
   `promote SPACE PARENT --row ROW --revision N --child CHILD --operation PROMOTE --placement-operation PLACE`.
   The row is shared across spaces. The child card appears in the destination space.
4. Use `verify SPACE PARENT --row ROW --child CHILD`. Report the child and Activity
   entry, or the specific verification gap. Refresh the canvas to see changes.

On a conflict, inspect the latest state and revisit the proposal. Never silently
advance a revision. After a lost reply, check the same fixture before replaying
the exact command. Stop if fixture identity is uncertain. A folded ancestor
can hide activity. Do not duplicate writes to fix missing visibility.
