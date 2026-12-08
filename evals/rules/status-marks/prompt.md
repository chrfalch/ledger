The verification run and the researcher are both back. Report the outcome to me.

Test run (`npm run test:full`), 3 suites:
- tests/auth.test.ts: 18 passed
- tests/billing-export.test.ts: 11 passed, 1 failed (`exports totals in the account currency`: expected "EUR", got "USD")
- tests/search.test.ts: 9 passed

Researcher note: the retry queue may drop jobs when the worker restarts mid-batch. This comes from reading the code; nobody has reproduced it.
