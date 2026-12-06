import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fail, Failure } from './failure.js';
import { exists, writeAtomic } from './files.js';
import { mainCheckout } from './git.js';
import { ledgerPaths } from './paths.js';
import { readLinkBase, setLinkBaseIfUnset, shownSettingsFile } from './settings.js';

export type LaunchctlRun = { code: number; stdout: string; stderr: string };
export type Launchctl = (args: readonly string[]) => LaunchctlRun;

/** What the launch agent of `ledger serve` touches; a test passes its own, so that it runs no launchctl and writes no real ~/Library. */
export type ServeAgentHost = {
  home: string;
  uid: number;
  platform: NodeJS.Platform;
  launchctl: Launchctl;
  pause: (ms: number) => void;
  /** The PATH the server runs with: that of the shell that installs it, as launchd gives an agent only the system's. */
  path: string;
  /** A checkout of the ledger repo. The agent runs bin/ledger of its main checkout, which outlives every linked worktree. */
  ledgerRepo: string;
};

const LABEL = 'ledger.serve';

export const serveAgentPlist = (home: string): string => path.join(home, 'Library/LaunchAgents', `${LABEL}.plist`);
const serveLog = (home: string): string => path.join(home, 'Library/Logs/ledger-serve.log');

export const launchctl: Launchctl = (args) => {
  const ran = spawnSync('launchctl', args, { encoding: 'utf8' });
  return { code: ran.status ?? 1, stdout: ran.stdout ?? '', stderr: ran.stderr || (ran.error?.message ?? '') };
};

export const pause = (ms: number): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};

/** How long launchd gets to tear down a booted-out agent before bootstrap tries again. */
const REBOOTSTRAP_PAUSE_MS = 1000;

type PlistValue = string | number | boolean | readonly PlistValue[] | { readonly [key: string]: PlistValue };

const xml = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function plistLines(value: PlistValue, indent: string): string[] {
  const inner = `${indent}  `;
  if (typeof value === 'boolean') return [`${indent}<${value}/>`];
  if (typeof value === 'number') return [`${indent}<integer>${value}</integer>`];
  if (typeof value === 'string') return [`${indent}<string>${xml(value)}</string>`];
  if (Array.isArray(value)) return [`${indent}<array>`, ...value.flatMap((item: PlistValue) => plistLines(item, inner)), `${indent}</array>`];
  const entries = Object.entries(value).flatMap(([key, item]) => [`${inner}<key>${xml(key)}</key>`, ...plistLines(item, inner)]);
  return [`${indent}<dict>`, ...entries, `${indent}</dict>`];
}

function plist({ home, path: searchPath, ledgerRepo }: ServeAgentHost, port: number): string {
  const log = serveLog(home);
  const checkout = mainCheckout(ledgerRepo) ?? ledgerRepo;
  const agent: PlistValue = {
    Label: LABEL,
    ProgramArguments: [path.join(checkout, 'bin/ledger'), 'serve', '--port', String(port)],
    WorkingDirectory: checkout,
    RunAtLoad: true,
    KeepAlive: true,
    // A second server exits 1 while the lock of a running one is held; this keeps launchd from restarting it in a tight loop.
    ThrottleInterval: 30,
    EnvironmentVariables: { PATH: searchPath, HOME: home },
    StandardOutPath: log,
    StandardErrorPath: log,
  };
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    ...plistLines(agent, ''),
    '</plist>',
    '',
  ].join('\n');
}

const domain = ({ uid }: ServeAgentHost): string => `gui/${uid}`;
const service = (host: ServeAgentHost): string => `${domain(host)}/${LABEL}`;

/** What `launchctl print` says of the agent; undefined while launchd has it not loaded. */
function printed(host: ServeAgentHost): string | undefined {
  const ran = host.launchctl(['print', service(host)]);
  return ran.code === 0 ? ran.stdout : undefined;
}

function run(host: ServeAgentHost, args: string[]): void {
  const ran = host.launchctl(args);
  if (ran.code !== 0) fail(`launchctl ${args.join(' ')} failed with exit ${ran.code}: ${(ran.stderr || ran.stdout).trim()}`);
}

/** launchd can refuse a bootstrap that comes right after a bootout, with "Bootstrap failed: 5", while it still tears the old agent down. */
function bootstrapAfterBootout(host: ServeAgentHost, file: string): void {
  const args = ['bootstrap', domain(host), file];
  if (host.launchctl(args).code === 0) return;
  host.pause(REBOOTSTRAP_PAUSE_MS);
  run(host, args);
}

function onlyOnMacOS({ platform }: ServeAgentHost, command: string): void {
  if (platform !== 'darwin') fail(`ledger serve ${command} works only on macOS, where launchd keeps the server running; this is ${platform}.`);
}

const readText = (file: string): string | undefined => (exists(file) ? readFileSync(file, 'utf8') : undefined);

/**
 * `ledger serve install`: writes the launch agent that keeps `ledger serve --port <port>` running, and loads it. Sets
 * "linkBase" to the server's address when no value is set. Gives the text to print.
 */
export function installServeAgent(host: ServeAgentHost, port: number): string {
  onlyOnMacOS(host, 'install');
  const file = serveAgentPlist(host.home);
  const shown = ledgerPaths(host.home).tilde(file);
  const text = plist(host, port);
  const loaded = printed(host) !== undefined;
  const lines: string[] = [];
  if (loaded && readText(file) === text) lines.push(`ledger serve is installed on port ${port} and loaded; nothing changed.`);
  else {
    mkdirSync(path.dirname(file), { recursive: true });
    mkdirSync(path.dirname(serveLog(host.home)), { recursive: true });
    writeAtomic(file, text);
    if (loaded) {
      run(host, ['bootout', service(host)]);
      bootstrapAfterBootout(host, file);
    } else run(host, ['bootstrap', domain(host), file]);
    lines.push(`Wrote ${shown} and loaded it: launchd keeps ledger serve running on port ${port}. Its log is ${ledgerPaths(host.home).tilde(serveLog(host.home))}.`);
  }
  const linkBase = `http://localhost:${port}`;
  if (setLinkBaseIfUnset(host.home, linkBase)) lines.push(`Set "linkBase" in ${shownSettingsFile(host.home)} to ${linkBase}, so task names link to the task page.`);
  return lines.join('\n');
}

/** `ledger serve uninstall`: unloads the launch agent and deletes its plist; "linkBase" stays. Gives the text to print. */
export function uninstallServeAgent(host: ServeAgentHost): string {
  onlyOnMacOS(host, 'uninstall');
  const file = serveAgentPlist(host.home);
  const loaded = printed(host) !== undefined;
  if (!loaded && !exists(file)) return 'ledger serve is not installed; nothing changed.';
  if (loaded) run(host, ['bootout', service(host)]);
  rmSync(file, { force: true });
  return `Stopped ledger serve and deleted ${ledgerPaths(host.home).tilde(file)}.`;
}

function launchdState(host: ServeAgentHost): string {
  if (host.platform !== 'darwin') return 'macOS only';
  const text = printed(host);
  if (text === undefined) return 'not loaded';
  const pid = /^\s*pid = (\d+)$/m.exec(text)?.[1];
  return pid === undefined ? 'loaded, not running' : `loaded, running as process ${pid}`;
}

function linkBaseState(home: string): string {
  try {
    return readLinkBase(home) ?? 'not set';
  } catch (error) {
    if (error instanceof Failure) return `invalid — ${error.message}`;
    throw error;
  }
}

/** `ledger serve status`: whether the plist is there, whether launchd has it loaded and its process, and "linkBase". */
export function serveAgentStatus(host: ServeAgentHost): string {
  const shown = ledgerPaths(host.home).tilde(serveAgentPlist(host.home));
  return [
    exists(serveAgentPlist(host.home)) ? `Launch agent: installed at ${shown}` : `Launch agent: not installed (${shown} is not there)`,
    `launchd: ${launchdState(host)}`,
    `linkBase: ${linkBaseState(host.home)}`,
  ].join('\n');
}
