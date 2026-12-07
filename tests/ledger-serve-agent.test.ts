import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { Failure } from '../tools/ledger/failure.js';
import { fileStore } from '../tools/ledger/file-store.js';
import type { HostRecord } from '../tools/ledger/hosts.js';
import { ledgerPaths } from '../tools/ledger/paths.js';
import { installServeAgent, serveAgentPlist, serveAgentStatus, uninstallServeAgent, type Launchctl, type ServeAgentHost, type Tailscale } from '../tools/ledger/serve-agent.js';
import type { PortHolder } from '../tools/ledger/serve.js';
import { readLinkBase, readServeHub, settingsFile, tailscaleServeSetUp, tailscaleServeTarget } from '../tools/ledger/settings.js';
import { checkThisHostServeHub, setThisHostServeHub } from '../tools/ledger/this-host.js';
import { home, repoFixtures, runInProcess, worktreeOf } from './ledger-core-fixtures.js';

const UID = 501;
const SERVICE = `gui/${UID}/ledger.serve`;
const PRINTED = `${SERVICE} = {\n\tactive count = 1\n\tstate = running\n\tprogram = /repo/bin/ledger\n\tpid = 4242\n}\n`;

/**
 * A launchctl that keeps whether the agent is loaded, and records each call. `fails` names a subcommand that exits 5;
 * `failsOnce` one that exits 5 the first time only.
 */
function fakeLaunchctl({ loaded = false, running = true, fails, failsOnce }: { loaded?: boolean; running?: boolean; fails?: string; failsOnce?: string } = {}): Launchctl & { calls: string[][] } {
  const calls: string[][] = [];
  let isLoaded = loaded;
  let failedOnce = false;
  const launchctl: Launchctl = (args) => {
    calls.push([...args]);
    const [command] = args;
    if (command === fails || (command === failsOnce && !failedOnce)) {
      failedOnce ||= command === failsOnce;
      return { code: 5, stdout: '', stderr: `${command} failed: 5: Input/output error\n` };
    }
    switch (command) {
      case 'print':
        return isLoaded
          ? { code: 0, stdout: running ? PRINTED : PRINTED.replace('state = running', 'state = not running').replace(/\tpid = \d+\n/, ''), stderr: '' }
          : { code: 113, stdout: '', stderr: `Bad request.\nCould not find service "ledger.serve" in domain for user gui: ${UID}\n` };
      case 'bootstrap':
        isLoaded = true;
        return { code: 0, stdout: '', stderr: '' };
      case 'bootout':
        isLoaded = false;
        return { code: 0, stdout: '', stderr: '' };
      default:
        return assert.fail(`unexpected launchctl ${args.join(' ')}`);
    }
  };
  return Object.assign(launchctl, { calls });
}

const noTailscale: Tailscale = (args) => assert.fail(`unexpected tailscale ${args.join(' ')}`);

const OURS: PortHolder = { kind: 'ledger serve' };
const NOBODY: PortHolder = { kind: 'nobody' };
const FOREIGN: PortHolder = { kind: 'another program', pids: [4343] };
const LSOF_FAILED: PortHolder = { kind: 'unknown', error: 'lsof failed with exit 1: lsof: unknown service' };

function agentHost(t: TestContext, launchctl: Launchctl, overrides: Partial<ServeAgentHost> = {}): ServeAgentHost {
  let time = 0;
  return {
    home: home(t),
    uid: UID,
    platform: 'darwin',
    launchctl,
    tailscale: noTailscale,
    checkServeHub: () => {},
    noteServeHub: () => false,
    hosts: { list: () => [] },
    // As on a rerun, so that an install --tailscale that is not about the hub port finds the server listening there.
    hubPortHolder: () => OURS,
    // A clock that only the pauses of the install move, so that a wait for the hub port ends.
    pause: (ms) => {
      time += ms;
    },
    now: () => time,
    path: '/opt/homebrew/bin:/usr/bin:/bin',
    ledgerRepo: '/repo',
    ...overrides,
  };
}

const expectedPlist = (h: string, port: number): string => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>ledger.serve</string>
  <key>ProgramArguments</key>
  <array>
    <string>/repo/bin/ledger</string>
    <string>serve</string>
    <string>--port</string>
    <string>${port}</string>
  </array>
  <key>WorkingDirectory</key>
  <string>/repo</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>30</integer>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>/opt/homebrew/bin:/usr/bin:/bin</string>
    <key>HOME</key>
    <string>${h}</string>
  </dict>
  <key>StandardOutPath</key>
  <string>${h}/Library/Logs/ledger-serve.log</string>
  <key>StandardErrorPath</key>
  <string>${h}/Library/Logs/ledger-serve.log</string>
</dict>
</plist>
`;

test('serve install writes the launch agent, loads it with bootstrap, and sets linkBase to its port when unset', (t) => {
  const launchctl = fakeLaunchctl();
  const host = agentHost(t, launchctl);
  const text = installServeAgent(host, 7421);

  assert.equal(serveAgentPlist(host.home), path.join(host.home, 'Library/LaunchAgents/ledger.serve.plist'));
  assert.equal(readFileSync(serveAgentPlist(host.home), 'utf8'), expectedPlist(host.home, 7421));
  assert.deepEqual(launchctl.calls, [
    ['print', SERVICE],
    ['bootstrap', `gui/${UID}`, serveAgentPlist(host.home)],
  ]);
  assert.equal(readLinkBase(host.home), 'http://localhost:7421');
  assert.match(text, /port 7421/);
  assert.match(text, /"linkBase".*http:\/\/localhost:7421/);
});

test('serve install escapes XML in the paths it writes', (t) => {
  const host = agentHost(t, fakeLaunchctl(), { path: '/a&b/<bin>:/usr/bin' });
  installServeAgent(host, 7420);
  assert.match(readFileSync(serveAgentPlist(host.home), 'utf8'), /<string>\/a&amp;b\/&lt;bin&gt;:\/usr\/bin<\/string>/);
});

test('serve install keeps a linkBase that is set, and every other setting', (t) => {
  const host = agentHost(t, fakeLaunchctl());
  writeFileSync(settingsFile(host.home), JSON.stringify({ storage: 'file', linkBase: 'https://tasks.example.com' }));
  const text = installServeAgent(host, 7421);
  assert.deepEqual(JSON.parse(readFileSync(settingsFile(host.home), 'utf8')), { storage: 'file', linkBase: 'https://tasks.example.com' });
  assert.doesNotMatch(text, /linkBase/);
});

test('serve install adds linkBase next to the settings already there', (t) => {
  const host = agentHost(t, fakeLaunchctl());
  writeFileSync(settingsFile(host.home), JSON.stringify({ storage: 'file' }));
  installServeAgent(host, 7420);
  assert.deepEqual(JSON.parse(readFileSync(settingsFile(host.home), 'utf8')), { storage: 'file', linkBase: 'http://localhost:7420' });
});

test('serve install again with the same plist loaded says nothing changed and runs no bootout or bootstrap', (t) => {
  const launchctl = fakeLaunchctl();
  const host = agentHost(t, launchctl);
  installServeAgent(host, 7420);
  launchctl.calls.length = 0;

  const text = installServeAgent(host, 7420);
  assert.deepEqual(launchctl.calls, [['print', SERVICE]]);
  assert.match(text, /nothing changed/i);
});

test('serve install with another port rewrites the plist, and boots out the loaded agent before it bootstraps it again', (t) => {
  const launchctl = fakeLaunchctl();
  const host = agentHost(t, launchctl);
  installServeAgent(host, 7420);
  launchctl.calls.length = 0;

  installServeAgent(host, 7500);
  assert.equal(readFileSync(serveAgentPlist(host.home), 'utf8'), expectedPlist(host.home, 7500));
  assert.deepEqual(launchctl.calls, [
    ['print', SERVICE],
    ['bootout', SERVICE],
    ['bootstrap', `gui/${UID}`, serveAgentPlist(host.home)],
  ]);
  assert.equal(readLinkBase(host.home), 'http://localhost:7420');
});

test('serve install loads a plist that is the same but not loaded', (t) => {
  const host = agentHost(t, fakeLaunchctl());
  installServeAgent(host, 7420);
  const launchctl = fakeLaunchctl();
  installServeAgent({ ...host, launchctl }, 7420);
  assert.deepEqual(launchctl.calls, [
    ['print', SERVICE],
    ['bootstrap', `gui/${UID}`, serveAgentPlist(host.home)],
  ]);
});

test('serve install from a linked worktree runs bin/ledger of the main checkout, in that folder, so retiring the worktree keeps it working', (t) => {
  const h = home(t);
  const { addRepo, addTask } = repoFixtures(t, h);
  const main = addRepo(path.join(h, 'repos/agent-config'));
  addTask(main, { slug: 'feature' });
  const host = agentHost(t, fakeLaunchctl(), { home: h, ledgerRepo: worktreeOf(main, 'feature') });
  installServeAgent(host, 7420);
  const text = readFileSync(serveAgentPlist(h), 'utf8');
  assert.ok(text.includes(`<key>ProgramArguments</key>\n  <array>\n    <string>${main}/bin/ledger</string>`), text);
  assert.ok(text.includes(`<key>WorkingDirectory</key>\n  <string>${main}</string>`), text);
  assert.ok(!text.includes('.claude/worktrees'), text);
});

test('serve install retries bootstrap once, after a pause, when launchd refuses it right after the bootout', (t) => {
  const pauses: number[] = [];
  const host = agentHost(t, fakeLaunchctl(), { pause: (ms) => pauses.push(ms) });
  installServeAgent(host, 7420);
  const launchctl = fakeLaunchctl({ loaded: true, failsOnce: 'bootstrap' });

  installServeAgent({ ...host, launchctl }, 7500);
  assert.deepEqual(launchctl.calls, [
    ['print', SERVICE],
    ['bootout', SERVICE],
    ['bootstrap', `gui/${UID}`, serveAgentPlist(host.home)],
    ['bootstrap', `gui/${UID}`, serveAgentPlist(host.home)],
  ]);
  assert.equal(pauses.length, 1);
  assert.ok(pauses[0] > 0 && pauses[0] <= 5000, String(pauses[0]));
});

test('serve install fails with what launchctl said when bootstrap fails again after the bootout and the pause', (t) => {
  const host = agentHost(t, fakeLaunchctl());
  installServeAgent(host, 7420);
  const launchctl = fakeLaunchctl({ loaded: true, fails: 'bootstrap' });
  assert.throws(
    () => installServeAgent({ ...host, launchctl }, 7500),
    (error: unknown) => error instanceof Failure && error.exitCode === 1 && error.message.includes('Input/output error'),
  );
  assert.equal(launchctl.calls.filter(([command]) => command === 'bootstrap').length, 2);
});

test('serve install fails with what launchctl said when bootstrap fails', (t) => {
  const host = agentHost(t, fakeLaunchctl({ fails: 'bootstrap' }));
  assert.throws(
    () => installServeAgent(host, 7420),
    (error: unknown) => error instanceof Failure && error.exitCode === 1 && error.message.includes('Input/output error'),
  );
});

test('serve install and uninstall refuse to run on anything but macOS, and touch nothing', (t) => {
  const launchctl = fakeLaunchctl();
  const host = agentHost(t, launchctl, { platform: 'linux' });
  for (const run of [() => installServeAgent(host, 7420), () => uninstallServeAgent(host)]) {
    assert.throws(run, (error: unknown) => error instanceof Failure && error.exitCode === 1 && /macOS/.test(error.message));
  }
  assert.deepEqual(launchctl.calls, []);
  assert.equal(existsSync(path.join(host.home, 'Library')), false);
  assert.equal(readLinkBase(host.home), undefined);
});

test('serve uninstall boots the agent out, deletes the plist and keeps linkBase; again it changes nothing', (t) => {
  const launchctl = fakeLaunchctl();
  const host = agentHost(t, launchctl);
  installServeAgent(host, 7420);
  launchctl.calls.length = 0;

  const text = uninstallServeAgent(host);
  assert.deepEqual(launchctl.calls, [
    ['print', SERVICE],
    ['bootout', SERVICE],
  ]);
  assert.equal(existsSync(serveAgentPlist(host.home)), false);
  assert.equal(readLinkBase(host.home), 'http://localhost:7420');
  assert.match(text, /ledger\.serve\.plist/);

  launchctl.calls.length = 0;
  assert.match(uninstallServeAgent(host), /nothing changed/i);
  assert.deepEqual(launchctl.calls, [['print', SERVICE]]);
});

test('serve uninstall deletes a plist launchd does not have loaded', (t) => {
  const host = agentHost(t, fakeLaunchctl());
  mkdirSync(path.dirname(serveAgentPlist(host.home)), { recursive: true });
  writeFileSync(serveAgentPlist(host.home), 'old');
  const launchctl = fakeLaunchctl();
  uninstallServeAgent({ ...host, launchctl });
  assert.equal(existsSync(serveAgentPlist(host.home)), false);
  assert.deepEqual(launchctl.calls, [['print', SERVICE]]);
});

test('serve status says whether the plist is there, whether launchd has it loaded and its pid, and the linkBase', (t) => {
  const host = agentHost(t, fakeLaunchctl());
  assert.equal(
    serveAgentStatus(host),
    ['Launch agent: not installed (~/Library/LaunchAgents/ledger.serve.plist is not there)', 'launchd: not loaded', 'linkBase: not set'].join('\n'),
  );

  installServeAgent(host, 7420);
  assert.equal(
    serveAgentStatus(host),
    ['Launch agent: installed at ~/Library/LaunchAgents/ledger.serve.plist', 'launchd: loaded, running as process 4242', 'linkBase: http://localhost:7420'].join('\n'),
  );
  assert.match(serveAgentStatus({ ...host, launchctl: fakeLaunchctl({ loaded: true, running: false }) }), /^launchd: loaded, not running$/m);
});

test('serve status reports a broken linkBase and launchd on another platform without failing', (t) => {
  const launchctl = fakeLaunchctl();
  const host = agentHost(t, launchctl, { platform: 'linux' });
  writeFileSync(settingsFile(host.home), JSON.stringify({ linkBase: 'nowhere' }));
  const text = serveAgentStatus(host);
  assert.match(text, /^launchd: macOS only$/m);
  assert.match(text, /^linkBase: invalid — "linkBase" in ~\/\.claude\/ledger-settings\.json/m);
  assert.deepEqual(launchctl.calls, []);
});

test('ledger serve install refuses a port that is no whole number from 1 to 65535 before it touches anything', async (t) => {
  const h = home(t);
  for (const port of ['abc', '0', '70000']) {
    const ran = await runInProcess(h, h, 'serve', 'install', '--port', port);
    assert.equal(ran.status, 2, ran.stderr);
    assert.match(ran.stderr, /--port takes a whole number from 1 to 65535/);
  }
  assert.equal(existsSync(path.join(h, 'Library')), false);
});

test('ledger serve --help names install, uninstall and status', async (t) => {
  const h = home(t);
  const { stdout } = await runInProcess(h, h, 'serve', '--help');
  for (const command of ['install', 'uninstall', 'status']) assert.match(stdout, new RegExp(`^  ${command}\\b`, 'm'));
});

// --- install --tailscale ---

const HUB_NAME = 'mini.tail1234.ts.net';
const HUB = `https://${HUB_NAME}`;
const LOGIN = 'me@example.com';
const STATUS = { BackendState: 'Running', Self: { DNSName: `${HUB_NAME}.`, UserID: 42 }, User: { '42': { LoginName: LOGIN }, '7': { LoginName: 'other@example.com' } } };
/** The hub port of a server on 7420: the next one. */
const OUR_TARGET = 'http://127.0.0.1:7421';
const SERVE_ARGS = ['serve', '--bg', '--https=443', OUR_TARGET];
const SERVE_STATUS = ['serve', 'status', '--json'];
const SERVE_OFF = ['serve', '--https=443', 'off'];

/** The Serve config of `tailscale serve status --json` with https 443 of the hub name forwarding `/` to `target`. */
const servingAt = (target: string): Record<string, unknown> => ({ TCP: { '443': { HTTPS: true } }, Web: { [`${HUB_NAME}:443`]: { Handlers: { '/': { Proxy: target } } } } });

/**
 * A tailscale that answers status with `status`, keeps the Serve config that serve sets and turns off, starting at
 * `serving`, or exits 127 as a shell does for a command it cannot find. `offFails` makes serve ... off exit 1. Each
 * call goes into `calls`, and into `log` as "tailscale <args>".
 */
function fakeTailscale({ status = STATUS, missing = false, serving = {}, offFails = false, log = [] }: { status?: unknown; missing?: boolean; serving?: Record<string, unknown>; offFails?: boolean; log?: string[] } = {}): Tailscale & { calls: string[][]; offFails: boolean } {
  const calls: string[][] = [];
  let config = serving;
  const tailscale = Object.assign(
    (args: readonly string[]) => {
      calls.push([...args]);
      log.push(`tailscale ${args.join(' ')}`);
      if (missing) return { code: 127, stdout: '', stderr: 'tailscale: command not found' };
      const command = args.join(' ');
      if (command === 'status --json') return { code: 0, stdout: JSON.stringify(status), stderr: '' };
      if (command === SERVE_STATUS.join(' ')) return { code: 0, stdout: JSON.stringify(config), stderr: '' };
      if (command === SERVE_OFF.join(' ')) {
        if (tailscale.offFails) return { code: 1, stdout: '', stderr: 'error: could not reach tailscaled\n' };
        config = {};
        return { code: 0, stdout: '', stderr: '' };
      }
      if (args[0] === 'serve' && args.length === SERVE_ARGS.length && args.slice(0, 3).join(' ') === SERVE_ARGS.slice(0, 3).join(' ')) {
        config = servingAt(String(args[3]));
        return { code: 0, stdout: '', stderr: '' };
      }
      return assert.fail(`unexpected tailscale ${command}`);
    },
    { calls, offFails },
  );
  return tailscale;
}

/** A host record of this machine that keeps the hub address install and uninstall give it, and logs each change into `log` as "hub <address>". */
function hubRecord(log: string[] = []): { noteServeHub: ServeAgentHost['noteServeHub']; address: () => string | undefined } {
  let address: string | undefined;
  return {
    noteServeHub: (next) => {
      const changed = next !== address;
      address = next;
      if (changed) log.push(`hub ${next ?? 'none'}`);
      return changed;
    },
    address: () => address,
  };
}

/** A hub port held by each of `holders` in turn, one per ask, then by the last for good. Each port asked goes into `asked`, and into `log` as "hub port <port>". */
function fakeHubPort(holders: readonly PortHolder[], log: string[] = []): ServeAgentHost['hubPortHolder'] & { asked: number[] } {
  const asked: number[] = [];
  const hubPortHolder = (port: number): PortHolder => {
    asked.push(port);
    log.push(`hub port ${port}`);
    return holders[Math.min(asked.length, holders.length) - 1];
  };
  return Object.assign(hubPortHolder, { asked });
}

const settingsText = (h: string): string | undefined => (existsSync(settingsFile(h)) ? readFileSync(settingsFile(h), 'utf8') : undefined);

test('serve install --tailscale installs the agent, has Tailscale Serve forward https to it, and names the hub in the settings and the host record', (t) => {
  const tailscale = fakeTailscale();
  const record = hubRecord();
  const host = agentHost(t, fakeLaunchctl(), { tailscale, noteServeHub: record.noteServeHub });
  const text = installServeAgent(host, 7420, { tailscale: true });

  assert.equal(readFileSync(serveAgentPlist(host.home), 'utf8'), expectedPlist(host.home, 7420));
  assert.deepEqual(tailscale.calls, [['status', '--json'], SERVE_STATUS, SERVE_ARGS]);
  assert.deepEqual(readServeHub(host.home), { name: HUB_NAME, logins: [LOGIN] });
  assert.equal(tailscaleServeTarget(host.home), OUR_TARGET);
  assert.equal(readLinkBase(host.home), HUB);
  assert.equal(record.address(), HUB);
  assert.ok(text.includes(HUB), text);
  assert.ok(text.includes(LOGIN), text);
});

test('serve install --tailscale again changes nothing, and keeps the logins added by hand to the same hub', (t) => {
  const record = hubRecord();
  const host = agentHost(t, fakeLaunchctl(), { tailscale: fakeTailscale(), noteServeHub: record.noteServeHub });
  installServeAgent(host, 7420, { tailscale: true });
  const settings = JSON.parse(readFileSync(settingsFile(host.home), 'utf8')) as { serve: { hub: { logins: string[] } } };
  settings.serve.hub.logins.push('friend@example.com');
  writeFileSync(settingsFile(host.home), JSON.stringify(settings));

  const text = installServeAgent(host, 7420, { tailscale: true });
  assert.deepEqual(readServeHub(host.home), { name: HUB_NAME, logins: [LOGIN, 'friend@example.com'] });
  assert.equal(record.address(), HUB);
  assert.match(text, /nothing changed/i);
});

test('serve install --tailscale keeps a linkBase that is set', (t) => {
  const host = agentHost(t, fakeLaunchctl(), { tailscale: fakeTailscale(), noteServeHub: hubRecord().noteServeHub });
  writeFileSync(settingsFile(host.home), JSON.stringify({ linkBase: 'https://tasks.example.com' }));
  installServeAgent(host, 7420, { tailscale: true });
  assert.equal(readLinkBase(host.home), 'https://tasks.example.com');
});

test('serve install --tailscale fails before it touches anything when tailscale is missing or not logged in', (t) => {
  const cases: [string, Tailscale & { calls: string[][] }, RegExp][] = [
    ['missing', fakeTailscale({ missing: true }), /tailscale.*(not found|PATH)/i],
    ['logged out', fakeTailscale({ status: { BackendState: 'NeedsLogin', Self: { DNSName: '', UserID: 0 }, User: null } }), /not logged in|tailscale up/i],
    ['no DNS name', fakeTailscale({ status: { ...STATUS, Self: { DNSName: '', UserID: 42 } } }), /DNS name|MagicDNS/i],
  ];
  for (const [what, tailscale, message] of cases) {
    const launchctl = fakeLaunchctl();
    const record = hubRecord();
    const host = agentHost(t, launchctl, { tailscale, noteServeHub: record.noteServeHub });
    assert.throws(() => installServeAgent(host, 7420, { tailscale: true }), (error: unknown) => error instanceof Failure && message.test(error.message), what);
    assert.deepEqual(tailscale.calls, [['status', '--json']], what);
    assert.deepEqual(launchctl.calls, [], what);
    assert.equal(existsSync(serveAgentPlist(host.home)), false, what);
    assert.equal(existsSync(settingsFile(host.home)), false, what);
    assert.equal(record.address(), undefined, what);
  }
});

test('serve install --tailscale refuses a tagged Mac, which has no person\'s login to check, before it touches anything', (t) => {
  const cases: [string, unknown][] = [
    ['tags', { ...STATUS, Self: { ...STATUS.Self, Tags: ['tag:server'] } }],
    ['tagged-devices login', { ...STATUS, User: { '42': { LoginName: 'tagged-devices' } } }],
  ];
  for (const [what, status] of cases) {
    const tailscale = fakeTailscale({ status });
    const launchctl = fakeLaunchctl();
    const record = hubRecord();
    const host = agentHost(t, launchctl, { tailscale, noteServeHub: record.noteServeHub });
    assert.throws(() => installServeAgent(host, 7420, { tailscale: true }), (error: unknown) => error instanceof Failure && /tagged/i.test(error.message) && /login/.test(error.message), what);
    assert.deepEqual(tailscale.calls, [['status', '--json']], what);
    assert.deepEqual(launchctl.calls, [], what);
    assert.equal(existsSync(serveAgentPlist(host.home)), false, what);
    assert.equal(existsSync(settingsFile(host.home)), false, what);
    assert.equal(record.address(), undefined, what);
  }
});

test('serve install --tailscale refuses to replace https 443 of this Mac that forwards somewhere else, before it touches anything', (t) => {
  const cases: [string, Record<string, unknown>, string][] = [
    ['another port', servingAt('http://127.0.0.1:3000'), 'http://127.0.0.1:3000'],
    ['another handler path', { Web: { [`${HUB_NAME}:443`]: { Handlers: { '/': { Proxy: OUR_TARGET }, '/grafana': { Proxy: 'http://127.0.0.1:3000' } } } } }, 'http://127.0.0.1:3000'],
    ['files', { Web: { [`${HUB_NAME.toUpperCase()}:443`]: { Handlers: { '/': { Path: '/srv/site' } } } } }, '/srv/site'],
    ['raw TCP', { TCP: { '443': { TCPForward: '127.0.0.1:5000' } } }, '127.0.0.1:5000'],
  ];
  for (const [what, serving, named] of cases) {
    const tailscale = fakeTailscale({ serving });
    const launchctl = fakeLaunchctl();
    const record = hubRecord();
    const host = agentHost(t, launchctl, { tailscale, noteServeHub: record.noteServeHub });
    assert.throws(
      () => installServeAgent(host, 7420, { tailscale: true }),
      (error: unknown) => error instanceof Failure && error.message.includes(named) && error.message.includes('tailscale serve --https=443 off'),
      what,
    );
    assert.deepEqual(tailscale.calls, [['status', '--json'], SERVE_STATUS], what);
    assert.deepEqual(launchctl.calls, [], what);
    assert.equal(existsSync(serveAgentPlist(host.home)), false, what);
    assert.equal(existsSync(settingsFile(host.home)), false, what);
    assert.equal(record.address(), undefined, what);
  }
});

test('serve install --tailscale goes ahead when https 443 already forwards to its port, or only another name or port is served', (t) => {
  for (const serving of [servingAt(OUR_TARGET), { TCP: { '8443': { HTTPS: true } }, Web: { [`${HUB_NAME}:8443`]: { Handlers: { '/': { Proxy: 'http://127.0.0.1:3000' } } } } }]) {
    const tailscale = fakeTailscale({ serving });
    const host = agentHost(t, fakeLaunchctl(), { tailscale, noteServeHub: hubRecord().noteServeHub });
    installServeAgent(host, 7420, { tailscale: true });
    assert.deepEqual(tailscale.calls, [['status', '--json'], SERVE_STATUS, SERVE_ARGS], JSON.stringify(serving));
  }
});

test('serve install --tailscale whose tailscale serve fails, once the server holds the hub port, fails with what tailscale said, and notes no forward and no hub address', (t) => {
  const log: string[] = [];
  const tailscale: Tailscale = (args) => {
    log.push(`tailscale ${args.join(' ')}`);
    return args[0] === 'status' || args[1] === 'status' ? { code: 0, stdout: JSON.stringify(args[0] === 'status' ? STATUS : {}), stderr: '' } : { code: 1, stdout: '', stderr: 'Serve is not enabled on your tailnet.\n' };
  };
  const record = hubRecord();
  const host = agentHost(t, fakeLaunchctl(), { tailscale, noteServeHub: record.noteServeHub, hubPortHolder: fakeHubPort([NOBODY, OURS], log) });
  assert.throws(() => installServeAgent(host, 7420, { tailscale: true }), (error: unknown) => error instanceof Failure && error.exitCode !== 0 && /Serve is not enabled on your tailnet/.test(error.message));
  assert.deepEqual(log.slice(-2), ['hub port 7421', `tailscale ${SERVE_ARGS.join(' ')}`]);
  assert.deepEqual(readServeHub(host.home), { name: HUB_NAME, logins: [LOGIN] }, 'set before launchd started the server');
  assert.equal(tailscaleServeTarget(host.home), undefined);
  assert.equal(record.address(), undefined);
  assert.equal(readLinkBase(host.home), undefined);
});

test('serve install --tailscale refuses while Tailscale Funnel is on for https 443 of this Mac, before it touches anything', (t) => {
  const cases: [string, Record<string, unknown>][] = [
    ['over its own forward', { ...servingAt(OUR_TARGET), AllowFunnel: { [`${HUB_NAME}:443`]: true } }],
    ['with nothing served', { AllowFunnel: { [`${HUB_NAME.toUpperCase()}:443`]: true } }],
  ];
  for (const [what, serving] of cases) {
    const tailscale = fakeTailscale({ serving });
    const launchctl = fakeLaunchctl();
    const record = hubRecord();
    const host = agentHost(t, launchctl, { tailscale, noteServeHub: record.noteServeHub });
    assert.throws(() => installServeAgent(host, 7420, { tailscale: true }), (error: unknown) => error instanceof Failure && /Funnel/.test(error.message) && error.message.includes(HUB_NAME), what);
    assert.deepEqual(tailscale.calls, [['status', '--json'], SERVE_STATUS], what);
    assert.deepEqual(launchctl.calls, [], what);
    assert.equal(existsSync(serveAgentPlist(host.home)), false, what);
    assert.equal(existsSync(settingsFile(host.home)), false, what);
    assert.equal(record.address(), undefined, what);
  }
  const funnelElsewhere = fakeTailscale({ serving: { AllowFunnel: { [`${HUB_NAME}:8443`]: true } } });
  installServeAgent(agentHost(t, fakeLaunchctl(), { tailscale: funnelElsewhere, noteServeHub: hubRecord().noteServeHub }), 7420, { tailscale: true });
  assert.deepEqual(funnelElsewhere.calls.at(-1), SERVE_ARGS, 'Funnel on another port only');
});

test('serve install --tailscale refuses, before it touches anything, when this Mac has no host label for a record to carry the hub address', (t) => {
  const h = home(t);
  const unlabelled = { host: 'Not A Label' };
  writeFileSync(settingsFile(h), JSON.stringify(unlabelled));
  const store = fileStore(ledgerPaths(h));
  const tailscale = fakeTailscale();
  const launchctl = fakeLaunchctl();
  const host = agentHost(t, launchctl, { home: h, tailscale, checkServeHub: (address) => checkThisHostServeHub(store, address), noteServeHub: (address) => setThisHostServeHub(store, h, address) });
  assert.throws(() => installServeAgent(host, 7420, { tailscale: true }), (error: unknown) => error instanceof Failure && /host label/.test(error.message));
  assert.deepEqual(tailscale.calls, [['status', '--json'], SERVE_STATUS]);
  assert.deepEqual(launchctl.calls, []);
  assert.equal(existsSync(serveAgentPlist(h)), false);
  assert.deepEqual(JSON.parse(readFileSync(settingsFile(h), 'utf8')), unlabelled);
  assert.deepEqual(store.hosts.list(), []);
});

test('serve install --tailscale refuses https 443 that forwards to the port of the server, which serves this Mac only, before it touches anything', (t) => {
  const tailscale = fakeTailscale({ serving: servingAt('http://127.0.0.1:7420') });
  const launchctl = fakeLaunchctl();
  const host = agentHost(t, launchctl, { tailscale, noteServeHub: hubRecord().noteServeHub });
  assert.throws(() => installServeAgent(host, 7420, { tailscale: true }), (error: unknown) => error instanceof Failure && error.message.includes('http://127.0.0.1:7420'));
  assert.deepEqual(tailscale.calls, [['status', '--json'], SERVE_STATUS]);
  assert.deepEqual(launchctl.calls, []);
  assert.equal(existsSync(settingsFile(host.home)), false);
});

test('serve install --tailscale refuses, before it touches anything, while another program listens on the hub port, or lsof cannot tell who does', (t) => {
  const foreign = (message: string): boolean => /another program/i.test(message) && message.includes('process 4343') && message.includes('"serve.hubPort"');
  const cases: [string, object | undefined, number, PortHolder, (message: string) => boolean][] = [
    ['another program on the port after that of the server', undefined, 7421, FOREIGN, foreign],
    ['another program on "serve.hubPort"', { serve: { hubPort: 7500 } }, 7500, FOREIGN, foreign],
    ['lsof cannot tell', undefined, 7421, LSOF_FAILED, (message) => message.includes('lsof: unknown service')],
  ];
  for (const [what, settings, hubPort, held, says] of cases) {
    const tailscale = fakeTailscale();
    const launchctl = fakeLaunchctl();
    const record = hubRecord();
    const holder = fakeHubPort([held]);
    const host = agentHost(t, launchctl, { tailscale, noteServeHub: record.noteServeHub, hubPortHolder: holder });
    if (settings !== undefined) writeFileSync(settingsFile(host.home), JSON.stringify(settings));
    const before = settingsText(host.home);
    assert.throws(
      () => installServeAgent(host, 7420, { tailscale: true }),
      (error: unknown) => error instanceof Failure && error.exitCode === 1 && error.message.includes(`127.0.0.1:${hubPort}`) && says(error.message),
      what,
    );
    assert.deepEqual(holder.asked, [hubPort], what);
    assert.deepEqual(tailscale.calls, [['status', '--json'], SERVE_STATUS], what);
    assert.deepEqual(launchctl.calls, [], what);
    assert.equal(existsSync(serveAgentPlist(host.home)), false, what);
    assert.equal(settingsText(host.home), before, what);
    assert.equal(record.address(), undefined, what);
  }
});

test('serve install --tailscale names the hub in the settings and starts the server first, and has Tailscale Serve forward https 443 only once the server holds the hub port', (t) => {
  const h = home(t);
  const log: string[] = [];
  const launchctl = fakeLaunchctl();
  const logged: Launchctl = (args) => {
    log.push(args[0] === 'bootstrap' ? `launchctl bootstrap, serve.hub ${readServeHub(h)?.name ?? 'unset'}` : `launchctl ${args[0]}`);
    return launchctl(args);
  };
  const tailscale = fakeTailscale({ log });
  const marked: Tailscale = (args) => {
    if (args[1] === '--bg') log.push(`forward noted: ${tailscaleServeTarget(h) ?? 'none'}`);
    return tailscale(args);
  };
  const record = hubRecord(log);
  const noteServeHub: ServeAgentHost['noteServeHub'] = (address) => {
    log.push(`forward noted: ${tailscaleServeTarget(h) ?? 'none'}, linkBase ${readLinkBase(h) ?? 'unset'}`);
    return record.noteServeHub(address);
  };
  const host = agentHost(t, logged, { home: h, tailscale: marked, noteServeHub, hubPortHolder: fakeHubPort([NOBODY, NOBODY, OURS], log) });
  installServeAgent(host, 7420, { tailscale: true });
  log.push(`linkBase ${readLinkBase(h) ?? 'unset'}`);
  assert.deepEqual(log, [
    'tailscale status --json',
    `tailscale ${SERVE_STATUS.join(' ')}`,
    'hub port 7421',
    'launchctl print',
    `launchctl bootstrap, serve.hub ${HUB_NAME}`,
    'hub port 7421',
    'hub port 7421',
    'forward noted: none',
    `tailscale ${SERVE_ARGS.join(' ')}`,
    `forward noted: ${OUR_TARGET}, linkBase unset`,
    `hub ${HUB}`,
    `linkBase ${HUB}`,
  ]);
  assert.equal(tailscaleServeTarget(h), OUR_TARGET);
  assert.equal(readLinkBase(h), HUB);
});

test('serve install --tailscale goes ahead while the ledger serve of this Mac holds the hub port, as on a rerun with the agent running, and restarts nothing', (t) => {
  const tailscale = fakeTailscale();
  const launchctl = fakeLaunchctl();
  const record = hubRecord();
  const host = agentHost(t, launchctl, { tailscale, noteServeHub: record.noteServeHub, hubPortHolder: fakeHubPort([NOBODY, OURS]) });
  installServeAgent(host, 7420, { tailscale: true });
  tailscale.calls.length = 0;
  launchctl.calls.length = 0;

  const holder = fakeHubPort([OURS]);
  const text = installServeAgent({ ...host, hubPortHolder: holder }, 7420, { tailscale: true });
  assert.deepEqual(holder.asked, [7421, 7421]);
  assert.deepEqual(launchctl.calls, [['print', SERVICE]]);
  assert.deepEqual(tailscale.calls, [['status', '--json'], SERVE_STATUS, SERVE_ARGS]);
  assert.equal(tailscaleServeTarget(host.home), OUR_TARGET);
  assert.equal(record.address(), HUB);
  assert.match(text, /nothing changed/i);
});

test('serve install --tailscale again restarts a loaded server that is not on the hub port, as after an install that stopped half way, though no setting changes', (t) => {
  const launchctl = fakeLaunchctl();
  const host = agentHost(t, launchctl, { tailscale: fakeTailscale(), noteServeHub: hubRecord().noteServeHub });
  installServeAgent(host, 7420, { tailscale: true });
  const settings = settingsText(host.home);
  launchctl.calls.length = 0;

  const text = installServeAgent({ ...host, hubPortHolder: fakeHubPort([NOBODY, OURS]) }, 7420, { tailscale: true });
  assert.deepEqual(launchctl.calls.map(([command]) => command), ['print', 'bootout', 'bootstrap']);
  assert.match(text, /Restarted ledger serve/);
  assert.equal(settingsText(host.home), settings);
});

test('serve install --tailscale sets serve.hub before launchd starts the server, and restarts a loaded one, so that the server listens on the hub port', (t) => {
  for (const loadedBefore of [false, true]) {
    const launchctl = fakeLaunchctl();
    const host = agentHost(t, launchctl, { tailscale: fakeTailscale(), noteServeHub: hubRecord().noteServeHub, hubPortHolder: fakeHubPort([NOBODY, OURS]) });
    if (loadedBefore) installServeAgent(host, 7420);
    launchctl.calls.length = 0;
    const hubAtStart: unknown[] = [];
    const watching: Launchctl = (args) => {
      if (args[0] === 'bootstrap') hubAtStart.push(readServeHub(host.home));
      return launchctl(args);
    };
    const text = installServeAgent({ ...host, launchctl: watching }, 7420, { tailscale: true });
    const what = loadedBefore ? 'loaded before' : 'not loaded before';
    assert.deepEqual(hubAtStart, [{ name: HUB_NAME, logins: [LOGIN] }], what);
    assert.deepEqual(launchctl.calls.map(([command]) => command), loadedBefore ? ['print', 'bootout', 'bootstrap'] : ['print', 'bootstrap'], what);
    if (loadedBefore) assert.match(text, /Restarted ledger serve/);
  }
});

test('serve install --tailscale moves the forward it set up to a changed "serve.hubPort" and restarts the server; uninstall turns that forward off', (t) => {
  const tailscale = fakeTailscale();
  const launchctl = fakeLaunchctl();
  const host = agentHost(t, launchctl, { tailscale, noteServeHub: hubRecord().noteServeHub });
  installServeAgent(host, 7420, { tailscale: true });
  const settings = JSON.parse(readFileSync(settingsFile(host.home), 'utf8')) as { serve: Record<string, unknown> };
  settings.serve.hubPort = 7500;
  writeFileSync(settingsFile(host.home), JSON.stringify(settings));
  tailscale.calls.length = 0;
  launchctl.calls.length = 0;

  installServeAgent({ ...host, hubPortHolder: fakeHubPort([NOBODY, OURS]) }, 7420, { tailscale: true });
  assert.deepEqual(tailscale.calls, [['status', '--json'], SERVE_STATUS, ['serve', '--bg', '--https=443', 'http://127.0.0.1:7500']]);
  assert.deepEqual(launchctl.calls, [
    ['print', SERVICE],
    ['bootout', SERVICE],
    ['bootstrap', `gui/${UID}`, serveAgentPlist(host.home)],
  ]);
  assert.equal(tailscaleServeTarget(host.home), 'http://127.0.0.1:7500');

  tailscale.calls.length = 0;
  uninstallServeAgent(host);
  assert.deepEqual(tailscale.calls, [SERVE_STATUS, SERVE_OFF]);
});

test('serve install --tailscale whose server does not hold the hub port in time fails naming the port and its holder, has Tailscale Serve forward nothing, and leaves the agent loaded', (t) => {
  const cases: [string, PortHolder, (message: string) => boolean][] = [
    ['another program', FOREIGN, (message) => message.includes('process 4343') && message.includes('"serve.hubPort"')],
    ['lsof cannot tell', LSOF_FAILED, (message) => message.includes('lsof: unknown service')],
    ['nobody', NOBODY, (message) => message.includes('within 5 seconds') && /ledger-serve\.log/.test(message)],
  ];
  for (const [what, held, says] of cases) {
    const tailscale = fakeTailscale();
    const launchctl = fakeLaunchctl();
    const record = hubRecord();
    const host = agentHost(t, launchctl, { tailscale, noteServeHub: record.noteServeHub, hubPortHolder: fakeHubPort([NOBODY, held]) });
    assert.throws(
      () => installServeAgent(host, 7420, { tailscale: true }),
      (error: unknown) => error instanceof Failure && error.exitCode === 1 && error.message.includes('127.0.0.1:7421') && says(error.message),
      what,
    );
    assert.deepEqual(tailscale.calls, [['status', '--json'], SERVE_STATUS], what);
    assert.equal(tailscaleServeTarget(host.home), undefined, what);
    assert.equal(record.address(), undefined, what);
    assert.equal(readLinkBase(host.home), undefined, what);
    assert.deepEqual(launchctl.calls.map(([command]) => command), ['print', 'bootstrap'], what);
  }
});

test('serve install --tailscale waits for the server on the hub port 5 seconds by the clock, which counts the time each ask takes too', (t) => {
  const waitWhileEachAskTakes = (askMs: number): { asks: number; waited: number } => {
    let now = 0;
    let asks = 0;
    const hubPortHolder = (): PortHolder => {
      asks += 1;
      now += askMs;
      return NOBODY;
    };
    const pause = (ms: number): void => {
      now += ms;
    };
    const host = agentHost(t, fakeLaunchctl(), { tailscale: fakeTailscale(), noteServeHub: hubRecord().noteServeHub, hubPortHolder, now: () => now, pause });
    assert.throws(() => installServeAgent(host, 7420, { tailscale: true }), (error: unknown) => error instanceof Failure && error.message.includes('within 5 seconds'));
    // The first ask is the check before any change, which ends before the wait starts.
    return { asks: asks - 1, waited: now - askMs };
  };
  const quick = waitWhileEachAskTakes(0);
  assert.ok(quick.waited >= 5_000 && quick.waited <= 5_250, `waited ${quick.waited} ms`);
  assert.ok(quick.asks > 1, `asked ${quick.asks} times`);
  const slow = waitWhileEachAskTakes(3_000);
  assert.ok(slow.asks <= 2, `asked ${slow.asks} times`);
  assert.ok(slow.waited <= 5_000 + 3_000 + 250, `waited ${slow.waited} ms`);
});

test('serve install --tailscale starts no ask at or after the 5 seconds, and does not count the server on the hub port from an ask that ends after them', (t) => {
  let now = 0;
  const starts: number[] = [];
  const hubPortHolder = (): PortHolder => {
    starts.push(now);
    if (starts.length === 1 || now < 4_750) return NOBODY;
    now += 300;
    return OURS;
  };
  const tailscale = fakeTailscale();
  const record = hubRecord();
  const host = agentHost(t, fakeLaunchctl(), { tailscale, noteServeHub: record.noteServeHub, hubPortHolder, now: () => now, pause: (ms) => (now += ms) });
  assert.throws(() => installServeAgent(host, 7420, { tailscale: true }), (error: unknown) => error instanceof Failure && error.message.includes('within 5 seconds'));
  assert.equal(starts.at(-1), 4_750, `asks started at ${starts.join(', ')} ms`);
  assert.deepEqual(tailscale.calls, [['status', '--json'], SERVE_STATUS]);
  assert.equal(tailscaleServeTarget(host.home), undefined);
  assert.equal(record.address(), undefined);

  const quiet: number[] = [];
  now = 0;
  const neverHeld = agentHost(t, fakeLaunchctl(), {
    tailscale: fakeTailscale(),
    noteServeHub: hubRecord().noteServeHub,
    hubPortHolder: () => (quiet.push(now), NOBODY),
    now: () => now,
    pause: (ms) => (now += ms),
  });
  assert.throws(() => installServeAgent(neverHeld, 7420, { tailscale: true }), Failure);
  assert.ok(quiet.every((start) => start < 5_000), `asks started at ${quiet.join(', ')} ms`);
});

test('serve install --tailscale that launchd cannot load has Tailscale Serve forward nothing', (t) => {
  const tailscale = fakeTailscale();
  const record = hubRecord();
  const holder = fakeHubPort([NOBODY]);
  const host = agentHost(t, fakeLaunchctl({ fails: 'bootstrap' }), { tailscale, noteServeHub: record.noteServeHub, hubPortHolder: holder });
  assert.throws(() => installServeAgent(host, 7420, { tailscale: true }), (error: unknown) => error instanceof Failure && error.message.includes('bootstrap failed'));
  assert.deepEqual(tailscale.calls, [['status', '--json'], SERVE_STATUS]);
  assert.deepEqual(holder.asked, [7421]);
  assert.equal(tailscaleServeTarget(host.home), undefined);
  assert.equal(record.address(), undefined);
  assert.equal(readLinkBase(host.home), undefined);
});

test('serve install --tailscale whose server does not come up on a moved hub port leaves the forward the install before set up, still noted, so that uninstall turns it off', (t) => {
  const tailscale = fakeTailscale();
  const host = agentHost(t, fakeLaunchctl(), { tailscale, noteServeHub: hubRecord().noteServeHub });
  installServeAgent(host, 7420, { tailscale: true });
  const settings = JSON.parse(readFileSync(settingsFile(host.home), 'utf8')) as { serve: Record<string, unknown> };
  settings.serve.hubPort = 7500;
  writeFileSync(settingsFile(host.home), JSON.stringify(settings));
  tailscale.calls.length = 0;

  assert.throws(() => installServeAgent({ ...host, hubPortHolder: fakeHubPort([NOBODY]) }, 7420, { tailscale: true }), (error: unknown) => error instanceof Failure && error.message.includes('127.0.0.1:7500'));
  assert.deepEqual(tailscale.calls, [['status', '--json'], SERVE_STATUS]);
  assert.equal(tailscaleServeTarget(host.home), OUR_TARGET);

  tailscale.calls.length = 0;
  uninstallServeAgent(host);
  assert.deepEqual(tailscale.calls, [SERVE_STATUS, SERVE_OFF]);
});

test('serve uninstall after install --tailscale removes the hub address from the host record, turns off only https 443, then boots the agent out; again it changes nothing', (t) => {
  const log: string[] = [];
  const tailscale = fakeTailscale({ log });
  const record = hubRecord(log);
  const launchctl = fakeLaunchctl();
  const logged: Launchctl = (args) => {
    log.push(`launchctl ${args[0]}`);
    return launchctl(args);
  };
  const host = agentHost(t, logged, { tailscale, noteServeHub: record.noteServeHub });
  installServeAgent(host, 7420, { tailscale: true });
  tailscale.calls.length = 0;
  log.length = 0;

  const text = uninstallServeAgent(host);
  assert.deepEqual(log, ['hub none', `tailscale ${SERVE_STATUS.join(' ')}`, `tailscale ${SERVE_OFF.join(' ')}`, 'launchctl print', 'launchctl bootout']);
  assert.equal(tailscaleServeSetUp(host.home), false);
  assert.match(text, /Tailscale Serve/);

  tailscale.calls.length = 0;
  assert.match(uninstallServeAgent(host), /nothing changed/i);
  assert.deepEqual(tailscale.calls, []);
});

test('serve uninstall that cannot turn off https 443 leaves the server running on the hub port, fails naming what to run, and a rerun stops it', (t) => {
  const tailscale = fakeTailscale();
  const record = hubRecord();
  const launchctl = fakeLaunchctl();
  const host = agentHost(t, launchctl, { tailscale, noteServeHub: record.noteServeHub });
  installServeAgent(host, 7420, { tailscale: true });
  tailscale.offFails = true;
  launchctl.calls.length = 0;

  assert.throws(
    () => uninstallServeAgent(host),
    (error: unknown) =>
      error instanceof Failure &&
      error.exitCode === 1 &&
      error.message.includes('could not reach tailscaled') &&
      error.message.includes('tailscale serve --https=443 off') &&
      error.message.includes('ledger serve uninstall again') &&
      /still runs/.test(error.message),
  );
  assert.deepEqual(launchctl.calls, []);
  assert.equal(existsSync(serveAgentPlist(host.home)), true);
  assert.equal(record.address(), undefined);
  assert.equal(tailscaleServeSetUp(host.home), true);

  tailscale.offFails = false;
  tailscale.calls.length = 0;
  assert.match(uninstallServeAgent(host), /Tailscale Serve/);
  assert.deepEqual(tailscale.calls, [SERVE_STATUS, SERVE_OFF]);
  assert.deepEqual(launchctl.calls, [['print', SERVICE], ['bootout', SERVICE]]);
  assert.equal(existsSync(serveAgentPlist(host.home)), false);
  assert.equal(tailscaleServeSetUp(host.home), false);
});

test('serve uninstall turns off no https 443 that no longer forwards to ledger serve, and forgets it set one up', (t) => {
  for (const serving of [{}, servingAt('http://127.0.0.1:3000')]) {
    const tailscale = fakeTailscale();
    const host = agentHost(t, fakeLaunchctl(), { tailscale, noteServeHub: hubRecord().noteServeHub });
    installServeAgent(host, 7420, { tailscale: true });
    const replaced = fakeTailscale({ serving });
    uninstallServeAgent({ ...host, tailscale: replaced });
    assert.deepEqual(replaced.calls, [SERVE_STATUS], JSON.stringify(serving));
    assert.equal(tailscaleServeSetUp(host.home), false, JSON.stringify(serving));
  }
});

/** The Serve config with https 443 of the hub name forwarding each path of `handlers` to its target. */
const servingHandlers = (handlers: Record<string, string>): Record<string, unknown> => ({
  TCP: { '443': { HTTPS: true } },
  Web: { [`${HUB_NAME}:443`]: { Handlers: Object.fromEntries(Object.entries(handlers).map(([at, target]) => [at, { Proxy: target }])) } },
});

test('serve uninstall whose forward shares https 443 with other routes leaves them all and the server running, and fails naming how to remove only its own', (t) => {
  const launchctl = fakeLaunchctl();
  const host = agentHost(t, launchctl, { tailscale: fakeTailscale(), noteServeHub: hubRecord().noteServeHub });
  installServeAgent(host, 7420, { tailscale: true });
  const mixed = fakeTailscale({ serving: servingHandlers({ '/': OUR_TARGET, '/grafana': 'http://127.0.0.1:3000' }) });
  launchctl.calls.length = 0;

  assert.throws(
    () => uninstallServeAgent({ ...host, tailscale: mixed }),
    (error: unknown) =>
      error instanceof Failure &&
      error.exitCode === 1 &&
      error.message.includes('/grafana → http://127.0.0.1:3000') &&
      error.message.includes('tailscale serve --https=443 --set-path=/ off') &&
      error.message.includes('ledger serve uninstall again') &&
      /still runs/.test(error.message),
  );
  assert.deepEqual(mixed.calls, [SERVE_STATUS]);
  assert.deepEqual(launchctl.calls, []);
  assert.equal(existsSync(serveAgentPlist(host.home)), true);
  assert.equal(tailscaleServeSetUp(host.home), true);
});

test('serve uninstall whose https 443 has only other routes left turns none off and stops the server', (t) => {
  const launchctl = fakeLaunchctl();
  const host = agentHost(t, launchctl, { tailscale: fakeTailscale(), noteServeHub: hubRecord().noteServeHub });
  installServeAgent(host, 7420, { tailscale: true });
  const others = fakeTailscale({ serving: servingHandlers({ '/': 'http://127.0.0.1:3000', '/grafana': 'http://127.0.0.1:3001' }) });
  launchctl.calls.length = 0;

  uninstallServeAgent({ ...host, tailscale: others });
  assert.deepEqual(others.calls, [SERVE_STATUS]);
  assert.deepEqual(launchctl.calls, [['print', SERVICE], ['bootout', SERVICE]]);
  assert.equal(existsSync(serveAgentPlist(host.home)), false);
  assert.equal(tailscaleServeSetUp(host.home), false);
});

test('serve uninstall after a plain install runs no tailscale', (t) => {
  const host = agentHost(t, fakeLaunchctl());
  installServeAgent(host, 7420);
  uninstallServeAgent(host);
});

test('serve status shows the https port of a hub that is not on 443', (t) => {
  const host = agentHost(t, fakeLaunchctl());
  installServeAgent(host, 7420);
  writeFileSync(settingsFile(host.home), JSON.stringify({ serve: { hub: { name: HUB_NAME, logins: [LOGIN], httpsPort: 8443 } } }));
  assert.match(serveAgentStatus(host), /^hub: mini\.tail1234\.ts\.net:8443 for /m);
});

test('serve status shows the hub name, its port and logins, and without a linkBase the hub address of the host record that has one', (t) => {
  const records: HostRecord[] = [{ host: 'mini-m4', claims: [], repos: {}, serveHub: HUB, writtenAt: '2026-12-03T10:00:00.000Z' }];
  const host = agentHost(t, fakeLaunchctl(), { hosts: { list: () => records } });
  const hubSettings = (fields: object = {}): void => writeFileSync(settingsFile(host.home), JSON.stringify({ serve: { hub: { name: HUB_NAME, logins: [LOGIN] }, ...fields } }));
  installServeAgent(host, 7420);
  hubSettings();
  const text = serveAgentStatus(host);
  assert.match(text, /^linkBase: https:\/\/mini\.tail1234\.ts\.net\b.*\bmini-m4\b/m);
  assert.match(text, /^hub: mini\.tail1234\.ts\.net\b.*\b7421\b/m);
  assert.match(text, /^hub: .*me@example\.com/m);

  hubSettings({ hubPort: 7500 });
  assert.match(serveAgentStatus(host), /^hub: .*\b7500\b/m);

  installServeAgent(host, 7600);
  hubSettings();
  assert.match(serveAgentStatus(host), /^hub: .*\b7601\b/m, 'the port after that of the installed agent');

  writeFileSync(settingsFile(host.home), JSON.stringify({ linkBase: 'http://localhost:7420', serve: { hub: { name: 'Mini', logins: [LOGIN] } } }));
  assert.match(serveAgentStatus(host), /^linkBase: http:\/\/localhost:7420$/m);
  assert.match(serveAgentStatus(host), /^hub: invalid — "serve\.hub\.name"/m);

  hubSettings();
  records.push({ host: 'office', claims: [], repos: {}, serveHub: 'https://office.tail1234.ts.net', writtenAt: '2026-12-03T10:00:00.000Z' });
  assert.match(serveAgentStatus(host), /^linkBase: invalid — .*(mini-m4.*office|office.*mini-m4)/m);
});

test('ledger serve install --help names --tailscale', async (t) => {
  const h = home(t);
  const { stdout } = await runInProcess(h, h, 'serve', 'install', '--help');
  assert.match(stdout, /--tailscale/);
  assert.match(stdout, /Tailscale Serve/);
});

// --- install --tailscale on another https port ---

const HUB_8443 = `${HUB}:8443`;
const T3_TARGET = 'http://127.0.0.1:3773';
const SERVE_ARGS_8443 = ['serve', '--bg', '--https=8443', OUR_TARGET];
const SERVE_OFF_8443 = ['serve', '--https=8443', 'off'];

/** The Serve config of the hub name forwarding, on each https port of `ports`, each of its paths to its target. */
const servingPorts = (ports: Record<string, Record<string, string>>): Record<string, unknown> => ({
  TCP: Object.fromEntries(Object.keys(ports).map((port) => [port, { HTTPS: true }])),
  Web: Object.fromEntries(
    Object.entries(ports).map(([port, handlers]) => [`${HUB_NAME}:${port}`, { Handlers: Object.fromEntries(Object.entries(handlers).map(([at, target]) => [at, { Proxy: target }])) }]),
  ),
});

/** T3 Code on https 443, as on the hub Mac this option is for. */
const T3_ON_443 = servingPorts({ 443: { '/': T3_TARGET } });

/**
 * A tailscale like fakeTailscale that keeps Serve per https port, starting at `routes`, with `extra` keys such as
 * AllowFunnel: serve --bg --https=<port> <target> forwards / of that port to the target, and serve --https=<port> off
 * turns off that port alone. `config` gives the Serve config it holds.
 */
function fakeTailscalePorts(routes: Record<string, Record<string, string>> = {}, extra: Record<string, unknown> = {}): Tailscale & { calls: string[][]; config: () => Record<string, unknown> } {
  const calls: string[][] = [];
  const held = new Map(Object.entries(routes));
  const config = (): Record<string, unknown> => ({ ...extra, ...servingPorts(Object.fromEntries(held)) });
  const tailscale: Tailscale = (args) => {
    calls.push([...args]);
    const command = args.join(' ');
    if (command === 'status --json') return { code: 0, stdout: JSON.stringify(STATUS), stderr: '' };
    if (command === SERVE_STATUS.join(' ')) return { code: 0, stdout: JSON.stringify(config()), stderr: '' };
    const off = /^serve --https=(\d+) off$/.exec(command);
    if (off !== null) {
      held.delete(off[1]);
      return { code: 0, stdout: '', stderr: '' };
    }
    const on = /^serve --bg --https=(\d+) (\S+)$/.exec(command);
    if (on !== null) {
      held.set(on[1], { '/': on[2] });
      return { code: 0, stdout: '', stderr: '' };
    }
    return assert.fail(`unexpected tailscale ${command}`);
  };
  return Object.assign(tailscale, { calls, config });
}

const storedHub = (h: string): Record<string, unknown> => (JSON.parse(readFileSync(settingsFile(h), 'utf8')) as { serve: { hub: Record<string, unknown> } }).serve.hub;

test('serve install --tailscale with an https port forwards that port, leaves 443 to another app, and names https://<name>:<port> as the hub address and linkBase', (t) => {
  const tailscale = fakeTailscalePorts({ 443: { '/': T3_TARGET } });
  const record = hubRecord();
  const host = agentHost(t, fakeLaunchctl(), { tailscale, noteServeHub: record.noteServeHub });
  const text = installServeAgent(host, 7420, { tailscale: true, httpsPort: 8443 });

  assert.deepEqual(tailscale.calls, [['status', '--json'], SERVE_STATUS, SERVE_ARGS_8443]);
  assert.deepEqual(tailscale.config(), servingPorts({ 443: { '/': T3_TARGET }, 8443: { '/': OUR_TARGET } }));
  assert.deepEqual(storedHub(host.home), { name: HUB_NAME, logins: [LOGIN], httpsPort: 8443 });
  assert.deepEqual(readServeHub(host.home), { name: HUB_NAME, logins: [LOGIN], httpsPort: 8443 });
  assert.equal(record.address(), HUB_8443);
  assert.equal(readLinkBase(host.home), HUB_8443);
  assert.ok(text.includes(HUB_8443), text);
});

test('serve install --tailscale with https port 443 stores no httpsPort, so serve.hub reads as before', (t) => {
  const host = agentHost(t, fakeLaunchctl(), { tailscale: fakeTailscalePorts(), noteServeHub: hubRecord().noteServeHub });
  installServeAgent(host, 7420, { tailscale: true, httpsPort: 443 });
  assert.deepEqual(storedHub(host.home), { name: HUB_NAME, logins: [LOGIN] });
  assert.equal(readLinkBase(host.home), HUB);
});

test('serve install --tailscale again without an https port keeps the one serve.hub stores', (t) => {
  const tailscale = fakeTailscalePorts({ 443: { '/': T3_TARGET } });
  const record = hubRecord();
  const host = agentHost(t, fakeLaunchctl(), { tailscale, noteServeHub: record.noteServeHub });
  installServeAgent(host, 7420, { tailscale: true, httpsPort: 8443 });
  tailscale.calls.length = 0;

  installServeAgent(host, 7420, { tailscale: true });
  assert.deepEqual(tailscale.calls, [['status', '--json'], SERVE_STATUS, SERVE_ARGS_8443]);
  assert.equal(readServeHub(host.home)?.httpsPort, 8443);
  assert.equal(record.address(), HUB_8443);
});

test('serve install --tailscale refuses Funnel on its https port, and goes ahead with Funnel on 443 alone', (t) => {
  const funnelOn = (port: number): Record<string, unknown> => ({ AllowFunnel: { [`${HUB_NAME}:${port}`]: true } });
  const tailscale = fakeTailscalePorts({}, funnelOn(8443));
  const launchctl = fakeLaunchctl();
  const host = agentHost(t, launchctl, { tailscale, noteServeHub: hubRecord().noteServeHub });
  assert.throws(
    () => installServeAgent(host, 7420, { tailscale: true, httpsPort: 8443 }),
    (error: unknown) => error instanceof Failure && /Funnel/.test(error.message) && error.message.includes('https 8443') && error.message.includes('tailscale funnel --https=8443 off'),
  );
  assert.deepEqual(tailscale.calls, [['status', '--json'], SERVE_STATUS]);
  assert.deepEqual(launchctl.calls, []);
  assert.equal(existsSync(settingsFile(host.home)), false);

  const on443 = fakeTailscalePorts({}, funnelOn(443));
  installServeAgent(agentHost(t, fakeLaunchctl(), { tailscale: on443, noteServeHub: hubRecord().noteServeHub }), 7420, { tailscale: true, httpsPort: 8443 });
  assert.deepEqual(on443.calls.at(-1), SERVE_ARGS_8443);
});

test('serve install --tailscale refuses its https port that forwards somewhere else, naming that port, before it touches anything', (t) => {
  const tailscale = fakeTailscalePorts({ 8443: { '/': 'http://127.0.0.1:3000' } });
  const launchctl = fakeLaunchctl();
  const record = hubRecord();
  const host = agentHost(t, launchctl, { tailscale, noteServeHub: record.noteServeHub });
  assert.throws(
    () => installServeAgent(host, 7420, { tailscale: true, httpsPort: 8443 }),
    (error: unknown) => error instanceof Failure && error.message.includes('http://127.0.0.1:3000') && error.message.includes('https 8443') && error.message.includes('tailscale serve --https=8443 off'),
  );
  assert.deepEqual(tailscale.calls, [['status', '--json'], SERVE_STATUS]);
  assert.deepEqual(launchctl.calls, []);
  assert.equal(existsSync(settingsFile(host.home)), false);
  assert.equal(record.address(), undefined);
});

test('serve install --tailscale refuses another https port while the forward of an earlier install is on, before it touches anything, until uninstall', (t) => {
  for (const [first, second] of [
    [443, 8443],
    [8443, 443],
  ]) {
    const what = `${first} then ${second}`;
    const tailscale = fakeTailscalePorts();
    const launchctl = fakeLaunchctl();
    const record = hubRecord();
    const host = agentHost(t, launchctl, { tailscale, noteServeHub: record.noteServeHub });
    installServeAgent(host, 7420, { tailscale: true, httpsPort: first });
    const before = settingsText(host.home);
    const address = record.address();
    tailscale.calls.length = 0;
    launchctl.calls.length = 0;

    assert.throws(
      () => installServeAgent(host, 7420, { tailscale: true, httpsPort: second }),
      (error: unknown) => error instanceof Failure && error.message.includes('ledger serve uninstall') && error.message.includes(`https ${first}`) && error.message.includes(`https ${second}`),
      what,
    );
    assert.deepEqual(tailscale.calls, [], what);
    assert.deepEqual(launchctl.calls, [], what);
    assert.equal(settingsText(host.home), before, what);
    assert.equal(record.address(), address, what);

    uninstallServeAgent(host);
    installServeAgent(host, 7420, { tailscale: true, httpsPort: second });
    assert.deepEqual(tailscale.calls.at(-1), ['serve', '--bg', `--https=${second}`, OUR_TARGET], what);
  }
});

test('serve uninstall after install --tailscale on another https port turns off that port only, and leaves 443 to the other app', (t) => {
  const tailscale = fakeTailscalePorts({ 443: { '/': T3_TARGET } });
  const record = hubRecord();
  const host = agentHost(t, fakeLaunchctl(), { tailscale, noteServeHub: record.noteServeHub });
  installServeAgent(host, 7420, { tailscale: true, httpsPort: 8443 });
  tailscale.calls.length = 0;

  const text = uninstallServeAgent(host);
  assert.deepEqual(tailscale.calls, [SERVE_STATUS, SERVE_OFF_8443]);
  assert.deepEqual(tailscale.config(), T3_ON_443);
  assert.ok(text.includes('https 8443'), text);
  assert.equal(record.address(), undefined);
  assert.equal(tailscaleServeSetUp(host.home), false);
});

test('serve uninstall whose forward shares its https port with other routes names how to remove only its own on that port', (t) => {
  const host = agentHost(t, fakeLaunchctl(), { tailscale: fakeTailscalePorts(), noteServeHub: hubRecord().noteServeHub });
  installServeAgent(host, 7420, { tailscale: true, httpsPort: 8443 });
  const mixed = fakeTailscalePorts({ 8443: { '/': OUR_TARGET, '/grafana': 'http://127.0.0.1:3000' } });
  assert.throws(
    () => uninstallServeAgent({ ...host, tailscale: mixed }),
    (error: unknown) => error instanceof Failure && error.message.includes('tailscale serve --https=8443 --set-path=/ off') && error.message.includes('https 8443') && !error.message.includes('https 443'),
  );
  assert.deepEqual(mixed.calls, [SERVE_STATUS]);
});

const serveSettings = (h: string): Record<string, unknown> => (JSON.parse(readFileSync(settingsFile(h), 'utf8')) as { serve: Record<string, unknown> }).serve;

function editServe(h: string, change: (serve: Record<string, unknown>) => void): void {
  const settings = JSON.parse(readFileSync(settingsFile(h), 'utf8')) as { serve: Record<string, unknown> };
  change(settings.serve);
  writeFileSync(settingsFile(h), JSON.stringify(settings));
}

test('serve install --tailscale notes the https port it turned on beside the forward, only when it is not 443, and uninstall forgets both', (t) => {
  const host = agentHost(t, fakeLaunchctl(), { tailscale: fakeTailscalePorts(), noteServeHub: hubRecord().noteServeHub });
  installServeAgent(host, 7420, { tailscale: true, httpsPort: 8443 });
  assert.equal(serveSettings(host.home).tailscaleServe, OUR_TARGET);
  assert.equal(serveSettings(host.home).tailscaleServePort, 8443);
  uninstallServeAgent(host);
  assert.equal('tailscaleServe' in serveSettings(host.home), false);
  assert.equal('tailscaleServePort' in serveSettings(host.home), false);

  installServeAgent(host, 7420, { tailscale: true, httpsPort: 443 });
  assert.equal(serveSettings(host.home).tailscaleServe, OUR_TARGET);
  assert.equal('tailscaleServePort' in serveSettings(host.home), false);
});

test('serve uninstall turns off the https port install noted, not the one serve.hub says after a hand edit', (t) => {
  const tailscale = fakeTailscalePorts({ 443: { '/': T3_TARGET } });
  const host = agentHost(t, fakeLaunchctl(), { tailscale, noteServeHub: hubRecord().noteServeHub });
  installServeAgent(host, 7420, { tailscale: true, httpsPort: 8443 });
  editServe(host.home, (serve) => ((serve.hub as Record<string, unknown>).httpsPort = 9443));
  tailscale.calls.length = 0;

  uninstallServeAgent(host);
  assert.deepEqual(tailscale.calls, [SERVE_STATUS, SERVE_OFF_8443]);
  assert.deepEqual(tailscale.config(), T3_ON_443);
});

test('serve uninstall turns off the noted https port and succeeds while serve.hub is invalid', (t) => {
  const tailscale = fakeTailscalePorts();
  const launchctl = fakeLaunchctl();
  const host = agentHost(t, launchctl, { tailscale, noteServeHub: hubRecord().noteServeHub });
  installServeAgent(host, 7420, { tailscale: true, httpsPort: 8443 });
  editServe(host.home, (serve) => (serve.hub = { name: 'Mini', logins: [] }));
  tailscale.calls.length = 0;
  launchctl.calls.length = 0;

  assert.match(uninstallServeAgent(host), /https 8443/);
  assert.deepEqual(tailscale.calls, [SERVE_STATUS, SERVE_OFF_8443]);
  assert.deepEqual(launchctl.calls, [['print', SERVICE], ['bootout', SERVICE]]);
  assert.equal(tailscaleServeSetUp(host.home), false);
});

test('serve uninstall of a forward noted with no https port, as before the option, turns off 443', (t) => {
  const tailscale = fakeTailscalePorts({ 443: { '/': OUR_TARGET } });
  const host = agentHost(t, fakeLaunchctl(), { tailscale });
  writeFileSync(settingsFile(host.home), JSON.stringify({ serve: { hub: { name: HUB_NAME, logins: [LOGIN], httpsPort: 8443 }, tailscaleServe: OUR_TARGET } }));

  uninstallServeAgent(host);
  assert.deepEqual(tailscale.calls, [SERVE_STATUS, SERVE_OFF]);
  assert.equal(tailscaleServeSetUp(host.home), false);
});

test('serve uninstall fails on a noted https port that is no port, naming the setting, and changes nothing', (t) => {
  const tailscale = fakeTailscalePorts({ 8443: { '/': OUR_TARGET } });
  const record = hubRecord();
  const host = agentHost(t, fakeLaunchctl(), { tailscale, noteServeHub: record.noteServeHub });
  record.noteServeHub(HUB_8443);
  for (const port of [0, 65_536, '8443', 443.5]) {
    writeFileSync(settingsFile(host.home), JSON.stringify({ serve: { tailscaleServe: OUR_TARGET, tailscaleServePort: port } }));
    assert.throws(
      () => uninstallServeAgent(host),
      (error: unknown) => error instanceof Failure && error.message.includes('"serve.tailscaleServePort"') && error.message.includes('~/.claude/ledger-settings.json'),
      JSON.stringify(port),
    );
    assert.deepEqual(tailscale.calls, [], JSON.stringify(port));
    assert.equal(record.address(), HUB_8443, JSON.stringify(port));
  }
});

test('serve install --tailscale compares the https port it is asked for with the noted one, not with serve.hub', (t) => {
  const tailscale = fakeTailscalePorts();
  const host = agentHost(t, fakeLaunchctl(), { tailscale, noteServeHub: hubRecord().noteServeHub });
  installServeAgent(host, 7420, { tailscale: true, httpsPort: 8443 });
  editServe(host.home, (serve) => ((serve.hub as Record<string, unknown>).httpsPort = 9443));
  tailscale.calls.length = 0;

  installServeAgent(host, 7420, { tailscale: true, httpsPort: 8443 });
  assert.deepEqual(tailscale.calls.at(-1), SERVE_ARGS_8443);
  assert.throws(() => installServeAgent(host, 7420, { tailscale: true, httpsPort: 9443 }), (error: unknown) => error instanceof Failure && error.message.includes('https 8443') && error.message.includes('ledger serve uninstall'));
});

test('serve install --tailscale on another https port replaces a linkBase that is the address of this hub on its old port, and says from what to what', (t) => {
  for (const [first, second, from, to] of [
    [443, 8443, HUB, HUB_8443],
    [8443, 443, HUB_8443, HUB],
    [9443, 8443, `${HUB}:9443`, HUB_8443],
  ] as const) {
    const what = `${first} then ${second}`;
    const record = hubRecord();
    const host = agentHost(t, fakeLaunchctl(), { tailscale: fakeTailscalePorts(), noteServeHub: record.noteServeHub });
    installServeAgent(host, 7420, { tailscale: true, httpsPort: first });
    assert.equal(readLinkBase(host.home), from, what);
    uninstallServeAgent(host);

    const text = installServeAgent(host, 7420, { tailscale: true, httpsPort: second });
    assert.equal(readLinkBase(host.home), to, what);
    assert.ok(text.includes(`Changed "linkBase" in ~/.claude/ledger-settings.json from ${from} to ${to}`), `${what}: ${text}`);
    assert.equal(record.address(), to, what);
  }
});

test('serve install --tailscale keeps a linkBase that is not this hub on https, and plain install keeps the address of this hub', (t) => {
  for (const linkBase of ['http://localhost:7420', 'https://other.tail1234.ts.net', 'https://other.tail1234.ts.net:8443', `http://${HUB_NAME}`, `${HUB}.evil.example`, `${HUB}/tasks`]) {
    const host = agentHost(t, fakeLaunchctl(), { tailscale: fakeTailscalePorts(), noteServeHub: hubRecord().noteServeHub });
    writeFileSync(settingsFile(host.home), JSON.stringify({ linkBase }));
    const text = installServeAgent(host, 7420, { tailscale: true, httpsPort: 8443 });
    assert.equal(readLinkBase(host.home), linkBase, linkBase);
    assert.doesNotMatch(text, /linkBase/, linkBase);
  }
  const plain = agentHost(t, fakeLaunchctl());
  writeFileSync(settingsFile(plain.home), JSON.stringify({ linkBase: HUB_8443 }));
  installServeAgent(plain, 7420);
  assert.equal(readLinkBase(plain.home), HUB_8443);
});

test('ledger serve install refuses an --https-port that is no whole number from 1 to 65535, or comes without --tailscale, before it touches anything', async (t) => {
  const h = home(t);
  for (const port of ['abc', '0', '70000', '8443.5', '-1']) {
    const ran = await runInProcess(h, h, 'serve', 'install', '--tailscale', `--https-port=${port}`);
    assert.equal(ran.status, 2, ran.stderr);
    assert.match(ran.stderr, /--https-port takes a whole number from 1 to 65535/, port);
  }
  const alone = await runInProcess(h, h, 'serve', 'install', '--https-port', '8443');
  assert.equal(alone.status, 2, alone.stderr);
  assert.match(alone.stderr, /--https-port needs --tailscale/);
  assert.equal(existsSync(path.join(h, 'Library')), false);
  assert.equal(existsSync(settingsFile(h)), false);
});

test('ledger serve install --help names --https-port', async (t) => {
  const h = home(t);
  const { stdout } = await runInProcess(h, h, 'serve', 'install', '--help');
  assert.match(stdout, /--https-port <n>/);
});
