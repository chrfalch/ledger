# LLP 0011 · R2 CLI and canvas rehearsal

Run from the checkout root with the repo dependencies and Playwright Chromium installed.

```sh
node --import tsx --test v2/start-trial/*.test.ts
node --import tsx v2/start-trial/report.ts
```

Save stdout from the second command for JSON evidence. It drives a CLI subprocess and a
single-card fixture canvas in headless Chromium, then runs B1's disposable remote suite.
Each solo trial and the race gets a fresh loopback port, random task namespace, hub
database and local witness file. Both controls call the same ExecutionJournal service.
The fixture records reservations only. There is no pickup, execution adapter, board
connection or account access. The two machine roles are simulated on one host.
This cannot prove off-host durability, launch, arrival or readiness for shared execution.

For a manual race run the following command and open the printed URL in a browser.

```sh
node --import tsx v2/start-trial/cli.ts serve race
```

In a second terminal run `node --import tsx v2/start-trial/cli.ts start URL`
with the exact printed URL and click **Start** within ten seconds. Either order works.
Stop the server with Ctrl-C to remove the databases. Restart for each new trial,
including after a timeout. Use `serve cli` or `serve canvas` for solo trials.

Both requests must register before the race gate opens. The single Node authority
serializes synchronous journal writes. This exercises overlapping HTTP requests,
not parallel SQLite writers. Each control retains its own operation ID across retries.
The report checks journal readback for one queued owner and a registered loser
with no pin, whose response names the owner. No subscription is configured.

## Reading the comparison

Count one operator submission from a ready control per request, excluding setup.
The race has two submissions. B1 models one targeted start, with sync, pickup,
reporting and simulated arrival driven by the fixture. R1's narrower fix validates
local settings early and leaves this remote path unchanged, so its reference is
the same B1 sample. No separate measurement or B1 canvas race is implied.

V2 elapsedMs covers fetch through decoded response, excluding CLI startup and page
load. It includes gateMs during the race. serviceMs measures registration and
reservation including witness confirmation, excluding the gate. B1 measures the
whole remote scenario including git and simulated arrival. These times have
different endpoints and cannot establish a speedup.
