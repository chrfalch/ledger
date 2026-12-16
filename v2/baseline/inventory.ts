import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import {
  V1_BASELINE_REVISION,
  type AdapterVersionRecord,
  type BaselineLimitation,
  type LiveRouteRecord,
  type V1ContractInventory,
} from './types.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '../..');

function readJsonFile(relPath: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path.join(REPO_ROOT, relPath), 'utf8')) as Record<string, unknown>;
}

function listMarkdownCommands(relDir: string): string[] {
  return readdirSync(path.join(REPO_ROOT, relDir))
    .filter((name) => name.endsWith('.md'))
    .map((name) => name.slice(0, -'.md'.length))
    .sort();
}

function readHookModules(relPath: string): string[] {
  const raw = readJsonFile(relPath);
  return Array.isArray(raw.modules) ? raw.modules.filter((item): item is string => typeof item === 'string') : [];
}

function readGitHeadRevision(): string {
  const ran = spawnSync('git', ['rev-parse', '--short', 'HEAD'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  return ran.status === 0 ? ran.stdout.trim() : 'unavailable';
}

function readAdapterVersions(): AdapterVersionRecord[] {
  const ledgerMod = readJsonFile('mods/ledger/.claude-plugin/plugin.json');
  const ledgerT3Mod = readJsonFile('mods/ledger-t3/.claude-plugin/plugin.json');
  return [
    {
      name: String(ledgerMod.name ?? 'ledger'),
      version: String(ledgerMod.version ?? 'unknown'),
      source: 'mods/ledger/.claude-plugin/plugin.json',
      commands: listMarkdownCommands('mods/ledger/commands'),
      hookModules: readHookModules('mods/ledger/hooks/hooks.json'),
    },
    {
      name: String(ledgerT3Mod.name ?? 'ledger-t3'),
      version: String(ledgerT3Mod.version ?? 'unknown'),
      source: 'mods/ledger-t3/.claude-plugin/plugin.json',
      dependencies: Array.isArray(ledgerT3Mod.dependencies)
        ? ledgerT3Mod.dependencies.filter((item): item is string => typeof item === 'string')
        : [],
      commands: listMarkdownCommands('mods/ledger-t3/commands'),
      hookModules: readHookModules('mods/ledger-t3/hooks/hooks.json'),
    },
  ];
}

/**
 * Frozen inventory of v1 live routes across `ledger serve` HTTP endpoints, CLI groups, Git mailbox
 * folders, and mod hook entrypoints. Tests cross-check the HTTP routes against `tools/ledger/serve.ts`.
 */
export const V1_LIVE_ROUTES: readonly LiveRouteRecord[] = [
  // HTTP visualiser & hub routes (tools/ledger/serve.ts)
  { surface: 'http-serve', route: '/', methodOrKind: 'GET', backingModule: 'tools/ledger/serve.ts' },
  { surface: 'http-serve', route: '/index.html', methodOrKind: 'GET', backingModule: 'tools/ledger/serve.ts' },
  { surface: 'http-serve', route: '/health', methodOrKind: 'GET', backingModule: 'tools/ledger/serve.ts' },
  { surface: 'http-serve', route: '/events', methodOrKind: 'GET (SSE)', backingModule: 'tools/ledger/serve.ts' },
  { surface: 'http-serve', route: '/tasks', methodOrKind: 'GET', backingModule: 'tools/ledger/serve.ts' },
  { surface: 'http-serve', route: '/tasks/:repo/:slug', methodOrKind: 'GET', backingModule: 'tools/ledger/serve.ts' },
  { surface: 'http-serve', route: '/trees/:slug', methodOrKind: 'GET', backingModule: 'tools/ledger/serve.ts' },
  { surface: 'http-serve', route: '/tasks/:repo', methodOrKind: 'POST', backingModule: 'tools/ledger/serve.ts' },
  { surface: 'http-serve', route: '/tasks/:repo/:slug/dispatch', methodOrKind: 'GET', backingModule: 'tools/ledger/serve.ts' },
  { surface: 'http-serve', route: '/tasks/:repo/:slug/labels', methodOrKind: 'POST', backingModule: 'tools/ledger/serve.ts' },
  { surface: 'http-serve', route: '/tasks/:repo/:slug/edit', methodOrKind: 'POST', backingModule: 'tools/ledger/serve.ts' },
  { surface: 'http-serve', route: '/tasks/:repo/:slug/discard', methodOrKind: 'POST', backingModule: 'tools/ledger/serve.ts' },
  { surface: 'http-serve', route: '/tasks/:repo/:slug/park', methodOrKind: 'POST', backingModule: 'tools/ledger/serve.ts' },
  { surface: 'http-serve', route: '/tasks/:repo/:slug/unpark', methodOrKind: 'POST', backingModule: 'tools/ledger/serve.ts' },
  { surface: 'http-serve', route: '/tasks/:repo/:slug/block', methodOrKind: 'POST', backingModule: 'tools/ledger/serve.ts' },
  { surface: 'http-serve', route: '/tasks/:repo/:slug/unblock', methodOrKind: 'POST', backingModule: 'tools/ledger/serve.ts' },
  { surface: 'http-serve', route: '/tasks/:repo/:slug/requires', methodOrKind: 'POST', backingModule: 'tools/ledger/serve.ts' },
  { surface: 'http-serve', route: '/tasks/:repo/:slug/tree/add', methodOrKind: 'POST', backingModule: 'tools/ledger/serve.ts' },
  { surface: 'http-serve', route: '/tasks/:repo/:slug/tree/remove', methodOrKind: 'POST', backingModule: 'tools/ledger/serve.ts' },
  { surface: 'http-serve', route: '/tasks/:repo/:slug/tree/order', methodOrKind: 'POST', backingModule: 'tools/ledger/serve.ts' },
  { surface: 'http-serve', route: '/tasks/:repo/:slug/tree/depends', methodOrKind: 'POST', backingModule: 'tools/ledger/serve.ts' },
  { surface: 'http-serve', route: '/tasks/:repo/:slug/notes', methodOrKind: 'POST', backingModule: 'tools/ledger/serve.ts' },
  // Primary v1 CLI route groups (tools/ledger/cli.ts)
  { surface: 'cli', route: 'ledger task start|arrive|reserve|go|claim|move|retire', methodOrKind: 'CLI', backingModule: 'tools/ledger/start-task.ts' },
  { surface: 'cli', route: 'ledger dispatch pick', methodOrKind: 'CLI', backingModule: 'tools/ledger/dispatch.ts' },
  { surface: 'cli', route: 'ledger mailbox pickup|report|receive', methodOrKind: 'CLI', backingModule: 'tools/ledger/mailbox-pickup.ts' },
  { surface: 'cli', route: 'ledger store init|sync|pull|migrate|repair', methodOrKind: 'CLI', backingModule: 'tools/ledger/sync.ts' },
  { surface: 'cli', route: 'ledger report', methodOrKind: 'CLI', backingModule: 'tools/ledger/report.ts' },
  { surface: 'cli', route: 'ledger serve', methodOrKind: 'CLI', backingModule: 'tools/ledger/serve.ts' },
  // Git mailbox transport paths (tools/ledger/mailbox.ts)
  { surface: 'mailbox', route: 'requests/<host>/<id>.json', methodOrKind: 'git-record', backingModule: 'tools/ledger/mailbox-store.ts' },
  { surface: 'mailbox', route: 'results/<host>/<id>.json', methodOrKind: 'git-record', backingModule: 'tools/ledger/mailbox-store.ts' },
  { surface: 'mailbox', route: 'messages/<host>/<id>.json', methodOrKind: 'git-record', backingModule: 'tools/ledger/mailbox-store.ts' },
  // Mod hook entrypoints
  { surface: 'mod-hooks', route: 'mods/ledger/hooks/register.ts', methodOrKind: 'hook-module', backingModule: 'mods/ledger/hooks/register.ts' },
  { surface: 'mod-hooks', route: 'mods/ledger-t3/hooks/register.ts', methodOrKind: 'hook-module', backingModule: 'mods/ledger-t3/hooks/register.ts' },
];

export const B1_LIMITATIONS: readonly BaselineLimitation[] = [
  {
    id: 'no-external-t3-or-agent-launches',
    area: 'T3 / Claude / Codex runtime adapters',
    reason: 'Isolated B1 fixtures inject in-process fake T3 adapters and restrict PATH to git only; real T3 launch provenance, runtimeMode enforcement, and queue-only wake behavior are not exercised here.',
    trackedBy: 'LLP 0011 W1a / W1b',
  },
  {
    id: 'no-production-store-or-operator-transcripts',
    area: 'Live operator store and ~/.claude history',
    reason: 'Isolated B1 never reads or writes live ~/.claude, ~/.t3, or ~/ledgers data; historical operator usage numbers remain frozen separately in docs/freehand-baseline-2026-12.md.',
    trackedBy: 'LLP 0011 B1 / M1',
  },
  {
    id: 'no-external-binary-version-probes',
    area: 'Installed external binary versions (t3, claude, codex, gh)',
    reason: 'External binaries are not executed during isolated B1 capture; only repository mod manifests (mods/ledger, mods/ledger-t3) and Node/package versions are recorded.',
    trackedBy: 'LLP 0011 W1a / W1b / D1',
  },
  {
    id: 'no-real-forge-or-network-latency',
    area: 'GitHub/forge merge gates and Tailscale transport latency',
    reason: 'Two-host mailbox workflows use a local disposable bare git remote in os.tmpdir() with pre-seeded privacy cache; real forge enforcement and multi-host Tailscale latency are outside B1.',
    trackedBy: 'LLP 0011 P1 / D1 / R2',
  },
  {
    id: 'no-codex-transcript-metering-in-v1',
    area: 'Codex usage & cost attribution',
    reason: 'v1 tools/ledger/report.ts only scans Claude project JSONL transcripts; Codex token usage and USD cost remain unobserved in v1.',
    trackedBy: 'LLP 0009 Metering / LLP 0011 R2 / O1',
  },
];

/**
 * Captures the read-only v1 contract inventory (design revision, repo revision, Node & package
 * versions, mod adapter versions, frozen live routes, and explicit isolated-capture limitations).
 */
export function captureV1Inventory(): V1ContractInventory {
  const pkg = readJsonFile('package.json');
  const deps = (pkg.dependencies ?? {}) as Record<string, string>;
  const devDeps = (pkg.devDependencies ?? {}) as Record<string, string>;
  const packageVersions: Record<string, string> = {};
  for (const key of ['commander', 'tsx', 'typescript', 'vite', 'react']) {
    const version = deps[key] ?? devDeps[key];
    if (version !== undefined) packageVersions[key] = version;
  }

  return {
    designBaselineRevision: V1_BASELINE_REVISION,
    repoRevision: readGitHeadRevision(),
    runtime: {
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch,
      packageVersions,
    },
    adapters: readAdapterVersions(),
    externalBinariesProbed: false,
    liveRoutes: [...V1_LIVE_ROUTES],
    limitations: [...B1_LIMITATIONS],
  };
}
