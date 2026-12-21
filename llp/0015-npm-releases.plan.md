# LLP 0015: npm releases as delivery requirements

**Type:** Plan
**Status:** Draft
**Date:** 2026-12-20
**Related:** LLP 0011, LLP 0014

## B.17 · Follow-up and waiting

A merged change and an installable package answer different questions. Link
a public package and an exact stable or prerelease version before publication.
Choose tracking for visibility or delivery to require publication. References
in prose remain passive. Tags, ranges, build suffixes, private registries and
automatic publication are outside the first release.

For example, attach @expo/example@2.0.0 to the release task. Let the consumer
upgrade depend on that task. Once local work is handed off, show Waiting
until every PR and package gate is satisfied. The host then records Verified
automatically from confirmed publication evidence. Ageing checks and
temporary outages preserve a confirmed version. Withdrawal or a change
in integrity blocks the requirement. A separate verification
step is unnecessary. Keep explicit holds, unfinished children, unmet
prerequisites and coordinator signature requirements intact.
That transition makes the consumer actionable once if all its prerequisites
are verified. A terminal success needs no badge. Tracking alone never
writes a report. Publication never starts an agent or grants permission.

## Order and acceptance

1. B.17.1 establishes identity and revision-guarded task links shared across
   placements. Unlink retains its revision. Dry runs leave no registrations.
2. In parallel, B.17.2 observes the public registry once per distinct package,
   B.17.3 composes all required versions with PR gates and B.17.4 provides
   signed planning commands. Only explicit registration discloses package
   names to the public registry. Never send tokens or fetch tarballs.
3. B.17.5 shows compact graph nodes, evidence time, waiting reasons and
   inline controls. Distinguish unavailable or stale evidence from missing
   versions. A confirmed withdrawal or changed integrity is a blocker.
4. B.17.6 rehearses partial publication, restart, stale and repeated evidence,
   two consumers, rollback and the no-consumer case. Surface later withdrawal
   as an incident without undoing verified work. Check request budgets and
   compatibility before enabling the observer on a shared host.
