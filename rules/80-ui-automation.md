---
needs: argent
---

## UI automation

All `mcp__argent__*` work goes to `ui-runner`, never in-thread: one view
hierarchy is 30–55k tokens. Give it steps with expected results.
Only `ui-runner` loads the Argent tools, so their absence here is expected.
