---
description: Do a small change with no task, here or in a new session.
argument-hint: <request>
---

The operator asks for quick work, a small change with no task:

```
$ARGUMENTS
```

The ledger hook ran first. When the block starts with a `request:` line,
another plugin took the work and must ask first. The lines after it are
that plugin's, and its own instructions explain them. Then do not do the
work here.

Otherwise no other plugin took the work, so do it here, in this session. If
the request is empty, ask what the work is and stop.

1. Make no task and no ledger. Do not run `/ledger:task` or `/ledger:go`.
2. Do the request through the normal pipeline.
3. When the work grows, say so, and offer to make a task for it with a goal
   written from this conversation. It grows when a plan is needed, when more
   than two files change, or when it runs past a few exchanges.
