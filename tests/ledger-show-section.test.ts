import assert from 'node:assert/strict';
import { copyFileSync } from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { REPO } from './helpers.js';
import { home, ok, repoFixtures, runInProcess, type Ran } from './ledger-core-fixtures.js';

type Show = (...args: string[]) => Promise<Ran>;

/** A backlog task "idea" in ~/repos/app with a goal and a decision; gives `ledger show idea <args>`. */
async function setup(t: TestContext): Promise<Show> {
  const h = home(t);
  copyFileSync(path.join(REPO, 'ledger.template.md'), path.join(h, '.claude/ledger.template.md'));
  const app = repoFixtures(t, h).addRepo(path.join(h, 'repos', 'app'));
  ok(await runInProcess(h, app, 'task', 'new', 'idea', '--goal', 'An idea.'));
  ok(await runInProcess(h, app, 'notes', 'decide', 'Keep it small', '--because', 'it is enough', '--tag', 'observed', '--task', 'idea'));
  return (...args) => runInProcess(h, app, 'show', 'idea', ...args);
}

const GOAL = '## Goal\nAn idea.\n';
const NEXT_STEP = /^## Next step\n(?!.*^## )/ms;

test('ledger show --section prints only that section, without the title line', async (t) => {
  const show = await setup(t);
  assert.equal(ok(await show('--section', 'goal')), GOAL);
});

test('ledger show --section repeated prints the sections in the order given, one blank line apart', async (t) => {
  const show = await setup(t);
  const out = ok(await show('--section', 'decisions', '--section', 'goal'));
  assert.match(out, /^## Decisions\n- \d{4}-\d{2}-\d{2}: Keep it small — because it is enough \[observed\]\n\n## Goal\nAn idea\.\n$/);
});

test('ledger show --section matches case-insensitively, with hyphens for spaces and a parenthesised note ignored', async (t) => {
  const show = await setup(t);
  const plan = ok(await show('--section', 'plan'));
  assert.match(plan, /^## Plan \(approved .*\)\n\| # \| step/);
  assert.equal(ok(await show('--section', 'PLAN')), plan);
  assert.equal(ok(await show('--section', 'Goal')), GOAL);
  const next = ok(await show('--section', 'next-step'));
  assert.match(next, NEXT_STEP);
  assert.equal(ok(await show('--section', 'Next Step')), next);
  assert.match(ok(await show('--section', 'open-questions')), /^## Open questions\n/);
  assert.match(ok(await show('--section', 'constraints-discovered')), /^## Constraints discovered\n/);
});

test('ledger show --section next is short for next-step, and a section named twice prints once', async (t) => {
  const show = await setup(t);
  const next = ok(await show('--section', 'next-step'));
  assert.equal(ok(await show('--section', 'next')), next);
  assert.equal(ok(await show('--section', 'next', '--section', 'next-step')), next);
  assert.ok(next.endsWith('\n') && !next.endsWith('\n\n'), JSON.stringify(next));
});

test('ledger show --section of a known section this ledger lacks prints nothing for it and exits 0', async (t) => {
  const show = await setup(t);
  assert.equal(ok(await show('--section', 'children')), '');
  assert.equal(ok(await show('--section', 'children', '--section', 'goal')), GOAL);
});

test('ledger show --section of an unknown name exits 1, prints nothing and names the value and the valid names', async (t) => {
  const show = await setup(t);
  const ran = await show('--section', 'goal', '--section', 'bogus');
  assert.equal(ran.status, 1);
  assert.equal(ran.stdout, '');
  assert.match(ran.stderr, /bogus/);
  assert.match(ran.stderr, /goal, location, children, plan, decisions, constraints-discovered, subagent-reports, open-questions, report, next-step, notes/);
  assert.match(ran.stderr, /\bnext\b.*next-step/);
});

test('ledger show --section --json gives the same object as --json, with text holding only the sections', async (t) => {
  const show = await setup(t);
  const whole = JSON.parse(ok(await show('--json'))) as Record<string, unknown>;
  const chosen = JSON.parse(ok(await show('--json', '--section', 'goal'))) as Record<string, unknown>;
  assert.deepEqual(chosen, { ...whole, text: GOAL });
});

test('ledger show refuses --section with --evidence', async (t) => {
  const show = await setup(t);
  const ran = await show('--section', 'goal', '--evidence');
  assert.notEqual(ran.status, 0);
  assert.equal(ran.stdout, '');
  assert.match(ran.stderr, /cannot be used with option '--section/);
});

test('ledger show without --section still prints the whole ledger with its title', async (t) => {
  const show = await setup(t);
  const out = ok(await show());
  assert.match(out, /^# Task ledger — idea\n/);
  assert.equal(out, JSON.parse(ok(await show('--json'))).text);
});
