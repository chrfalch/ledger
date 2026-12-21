# LLP 0016: Trace tasks to their plans and decisions

**Type:** Decision
**Status:** Draft
**Date:** 2026-12-20

## Decision

A task can point to a specific section of the plan that defines it and the
decisions that constrain it. Store canonical GitHub document URLs in
`description.links` so existing clients can read and preserve them. Use the
checked-in document catalogue for names. Keep unrelated URLs ordinary links.
No fetch, delivery requirement, read acknowledgement or permission follows
from a reference.

Derive effective references on read. Walk the task and its placed ancestors
in this space, nearest first. A direct reference replaces inherited sections
of the same document. Keep distinct sections from the winning task. Show
where each inherited link came from. Moving a task, editing a parent or
removing a placement takes effect without rewriting descendants. Never cross
a missing placement, dependency, space parent or cycle.

## Presentation and handoff

Give expanded cards compact, clickable LLP numbers without displacing the
description or checklist. Show document titles, sections and provenance in
details. Edit direct links there. Change inherited links at their source or
override locally. Keep the complete list available on narrow screens.

Return the same references to agents. During planning and reconciliation,
call out explicit LLP numbers without a matching reference. Agents check
governed work even when its description is silent. Unrelated tasks need no LLP.
Keep warnings advisory. A citation never verifies work or changes its stage.

## Adoption

Start with task branches explicitly identified by the roadmap. Preview
revision-guarded edits, preserve existing links and metadata, and compare
readback. Do not infer governance from a repository or a similar title.
Qualify inheritance, reparenting, inaccessible ancestors, editing, compact
cards and local and signed reads on disposable data.
