import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { Failure } from '../tools/ledger/failure.js';
import { installServeAgent, serveAgentPlist, serveAgentStatus, uninstallServeAgent, type Launchctl, type ServeAgentHost } from '../tools/ledger/serve-agent.js';
import { readLinkBase, settingsFile } from '../tools/ledger/settings.js';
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

function agentHost(t: TestContext, launchctl: Launchctl, overrides: Partial<ServeAgentHost> = {}): ServeAgentHost {
  return { home: home(t), uid: UID, platform: 'darwin', launchctl, pause: () => {}, path: '/opt/homebrew/bin:/usr/bin:/bin', ledgerRepo: '/repo', ...overrides };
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
