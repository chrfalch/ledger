import assert from 'node:assert/strict';
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import { deployHere } from './deploy-here.js';
import { freshHome, REPO, snapshot } from './helpers.js';
import { markdownNames, rulesIn, ruleHashes, t3TextIn } from './deploy-shared.js';

test('a rule file of your own that the manifest does not name is asked about, refused without a terminal, and backed up with --force', (t) => {
  const home = freshHome(t);
  const rules = path.join(home, '.claude', 'rules');
  mkdirSync(rules);
  const own = path.join(rules, '10-operating-model.md');
  writeFileSync(own, 'MINE\n');
  const foreign = path.join(rules, '20-writing.md');
  writeFileSync(path.join(home, 'my-writing.md'), 'FOREIGN\n');
  symlinkSync(path.join(home, 'my-writing.md'), foreign);

  const dry = deployHere(home, '--dry-run');
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /^REPLACE\s+~\/\.claude\/rules\/10-operating-model\.md\s+\(a file of your own: deploy would ask, then back it up\)$/m);
  assert.match(dry.stdout, /^REPLACE\s+~\/\.claude\/rules\/20-writing\.md\s+\(a file of your own: deploy would ask, then back it up\)$/m);

  const refused = deployHere(home);
  assert.equal(refused.status, 6, refused.stderr);
  assert.match(refused.stderr, /10-operating-model\.md is a file of your own, not a symlink[^]*--force/);
  assert.equal(readFileSync(own, 'utf8'), 'MINE\n');

  const forced = deployHere(home, '--force');
  assert.equal(forced.status, 0, forced.stderr);
  assert.ok(lstatSync(own).isFile() && readFileSync(own, 'utf8') !== 'MINE\n', 'the rule is replaced by the generated copy');
  assert.ok(lstatSync(foreign).isFile(), 'the foreign link is replaced by the generated copy');
  const backups = path.join(home, '.claude', 'backups');
  const saved = (name: string): string[] => readdirSync(backups)
    .map((deployment) => path.join(backups, deployment, '.claude', 'rules', name))
    .filter((file) => lstatSync(file, { throwIfNoEntry: false }) !== undefined);
  assert.deepEqual(saved('10-operating-model.md').map((file) => readFileSync(file, 'utf8')), ['MINE\n']);
  assert.deepEqual(saved('20-writing.md').map((file) => readlinkSync(file)), [path.join(home, 'my-writing.md')]);
  assert.equal(readFileSync(path.join(home, 'my-writing.md'), 'utf8'), 'FOREIGN\n', 'the link target is left alone');
});

test('a refusal over a rule file of your own leaves no other rule copied', (t) => {
  const home = freshHome(t);
  const rules = path.join(home, '.claude', 'rules');
  mkdirSync(rules);
  const last = markdownNames(path.join(REPO, 'rules')).at(-1) ?? '';
  writeFileSync(path.join(rules, last), 'MINE\n');

  const refused = deployHere(home);
  assert.equal(refused.status, 6, refused.stderr);
  assert.deepEqual(rulesIn(home), [last]);
  assert.equal(readFileSync(path.join(rules, last), 'utf8'), 'MINE\n');
});

test('a refusal over a file of your own outside the rules writes nothing, and the deploy after it is cleared goes through', (t) => {
  for (const own of ['.claude/ledger.template.md', '.config/git/hooks/post-rewrite']) {
    const home = freshHome(t);
    const file = path.join(home, own);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, 'MINE\n');
    symlinkSync(path.join(REPO, 'ledger.template.md'), path.join(home, '.claude', 'CLAUDE.md'));
    const before = snapshot(home);

    const refused = deployHere(home);
    assert.equal(refused.status, 6, refused.stderr);
    assert.ok(refused.stderr.includes(`~/${own} is a file of your own`), refused.stderr);
    assert.deepEqual(snapshot(home), before, `a refusal over ~/${own} writes nothing`);

    unlinkSync(file);
    const deployed = deployHere(home);
    assert.equal(deployed.status, 0, `after clearing ~/${own}: ${deployed.stderr}`);
    assert.deepEqual(rulesIn(home), markdownNames(path.join(REPO, 'rules')));
  }
});

test('deploy replaces the rule symlinks of an older plain deploy with files, and leaves the repository sources alone', (t) => {
  const home = freshHome(t);
  const rules = path.join(home, '.claude', 'rules');
  mkdirSync(rules);
  const linked = markdownNames(path.join(REPO, 'rules')).map((name) => {
    symlinkSync(path.join(REPO, 'rules', name), path.join(rules, name));
    return path.join(rules, name);
  });
  writeFileSync(path.join(home, '.claude', '.ledger-manifest'), `${linked.join('\n')}\n`);
  const before = ruleHashes();

  const dry = deployHere(home, '--dry-run');
  assert.equal(dry.status, 0, dry.stderr);
  assert.doesNotMatch(dry.stdout, /^REPLACE/m);

  const result = deployHere(home);
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /\[y\/N\]/);
  assert.deepEqual(ruleHashes(), before, 'deploy does not write through the old links into the repo');
  assert.deepEqual(linked.filter((file) => !lstatSync(file).isFile()), []);
  assert.deepEqual(t3TextIn(home), []);
});

/** Each file a `backed up` line of deploy names, as printed, mapped to the file it says it saved it to. */
function backedUp(home: string, stdout: string): Record<string, string> {
  return Object.fromEntries([...stdout.matchAll(/^backed up (\S+) to ~(\S+)/gm)].map(([, file, saved]) => [file, `${home}${saved}`]));
}

/** The names of the rule files in every deploy backup folder of this HOME. */
function rulesBackedUp(home: string): string[] {
  const backups = path.join(home, '.claude', 'backups');
  return existsSync(backups) ? readdirSync(backups).flatMap((folder) => markdownNames(path.join(backups, folder, '.claude', 'rules'))) : [];
}

test('deploy backs up a rule copy edited since it wrote it, says where, then replaces it, and --dry-run names it and writes nothing', (t) => {
  const home = freshHome(t);
  assert.equal(deployHere(home).status, 0);
  const rule = path.join(home, '.claude', 'rules', '20-writing.md');
  const generated = readFileSync(rule, 'utf8');
  const edited = `${generated}A line of my own.\n`;
  writeFileSync(rule, edited);
  const before = snapshot(home);

  // --models changes the routing rule, which is no edit: only the rule edited by hand may be backed up.
  const dry = deployHere(home, '--dry-run', '--models', 'opus-5.5');
  assert.equal(dry.status, 0, dry.stderr);
  assert.deepEqual(dry.stdout.split('\n').filter((line) => line.startsWith('REPLACE')), [
    'REPLACE  ~/.claude/rules/20-writing.md   (it may hold edits of your own: deploy would back it up)',
  ]);
  assert.deepEqual(snapshot(home), before, '--dry-run writes nothing');

  const deployed = deployHere(home, '--models', 'opus-5.5');
  assert.equal(deployed.status, 0, deployed.stderr);
  const saved = backedUp(home, deployed.stdout);
  assert.deepEqual(Object.keys(saved), ['~/.claude/rules/20-writing.md'], deployed.stdout);
  assert.match(saved['~/.claude/rules/20-writing.md'], /\/\.claude\/backups\/deploy-[^/]+\/\.claude\/rules\/20-writing\.md$/);
  assert.equal(readFileSync(saved['~/.claude/rules/20-writing.md'], 'utf8'), edited);
  assert.deepEqual(rulesBackedUp(home), ['20-writing.md']);
  assert.equal(readFileSync(rule, 'utf8'), generated, 'the edited copy is replaced');
});

test('with a manifest from before rule hashes, deploy backs up a rule copy only where it differs from the copy it writes, and never a link', (t) => {
  const home = freshHome(t);
  assert.equal(deployHere(home).status, 0);
  rmSync(path.join(home, '.claude', '.ledger-manifest.sha256'), { force: true });
  const rules = path.join(home, '.claude', 'rules');
  unlinkSync(path.join(rules, '10-operating-model.md'));
  symlinkSync(path.join(REPO, 'rules', '10-operating-model.md'), path.join(rules, '10-operating-model.md'));
  writeFileSync(path.join(rules, '20-writing.md'), 'MY OWN WRITING RULES\n');

  const deployed = deployHere(home);
  assert.equal(deployed.status, 0, deployed.stderr);
  assert.deepEqual(Object.keys(backedUp(home, deployed.stdout)), ['~/.claude/rules/20-writing.md'], deployed.stdout);
  assert.deepEqual(rulesBackedUp(home), ['20-writing.md']);
});

test('--revert after a deploy that backed up an edited rule copy removes the manifest and its rule hashes, and puts the edited copy back', (t) => {
  const home = freshHome(t);
  assert.equal(deployHere(home).status, 0);
  const rule = path.join(home, '.claude', 'rules', '20-writing.md');
  writeFileSync(rule, 'MY OWN WRITING RULES\n');
  assert.equal(deployHere(home).status, 0);

  const reverted = deployHere(home, '--revert');
  assert.equal(reverted.status, 0, reverted.stderr);
  assert.deepEqual(readdirSync(path.join(home, '.claude')).filter((name) => name.startsWith('.ledger-manifest')), []);
  assert.deepEqual(rulesIn(home), ['20-writing.md']);
  assert.equal(readFileSync(rule, 'utf8'), 'MY OWN WRITING RULES\n');
});

test('--revert after --force replaced a rule link of your own puts the link back with the same target', (t) => {
  const home = freshHome(t);
  const rules = path.join(home, '.claude', 'rules');
  mkdirSync(rules);
  const mine = path.join(home, 'my-writing.md');
  writeFileSync(mine, 'FOREIGN\n');
  const link = path.join(rules, '20-writing.md');
  symlinkSync(mine, link);

  const forced = deployHere(home, '--force');
  assert.equal(forced.status, 0, forced.stderr);
  assert.ok(!lstatSync(link).isSymbolicLink());

  const reverted = deployHere(home, '--revert');
  assert.equal(reverted.status, 0, reverted.stderr);
  assert.match(reverted.stdout, /^restored ~\/\.claude\/rules\/20-writing\.md$/m);
  assert.ok(lstatSync(link).isSymbolicLink(), 'the link of your own is back as a link');
  assert.equal(readlinkSync(link), mine);
  assert.equal(readFileSync(mine, 'utf8'), 'FOREIGN\n');
});

test('--revert skips a backed-up file whose place is now a folder, restores the rest, and fails naming it', (t) => {
  const home = freshHome(t);
  const rules = path.join(home, '.claude', 'rules');
  mkdirSync(rules);
  const mine = path.join(home, 'my-writing.md');
  writeFileSync(mine, 'FOREIGN\n');
  const link = path.join(rules, '20-writing.md');
  symlinkSync(mine, link);
  const own = path.join(rules, '10-operating-model.md');
  writeFileSync(own, 'MINE\n');
  const forced = deployHere(home, '--force');
  assert.equal(forced.status, 0, forced.stderr);
  // The backup holds a link and a file. A folder now stands where each was.
  for (const place of [link, own]) {
    rmSync(place);
    mkdirSync(place);
    writeFileSync(path.join(place, 'keep.txt'), 'KEEP\n');
  }
  const other = path.join(home, 'my-other.md');
  writeFileSync(other, 'OTHER\n');
  const third = path.join(rules, '30-third.md');
  // A third entry, so the skips cannot be the only thing revert does.
  const backups = path.join(home, '.claude', 'backups');
  const [deployment] = readdirSync(backups);
  writeFileSync(path.join(backups, deployment, '.claude', 'rules', '30-third.md'), 'THIRD\n');

  const dry = deployHere(home, '--revert', '--dry-run');
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /^skip\s+~\/\.claude\/rules\/20-writing\.md \(a folder is there now/m);
  assert.match(dry.stderr, /Revert would leave 2 paths alone/);

  const reverted = deployHere(home, '--revert');
  assert.equal(reverted.status, 1, reverted.stdout + reverted.stderr);
  for (const name of ['10-operating-model', '20-writing']) {
    assert.match(reverted.stdout, new RegExp(`^skipped\\s+~/\\.claude/rules/${name}\\.md \\(a folder is there now; revert leaves it\\)$`, 'm'));
    assert.match(reverted.stderr, new RegExp(`^ {2}~/\\.claude/rules/${name}\\.md {2}\\(backup: ~/\\.claude/backups/deploy-[^/]+/\\.claude/rules/${name}\\.md\\)$`, 'm'));
  }
  assert.match(reverted.stderr, /Revert left 2 paths alone, because a folder is there now:/);
  assert.match(reverted.stdout, /^restored ~\/\.claude\/rules\/30-third\.md$/m);
  assert.equal(readFileSync(third, 'utf8'), 'THIRD\n', 'the rest of the backup is restored');
  for (const place of [link, own]) {
    assert.ok(lstatSync(place).isDirectory(), 'the folder is left alone');
    assert.deepEqual(readdirSync(place), ['keep.txt'], 'nothing is copied into the folder');
  }
  assert.equal(readFileSync(other, 'utf8'), 'OTHER\n');
});

test('a deploy that no longer selects an edited rule copy backs it up before it removes it, and removes an unedited one without a backup', (t) => {
  const home = freshHome(t);
  assert.equal(deployHere(home).status, 0);
  writeFileSync(path.join(home, '.claude', 'rules', '80-ui-automation.md'), 'MY OWN UI RULES\n');

  const narrowed = deployHere(home, '--no-argent');
  assert.equal(narrowed.status, 0, narrowed.stderr);
  assert.deepEqual(Object.keys(backedUp(home, narrowed.stdout)), ['~/.claude/rules/80-ui-automation.md'], narrowed.stdout);
  assert.deepEqual(rulesBackedUp(home), ['80-ui-automation.md']);
  assert.ok(!rulesIn(home).includes('80-ui-automation.md'));

  const unedited = freshHome(t);
  assert.equal(deployHere(unedited).status, 0);
  const plain = deployHere(unedited, '--no-argent');
  assert.equal(plain.status, 0, plain.stderr);
  assert.deepEqual(rulesBackedUp(unedited), []);
});

/** Runs deploy while ~/.local/bin is read-only, so its link into that folder fails, then makes the folder writable again. */
function deployWithReadOnlyBin(home: string, ...args: string[]) {
  const bin = path.join(home, '.local', 'bin');
  mkdirSync(bin, { recursive: true });
  chmodSync(bin, 0o555);
  try {
    return deployHere(home, ...args);
  } finally {
    chmodSync(bin, 0o755);
  }
}

test('a link that fails after the rule copies are written exits with its error and still records what deploy wrote, so the deploy after the fix goes through', (t) => {
  if (process.getuid?.() === 0) return t.skip('root writes into a read-only folder');
  const home = freshHome(t);

  const failed = deployWithReadOnlyBin(home);
  assert.equal(failed.status, 1, `${failed.stdout}${failed.stderr}`);
  assert.match(failed.stderr, /Permission denied/);
  assert.deepEqual(rulesIn(home), markdownNames(path.join(REPO, 'rules')), 'the rule copies were written before the link failed');
  const manifest = path.join(home, '.claude', '.ledger-manifest');
  assert.ok(existsSync(manifest), 'the failed deploy leaves a manifest');
  const recorded = readFileSync(manifest, 'utf8').split('\n');
  const written = [...rulesIn(home).map((name) => path.join(home, '.claude', 'rules', name)), path.join(home, '.claude', 'ledger.template.md')];
  assert.deepEqual(written.filter((file) => !recorded.includes(file)), [], 'the manifest names every file the failed deploy wrote');

  const retried = deployHere(home);
  assert.equal(retried.status, 0, retried.stderr);
});

test('a deploy that fails partway keeps what the deploy before it recorded, and the rule copies it wrote are not taken for edits', (t) => {
  if (process.getuid?.() === 0) return t.skip('root writes into a read-only folder');
  const home = freshHome(t);
  assert.equal(deployHere(home).status, 0);
  unlinkSync(path.join(home, '.local', 'bin', 'ledger'));

  // --no-argent leaves the UI automation rule of the deploy before in place, unwritten.
  const failed = deployWithReadOnlyBin(home, '--no-argent');
  assert.equal(failed.status, 1, `${failed.stdout}${failed.stderr}`);

  const full = deployHere(home);
  assert.equal(full.status, 0, full.stderr);
  assert.deepEqual(backedUp(home, full.stdout), {}, full.stdout);
});
