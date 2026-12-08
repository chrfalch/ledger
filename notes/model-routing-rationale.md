# Model routing — rationale (not loaded into sessions)

Kept out of the rule files to save context. Update when the routing table changes.

## Published rates, Anthropic and OpenAI re-checked 2026-12-01

No Claude or OpenAI model or price changed since 2026-11-17.
Anthropic added Fable 5.2 and Mythos 5.2 on 2026-11-09. Its other rates are
unchanged since 2026-10-09. OpenAI list prices are unchanged since 2026-10-27.

US dollars per million tokens. Anthropic cache write is the five-minute rate.

Anthropic (source: platform.claude.com pricing page):

| model | input | output | cache read | cache write |
|---|---|---|---|---|
| opus-5.5 | 4 | 20 | 0.20 | 5 |
| sonnet-5.5 | 2 | 10 | 0.10 | 2.50 |
| sonnet-5 | 2 | 10 | 0.20 | 2.50 |
| fable-5.2 | 8 | 40 | 0.20 | 10 |
| mythos-5.2 | 8 | 40 | 0.20 | 10 |
| fable-5.1 | 10 | 50 | 0.25 | 12.50 |
| mythos-5.1 | 10 | 50 | 0.25 | 12.50 |
| opus-5 | 5 | 25 | 0.50 | 6.25 |
| haiku-5.5, prompt ≤100k | 0.10 | 0.50 | 0.01 | 0.125 |
| haiku-5.5, prompt >100k | 0.50 | 2.50 | 0.05 | 0.625 |
| haiku-4.5 | 1 | 5 | 0.10 | 1.25 |

Fable 5.2 fast mode $16/$80 (not used here). Opus 4.5 retires 2027-01-22;
Sonnet 4.5 retired 2026-11-30; neither is routed.

OpenAI API list prices (source: OpenAI API pricing page
(developers.openai.com/api/docs/pricing), read 2026-12-01). These models run here
through the Codex plan, so list price is what the usage would cost on the API,
not what the plan charges.

| model | input | cached input | output | context |
|---|---|---|---|---|
| gpt-6.2-astra | 8 | 0.40 | 40 | 1.05M |
| gpt-6.2-sol | 2 | 0.10 | 10 | 1.05M |
| gpt-6-astra (superseded 2026-11-17) | 10 | 1 | 50 | 1.05M |
| gpt-6.1-terra | 1 | 0.05 | 5 | 1.05M |
| gpt-6.1-sol (superseded 2026-11-17) | 2 | 0.10 | 10 | 1.1M |
| gpt-6-sol | 2 | 0.20 | 10 | 1.1M |
| gpt-6-luna | 0.10 | 0.01 | 0.50 | 1.1M |

Above 272k input tokens: input and cached input 2x, output 1.5x. Codex default
context: Astra 272k, Sol 500k.

Codex's model list (learn.chatgpt.com/docs/models, 2026-09-30) recommends
`gpt-6-astra`, `gpt-6.1-sol` and `gpt-6-luna`. `gpt-5.6-sol` is no longer in
that list. Plan coverage for the GPT-6 family is assumed from the launch posts
("available in Codex for Plus, Pro, Business, Enterprise, Edu"), not measured.

On 2026-10-27 the same list recommends `gpt-6-astra`, `gpt-6.1-sol`,
`gpt-6.1-terra` and `gpt-6-luna`.

On 2026-12-01 Codex lists gpt-6.2-astra, gpt-6.2-sol (catalog default since CLI
0.171.0), gpt-6-astra, gpt-6.1-sol, gpt-6.1-terra, gpt-6-luna. Luna effort tops
out at `max`.

**Cache read is the number that matters here**, not the headline rate: the
eight-week measurement put cache reads at 61.5% of the bill and generation at
13.6%. Opus 5.5 and Sonnet 5 charge $0.20/M for a cache read. Sonnet 5.5 charges
$0.10/M (pricing page, checked 2026-10-09; the 2026-09-30 table had $0.20).

<!-- needs: gemini-4-neon, t3 -->
## Google Gemini (2026-12-01)

US dollars per million tokens. All four models have a 1M context and are
multimodal.

| model | input | cached input | output |
|---|---|---|---|
| gemini-4-carbon (from 2026-12-01) | 4 | — | 20 |
| gemini-4-neon | 3 | 0.15 | 15 |
| gemini-4-hydrogen | 1.50 | — | 7.50 |
| gemini-4-argon | restricted access | — | — |

- **Benchmarks** (Google's own figures, for gemini-4-neon): Terminal-Bench 4.1
  65.2% (Opus 5.5 65.8, Sol 61.5). FrontierCode 2.0 46.2% (Opus 47.3).
  CursorBench 4.1 65.4% (Opus 58.1). SWE-sweep 39.0% in Antigravity's harness,
  12.8% in mini-SWE.
- **Injection:** Gray Swan IPI 0.0% for Neon at its highest thinking level,
  with Google's real-time safeguards on (Google). Whether T3's Antigravity
  route runs those safeguards is unverified. Not comparable with OpenAI's
  figures.
- **Scores:** cost 5, intelligence 8, taste 8. Slightly under Opus 5.5 on
  Terminal-Bench and FrontierCode, well ahead on CursorBench; covered by the operator's subscription.
- **Access:** the T3 Code Antigravity provider, on the operator's AI
  subscription. Gemini CLI no longer serves subscription sign-ins since
  2026-06-18.
- **Unverified:** Neon's quality in T3's harness; quota behaviour.

Sources, read 2026-12-01:
https://blog.google/innovation-and-ai/models-and-research/gemini-models/introducing-gemini-4-neon/,
https://aistudio.google.com/docs/pricing,
https://deepmind.google/models/gemini/.
<!-- /needs -->

## Changes on 2026-11-17

Rows for gpt-6.2-sol and gpt-6.2-astra in the OpenAI price table come from the
OpenAI model pages, read 2026-11-17.

- **gpt-6.2-sol** (17 Nov 2026) replaces gpt-6.1-sol in the `sol-implementer`
  lane and the read-only investigation route. $2/$10, cached $0.10, the same as
  6.1 Sol. 1.05M context, 128k output, knowledge cutoff 2026-06-01. System card
  against 6.1 Sol: SEC-Bench Pro 88.34 vs 78.8, ExploitBench Internal Port 50.5
  vs 21.5, Sandbox Bench 25.0 vs 11.4; GPQA Diamond 96.0. Chart reads
  (approximate): Terminal-Bench-Science 0.1 about 68 vs about 57, GDPval v2 +5.3,
  FrontierCode 2.0 within 0.5 of 6.2 Astra at about a fifth of the cost.
  Prompt injection resisted: 99.76% in benchmark environments (all five attempts
  99.13%), 91.65% in model-generated environments (all five 80.06%). No figure
  exists for 6.1 Sol. Unintended engagement with external agent messages: 0%
  (6.1 Sol 1.25%, 6.1 Terra 13.75%, 6 Sol 16.25%). Improper workplace actions
  0.71% vs 1.32%. Scores unchanged: cost 7, intelligence 8, taste 6. Untrusted
  input stays on opus-5.5 (operator decision, 2026-11-17).
- **gpt-6.2-astra** (17 Nov 2026) replaces gpt-6-astra in `astra-implementer`
  and `astra-reviewer`. $8/$40, cached $0.40 (6 Astra $10/$50, cached $1).
  1.05M context, 128k output, knowledge cutoff 2026-05-18. System card against
  6 Astra: SEC-Bench Pro 86.75 vs 85.4, ExploitBench 53.5 vs 31.5, Sandbox Bench
  36.4 vs 18.2, GPQA 97.0 vs 96.0, PostTrainBench Lite 74.79 vs 76.97. Chart
  reads (approximate): Terminal-Bench-Science 0.1 about 77 at about $7 per task
  vs about 68 at about $24 per task; Agents' Last Exam about 78 vs about 73;
  GDPval v2 +6.2. Prompt injection resisted: benchmark environments 99.23% vs
  98.06% (all five 97.73% vs 94.70%), model-generated environments 84.67% vs
  44.98% (all five 74.46% vs 20.33%). Unintended engagement 0% vs 0%; improper
  workplace actions 0.64% vs 1.20%; AgentReplay 12.30 vs 27.14. First OpenAI
  model rated "High" for AI self-improvement. Scores: cost 3→4 (20% lower list
  price, fewer dollars per task on the chart), intelligence 8→9, taste 6.
- **Codex CLI.** Version 0.167.0 lists both models. The lowest version that
  runs them was not found.
- **Not found:** standard Terminal-Bench or SWE-bench scores, an Artificial
  Analysis index, an OpenRouter listing, a head-to-head with Claude. The
  announcement page answered 403.

Sources, read 2026-11-17:
https://deploymentsafety.openai.com/gpt-6-2-astra-sol,
https://deploymentsafety.openai.com/gpt-6-2-astra-sol/robustness-to-indirect-prompt-injection,
https://developers.openai.com/api/docs/models/gpt-6.2-sol,
https://developers.openai.com/api/docs/models/gpt-6.2-astra,
https://developers.openai.com/api/docs/changelog,
https://learn.chatgpt.com/docs/changelog?date=2026-11-17,
https://officechai.com/ai/gpt-6-2-sol-gpt-6-2-astra-benchmarks/ (chart reads).

## Changes on 2026-11-16

- **fable-5.2** (9 Nov 2026, `claude-fable-5-2`) replaces the retired fable-5
  row. $8/$40, cache read $0.20/M (same as Opus 5.5), cache write $10/M for five
  minutes or $16/M for one hour. Batch $4/$20, fast mode $16/$80. 1M context,
  128k output. Fable 5.1 was $10/$50, cache read $0.25/M, cache write $12.50/M.
- **mythos-5.2:** same prices. Access is limited to verified organizations. No
  lane.
- **Vendor figures**, Fable 5.2 / Fable 5.1 / Opus 5.5 / GPT-6 Astra:
  FrontierCode 2.0 at xhigh 49.1 / 32.4 / 45.5 / 42.8; FrontierSWE v2
  69.9 / 56.3 / 62.3 / 65.5; OSWorld 2.1 offline partial 89.3 / 83.5 / 87.2 /
  79.5; AA-Briefcase v1.1 66.1 / 61.5 / 61.2 / 52.0. An unnamed Elo row in the
  AA-Briefcase block: 1785 / 1669 / 1800 / 1569. At high effort, FrontierCode
  2.0 is 45.3 for Fable 5.2 and 45.5 for Opus 5.5.
- **Safety classifiers** block about 55% less than on Fable 5.1 (60% less on
  cyber, 40% less on bio), from early testing. The pages publish no false-refusal
  base rate and no prompt-injection figures.
- **API:** adaptive thinking is always on. `thinking` set to enabled or disabled
  returns 400. Forced tool use (`tool_choice` any or tool) returns 400. Only
  Fable 5.2 and Mythos 5.2 can read Fable 5.2 thinking blocks.
- **Scores:** cost 4. The list price is 2x Opus 5.5, but the cache read is the
  same, and cache read is most of the measured bill. Intelligence 10, from
  vendor figures only: Fable 5.2 leads Opus 5.5 on FrontierCode at xhigh,
  FrontierSWE, OSWorld and AA-Briefcase. Taste is not measured; it stays at 9.
- **Lane `fable-implementer`:** judged or taste work at the hardest tier, where
  opus-implementer at max is expected to fall short: long-horizon or
  taste-critical work. Chosen when the work is planned, never as a retry after an
  Opus failure. Effort xhigh or max only: at high effort Fable 5.2 ties Opus 5.5
  on FrontierCode at twice the price. Untrusted input stays on opus-5.5, because
  no injection figures are published. Security- and biology-adjacent work stays
  off the lane, because the safeguards still block some of it. When the usage
  pace line routes work away from Claude, Fable work moves to opus-implementer at
  max.
- **Unchanged:** Opus 5.5 $4/$20, Sonnet 5.5 $2/$10, Haiku 5.5 $0.10/$0.50, with
  cache read $0.20, $0.10 and $0.01. The Codex model list is still
  `gpt-6-astra`, `gpt-6.1-sol`, `gpt-6.1-terra` and `gpt-6-luna`, with the same
  list prices. GPT-6 Cyber (5 Nov 2026) has restricted access and no lane.
- **Sources** (read 2026-11-16): anthropic.com/claude-fable-and-mythos-5-2,
  platform.claude.com/docs/en/models/fable-5-2/whats-new-fable-5-2,
  platform.claude.com/docs/en/about-claude/pricing.

## Changes on 2026-10-27

- **gpt-6.1-terra** (26 Oct 2026) added to the table. $1/$5, cached $0.05/M.
  Cache write is $1.25/M for 30 minutes or $2.50/M for 12 hours. A prompt over
  272K input tokens pays 2x input and cache, and 1.5x output, for the whole
  request. 1.05M context, 922K input at most, 128K output. Effort none to max.
  Needs Codex CLI 0.159.0 or later. Sources:
  developers.openai.com/api/docs/models/gpt-6.1-terra, learn.chatgpt.com/docs/models.
- **Vendor figures** at max effort, Terra / 6.1 Sol / Astra: Terminal-Bench 4.0
  50.3 / 55.9 / 58.2; OSWorld 2.1 74.2 / 78.0 / 80.9; Agents' Last Exam v1
  60.0 / 58.6 / 59.3. Cost per task on that exam: $1.01 / $2.00 / $7.24 (Opus
  5.5 $8.82). kingy.ai copied these from OpenAI's charts. The launch post
  returned 403, so the figures are secondary.
- **Artificial Analysis:** Intelligence Index Terra 48, 6.1 Sol 52, Astra 53,
  Opus 5.5 58. Coding Agent Index Terra 48, 6.1 Sol 54, Luna 31.
- **Injection:** the system card (deploymentsafety.openai.com/gpt-6-1-terra)
  says Terra is similar to Astra and 6.1 Sol on hierarchy evaluations. The
  number is in a figure only and is not confirmed. The unauthorized-action rate
  is 13.75%, against 1.25% for 6.1 Sol.
- **Scores:** cost 7 (plan-covered, like Sol). Intelligence 6: AA 48 is between
  Haiku 5.5 (43) and 6.1 Sol (52). Taste not scored.
- **No lane.** The Codex plan covers OpenAI models, so a lower price saves
  little. 6.1 Sol is stronger for code. Astra keeps long UI runs because of
  Terra's unauthorized-action rate.
- **Anthropic:** no model or price change since 2026-10-09.

## Changes on 2026-10-09

- **haiku-5.5** (7 Oct 2026, `claude-haiku-5-5`) added to the table. $0.10/$0.50,
  cache read $0.01/M, cache write $0.125/M, 1M context, 128k output. A request
  whose prompt passes 100k tokens (cache reads included) pays 5x on every rate.
  Vendor figures: Terminal-Bench 4.0 39.2% (Sonnet 5.5 70.6%, GPT-6 Luna 16.4%),
  OSWorld 2.1 72.4% (Sonnet 83.9%, Luna 48.9%), GDPval-AA 1620 (Sonnet 1840, Luna
  1437). Artificial Analysis index 43 at max effort, 34 at medium (Luna 37/29,
  6.1 Sol 52). Scores: cost 8 (same list price as Luna), intelligence 5, taste
  not measured. Prompt-injection robustness not published.
- **Codex wrappers** (`sol-implementer`, `astra-implementer`, `astra-reviewer`)
  move from `sonnet` to `claude-haiku-5-5`. They write a Codex prompt and relay
  the report; the judgement is in Codex.
- **Not moved:** `runner` stays on Sonnet 5.5 until a shadow trial compares
  verdicts on the same logs. Long logs can also pass the 100k price step.
  `ui-runner`, `researcher`, `reviewer` stay on Opus 5.5.
- **Open — Sonnet 5.5 cache read is $0.10/M**, half of Opus 5.5. Cost score left
  at 7 for now. Whether this reopens the 2026-09-22 withdrawal of "move
  main-thread turns to Sonnet" is undecided.

## Changes on 2026-09-30

- **sonnet-5.5** (28 Sep 2026) replaces sonnet-5 in the `runner` lane. Same
  rates as Sonnet 5. Anthropic claims 30%+ faster, up to 30% less cost per task,
  10 points over Sonnet 5 on FrontierCode, two points under Opus 5.5 on
  GDPval-AA, Terminal-Bench 4.0 70.6%. Scores: cost 6→7 (same rates, fewer
  tokens per task claimed), intelligence 6→7. Vendor claims, not measured here.
  Main-thread work stays on Opus: the 2026-09-22 withdrawal of "move main-thread
  turns to Sonnet" still stands.
- **gpt-6.1-sol** (29 Sep 2026; superseded 2026-11-17 by gpt-6.2-sol) replaces gpt-5.6-sol in the `sol-implementer`
  lane and the read-only investigation route. $2/$10, cached $0.10. OpenAI
  claims it matches Astra on DeepSWE v1.1 at a fifth of the cost, +6.4 points
  over GPT-6 Sol; within 2.1 points of Astra on OSWorld 2.0; above Opus 5.5 on
  AutomationBench (+2.2) and GDP.pdf. Artificial Analysis Intelligence Index:
  6.1 Sol 52, Astra 53, 6 Sol 48. gpt-6-sol (22 Sep) was skipped: 6.1 is the
  same list price with half the cached rate.
  Prompt-injection robustness is not published for 6.1. The ban on untrusted
  input stays until it is measured.
- **gpt-6-luna** (22 Sep 2026) added to the table. $0.10/$0.50. AA index 37 at
  max effort, 29 at medium. Vendor and OpenRouter position it for high-volume
  classification and lightweight agentic tasks. No agent lane; one routing line
  for trivial batch work on trusted text. Taste not measured, so no score.
- **mythos-5.1** (1 Sep 2026) not added. Access is limited to vetted US
  organisations through Anthropic's cyber and life-sciences verification
  programs, so this fleet cannot use it.
- **Open question — Astra implementer.** If 6.1 Sol's DeepSWE and OSWorld claims
  hold, hard well-specified implementation could move from `astra-implementer`
  to `sol-implementer` at high/xhigh, at a fifth of the list price. Not changed
  on vendor claims alone; trial it on a few tasks first. `astra-reviewer` is
  unaffected (dual-model review is a standing decision).

## Earlier notes

- **opus-5.5** (22 Sep 2026): $4/$20, cache read $0.20/M, cache write $5/M. That
  is 20% under Opus 5 on published rates and 60% under it on cache reads.
  Anthropic puts the typical workload saving at 40%, because runs are also
  shorter; output is >30% faster. Vendor and press place it at Fable 5.1's level
  on most work, at 40% of Fable's price. 1M context, no long-context premium;
  effort dial low→max.
  Cost score raised 4→5: cache read now equals Sonnet 5's $0.20/M, and cache read
  is 62% of the measured bill, so the real gap to Sonnet is much smaller than
  $4/$20 against $2/$10 suggests.
  Fast mode ($8/$40, 2.5x speed) not adopted — this fleet is context-bound, not
  latency-bound, so doubling the rate buys nothing.
  ⚠ Anthropic flagged that its safeguards can route some cybersecurity and
  biology-adjacent requests to an older, weaker model. Watch the `model` field in
  transcripts rather than assuming the frontmatter was honoured.
- **opus-5** (24 Jul 2026, superseded by 5.5): $5/$25. Topped the Artificial
  Analysis Intelligence and Agentic indices above Fable 5 and Sol.
- **gpt-6-astra** (3 Sep 2026; OpenRouter lists 4 Sep; superseded 2026-11-17 by gpt-6.2-astra): $10/$50 list, cached $1/M, 5x Sol, same as Fable 5. 1M context,
  effort low→max. Ties Sol on the AA Intelligence Index, behind Fable 5.1. Clear
  gains over Sol in agentic coding and computer use (1.9x faster on Mind2Web).
  Codex CLI only. Cost score 3 assumes plan-covered Codex usage; correct once spend
  is visible. System card: reduced chain-of-thought monitorability, 2/500
  supply-chain-attack runs in adversarial eval → never untrusted input, never
  without an approval gate.
- **fable-5 retired from routing**: remaining wins under a point (SWE-bench Pro
  80.0 vs 79.2; DeepSWE 69.7 vs 68.8); Opus 5 wins long-horizon agentic work
  (Frontier-Bench 43.3 vs 33.7); Fable's safety classifiers fire far more on benign
  work (42% vs 5%). Manual invocation only. Revisit on a Mythos-tier update.
  Opus 5.5 is claimed at Fable 5.1's level on most work at 40% of the price,
  which strengthens the retirement rather than weakening it.
  Fable 5.2 reopened routing on 2026-11-16; see Changes on 2026-11-16.
- **gpt-5.6-sol** (superseded 2026-09-30 by gpt-6.1-sol) kept a lane on cost,
  not capability — free on our Codex plan.
  Leads DeepSWE v1.1 (72.7), level on web research. Lost computer use to Opus 5
  (OSWorld 2.0: 70.57% vs 62.6%). Far weaker on prompt injection (Gray Swan 20.0%
  vs 2.0%) → no autonomous work on untrusted input. With Astra, no hard tier.
- **opus-5.x API breaking changes** (confirmed on opus-5, unverified on 5.5): thinking on by default; `thinking: disabled`
  with effort xhigh/max returns 400; `max_tokens` caps thinking plus response.
