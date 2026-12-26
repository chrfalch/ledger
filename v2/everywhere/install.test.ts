import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';

function fixture(t: import('node:test').TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'ledger-home-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const cli = join(home, '.local/bin/ledger-v2');
  const installer = join(import.meta.dirname, 'install.mjs');
  function run(...args: string[]) {
    const result = spawnSync(process.execPath, args, { cwd: home, env: { HOME: home }, encoding: 'utf8' });
    if (result.status !== 0) throw Error(result.stderr);
    return JSON.parse(result.stdout);
  }
  return { home, cli, run, installer, install: (space = 'pilot') =>
    run(installer, '--url', 'https://canvas.example.ts.net:8444', '--space', space) };
}

test('clean install, local diagnosis, repeat, switch, rollback and deactivate without harness state', t => {
  const { home, cli, run, installer, install } = fixture(t);
  const first = install();
  assert.equal(install().unchanged, true);
  const status = run(cli, 'doctor');
  assert.equal(status.space, 'pilot');
  assert.equal(status.version, first.version);
  for (const dir of ['.agents', '.claude']) {
    const skill = join(home, dir, 'skills/ledger-everywhere/SKILL.md');
    assert.match(readFileSync(skill, 'utf8'), /name: ledger-everywhere/);
    assert.equal(existsSync(join(home, dir, 'settings.json')), false);
  }
  assert.throws(() => run(cli, 'apply'), /Requires all-spaces/);
  assert.notEqual(install('other').release, first.release);
  assert.equal(run(cli, 'doctor').space, 'other');
  assert.equal(run(installer, '--rollback').release, first.release);
  assert.deepEqual(run(cli, 'doctor'), status);
  assert.equal(run(installer, '--rollback').active, false);
  for (const path of status.links) assert.equal(existsSync(path), false);
});

test('refuse conflicts, insecure origins and modified release files', t => {
  const { cli, run, installer, install } = fixture(t);
  for (const origin of ['http://a.b.ts.net', 'https://x@y.z.ts.net', 'https://a.b.ts.net/path', 'https://example.org']) {
    assert.throws(() => run(installer, '--url', origin, '--space', 'pilot'), /Expected/);
  }
  assert.throws(() => install('../other'), /Expected/);
  mkdirSync(dirname(cli), { recursive: true });
  writeFileSync(cli, 'local');
  assert.throws(() => install(), /conflicting/);
  assert.equal(readFileSync(cli, 'utf8'), 'local');
  rmSync(cli);
  const { release } = install();
  appendFileSync(join(release, 'client.mjs'), 'changed');
  assert.throws(() => run(cli, 'doctor'), /mismatch/);
});

test('planning needs explicit installation and rollback restores read-only use', t => {
  const { cli, run, installer, install } = fixture(t);
  install();
  assert.throws(() => run(cli, 'prepare', 'row', 'a', 'Check'), /Read-only/);
  run(installer, '--url', 'https://canvas.example.ts.net:8444', '--space', 'pilot', '--planning');
  assert.equal(run(cli, 'doctor').profile, 'selected-planning');
  run(installer, '--rollback');
  assert.equal(run(cli, 'doctor').profile, 'read-only');
  assert.throws(() => run(cli, 'submit', 'id'), /Read-only/);
});

test('canvas-only upgrade enables targeting without signed edits and rolls back', t => {
  const { cli, run, installer, install } = fixture(t);
  install();
  const upgrade = () => run(installer, '--url', 'https://canvas.example.ts.net:8444', '--space', 'pilot', '--canvas-control');
  upgrade();
  assert.equal(upgrade().unchanged, true);
  assert.equal(run(cli, 'doctor').profile, 'canvas-control');
  assert.throws(() => run(cli, 'focus', 't'), /--canvas/);
  for (const command of ['prepare', 'submit'])
    assert.throws(() => run(cli, command, 'id'), /does not grant planning edits/);
  run(installer, '--rollback');
  assert.equal(run(cli, 'doctor').profile, 'read-only');
  assert.throws(() => run(cli, 'focus', 't'), /Read-only/);
});

test('all-space planning is explicit and rollback restores the prior profile', t => {
  const { cli, run, installer } = fixture(t);
  const setup = (flag: string) => run(installer, '--url', 'https://canvas.example.ts.net:8444', '--space', 'pilot', flag);
  setup('--planning');
  assert.throws(() => run(cli, 'planning-check'), /Requires all-spaces/);
  setup('--all-spaces-planning');
  assert.equal(run(cli, 'doctor').profile, 'all-spaces-planning');
  assert.equal(setup('--all-spaces-planning').unchanged, true);
  run(installer, '--rollback');
  assert.equal(run(cli, 'doctor').profile, 'selected-planning');
});

test('0.53.0 ships the complete planning reference offline on read-only installations', t => {
  const { cli, run, install } = fixture(t);
  assert.equal(install().version, '0.53.0');
  assert.match(run(cli, 'schema', 'subscriptions').usage, /--claude DIR/);
  assert.match(run(cli, 'schema', 'machine').report, /every 30 minutes/);
  assert.equal(run(cli, 'schema', 'stage-v1').example.roots[0].slug, 'root-task');
  assert.match(run(cli, 'schema', 'import-v1').usage, /--dry-run/);
  assert.match(run(cli, 'schema', 'v1-history').usage, /TASK_ID/);
  assert.match(JSON.stringify(run(cli, 'schema', 'report')), /Archived .*Abandoned/);
  assert.match(run(cli, 'schema', 'report').input['needs?'], /Working, Review, Waiting or Blocked/);
  for (const name of ['link-pr','link-issue','changes','link-status','mark-seen','refresh-pr','on-call-round'])
    assert.ok(run(cli, 'schema', name).usage.startsWith('--space SPACE ' + name));
  for (const name of ['images', 'add-image', 'get-image', 'caption-image', 'remove-image', 'restore-image'])
    assert.ok(run(cli, 'schema', name).usage.startsWith('[--space SPACE] ' + name + ' TASK'));
  const roundSpec = run(cli, 'schema', 'on-call-round');
  assert.match(roundSpec.usage, /history/);
  assert.match(roundSpec.history, /without GitHub requests/);
  const workflowSpec = run(cli, 'schema', 'workflow');
  const actions = workflowSpec.actions;
  assert.match(actions.runs, /--pr REF \| --issue REF.*--open.*--cursor CURSOR.*--limit N/);
  assert.equal(actions.run, 'run RUN_ID');
  assert.match(actions['request-approval'], /TASK_ID REVISION REQUEST_JSON.*--confirm DIGEST/);
  assert.match(workflowSpec.approvalRequest.rules, /chat reply cannot approve/);
  assert.match(actions.versions, /--cursor CURSOR.*--limit N/);
  assert.match(actions.insights, /--cursor CURSOR.*--limit N/);
  assert.match(workflowSpec.history, /default 20, max 100/);
  assert.equal(actions.propose, 'propose ID REVISION_JSON');
  assert.match(actions.revise, /--confirm DIGEST/);
  assert.match(actions.dismiss, /DRAFT_DIGEST/);
  assert.equal(actions.start, 'start ID INPUTS_JSON');
  assert.match(run(cli, 'schema', 'prefs').rules.questions.widget, /self-contained/);
  const index = run(cli, 'schema');
  assert.deepEqual(run(cli, '--help').planning, index);
  assert.equal(index.apply.length, 27);
  assert.match(run(cli, 'schema', 'workflow').actions.decide, /apply\|skip/);
  for (const verb of ['apply', 'update-tree']) {
    const spec = run(cli, 'schema', verb, 'set-step');
    assert.match(spec.actions['set-step'].step, /StepRule.*null/);
    assert.match(spec.types.StepRule['signal?'], /pr-approved.*npm-published/);
  }
  const order = run(cli, 'schema', 'apply', 'set-delivery-order');
  assert.equal(order.example.source.type, 'npm');
  assert.equal(order.example.prerequisites[0].type, 'pr');
  assert.match(order.rules, /retains its revision/);
  assert.match(run(cli, 'schema', 'reconcile').rules, /deliverySteps.*nextAction/);
  assert.equal(index['update-tree'].length, 18);
  const apply = run(cli, 'schema', 'apply');
  assert.deepEqual(Object.keys(apply.actions), index.apply);
  assert.equal(apply.actions['create-row'].revision, 0);
  assert.equal(run(cli, 'schema', 'pr-links').usage, 'pr-links TASK_ID');
  const reconcile = run(cli, 'schema', 'reconcile');
  assert.equal(reconcile.usage, 'reconcile TASK_ID');
  assert.match(reconcile.rules, /reportedStage.*reportRevision.*completion.reasons/);
  assert.throws(() => run(cli, 'reconcile', 'task'), /Requires all-spaces/);
  assert.equal(run(cli, 'schema', 'npm-links').usage, 'npm-links TASK_ID');
  for (const action of ['link-npm', 'unlink-npm', 'refresh-npm']) {
    const shape = run(cli, 'schema', 'apply', action);
    assert.match(shape.rules, /registry\.npmjs\.org/);
    assert.match(shape.actions[action].version, /exact version/);
    assert.equal('kind' in shape.actions[action], action === 'link-npm');
  }
  const link = run(cli, 'schema', 'apply link-pr');
  assert.match(link.actions['link-pr']['base?'], /required for delivery/);
  assert.match(link.actions['link-pr']['condition?'], /merge/);
  assert.match(link.rules, /Tracking imposes no requirement/);
  assert.equal(apply.actions['unlink-pr'].pr.repo, undefined);
  assert.equal(apply.actions['set-pr-handoff'].localWorkComplete, 'boolean');
  assert.throws(() => run(cli, 'schema', 'update-tree', 'link-pr'), /Valid actions/);
  assert.throws(() => run(cli, 'pr-links', 'task'), /Requires all-spaces/);
  const llp = run(cli, 'schema', 'update-tree', 'set-description').llp;
  assert.match(llp.example.links[0], /ledger\/blob\/main\/llp\/0012-.*#/);
  assert.deepEqual(run(cli, 'schema', 'create-tree').llp, llp);
  assert.deepEqual(run(cli, 'schema', 'reconcile').llp, llp);
  assert.deepEqual(apply.llp, llp);
  assert.equal(apply.actions['set-description'].description.goal, 'string');
  assert.match(apply.actions['set-description'].description['repository?'], /owner/);
  const update = run(cli, 'schema', 'update-tree', 'create-row');
  assert.deepEqual(Object.keys(update.actions), ['create-row']);
  assert.equal(update.actions['create-row']['parentRevision?'], 'item revision');
  assert.deepEqual(run(cli, 'schema', 'update-tree create-row'), update);
  assert.match(run(cli, 'schema', 'update-tree edit-row').rules, /promoted row.*child task/);
  for (const verb of ['apply', 'update-tree']) {
    assert.match(run(cli, 'schema', verb, 'set-container').actions['set-container'].containerOnly, /boolean/);
    const del = run(cli, 'schema', verb, 'delete-row');
    assert.equal(del.actions['delete-row'].revision, 'row revision');
    assert.match(del.types.requirement, /tool\.xcode>=27\.3/);
  }
  assert.throws(() => run(cli, 'schema', 'update-tree invalid-action'), /Valid actions.*delete-row/);
  assert.equal(run(cli, 'schema', 'create-tree').oneOf.length, 2);
  for (const verb of ['create-tree', 'update-tree'])
    assert.match(run(cli, 'schema', verb).quality, /quality\.findings/);
  assert.match(run(cli, 'schema', 'report').input.stage, /Waiting/);
  assert.throws(() => run(cli, 'schema', 'apply', '__proto__'), /Expected schema/);
  assert.throws(() => run(cli, 'report', '--dry-run', '{}'), /Requires all-spaces/);
});

test('installed guidance matches orchestration on task modelling', t => {
  const { install, home, cli } = fixture(t);
  install();
  const read = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { cwd: home, env: { HOME: home }, encoding: 'utf8' }).stdout;
  const guide = (text: string, path: string) => {
    const section = text.match(/\*\*Model the outcome first[^]*?Preserve existing task IDs when reorganising\./)?.[0];
    assert.ok(section, path);
    return section;
  };
  const path = join(import.meta.dirname, '../skills/ledger-v2-orchestrator/SKILL.md');
  assert.equal(guide(readFileSync(path, 'utf8'), path), guide(read('schema', 'guide', 'planning'), 'schema guide planning'));
});

test('skills stay short enough to survive a compaction and name every guide', t => {
  const { run, cli, install } = fixture(t);
  install();
  const topics = Object.keys(run(cli, 'schema', 'guide').topics).sort();
  assert.deepEqual(Object.keys(run(cli, 'schema').guides).sort(), topics);
  assert.throws(() => run(cli, 'schema', 'guide', 'constructor'), /Expected schema guide TOPIC\. Topics: /);
  for (const folder of ['skill', '../skills/ledger-v2-planning', '../skills/ledger-v2-orchestrator']) {
    const root = join(import.meta.dirname, folder);
    const text = readFileSync(join(root, 'SKILL.md'), 'utf8');
    // Claude Code documents that it keeps about 5,000 tokens of each skill.
    assert.ok(text.length < 15_000, folder + ' is too long. Move details to guides.mjs');
    for (const [, path] of text.matchAll(/\]\((references\/[^)]+)\)/g)) assert.ok(existsSync(join(root, path)), path);
    if (folder.endsWith('orchestrator')) continue;
    assert.deepEqual([...text.matchAll(/^\| .* \| `([a-z-]+)` \|$/gm)].map(match => match[1]).filter(name => topics.includes(name)).sort(), topics);
    assert.match(text.slice(0, 2_000), /After a compaction, load this skill again/);
  }
});
