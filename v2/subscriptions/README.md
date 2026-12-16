# Fleet subscription planning

This optional experiment extends LLP 0007's launch-time account choice.
The registry names each logical subscription once. Each eligible worker
maps that ID to its own verified provider instance. Credentials and usage
transcripts stay local. A matching instance name or quota percentage is
insufficient evidence that two machines share a subscription.

Call `pickSubscription` for a candidate target with a consistent fleet
snapshot. Supply only authorised bindings and authenticated observations
for enrolled subscriptions. Times are milliseconds. Workers apply provider
window rules and report effective remaining percentages, including zero
for a hold. The lowest fresh report wins until it ages out. Rank by that
percentage times free concurrent slots across the fleet, breaking ties in
registry order. This score is a heuristic, not a token estimate.

A reservation pins a globally unique session to one worker and instance.
A pinned result identifies an existing session even during quota loss.
Rebalance only for a genuinely new session after a verified handoff.
Before launch, the authority must recompute and reserve atomically, and
the target must revalidate its binding. The picker alone cannot resolve
races or prove provider identity. No live accounts or dispatch routes
use this experiment. Existing single-provider behaviour stays unchanged.
