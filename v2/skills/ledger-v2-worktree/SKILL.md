---
name: ledger-v2-worktree
description: Isolate implementation and builds for tracked tasks and Quick Work, then offer operator-approved disk reclamation in trusted local repositories.
---

Use only on explicit implementation requests. Conversation and read-only
review need no checkout. Use the Ledger source checkout with dependencies
installed as the command directory. Read v2/worktrees/README.md for syntax.

1. Choose a stable owner, unique slug and explicit base commit. Use the
   operator CLI to open an isolated checkout for both task and quick work.
   Quick Work requires no planning lookup. Keep all edits and builds in the
   returned checkout. Stop on ownership drift, uncommitted work you did not
   expect, an unsafe path or an unavailable recipe. Never fall back to the
   operator's main checkout. Keep one writer per checkout.
2. Use build with the project directory relative to that checkout. Prefer
   the project's own toolchain. Ask before configuring an unsupported tool
   or changing repository settings. Report unmanaged outputs. After committing
   use advance with the exact new SHA. Keep the new pin for future commands.
3. On waiting or completion, unless asked to retain resources, stop writers
   and inspect status. Offer a Yes / Keep question with the exact build
   path, task, machine and bytes. Default to keeping everything on silence.
   Only after an affirmative answer pass that preview's name and approval
   to clean. A digest binds the decision and does not constitute consent.
   Never regenerate it and retry deletion after a mismatch.
4. Separately offer checkout removal after preview. Show the branch and SHA
   that will remain. Only use retire with the approved digest and stopped
   writers. Preserve any unpushed, dirty, unknown or changed state. Never
   force cleanup, delete branches or run v1 pruning concurrently.
