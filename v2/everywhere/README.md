# Ledger Everywhere 0.3.0

The pilot gives agents an on-demand canvas reader and a short skill.
M5 Pro 1 keeps the database. No checkout, secret, background service,
startup hook or harness-specific SDK is required on the client.

## Prepare and install

Use Node 22+ on a trusted operator account with Tailscale access to the
canvas. From this directory, package the release with

```sh
COPYFILE_DISABLE=1 tar -czf ledger-everywhere-0.3.0.tgz install.mjs client.mjs skill/SKILL.md README.md PILOT.md
shasum -a 256 ledger-everywhere-0.3.0.tgz
```

Transfer the archive privately. Compare its SHA-256 with the approved
value from a separate trusted channel before extracting it in an empty
directory. From the extracted directory run

```sh
node install.mjs --url https://mac-mini-m5-pro-1.tail0e98ab.ts.net:8444 --space ledger-v2
```

This installs the same skill at ~/.agents/skills/ledger-everywhere and
~/.claude/skills/ledger-everywhere. Other compatible harnesses can read
the bundled skill/SKILL.md. A model name alone doesn't establish discovery.
The command and both skill links follow a shared current pointer under
~/.local/share/ledger-everywhere. The installer refuses conflicting files.
It leaves earlier local planning skills and Quick Work alone. Check for
overlapping instructions when qualifying each harness.

## Verify or revert

- Run `~/.local/bin/ledger-v2 doctor` offline. Compare the version, space,
  origin and three hashes with the approved files. Local integrity checks
  can detect drift but do not authenticate the publisher.
- Explicitly run `~/.local/bin/ledger-v2 doctor --online` from the target.
  Check [pilot criteria](PILOT.md) before wider use. M5 Pro 2 reached
  the development canvas in preflight. M5 Pro 1 failed its self-connection
  before TLS completed. Keep its existing local tools until qualified.
- Repeat the install command from a verified newer bundle to upgrade.
  Run `node install.mjs --rollback` from the extracted bundle to restore
  the previous release or remove the managed links on first installation.
  Release files remain private on disk. Restart agent sessions to refresh
  discovered skills. After an interrupted install inspect the current link,
  managed paths and install.lock before retrying.

## Read by date and check usage

Use `ledger-v2 recap yesterday` or `ledger-v2 recap 2026-12-17` for a
local calendar day. Output includes the machine time zone and UTC timestamps.
At most five reports per task reach this client. An empty result cannot
establish that no work took place.

Use `ledger-v2 usage TASK_ID` for a single placed task and its inclusive
tree. Only the usage endpoint is queried. Keep estimates separate and
treat unpriced usage, unknown quota and missing data explicitly. An empty
hub returns `no-data`. It cannot establish zero usage.

## Boundaries

Commands and examples are in the [skill](skill/SKILL.md). The client uses
GET only and follows no redirects. Tailscale Serve supplies the operator's
identity. The configured space and command set limit this tool's behaviour.
They cannot restrict other tools available to the same account. Deploy
only to accounts already trusted to use the canvas. There is no proof of
agent identity or task ownership. Never inject identity headers.

Most commands fetch the configured space into memory, then return a compact
answer. No board cache is written. Reports are limited to the most recent
observations. The canvas can omit folded details and external parents.
An incomplete view cannot establish permission to proceed. Keep canonical
continuation, planning writes, Quick Work, build and execution skills
outside this pilot.

## Operator-reviewed planning

Select a task for the agent, then ask it to propose a change. For example,
`ledger-v2 propose child TASK_ID 'Test the release'` reads the space and selection
and emits one JSON draft. Use `row` for a checklist item or `rename` for a title.
Paste the JSON in **Review agent proposal** on the selected task. Check the
space, task and proposed title. Cancel discards the local draft. Apply uses
the existing canvas edit route with revision checks and atomic replay protection.
Drafts are unsigned and expire after 15 minutes. They are neither credentials
nor evidence of author identity. The CLI remains GET-only. This workflow does
not enforce human presence for clients that already have canvas write access.
