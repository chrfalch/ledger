import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { parseAccountUsage } from '../tools/ledger/accounts.js';
import { freshHome, REPO } from './helpers.js';

const pathBash = (process.env.PATH ?? '').split(path.delimiter)
  .map((directory) => path.join(directory, 'bash')).find((file) => existsSync(file));
assert.ok(pathBash, 'bash must be available on PATH');
const shells = [...new Set(['/bin/bash', pathBash].filter(existsSync).map((file) => realpathSync(file)))];

for (const shell of shells) {
  describe(shell, () => {

    function statusline(home: string, input: unknown, configDir?: string) {
      const { CLAUDE_CONFIG_DIR: _, ...inherited } = process.env;
      const result = spawnSync(shell, [path.join(REPO, 'hooks/statusline.sh')], {
        cwd: home,
        env: { ...inherited, HOME: home, GIT_CONFIG_GLOBAL: path.join(home, '.gitconfig'), GIT_CONFIG_NOSYSTEM: '1', ...(configDir === undefined ? {} : { CLAUDE_CONFIG_DIR: configDir }) },
        input: JSON.stringify(input), encoding: 'utf8',
      });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stderr, '');
      return result.stdout;
    }

    for (const limits of [undefined, {}, { five_hour: null, seven_day: null }, { five_hour: { used_percentage: 85.2, resets_at: 2000000000 }, seven_day: { used_percentage: 65.8, resets_at: 2000100000 } }]) {
      test(`status line preserves output and snapshots only populated limits: ${JSON.stringify(limits)}`, (t) => {
        const home = freshHome(t);
        const before = Math.floor(Date.now() / 1000);
        const output = statusline(home, { workspace: { current_dir: `${home}/project` }, model: { display_name: 'Opus' }, rate_limits: limits });
        const populated = Boolean(limits?.five_hour);
        assert.equal(output, `\x1b[0;34m~/project\x1b[0m [\x1b[0;36mOpus\x1b[0m${populated ? ' | session:85% week:66%' : ''}]`);
        const file = path.join(home, '.claude/state/usage-snapshot.json');
        assert.equal(existsSync(file), populated);
        assert.equal(existsSync(path.join(home, '.claude/state/rate-limits.json')), false);
        if (populated) {
          const snapshot = JSON.parse(readFileSync(file, 'utf8'));
          assert.deepEqual(snapshot.five_hour, limits?.five_hour);
          assert.deepEqual(snapshot.seven_day, limits?.seven_day);
          assert.ok(snapshot.captured_at >= before && snapshot.captured_at <= Math.floor(Date.now() / 1000));
          assert.deepEqual(readdirSync(path.dirname(file)), ['usage-snapshot.json']);
        }
      });
    }

    test('status line preserves branch, cwd fallback and a single window', (t) => {
      const home = freshHome(t);
      const git = spawnSync('git', ['init', '--quiet', '--initial-branch=sample'], { cwd: home, env: { ...process.env, HOME: home, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(home, '.gitconfig') } });
      assert.equal(git.status, 0);
      assert.equal(statusline(home, { cwd: '/project', rate_limits: { seven_day: { used_percentage: 20, resets_at: 2000000000 } } }), '\x1b[0;34m/project\x1b[0m \x1b[0;32msample\x1b[0m [\x1b[0;36m\x1b[0m week:20%]');
      assert.equal(JSON.parse(readFileSync(path.join(home, '.claude/state/usage-snapshot.json'), 'utf8')).five_hour, null);
    });

    // With stdin closed, bash gives the pipe of a $(cat) descriptor 0, and a cat that holds both ends never sees the end.
    test('status line ends when stdin is closed', async (t) => {
      const home = freshHome(t);
      // A process group of its own, so that a status line that hangs leaves no process behind: its cat outlives its shell.
      const child = spawn(shell, ['-c', 'exec "$@" <&-', 'closed', shell, path.join(REPO, 'hooks/statusline.sh')], {
        cwd: home, detached: true, stdio: 'ignore', env: { ...process.env, HOME: home, GIT_CONFIG_GLOBAL: path.join(home, '.gitconfig'), GIT_CONFIG_NOSYSTEM: '1' },
      });
      let hung = false;
      const limit = setTimeout(() => {
        hung = true;
        process.kill(-child.pid!, 'SIGKILL');
      }, 10_000);
      const [code] = await once(child, 'exit');
      clearTimeout(limit);
      assert.deepEqual({ hung, code }, { hung: false, code: 0 });
    });

    /** A fake ~/.claude/bin/ledger that notes its arguments and runs `script`. */
    function fakeLedger(home: string, script: string): string {
      const bin = path.join(home, '.claude/bin');
      mkdirSync(bin, { recursive: true });
      writeFileSync(path.join(bin, 'ledger'), `#!/bin/sh\nprintf '%s\\n' "$@" > "$HOME/ledger-args"\n${script}\n`, { mode: 0o755 });
      return path.join(home, 'ledger-args');
    }

    test('D28: status line shows the task and stage that ledger statusline prints for the raw cwd, after the branch', (t) => {
      const home = freshHome(t);
      assert.equal(spawnSync('git', ['init', '--quiet', '--initial-branch=sample'], { cwd: home, env: { ...process.env, HOME: home, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(home, '.gitconfig') } }).status, 0);
      const args = fakeLedger(home, "printf 'fix-login · build\\n'");
      const output = statusline(home, { workspace: { current_dir: `${home}/project` }, model: { display_name: 'Opus' } });
      assert.equal(output, '\x1b[0;34m~/project\x1b[0m \x1b[0;32msample\x1b[0m \x1b[0;35mfix-login · build\x1b[0m [\x1b[0;36mOpus\x1b[0m]');
      assert.equal(readFileSync(args, 'utf8'), `statusline\n${home}/project\n`);
    });

    for (const [name, script] of [['prints nothing', 'exit 0'], ['fails', "echo 'broken' >&2; exit 1"]]) {
      test(`D28: status line is unchanged when ledger statusline ${name}`, (t) => {
        const home = freshHome(t);
        fakeLedger(home, script);
        assert.equal(statusline(home, { cwd: '/project', model: { display_name: 'Opus' } }), '\x1b[0;34m/project\x1b[0m [\x1b[0;36mOpus\x1b[0m]');
      });
    }

    test('D28: status line runs no npm ci when ledger has no installed dependencies, and shows no task', (t) => {
      const home = freshHome(t);
      const repo = path.join(home, 'ledger-repo');
      mkdirSync(path.join(repo, 'bin'), { recursive: true });
      for (const file of ['package.json', 'bin/package.json', 'bin/ledger']) writeFileSync(path.join(repo, file), readFileSync(path.join(REPO, file)), { mode: 0o755 });
      mkdirSync(path.join(home, '.claude/bin'), { recursive: true });
      symlinkSync(path.join(repo, 'bin/ledger'), path.join(home, '.claude/bin/ledger'));
      const stubs = path.join(home, 'npm-stub');
      mkdirSync(stubs);
      writeFileSync(path.join(stubs, 'npm'), `#!/bin/sh\ntouch '${path.join(home, 'npm-ran')}'\n`, { mode: 0o755 });
      const result = spawnSync(shell, [path.join(REPO, 'hooks/statusline.sh')], {
        cwd: home, env: { ...process.env, HOME: home, PATH: `${stubs}${path.delimiter}${process.env.PATH ?? ''}`, GIT_CONFIG_GLOBAL: path.join(home, '.gitconfig'), GIT_CONFIG_NOSYSTEM: '1' },
        input: JSON.stringify({ cwd: '/project', model: { display_name: 'Opus' } }), encoding: 'utf8',
      });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, '\x1b[0;34m/project\x1b[0m [\x1b[0;36mOpus\x1b[0m]');
      assert.equal(existsSync(path.join(home, 'npm-ran')), false, 'npm ran for the status line');
    });

    test('snapshot failure does not affect status line output', (t) => {
      const home = freshHome(t);
      writeFileSync(path.join(home, '.claude/state'), 'blocked');
      assert.equal(statusline(home, { cwd: '/project', rate_limits: { five_hour: { used_percentage: 85, resets_at: 2000000000 } } }), '\x1b[0;34m/project\x1b[0m [\x1b[0;36m\x1b[0m | session:85%]');
    });

    test('missing limits preserve the previous snapshot', (t) => {
      const home = freshHome(t);
      mkdirSync(path.join(home, '.claude/state'));
      const file = path.join(home, '.claude/state/usage-snapshot.json');
      writeFileSync(file, '{"captured_at":123}');
      statusline(home, {});
      assert.equal(readFileSync(file, 'utf8'), '{"captured_at":123}');
    });

    const oldCommand = "input=$(cat); dir=$(echo \"$input\" | jq -r '.workspace.current_dir // .cwd // \"\"'); dir=\"${dir/#$HOME/~}\"; model=$(echo \"$input\" | jq -r '.model.display_name // \"\"'); sess=$(echo \"$input\" | jq -r '.rate_limits.five_hour.used_percentage // empty'); week=$(echo \"$input\" | jq -r '.rate_limits.seven_day.used_percentage // empty'); sess_seg=\"\"; [ -n \"$sess\" ] && sess_seg=\" | session:$(printf '%.0f' \"$sess\")%\"; week_seg=\"\"; [ -n \"$week\" ] && week_seg=\" week:$(printf '%.0f' \"$week\")%\"; branch=\"\"; if git rev-parse --is-inside-work-tree >/dev/null 2>&1; then branch=$(git branch --show-current 2>/dev/null); fi; branch_seg=\"\"; [ -n \"$branch\" ] && branch_seg=\" \\033[0;32m${branch}\\033[0m\"; printf '%b' \"\\033[0;34m${dir}\\033[0m${branch_seg} [\\033[0;36m${model}\\033[0m${sess_seg}${week_seg}]\"";

    for (const scenario of ['under HOME', 'outside HOME', 'with rate_limits', 'without rate_limits', 'git branch']) {
      test(`byte equality with the old inline status line: ${scenario}`, { skip: !existsSync('/bin/bash') }, (t) => {
        const home = freshHome(t);
        const env = { ...process.env, HOME: home, GIT_CONFIG_GLOBAL: path.join(home, '.gitconfig'), GIT_CONFIG_NOSYSTEM: '1' };
        if (scenario === 'git branch') {
          assert.equal(spawnSync('git', ['init', '--quiet', '--initial-branch=sample'], { cwd: home, env }).status, 0);
        }
        const input = {
          workspace: { current_dir: scenario === 'outside HOME' ? '/outside/project' : `${home}/project` },
          model: { display_name: 'Opus' },
          ...(scenario === 'with rate_limits' ? { rate_limits: { five_hour: { used_percentage: 85.2 }, seven_day: { used_percentage: 65.8 } } } : {}),
        };
        const old = spawnSync('/bin/bash', ['-c', oldCommand], { cwd: home, env, input: JSON.stringify(input) });
        assert.equal(old.status, 0, old.stderr.toString());
        assert.deepEqual(Buffer.from(statusline(home, input)), old.stdout);
      });
    }

    test('snapshot write leaves no temporary files and preserves rate-limits.json bytes', (t) => {
      const home = freshHome(t);
      const state = path.join(home, '.claude/state');
      mkdirSync(state);
      const existing = Buffer.from('  {"sentinel": true}\n');
      writeFileSync(path.join(state, 'rate-limits.json'), existing);
      statusline(home, { rate_limits: { five_hour: { used_percentage: 85, resets_at: 2000000000 } } });
      assert.deepEqual(readFileSync(path.join(state, 'rate-limits.json')), existing);
      assert.deepEqual(readdirSync(state).sort(), ['rate-limits.json', 'usage-snapshot.json']);
    });

    describe('fallback writer of the account usage file', () => {
      const soon = Math.floor(Date.now() / 1000);
      const fiveHour = { used_percentage: 42, resets_at: soon + 3600 };
      const sevenDay = { used_percentage: 61, resets_at: soon + 3 * 86400 };
      const input = { cwd: '/project', model: { display_name: 'Opus' }, rate_limits: { five_hour: fiveHour, seven_day: sevenDay } };
      const shown = '\x1b[0;34m/project\x1b[0m [\x1b[0;36mOpus\x1b[0m | session:42% week:61%]';

      const usageFile = (home: string) => path.join(home, '.claude/state/account-usage.json');
      const settings = (home: string, value: unknown) =>
        writeFileSync(path.join(home, '.claude/ledger-settings.json'), typeof value === 'string' ? value : JSON.stringify(value));
      const withAccounts = (accounts: unknown) => ({ dispatch: { accounts } });
      const readJson = (file: string): unknown => JSON.parse(readFileSync(file, 'utf8'));

      /** Runs the status line, checks that its output and snapshot are as without the writer, and returns the time span of the run. */
      function run(home: string, configDir?: string, given: unknown = input, expected = shown) {
        const before = new Date(Math.floor(Date.now() / 1000) * 1000);
        assert.equal(statusline(home, given, configDir), expected);
        const after = new Date();
        const snapshot = readJson(path.join(home, '.claude/state/usage-snapshot.json')) as Record<string, unknown>;
        assert.deepEqual(Object.keys(snapshot), ['captured_at', 'five_hour', 'seven_day']);
        const limits = (given as { rate_limits: Record<string, unknown> }).rate_limits;
        assert.deepEqual(snapshot.five_hour, limits.five_hour ?? null);
        assert.deepEqual(snapshot.seven_day, limits.seven_day ?? null);
        return { before, after };
      }

      function assertEntry(entry: unknown, span: { before: Date; after: Date }, windows: Record<string, unknown>) {
        const { writtenAt, ...rest } = entry as { writtenAt: unknown };
        assert.equal(typeof writtenAt, 'string');
        assert.match(writtenAt as string, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
        const time = new Date(writtenAt as string);
        assert.ok(time >= span.before && time <= span.after, `${writtenAt as string} is outside the run`);
        assert.deepEqual(rest, windows);
      }

      const configDirCases: [string, string, (home: string) => string | undefined][] = [
        ['a ~ path, with CLAUDE_CONFIG_DIR ending in a slash', '~/.claude-work', (home) => `${home}/.claude-work/`],
        ['an absolute path ending in a slash', '<home>/.claude-work/', (home) => `${home}/.claude-work`],
        ['~/.claude, with CLAUDE_CONFIG_DIR unset', '~/.claude', () => undefined],
        ['~/.claude, with CLAUDE_CONFIG_DIR empty', '~/.claude/', () => ''],
      ];
      for (const [name, setting, configDir] of configDirCases) {
        test(`writes the readings under the instance id whose configDirs entry is ${name}`, (t) => {
          const home = freshHome(t);
          settings(home, withAccounts({ pool: ['claude-work', 'claude-home'], configDirs: { 'claude-home': '~/.claude-home', 'claude-work': setting.replace('<home>', home) } }));
          const span = run(home, configDir(home));
          const written = readJson(usageFile(home)) as { accounts: Record<string, unknown> };
          assert.deepEqual(Object.keys(written), ['accounts']);
          assert.deepEqual(Object.keys(written.accounts), ['claude-work']);
          assertEntry(written.accounts['claude-work'], span, { five_hour: fiveHour, seven_day: sevenDay });
          assert.deepEqual(readdirSync(path.dirname(usageFile(home))).sort(), ['account-usage.json', 'usage-snapshot.json']);
        });
      }

      test('the written file parses with parseAccountUsage to the readings of the account', (t) => {
        const home = freshHome(t);
        settings(home, withAccounts({ configDirs: { 'claude-work': '~/.claude-work' } }));
        run(home, `${home}/.claude-work`);
        const usage = parseAccountUsage(readJson(usageFile(home)), new Date());
        assert.deepEqual([...usage.keys()], ['claude-work']);
        assert.deepEqual(usage.get('claude-work'), {
          fiveHour: { usedPercentage: 42, resetsAt: new Date(fiveHour.resets_at * 1000) },
          sevenDay: { usedPercentage: 61, resetsAt: new Date(sevenDay.resets_at * 1000) },
        });
      });

      test('a merge keeps the other accounts and the top-level writtenAt, and replaces the entry of the account', (t) => {
        const home = freshHome(t);
        settings(home, withAccounts({ configDirs: { 'claude-work': '~/.claude-work' } }));
        mkdirSync(path.join(home, '.claude/state'));
        const other = { five_hour: { used_percentage: 10, resets_at: soon + 600 }, extra: true };
        writeFileSync(usageFile(home), JSON.stringify({ writtenAt: '2026-12-15T09:00:00Z', source: 'tracker', accounts: { 'claude-home': other, 'claude-work': { writtenAt: '2020-01-01T00:00:00Z', seven_day: { used_percentage: 99, resets_at: 1 }, note: 'old' } } }));
        const span = run(home, `${home}/.claude-work`);
        const { accounts, ...top } = readJson(usageFile(home)) as { accounts: Record<string, unknown> };
        assert.deepEqual(top, { writtenAt: '2026-12-15T09:00:00Z', source: 'tracker' });
        assert.deepEqual(Object.keys(accounts).sort(), ['claude-home', 'claude-work']);
        assert.deepEqual(accounts['claude-home'], other);
        assertEntry(accounts['claude-work'], span, { five_hour: fiveHour, seven_day: sevenDay });
      });

      for (const [name, content] of [['missing', undefined], ['not JSON', '{"accounts": {'], ['empty', ''], ['an array', '[]'], ['two JSON values', '{"accounts": {}} {"accounts": {}}'], ['without accounts', '{"writtenAt": "2026-12-15T09:00:00Z"}'], ['with accounts that are no object', '{"writtenAt": "2026-12-15T09:00:00Z", "accounts": []}']] as const) {
        test(`a usage file that is ${name} is started afresh, with no top-level writtenAt`, (t) => {
          const home = freshHome(t);
          settings(home, withAccounts({ configDirs: { 'claude-work': '~/.claude-work' } }));
          if (content !== undefined) {
            mkdirSync(path.join(home, '.claude/state'));
            writeFileSync(usageFile(home), content);
          }
          const span = run(home, `${home}/.claude-work`);
          const written = readJson(usageFile(home)) as { accounts: Record<string, unknown> };
          assert.deepEqual(Object.keys(written), ['accounts']);
          assert.deepEqual(Object.keys(written.accounts), ['claude-work']);
          assertEntry(written.accounts['claude-work'], span, { five_hour: fiveHour, seven_day: sevenDay });
        });
      }

      for (const [name, limits, expected, windows] of [
        ['null', { five_hour: null, seven_day: sevenDay }, '\x1b[0;34m/project\x1b[0m [\x1b[0;36mOpus\x1b[0m week:61%]', { seven_day: sevenDay }],
        ['missing', { five_hour: fiveHour }, '\x1b[0;34m/project\x1b[0m [\x1b[0;36mOpus\x1b[0m | session:42%]', { five_hour: fiveHour }],
      ] as const) {
        test(`a window that is ${name} in the input is left out of the entry`, (t) => {
          const home = freshHome(t);
          settings(home, withAccounts({ configDirs: { 'claude-work': '~/.claude-work' } }));
          const span = run(home, `${home}/.claude-work`, { ...input, rate_limits: limits }, expected);
          assertEntry((readJson(usageFile(home)) as { accounts: Record<string, unknown> }).accounts['claude-work'], span, windows);
        });
      }

      test('every instance id whose configDirs entry is the config dir gets the readings', (t) => {
        const home = freshHome(t);
        settings(home, withAccounts({ configDirs: { 'claude-a': '~/.claude-work', 'claude-other': '~/.claude-other', 'claude-b': `${home}/.claude-work/` } }));
        const span = run(home, `${home}/.claude-work`);
        const { accounts } = readJson(usageFile(home)) as { accounts: Record<string, unknown> };
        assert.deepEqual(Object.keys(accounts).sort(), ['claude-a', 'claude-b']);
        for (const id of ['claude-a', 'claude-b']) assertEntry(accounts[id], span, { five_hour: fiveHour, seven_day: sevenDay });
      });

      for (const [name, setting, file] of [['under ~', '~/usage/accounts.json', 'usage/accounts.json'], ['absolute', '<home>/elsewhere/accounts.json', 'elsewhere/accounts.json']] as const) {
        test(`writes to a usageFile that is ${name}, and leaves the default one alone`, (t) => {
          const home = freshHome(t);
          settings(home, withAccounts({ usageFile: setting.replace('<home>', home), configDirs: { 'claude-work': '~/.claude-work' } }));
          const span = run(home, `${home}/.claude-work`);
          assertEntry((readJson(path.join(home, file)) as { accounts: Record<string, unknown> }).accounts['claude-work'], span, { five_hour: fiveHour, seven_day: sevenDay });
          assert.deepEqual(readdirSync(path.dirname(path.join(home, file))), [path.basename(file)]);
          assert.equal(existsSync(usageFile(home)), false);
        });
      }

      const nothingCases: [string, unknown, string?][] = [
        ['there is no settings file', undefined],
        ['the settings file is not JSON', '{"dispatch": '],
        ['the settings are no object', '[]'],
        ['there is no dispatch.accounts', { dispatch: { model: 'opus' } }],
        ['there are no configDirs', withAccounts({ pool: ['claude-work', 'claude-home'] })],
        ['no configDirs entry names the config dir', withAccounts({ configDirs: { 'claude-home': '~/.claude-home', 'claude-work': '~/.claude-work-2' } })],
        ['configDirs is no object', withAccounts({ configDirs: ['~/.claude-work'] })],
        ['a configDirs entry is no string', withAccounts({ configDirs: { 'claude-work': '~/.claude-work', 'claude-home': 7 } })],
        ['a configDirs key is no instance id', withAccounts({ configDirs: { 'claude-work': '~/.claude-work', '1bad': '~/.claude-bad' } })],
        ['usageFile is relative', withAccounts({ usageFile: 'usage.json', configDirs: { 'claude-work': '~/.claude-work' } }), 'usage.json'],
        ['usageFile is no string', withAccounts({ usageFile: 3, configDirs: { 'claude-work': '~/.claude-work' } })],
      ];
      for (const [name, value, stray] of nothingCases) {
        test(`writes no usage file when ${name}`, (t) => {
          const home = freshHome(t);
          if (value !== undefined) settings(home, value);
          run(home, `${home}/.claude-work`);
          assert.deepEqual(readdirSync(path.join(home, '.claude/state')), ['usage-snapshot.json']);
          if (stray !== undefined) assert.equal(existsSync(path.join(home, stray)), false);
        });
      }

      /** The names in `folder` and every folder below it, as paths relative to `folder`. */
      const tree = (folder: string): string[] => readdirSync(folder, { recursive: true, encoding: 'utf8' }).sort();

      for (const [name, setting, folder] of [['ends in a slash', '~/.claude/state/', '.claude/state'], ['names an existing folder', '~/usage', 'usage']] as const) {
        test(`writes nothing when usageFile ${name}`, (t) => {
          const home = freshHome(t);
          mkdirSync(path.join(home, 'usage'));
          settings(home, withAccounts({ usageFile: setting, configDirs: { 'claude-work': '~/.claude-work' } }));
          const before = tree(home).filter((name) => !name.startsWith('.claude/state'));
          for (let refresh = 0; refresh < 2; refresh++) run(home, `${home}/.claude-work`);
          assert.deepEqual(tree(home), [...before, '.claude/state', '.claude/state/usage-snapshot.json'].sort());
          assert.equal(statSync(path.join(home, folder)).isDirectory(), true);
        });
      }

      test('writes nothing when the usage file is a symlink, as its owner is the tracker', (t) => {
        const home = freshHome(t);
        settings(home, withAccounts({ configDirs: { 'claude-work': '~/.claude-work' } }));
        mkdirSync(path.join(home, 'tracker'));
        writeFileSync(path.join(home, 'tracker/usage.json'), '{"accounts":{}}');
        mkdirSync(path.join(home, '.claude/state'));
        symlinkSync(path.join(home, 'tracker/usage.json'), usageFile(home));
        run(home, `${home}/.claude-work`);
        assert.equal(readlinkSync(usageFile(home)), path.join(home, 'tracker/usage.json'));
        assert.equal(readFileSync(path.join(home, 'tracker/usage.json'), 'utf8'), '{"accounts":{}}');
        assert.deepEqual(readdirSync(path.join(home, '.claude/state')).sort(), ['account-usage.json', 'usage-snapshot.json']);
        assert.deepEqual(readdirSync(path.join(home, 'tracker')), ['usage.json']);
      });

      test('writes into a folder that is a symlink, and keeps the symlink', (t) => {
        const home = freshHome(t);
        mkdirSync(path.join(home, 'real'));
        symlinkSync(path.join(home, 'real'), path.join(home, 'linked'));
        settings(home, withAccounts({ usageFile: '~/linked/accounts.json', configDirs: { 'claude-work': '~/.claude-work' } }));
        const span = run(home, `${home}/.claude-work`);
        assert.equal(lstatSync(path.join(home, 'linked')).isSymbolicLink(), true);
        assert.deepEqual(readdirSync(path.join(home, 'real')), ['accounts.json']);
        assertEntry((readJson(path.join(home, 'real/accounts.json')) as { accounts: Record<string, unknown> }).accounts['claude-work'], span, { five_hour: fiveHour, seven_day: sevenDay });
      });

      for (const [umask, mode] of [[0o022, 0o644], [0o027, 0o640]] as const) {
        test(`the usage file gets the mode of a new file under umask ${umask.toString(8).padStart(3, '0')}`, (t) => {
          const home = freshHome(t);
          settings(home, withAccounts({ configDirs: { 'claude-work': '~/.claude-work' } }));
          const previous = process.umask(umask);
          try {
            run(home, `${home}/.claude-work`);
          } finally {
            process.umask(previous);
          }
          assert.equal(statSync(usageFile(home)).mode & 0o777, mode);
        });
      }

      test('writes no usage file without rate limits, and leaves an existing one alone', (t) => {
        const home = freshHome(t);
        settings(home, withAccounts({ configDirs: { 'claude-work': '~/.claude-work' } }));
        mkdirSync(path.join(home, '.claude/state'));
        writeFileSync(usageFile(home), '{"accounts":{}}');
        assert.equal(statusline(home, { cwd: '/project', model: { display_name: 'Opus' }, rate_limits: { five_hour: null } }, `${home}/.claude-work`), '\x1b[0;34m/project\x1b[0m [\x1b[0;36mOpus\x1b[0m]');
        assert.equal(readFileSync(usageFile(home), 'utf8'), '{"accounts":{}}');
        assert.deepEqual(readdirSync(path.join(home, '.claude/state')), ['account-usage.json']);
      });

      test('a usage file that cannot be written leaves the output, the snapshot and the exit status as they are', (t) => {
        const home = freshHome(t);
        writeFileSync(path.join(home, 'blocked'), 'a file, not a folder');
        settings(home, withAccounts({ usageFile: '~/blocked/accounts.json', configDirs: { 'claude-work': '~/.claude-work' } }));
        run(home, `${home}/.claude-work`);
        assert.equal(readFileSync(path.join(home, 'blocked'), 'utf8'), 'a file, not a folder');
        assert.deepEqual(readdirSync(path.join(home, '.claude/state')), ['usage-snapshot.json']);
      });
    });
  });
}
