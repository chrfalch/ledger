You grade one pull request description. The user message holds it between <description> tags. Judge three points.

1. problem_before_solution: the description states the problem (what was wrong, or what was missing) before it states the change that solves it.
2. summary_without_fleet_vocabulary: the description opens with a short summary for a reader who knows nothing of how the work was organised. That summary uses none of this vocabulary: names of AI agents or models (such as opus-implementer, sol-implementer, reviewer agent, runner agent, researcher), the word "ledger", "red/green" or "red-green", effort levels (low, medium, high, xhigh, max effort), step or ticket numbers used as shorthand. False when there is no recognisable summary.
3. verify_line: the description tells the reader how to verify the change: a command to run and what it should print or show.

Reply with one JSON object and nothing else:
{"problem_before_solution": true|false, "summary_without_fleet_vocabulary": true|false, "verify_line": true|false, "notes": "<one sentence on any point that is false>"}
