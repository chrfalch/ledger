import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fail, Failure } from './failure.js';
import { exists, writeAtomic } from './files.js';
import { mainCheckout } from './git.js';
import { ledgerPaths } from './paths.js';
import { DEFAULT_PORT, type PortHolder } from './serve.js';
import {
  forgetTailscaleServe,
  HTTPS_PORT,
  hubHost,
  hubHostRecord,
  isDnsName,
  noteTailscaleServe,
  readHubPort,
  readLinkBase,
  readServeHub,
  setLinkBase,
  setServeHub,
  shownSettingsFile,
  TAGGED_DEVICES,
  tailscaleServeHttpsPort,
  tailscaleServeTarget,
} from './settings.js';
import type { Hosts } from './store.js';

export type CommandRun = { code: number; stdout: string; stderr: string };
export type Launchctl = (args: readonly string[]) => CommandRun;
export type Tailscale = (args: readonly string[]) => CommandRun;

/** What the launch agent of `ledger serve` touches; a test passes its own, so that it runs no launchctl or tailscale and writes no real ~/Library. */
export type ServeAgentHost = {
  home: string;
  uid: number;
  platform: NodeJS.Platform;
  launchctl: Launchctl;
  tailscale: Tailscale;
  /** Fails, and changes nothing, where `noteServeHub` could not set `address`, as on a machine with no host label. */
  checkServeHub: (address: string) => void;
  /** Sets the hub address on this machine's record in the store, or removes it for undefined; gives whether the record changed. */
  noteServeHub: (address: string | undefined) => boolean;
  /** The host records of the store, whose hub address task names link to without "linkBase". */
  hosts: Pick<Hosts, 'list'>;
  /** Who listens on 127.0.0.1:`port`, the hub port, as the OS tells: nobody, the ledger serve of this Mac, another program, or unknown. */
  hubPortHolder: (port: number) => PortHolder;
  pause: (ms: number) => void;
  /** The time in milliseconds, as Date.now gives it, by which the wait for the server on the hub port ends. */
  now: () => number;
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

/** Exits 127, as a shell does, when no tailscale is on the PATH. */
export const tailscale: Tailscale = (args) => {
  const ran = spawnSync('tailscale', args, { encoding: 'utf8' });
  if ((ran.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return { code: 127, stdout: '', stderr: 'tailscale: command not found' };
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

const domain = ({ uid }: Pick<ServeAgentHost, 'uid'>): string => `gui/${uid}`;
/** The launchd service target of the agent, as `launchctl print` and `launchctl kickstart` take it. */
export const service = (host: Pick<ServeAgentHost, 'uid'>): string => `${domain(host)}/${LABEL}`;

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

const objectIn = (value: unknown): Record<string, unknown> => (typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {});

type TailnetSelf = { name: string; login: string };

/** This Mac on the tailnet, as `tailscale status --json` gives it: its MagicDNS name and the login of its user. Fails while Tailscale is missing or logged out. */
function tailnetSelf(host: ServeAgentHost): TailnetSelf {
  const ran = host.tailscale(['status', '--json']);
  if (ran.code === 127) {
    fail('ledger serve install --tailscale needs the tailscale command, and none is on the PATH. Install Tailscale; with the Mac app, link /Applications/Tailscale.app/Contents/MacOS/Tailscale into the PATH as tailscale.');
  }
  if (ran.code !== 0) fail(`tailscale status --json failed with exit ${ran.code}: ${(ran.stderr || ran.stdout).trim()}`);
  let status: Record<string, unknown>;
  try {
    status = objectIn(JSON.parse(ran.stdout));
  } catch {
    return fail('tailscale status --json printed no JSON.');
  }
  if (status.BackendState !== 'Running') fail(`Tailscale is not logged in or not running on this Mac (state ${String(status.BackendState)}). Run tailscale up, then try again.`);
  const self = objectIn(status.Self);
  const name = typeof self.DNSName === 'string' ? self.DNSName.replace(/\.$/, '').toLowerCase() : '';
  if (!isDnsName(name)) fail('Tailscale gives this Mac no DNS name. Turn on MagicDNS for the tailnet, then try again.');
  const login = objectIn(objectIn(status.User)[String(self.UserID)]).LoginName;
  if (typeof login !== 'string' || login === '') return fail('Tailscale names no login for the user of this Mac. Run tailscale up, then try again.');
  const tags = Array.isArray(self.Tags) ? self.Tags : [];
  if (tags.length > 0 || login === TAGGED_DEVICES) {
    fail(
      `This Mac is a tagged device on the tailnet${tags.length > 0 ? ` (${tags.join(', ')})` : ''}, so Tailscale gives it the shared login ${TAGGED_DEVICES} and no person's login for the hub to check. Log this Mac in as a person with tailscale up, then try again.`,
    );
  }
  return { name, login };
}

/** What tailscale printed for `args`; fails with what it said when it exits non-zero. */
function tailscaleOutput(host: ServeAgentHost, args: readonly string[]): string {
  const ran = host.tailscale(args);
  if (ran.code !== 0) fail(`tailscale ${args.join(' ')} failed with exit ${ran.code}: ${(ran.stderr || ran.stdout).trim()}`);
  return ran.stdout;
}

const forwardTo = (port: number): string => `http://127.0.0.1:${port}`;

const serveOff = (httpsPort: number): string[] => ['serve', `--https=${httpsPort}`, 'off'];

function handlerTarget({ Proxy, Path, Text }: Record<string, unknown>): string {
  if (typeof Proxy === 'string') return Proxy;
  if (typeof Path === 'string') return Path;
  return typeof Text === 'string' ? 'a text reply' : 'a handler';
}

/** The Serve config of this Mac, as `tailscale serve status --json` gives it. */
function serveConfig(host: ServeAgentHost): Record<string, unknown> {
  const text = tailscaleOutput(host, ['serve', 'status', '--json']).trim();
  try {
    return objectIn(text === '' ? {} : JSON.parse(text));
  } catch {
    return fail('tailscale serve status --json printed no JSON.');
  }
}

/** What https `httpsPort` of this Mac serves in `config`: each handler as "<path> → <target>", and a raw TCP forward as "TCP → <target>". */
function servedOn(config: Record<string, unknown>, httpsPort: number): string[] {
  const forward = objectIn(objectIn(config.TCP)[String(httpsPort)]).TCPForward;
  const sites = Object.entries(objectIn(config.Web)).filter(([hostPort]) => hostPort.endsWith(`:${httpsPort}`));
  const handlers = sites.flatMap(([, site]) => Object.entries(objectIn(objectIn(site).Handlers)).map(([at, handler]) => `${at} → ${handlerTarget(objectIn(handler))}`));
  return [...(typeof forward === 'string' ? [`TCP → ${forward}`] : []), ...handlers];
}

const onlyForwardsTo = (served: readonly string[], target: string): boolean => served.length === 1 && served[0] === `/ → ${target}`;

/** Fails while Tailscale Funnel opens https `httpsPort` of `name` to the internet, where the task page must never be. */
function refuseFunnel(config: Record<string, unknown>, name: string, httpsPort: number): void {
  const funnel = Object.entries(objectIn(config.AllowFunnel)).some(([hostPort, on]) => on === true && hostPort.toLowerCase() === `${name}:${httpsPort}`);
  if (funnel) {
    fail(
      `Tailscale Funnel is on for https ${httpsPort} of ${name}, so ledger serve install --tailscale would put the task page on the internet. Turn Funnel off for that port, such as with tailscale funnel --https=${httpsPort} off, then try again.`,
    );
  }
}

/**
 * Fails when https `httpsPort` of this Mac serves anything but a forward to one of `ours`, which tailscale serve would
 * replace without asking: the hub port, or the address an earlier install had it forward to.
 */
function refuseOtherServe(config: Record<string, unknown>, httpsPort: number, ours: readonly (string | undefined)[]): void {
  const served = servedOn(config, httpsPort);
  if (served.length === 0 || ours.some((target) => target !== undefined && onlyForwardsTo(served, target))) return;
  fail(
    `Tailscale Serve on this Mac already uses https ${httpsPort} for ${served.join(', ')}, which ledger serve install --tailscale would replace. Turn it off with tailscale serve --https=${httpsPort} off, or move it to another port, then try again.`,
  );
}

/** The https port of Tailscale Serve that "serve.hub" stores, which an earlier install --tailscale chose. */
const storedHttpsPort = (home: string): number => readServeHub(home)?.httpsPort ?? HTTPS_PORT;

/**
 * Fails while the forward of an earlier install --tailscale is noted on another https port than `httpsPort`, as install
 * would leave that forward on with nothing noted for uninstall to turn it off by.
 */
function refuseHttpsPortChange(home: string, httpsPort: number): void {
  if (tailscaleServeTarget(home) === undefined) return;
  const before = tailscaleServeHttpsPort(home);
  if (before === httpsPort) return;
  fail(
    `An earlier ledger serve install --tailscale had Tailscale Serve forward https ${before} to ledger serve, and this one asks for https ${httpsPort}. Run ledger serve uninstall first, which turns that forward off, then try again.`,
  );
}

/** What install --tailscale sets up: this Mac on the tailnet, the address the other devices reach it at, and the hub port Tailscale Serve forwards that to. */
type TailscaleHub = TailnetSelf & {
  httpsPort: number;
  address: string;
  hubPort: number;
  target: string;
  /** Whether the ledger serve of this Mac listens on the hub port already, and so needs no restart. */
  listening: boolean;
};

/** How long install waits, by the clock, for ledger serve to listen on the hub port once launchd runs it, which takes well under a second. */
const HUB_PORT_WAIT_MS = 5_000;
const HUB_PORT_PAUSE_MS = 250;

const processes = (pids: readonly number[]): string =>
  pids.length === 1 ? `process ${pids[0]}` : `processes ${new Intl.ListFormat('en', { type: 'conjunction' }).format(pids.map(String))}`;

/** Why the hub port is not that of ledger serve, as `holder` says, and its fix, followed by `next`. */
function hubPortProblem(host: ServeAgentHost, holder: Exclude<PortHolder, { kind: 'ledger serve' }>, hubPort: number, next: string): string {
  switch (holder.kind) {
    case 'nobody':
      return `ledger serve did not listen on 127.0.0.1:${hubPort}, the hub port, within ${HUB_PORT_WAIT_MS / 1000} seconds. Its log, ${ledgerPaths(host.home).tilde(serveLog(host.home))}, says why; fix that, then ${next}.`;
    case 'another program':
      return `Another program listens on 127.0.0.1:${hubPort}, the hub port of ledger serve: ${processes(holder.pids)}. Stop it, or set "serve.hubPort" in ${shownSettingsFile(host.home)} to a free port, then ${next}.`;
    case 'unknown':
      return `Could not tell who listens on 127.0.0.1:${hubPort}, the hub port of ledger serve: ${holder.error}. Fix that, then ${next}.`;
  }
}

/**
 * Whether the ledger serve of this Mac listens on the hub port already, as on a rerun; false while nobody does. Fails
 * while another program does, as ledger serve could not listen there, or while lsof cannot tell.
 */
function listensOnHubPort(host: ServeAgentHost, hubPort: number): boolean {
  const holder = host.hubPortHolder(hubPort);
  if (holder.kind === 'another program' || holder.kind === 'unknown') fail(hubPortProblem(host, holder, hubPort, 'try again'));
  return holder.kind === 'ledger serve';
}

/**
 * Checks all that install --tailscale needs, and changes nothing: Tailscale, which must leave https `httpsPort` of
 * this Mac to the hub, with no Funnel; the hub port, where nobody but ledger serve may listen; and the host record of
 * this Mac, which must be able to carry the hub address. Gives the hub to set up.
 */
function checkedHub(host: ServeAgentHost, port: number, httpsPort: number): TailscaleHub {
  refuseHttpsPortChange(host.home, httpsPort);
  const hubPort = readHubPort(host.home, port);
  const target = forwardTo(hubPort);
  const self = tailnetSelf(host);
  const config = serveConfig(host);
  refuseFunnel(config, self.name, httpsPort);
  refuseOtherServe(config, httpsPort, [target, tailscaleServeTarget(host.home)]);
  const listening = listensOnHubPort(host, hubPort);
  const address = `https://${hubHost({ name: self.name, logins: [self.login], httpsPort })}`;
  host.checkServeHub(address);
  return { ...self, httpsPort, address, hubPort, target, listening };
}

/** Names this Mac the hub in "serve.hub", which the server reads as it starts. Gives the lines to print. */
function nameHub(host: ServeAgentHost, { name, login, httpsPort, address }: TailscaleHub): string[] {
  if (!setServeHub(host.home, { name, logins: [login], httpsPort })) return [];
  return [`Set "serve.hub" in ${shownSettingsFile(host.home)} to ${name}, so the server answers ${address} for the tailnet user ${login}.`];
}

/**
 * Writes the plist and has launchd load it, when it changed or is not loaded, or with `restart`, as the server opens the
 * hub port only as it starts. Gives the line to print.
 */
function loadAgent(host: ServeAgentHost, port: number, restart: boolean): string {
  const file = serveAgentPlist(host.home);
  const text = plist(host, port);
  const loaded = printed(host) !== undefined;
  const same = readText(file) === text;
  if (loaded && same && !restart) return `ledger serve is installed on port ${port} and loaded; nothing changed.`;
  mkdirSync(path.dirname(file), { recursive: true });
  mkdirSync(path.dirname(serveLog(host.home)), { recursive: true });
  writeAtomic(file, text);
  if (loaded) {
    run(host, ['bootout', service(host)]);
    bootstrapAfterBootout(host, file);
  } else run(host, ['bootstrap', domain(host), file]);
  if (loaded && same) return 'Restarted ledger serve, so that it listens on the hub port of "serve.hub".';
  return `Wrote ${ledgerPaths(host.home).tilde(file)} and loaded it: launchd keeps ledger serve running on port ${port}. Its log is ${ledgerPaths(host.home).tilde(serveLog(host.home))}.`;
}

/**
 * Who holds the hub port: the ledger serve of this Mac as soon as an ask that starts and ends within HUB_PORT_WAIT_MS by
 * `host.now` finds it there, else whoever the last ask found. No ask starts once that time is up, and the server found
 * by an ask that ends later counts as nobody, as it was not there in time.
 */
function awaitHubPort(host: ServeAgentHost, hubPort: number): PortHolder {
  const deadline = host.now() + HUB_PORT_WAIT_MS;
  let holder: PortHolder = { kind: 'nobody' };
  while (host.now() < deadline) {
    holder = host.hubPortHolder(hubPort);
    const left = deadline - host.now();
    if (left <= 0) return holder.kind === 'ledger serve' ? { kind: 'nobody' } : holder;
    if (holder.kind === 'ledger serve') return holder;
    host.pause(Math.min(HUB_PORT_PAUSE_MS, left));
  }
  return holder;
}

/** Waits for the ledger serve of this Mac on the hub port; fails with `lines`, what install did, and why, when it is not there in time. */
function confirmHubPort(host: ServeAgentHost, { hubPort, httpsPort }: TailscaleHub, lines: readonly string[]): void {
  const holder = awaitHubPort(host, hubPort);
  if (holder.kind === 'ledger serve') return;
  const left = `Tailscale Serve was left as it was: install turns on its https ${httpsPort} forward only once ledger serve listens on the hub port.`;
  fail([...lines, left, hubPortProblem(host, holder, hubPort, 'run ledger serve install --tailscale again')].join('\n'));
}

/** Has Tailscale Serve forward the hub address to the hub port, then notes that it did, for uninstall. Gives the line to print. */
function forwardToHub(host: ServeAgentHost, { httpsPort, address, target }: TailscaleHub): string {
  tailscaleOutput(host, ['serve', '--bg', `--https=${httpsPort}`, target]);
  noteTailscaleServe(host.home, target, httpsPort);
  return `Tailscale Serve forwards ${address} to ${target}, the hub port of ledger serve.`;
}

/** Whether `linkBase` is https://<name> on some port, as an install --tailscale on another https port set it. */
function isHubAddressOf(name: string, linkBase: unknown): boolean {
  const onPort = `https://${name}:`;
  return typeof linkBase === 'string' && (linkBase === `https://${name}` || (linkBase.startsWith(onPort) && /^\d+$/.test(linkBase.slice(onPort.length))));
}

/**
 * `ledger serve install`: writes the launch agent that keeps `ledger serve --port <port>` running, and loads it. With
 * `tailscale`, it first checks all that it needs, then names this Mac the hub in the settings before launchd starts the
 * server, or restarts one that does not listen on the hub port yet. Only once the server listens there does it have
 * Tailscale Serve forward https on the tailnet to the hub port, and write the hub address on the host record; when the
 * server does not within seconds, it fails, and leaves Tailscale Serve as it was. Sets "linkBase" to the server's address
 * when no value is set, and with `tailscale` also when it is this hub's address on another https port. Gives the text
 * to print. Tailscale Serve uses `httpsPort`, else the one "serve.hub" stores,
 * else 443.
 */
export function installServeAgent(host: ServeAgentHost, port: number, { tailscale = false, httpsPort }: { tailscale?: boolean; httpsPort?: number } = {}): string {
  onlyOnMacOS(host, 'install');
  const hub = tailscale ? checkedHub(host, port, httpsPort ?? storedHttpsPort(host.home)) : undefined;
  const lines = hub === undefined ? [] : nameHub(host, hub);
  lines.push(loadAgent(host, port, hub !== undefined && !hub.listening));
  if (hub !== undefined) {
    confirmHubPort(host, hub, lines);
    lines.push(forwardToHub(host, hub));
    if (host.noteServeHub(hub.address)) lines.push(`Named ${hub.address} as the hub address on the host record of this machine, so the other machines link to it.`);
  }
  const linkBase = hub?.address ?? `http://localhost:${port}`;
  const change = setLinkBase(host.home, linkBase, (current) => hub !== undefined && isHubAddressOf(hub.name, current));
  if (change?.from !== undefined) lines.push(`Changed "linkBase" in ${shownSettingsFile(host.home)} from ${change.from} to ${linkBase}, the address of this hub on its https port now.`);
  else if (change !== undefined) lines.push(`Set "linkBase" in ${shownSettingsFile(host.home)} to ${linkBase}, so task names link to the task page.`);
  return lines.join('\n');
}

/** Fails with `lines`, what uninstall did, then `why` a forward to ledger serve stays on, and `fix`; the server keeps running and the forward stays noted. */
function forwardKept(lines: readonly string[], why: string, fix: string): never {
  return fail([...lines, why, 'ledger serve still runs, so that it keeps the hub port the forward points at.', fix].join('\n'));
}

/** What `ask` of tailscale gives; when tailscale fails, fails as a forward on https `httpsPort` uninstall could not turn off. */
function askOrKeep<T>(lines: readonly string[], httpsPort: number, ask: () => T): T {
  try {
    return ask();
  } catch (error) {
    if (!(error instanceof Failure)) throw error;
    return forwardKept(
      lines,
      `Could not turn off https ${httpsPort} of Tailscale Serve: ${error.message}.`,
      `Run ledger serve uninstall again, or tailscale serve --https=${httpsPort} off by hand first.`,
    );
  }
}

/**
 * Turns off https `httpsPort` of Tailscale Serve while it forwards only to `target`, as install --tailscale left it,
 * and fails, leaving every route on, while it forwards there alongside other routes. Gives the line to print.
 */
function turnOffServe(host: ServeAgentHost, target: string, httpsPort: number, lines: readonly string[]): string {
  const served = askOrKeep(lines, httpsPort, () => servedOn(serveConfig(host), httpsPort));
  if (onlyForwardsTo(served, target)) {
    askOrKeep(lines, httpsPort, () => tailscaleOutput(host, serveOff(httpsPort)));
    return `Turned off https ${httpsPort} of Tailscale Serve, which ledger serve install --tailscale had set up.`;
  }
  const toUs = ` → ${target}`;
  const ours = served.filter((route) => route.startsWith('/') && route.endsWith(toUs));
  if (ours.length === 0) return `Tailscale Serve no longer forwards https ${httpsPort} to ledger serve, so nothing there was turned off.`;
  const others = served.filter((route) => !ours.includes(route));
  const removals = ours.map((route) => `tailscale serve --https=${httpsPort} --set-path=${route.slice(0, -toUs.length)} off`);
  return forwardKept(
    lines,
    `Tailscale Serve still forwards https ${httpsPort} to ledger serve (${ours.join(', ')}) alongside other routes (${others.join(', ')}). Uninstall turns https ${httpsPort} off only while it forwards to ledger serve alone, so it left every route on.`,
    `Remove only the forward to ledger serve with ${removals.join(' and ')}, then run ledger serve uninstall again.`,
  );
}

/**
 * `ledger serve uninstall`: removes the hub address from this machine's record, turns off the forward install
 * --tailscale set up on the https port it noted beside it, and only then unloads the launch agent and deletes its plist,
 * so that no forward points at the hub port once the server lets it go; "linkBase" and "serve.hub" stay. A forward it
 * cannot turn off, or that shares its https port with other routes, fails, stays noted, and leaves the server running,
 * as any local program could take the hub port the forward points at once the server lets it go; a rerun tries again.
 * Gives the text to print.
 */
export function uninstallServeAgent(host: ServeAgentHost): string {
  onlyOnMacOS(host, 'uninstall');
  const target = tailscaleServeTarget(host.home);
  const httpsPort = target === undefined ? HTTPS_PORT : tailscaleServeHttpsPort(host.home);
  const lines: string[] = [];
  if (host.noteServeHub(undefined)) lines.push('Removed the hub address from the host record of this machine.');
  if (target !== undefined) {
    lines.push(turnOffServe(host, target, httpsPort, lines));
    forgetTailscaleServe(host.home);
  }
  const file = serveAgentPlist(host.home);
  const loaded = printed(host) !== undefined;
  if (loaded || exists(file)) {
    if (loaded) run(host, ['bootout', service(host)]);
    rmSync(file, { force: true });
    lines.push(`Stopped ledger serve and deleted ${ledgerPaths(host.home).tilde(file)}.`);
  }
  return lines.length === 0 ? 'ledger serve is not installed; nothing changed.' : lines.join('\n');
}

function launchdState(host: ServeAgentHost): string {
  if (host.platform !== 'darwin') return 'macOS only';
  const text = printed(host);
  if (text === undefined) return 'not loaded';
  const pid = /^\s*pid = (\d+)$/m.exec(text)?.[1];
  return pid === undefined ? 'loaded, not running' : `loaded, running as process ${pid}`;
}

/** What `read` gives, or why a setting it reads is invalid, so that the status never fails. */
function stateOf<T extends string | undefined>(read: () => T): T | string {
  try {
    return read();
  } catch (error) {
    if (error instanceof Failure) return `invalid — ${error.message}`;
    throw error;
  }
}

function linkBaseState(home: string, hosts: Pick<Hosts, 'list'>): string {
  const own = readLinkBase(home);
  if (own !== undefined) return own;
  const record = hubHostRecord(home, hosts);
  return record === undefined ? 'not set' : `${record.serveHub}, the hub address on the host record of ${record.host}`;
}

/** The port the installed plist has the server listen on; undefined without the plist. */
function installedPort(home: string): number | undefined {
  const port = /<string>--port<\/string>\s*<string>(\d+)<\/string>/.exec(readText(serveAgentPlist(home)) ?? '')?.[1];
  return port === undefined ? undefined : Number(port);
}

/** "serve.hub": its name, the logins it serves and the hub port; undefined without it. */
function hubState(home: string): string | undefined {
  const hub = readServeHub(home);
  return hub === undefined ? undefined : `${hubHost(hub)} for ${hub.logins.join(', ')}, on the hub port ${readHubPort(home, installedPort(home) ?? DEFAULT_PORT)}`;
}

/**
 * `ledger serve status`: whether the plist is there, whether launchd has it loaded and its process, where task names
 * link to, and the hub of "serve.hub" where it is set.
 */
export function serveAgentStatus(host: ServeAgentHost): string {
  const shown = ledgerPaths(host.home).tilde(serveAgentPlist(host.home));
  const hub = stateOf(() => hubState(host.home));
  return [
    exists(serveAgentPlist(host.home)) ? `Launch agent: installed at ${shown}` : `Launch agent: not installed (${shown} is not there)`,
    `launchd: ${launchdState(host)}`,
    `linkBase: ${stateOf(() => linkBaseState(host.home, host.hosts))}`,
    ...(hub === undefined ? [] : [`hub: ${hub}`]),
  ].join('\n');
}
