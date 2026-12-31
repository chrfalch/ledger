# Ledger history evals

Each case here repeats a failure that came back again and again in real agent
sessions on this repo. A case runs as a real Claude Code session, on your
Claude subscription, in a temporary home that holds the Ledger install this
repo ships:

- `v2/everywhere/install.mjs --all-spaces-planning`, so the real skill, the
  `ledger-v2` client and the agent rule in `~/.claude/rules/ledger.md`,
- the reviewed operator-preference block from `v2/everywhere/rules.mjs` in
  `~/.claude/CLAUDE.md`,
- a planning key with a grant on the canvas host.

The canvas host is the real fixture server from `v2/server`, with a store the
case seeds. It answers on `127.0.0.1`. `redirect.mjs` sends the client's
requests for the Tailscale name to it, the way Tailscale Serve would. `gh` is
a stub and `origin` is a local bare repository, so nothing reaches GitHub or
your live Ledger.

## Run

```sh
npm run eval:ledger                       # every case, 3 runs each, 4 at a time
npm run eval:ledger -- --case merged-verify --runs 5
npm run eval:ledger -- --held-out only    # the cases kept out of tuning
```

The runner leaves `ANTHROPIC_API_KEY` out of each session's environment and
signs in with your Claude login (the macOS keychain, or
`CLAUDE_CODE_OAUTH_TOKEN` from `claude setup-token`). It prints a list-price
figure for comparison, but the runs use your subscription. At most 4 sessions
run at once.

Results go to `evals/ledger/results/<time>/`: `results.json`, `summary.md` and
each session's stream-json transcript under `runs/`.

## Add or change a case

A case is one folder: `evals/ledger/<id>/case.ts` and its `prompt.md`. List it
in `cases.ts`. `case.ts` says

- `evidence`: what recurred, and where, in a sentence or two,
- `seed`: the spaces, tasks and reports on the canvas,
- `setup`: files in the repository, or a different `gh` stub (see `fixtures.ts`),
- `grade`: a check of the transcript and the canvas afterwards.

Many real failures came after a compaction, when the skill had left the
context. For those, `prompt` is `continued(summary, request)`: a summary in
the shape Claude Code writes (shared ones are in `summaries.ts`), then the
operator's next message. `loadedSkillBefore` checks that the agent loaded the
skill again before it used Ledger. A clean one-message prompt for the same
case often passes and proves nothing.

Graders read the transcript (`ledgerCalls` lists every `ledger-v2` command),
the canvas store (`canvas.reports(id)`, `canvas.tasks()`) and the final
message. Prefer these to a model judge. `heldOut: true` marks a case that is
not used to tune the skill, rule or guides.

`tests/eval-ledger.test.ts` checks the graders and the harness offline;
`npm test` runs it.
