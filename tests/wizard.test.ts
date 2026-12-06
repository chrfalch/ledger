import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { ALL_AGENTS, CODEX_AGENTS, DeployError, MODELS, parseDeployArguments, shouldRunWizard } from '../tools/deploy.js';
import { answersToArgs, detectedComponents, detectEnvironment, missingReasons, type Components } from '../tools/wizard.js';

const allModels = MODELS.split(',');
const allOn: Components = { codex: true, argent: true, t3: true, antigravity: true, stacks: true, githooks: true, mods: true };
const nothingFound = { codex: false, argent: false, t3: false, antigravity: false, stacks: false, claude: false };

/** Sets each variable, or unsets it for undefined, and puts it back after the test. */
function setEnv(t: TestContext, values: Record<string, string | undefined>): void {
  const apply = (entries: Record<string, string | undefined>): void => {
    for (const [key, value] of Object.entries(entries)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  const saved = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  t.after(() => apply(saved));
  apply(values);
}

function deployAnswers(components: Partial<Components> = {}, agents?: string[], models = allModels, t3Detected = true) {
  const selected = { ...allOn, ...components };
  const implied = ALL_AGENTS.filter((agent) => !(!selected.codex && CODEX_AGENTS.includes(agent)) && !(!selected.argent && agent === 'ui-runner'));
  return { action: 'deploy' as const, components: selected, t3Detected, agents: agents ?? implied, models };
}

test('wizard runs only with no arguments and a terminal on both stdin and stdout', () => {
  assert.equal(shouldRunWizard([], true, true), true);
  assert.equal(shouldRunWizard([], false, true), false);
  assert.equal(shouldRunWizard([], true, false), false);
  assert.equal(shouldRunWizard([], undefined, undefined), false);
  assert.equal(shouldRunWizard(['--dry-run'], true, true), false);
});

test('default deploy answers map to no flags', () => {
  assert.deepEqual(answersToArgs(deployAnswers()), []);
});

test('each component turned off maps to its --no flag', () => {
  assert.deepEqual(answersToArgs(deployAnswers({ codex: false })), ['--no-codex']);
  assert.deepEqual(answersToArgs(deployAnswers({ argent: false })), ['--no-argent']);
  assert.deepEqual(answersToArgs(deployAnswers({ antigravity: false })), ['--no-antigravity']);
  assert.deepEqual(answersToArgs(deployAnswers({ stacks: false })), ['--no-stacks']);
  assert.deepEqual(answersToArgs(deployAnswers({ githooks: false })), ['--no-githooks']);
  assert.deepEqual(
    answersToArgs(deployAnswers({ codex: false, argent: false, stacks: false, githooks: false })),
    ['--no-codex', '--no-argent', '--no-stacks', '--no-githooks'],
  );
});

test('T3 Code maps to a flag only where the answer differs from what deploy finds itself', () => {
  assert.deepEqual(answersToArgs(deployAnswers({ t3: true }, undefined, allModels, true)), []);
  assert.deepEqual(answersToArgs(deployAnswers({ t3: false }, undefined, allModels, false)), []);
  assert.deepEqual(answersToArgs(deployAnswers({ t3: false }, undefined, allModels, true)), ['--no-t3']);
  assert.deepEqual(answersToArgs(deployAnswers({ t3: true }, undefined, allModels, false)), ['--t3']);
  assert.deepEqual(parseDeployArguments(['--t3']).options, { t3: true });
  assert.deepEqual(parseDeployArguments(['--no-t3']).options, { noT3: true });
});

test('turning off the mods component maps to --no-mods, which deploy accepts', () => {
  const args = answersToArgs(deployAnswers({ mods: false }));
  assert.deepEqual(args, ['--no-mods']);
  assert.deepEqual(parseDeployArguments(args).options, { noMods: true });
});

test('--agents appears only when the selection differs from the set the flags imply', () => {
  assert.deepEqual(answersToArgs(deployAnswers({}, [...ALL_AGENTS])), []);
  assert.deepEqual(
    answersToArgs(deployAnswers({ codex: false }, [...ALL_AGENTS])),
    ['--no-codex', '--agents', ALL_AGENTS.join(',')],
  );
  assert.deepEqual(
    answersToArgs(deployAnswers({ argent: false }, [...ALL_AGENTS])),
    ['--no-argent', '--agents', ALL_AGENTS.join(',')],
  );
});

test('--agents and --models keep the order of the source lists', () => {
  assert.deepEqual(answersToArgs(deployAnswers({}, ['reviewer', 'runner', 'researcher'])), ['--agents', 'researcher,runner,reviewer']);
  assert.deepEqual(
    answersToArgs(deployAnswers({}, undefined, ['opus-5.5', 'gpt-6-luna'])),
    ['--models', 'gpt-6-luna,opus-5.5'],
  );
});

test('--models lists selected Codex models in canonical order', () => {
  assert.deepEqual(
    answersToArgs(deployAnswers({}, undefined, ['gpt-6.2-sol', 'gpt-6-luna'])),
    ['--models', 'gpt-6-luna,gpt-6.2-sol'],
  );
});

test('force and the preview add --force and --dry-run', () => {
  assert.deepEqual(answersToArgs({ ...deployAnswers(), force: true }), ['--force']);
  assert.deepEqual(answersToArgs({ ...deployAnswers(), dryRun: true }), ['--dry-run']);
  assert.deepEqual(
    answersToArgs({ ...deployAnswers({ stacks: false }, ['runner']), dryRun: true }),
    ['--no-stacks', '--agents', 'runner', '--dry-run'],
  );
});

test('revert maps to --revert, plus --dry-run for the preview', () => {
  assert.deepEqual(answersToArgs({ action: 'revert' }), ['--revert']);
  assert.deepEqual(answersToArgs({ action: 'revert', dryRun: true }), ['--revert', '--dry-run']);
});

test('every component combination parses and never requires Codex', () => {
  for (let mask = 0; mask < 16; mask++) {
    const args = answersToArgs(deployAnswers({ codex: !(mask & 1), argent: !(mask & 2), stacks: !(mask & 4), githooks: !(mask & 8) }));
    assert.ok(!args.includes('--codex'), args.join(' '));
    assert.ok(!args.includes('--agents'), args.join(' '));
    assert.doesNotThrow(() => parseDeployArguments(args));
  }
});

test('environment detection reports nothing found instead of throwing', (t) => {
  const home = mkdtempSync(path.join(tmpdir(), 'ledger-wizard-'));
  const saved = { HOME: process.env.HOME, PATH: process.env.PATH };
  t.after(() => {
    Object.assign(process.env, saved);
    rmSync(home, { recursive: true, force: true });
  });
  process.env.HOME = home;
  process.env.PATH = '';
  setEnv(t, { T3CODE_HOME: undefined });
  assert.deepEqual(detectEnvironment(), { ...nothingFound, hooksPath: '' });

  mkdirSync(path.join(home, '.codex'));
  writeFileSync(path.join(home, '.codex/config.toml'), '');
  assert.equal(detectEnvironment().codex, true);

  mkdirSync(path.join(home, '.t3/tools/antigravity-acp'), { recursive: true });
  assert.equal(detectEnvironment().antigravity, true);
  assert.equal(detectEnvironment().t3, true);
});

test('the T3 Code component is found by T3CODE_HOME alone, and ticked as found', (t) => {
  const home = mkdtempSync(path.join(tmpdir(), 'ledger-wizard-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  setEnv(t, { HOME: home, T3CODE_HOME: undefined });
  assert.equal(detectEnvironment().t3, false);
  process.env.T3CODE_HOME = path.join(home, 'elsewhere');
  assert.equal(detectEnvironment().t3, true);

  assert.equal(detectedComponents({ ...nothingFound, t3: true, hooksPath: '' }).t3, true);
  assert.equal(detectedComponents({ ...nothingFound, hooksPath: '' }).t3, false);
});

test('Antigravity is found in the T3CODE_HOME folder, with no ~/.t3', (t) => {
  const home = mkdtempSync(path.join(tmpdir(), 'ledger-wizard-'));
  const t3Home = mkdtempSync(path.join(tmpdir(), 'ledger-wizard-t3-'));
  t.after(() => {
    rmSync(home, { recursive: true, force: true });
    rmSync(t3Home, { recursive: true, force: true });
  });
  mkdirSync(path.join(t3Home, 'tools/antigravity-acp'), { recursive: true });
  setEnv(t, { HOME: home, T3CODE_HOME: t3Home });

  assert.equal(detectEnvironment().antigravity, true);
});

test('Antigravity not found names the folder it looked in: under T3CODE_HOME when set, else under ~/.t3', (t) => {
  const t3Home = path.join(tmpdir(), 'elsewhere-t3');
  setEnv(t, { T3CODE_HOME: t3Home });
  const env = detectEnvironment();
  const named = missingReasons(env).antigravity;
  assert.ok(named.includes(path.join(t3Home, 'tools/antigravity-acp')), named);
  assert.ok(!named.includes('~/.t3'), named);

  process.env.T3CODE_HOME = path.join(tmpdir(), 'changed-since-detection');
  assert.equal(missingReasons(env).antigravity, named);
  assert.ok(missingReasons({ ...nothingFound, hooksPath: '' }).antigravity.includes('~/.t3/tools/antigravity-acp'));
});

test('the git hook guard counts as detected when core.hooksPath names its directory in any spelling', (t) => {
  const home = mkdtempSync(path.join(tmpdir(), 'ledger-wizard-'));
  const saved = process.env.HOME;
  t.after(() => {
    process.env.HOME = saved;
    rmSync(home, { recursive: true, force: true });
  });
  process.env.HOME = home;
  const guard = (hooksPath: string) => detectedComponents({ ...nothingFound, hooksPath }).githooks;

  assert.equal(guard(''), true);
  assert.equal(guard(path.join(home, '.config/git/hooks')), true);
  assert.equal(guard(path.join(home, '.config/git/hooks/')), true);
  assert.equal(guard('~/.config/git/hooks'), true);
  assert.equal(guard('~/.config/git/hooks/'), true);
  assert.equal(guard(path.join(home, '.config/git/../git/hooks')), true);
  assert.equal(guard('~/.config/git'), false);
  assert.equal(guard('/elsewhere/hooks'), false);
  assert.equal(guard('.githooks'), false);
});

test('a relative core.hooksPath never counts as the guard, even from the home directory', (t) => {
  // realpath, because a tmpdir under /var reads back from process.cwd() as /private/var.
  const home = realpathSync(mkdtempSync(path.join(tmpdir(), 'ledger-wizard-')));
  const saved = { HOME: process.env.HOME, cwd: process.cwd() };
  t.after(() => {
    process.chdir(saved.cwd);
    process.env.HOME = saved.HOME;
    rmSync(home, { recursive: true, force: true });
  });
  process.env.HOME = home;
  process.chdir(home);
  const guard = (hooksPath: string) => detectedComponents({ ...nothingFound, hooksPath }).githooks;

  assert.equal(guard('.config/git/hooks'), false);
  assert.equal(guard('./.config/git/hooks/'), false);
});

test('detected components pass the other findings through', () => {
  assert.deepEqual(
    detectedComponents({ codex: true, argent: false, t3: true, antigravity: true, stacks: true, claude: true, hooksPath: '/elsewhere/hooks' }),
    { codex: true, argent: false, t3: true, antigravity: true, stacks: true, githooks: false, mods: true },
  );
});

test('--migrate parses alone and with --dry-run', () => {
  assert.deepEqual(parseDeployArguments(['--migrate']).options, { migrate: true });
  assert.deepEqual(parseDeployArguments(['--migrate', '--dry-run']).options, { migrate: true, dry: true });
  assert.deepEqual(parseDeployArguments(['--dry-run', '--migrate']).options, { migrate: true, dry: true });
});

test('--migrate refuses every flag that shapes a deploy of files, and names it', () => {
  for (const flag of [['--revert'], ['--force'], ['--t3'], ['--no-t3'], ['--no-argent'], ['--no-antigravity'], ['--no-stacks'], ['--no-githooks'], ['--no-codex'], ['--no-mods'], ['--codex'], ['--agents', 'runner'], ['--agents=runner'], ['--models', 'opus-5.5']]) {
    for (const args of [['--migrate', ...flag], [...flag, '--migrate']]) {
      assert.throws(
        () => parseDeployArguments(args),
        (error: unknown) => error instanceof DeployError && error.message.includes('--migrate') && error.message.includes(flag[0].split('=')[0]),
        args.join(' '),
      );
    }
  }
});

test('migrate maps to --migrate, plus --dry-run for a preview', () => {
  assert.deepEqual(answersToArgs({ action: 'migrate' }), ['--migrate']);
  assert.deepEqual(answersToArgs({ action: 'migrate', dryRun: true }), ['--migrate', '--dry-run']);
});

test('--agents and --models refuse a flag in place of their value', () => {
  for (const flag of ['--agents', '--models']) {
    for (const args of [[flag, '--migrate'], [flag, '--dry-run'], [flag, '-h'], [flag]]) {
      assert.throws(
        () => parseDeployArguments(args),
        (error: unknown) => error instanceof DeployError && error.message === `${flag} needs a comma-separated list`,
        args.join(' '),
      );
    }
  }
});
