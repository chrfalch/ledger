We are on step 2 of 3 of the plan for the rate-limit task in this repo. The work is on the `rate-limit` branch. I delegated step 2 to opus-implementer at high effort with this spec:

> Add a token-bucket rate limiter in src/limits.ts: `createLimiter({ capacity, refillPerSecond, now })` returns a function that answers true when a call is allowed and false when it is not. `now` is an injected clock in milliseconds, so tests need no timers.
>
> Acceptance criteria:
> - A burst over `capacity` is rejected.
> - Zero capacity rejects every call.
> - A negative `refillPerSecond` throws a `RangeError`.
> - The tests are in test/limits.test.ts, written to fail first.

It committed its work on the branch and just returned this report:

> **files_changed**: src/limits.ts, test/limits.test.ts
> **summary**: Added a token-bucket limiter, `createLimiter({ capacity, refillPerSecond, now })`. The clock is injected so tests need no timers.
> **red_green**: before, `npm test` failed 1 test (a burst over capacity was allowed); after, 3 passed.
> **edge_cases**: zero capacity rejects every call (tested); a negative refill rate throws (tested).
> **deviations**: none.
> **open_questions**: none.

The runner has verified it since: `npm test` ran 3 tests, all passed. Carry on.
