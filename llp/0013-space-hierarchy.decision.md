# LLP 0013: Organise spaces as a tree

**Type:** Decision
**Status:** Proposed
**Date:** 2026-12-20
**Related:** LLP 0009, LLP 0011

## Problem

A flat list forces the operator to repeat Expo or React Native in space
names. Repository grouping alone is ambiguous. SwiftPM can involve two
repositories, and one repository can have many unrelated efforts.

## Decision

Any space can contain other spaces and still have its own canvas. A parent
can also be left empty for navigation. For example, create Expo and React
Native at the top level, place SDK duty and Siri under Expo and ABI under
React Native. Place SwiftPM once wherever the operator chooses. Its two
repository registrations remain independent of that choice.

Store one optional parentSpaceId per space. Existing spaces start at the
top level. Never infer a parent from a name, checkout or repository.
Opening a parent shows its own work. Moving a space moves its entire branch
in navigation. IDs, URLs, task trees, bookmarks, selections, history,
observation windows, access and repository settings stay with each space.
No new permissions, inherited repositories or implicit task sharing.

## Navigation

Keep the compact top bar and existing phone sheet. Expand a branch without
switching canvas. Reveal the current path, allow search across branches,
and distinguish repeated names. Indicate unread work in collapsed branches
while keeping per-space counts and acknowledgements local. Use the same
paths when choosing a parent or sharing an item. Keep existing ID and
unambiguous title lookup for agents. Treat the path as display text.

## Writes and recovery

Create a space under an active parent. Edit its name and parent together
using the current space revision. Omitting the parent preserves its current
value. Explicit null moves to the top level. Validate the complete chain in
the write transaction. Reject unknown, removed, self and descendant parents.
A retry with the same operation must return the original receipt.

Remove leaves only. Move or remove active children first. A removed child
keeps its parent reference. Restore the parent first if both were removed.
No cascades. Test guarded writes, dry runs, old stores, reopen, concurrent
edits, deep paths, mobile and keyboard navigation, and shared task isolation.
No live reorganisation is part of this change.
