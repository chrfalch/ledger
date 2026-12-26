import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { chromium, type Browser, type Page } from 'playwright';
import type { CliRun } from '../tools/ledger/serve.js';
import { editorPage, editorRunner, editorServer, MAIN, ref, type EditorRunner } from './editor-page-fixtures.js';
import { home } from './ledger-core-fixtures.js';

let browser: Browser;

test.before(async () => {
  // The first build of changed page sources takes Vite a while; every test after it is served from the cache.
  await editorPage();
  browser = await chromium.launch();
});
test.after(() => browser?.close());

/** The page of a server for `run`, opened on `task`, with its details panel showing that task. */
async function opened(t: TestContext, run: EditorRunner, task = 'fix-login'): Promise<Page> {
  const server = await editorServer(run, home(t));
  t.after(() => server.close());
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, permissions: ['clipboard-read', 'clipboard-write'] });
  t.after(() => context.close());
  // Every wait here is for the page answering a click, which takes well under a second.
  context.setDefaultTimeout(5_000);
  const page = await context.newPage();
  await page.goto(`${server.url}/?task=${task}`);
  await page.getByRole('region', { name: 'Details' }).getByRole('heading', { level: 2 }).waitFor();
  return page;
}

async function editing(t: TestContext, run: EditorRunner, task = 'fix-login'): Promise<Page> {
  const page = await opened(t, run, task);
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await page.getByRole('form', { name: `Edit ${task}` }).waitFor();
  return page;
}

async function until(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!check()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const NOTES_BATCH = ['notes', 'batch', `--task=${ref('fix-login')}`, '--json'];

/** A promise the test settles with `release`, to hold a command of the fake CLI while the page waits for it. */
function gate(): { held: Promise<void>; release: () => void } {
  let release = (): void => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { held, release };
}

const refusal = (error: string): CliRun => ({ code: 1, stdout: JSON.stringify({ ok: false, error }), stderr: '' });

/** The accessible name of the element that has focus: its aria-label, else its text. */
const focused = (page: Page): Promise<string | undefined> => page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.textContent?.trim());

test('editing the goal, kind and labels and saving runs task edit and notes label add and remove, and says it saved', async (t) => {
  const run = editorRunner();
  const page = await editing(t, run);
  const form = page.getByRole('form', { name: 'Edit fix-login' });
  await form.getByRole('textbox', { name: 'Goal' }).fill('Users can log in again.');
  await form.getByRole('combobox', { name: 'Kind' }).selectOption('docs');
  await form.getByRole('button', { name: 'Remove label stale' }).click();
  await form.getByRole('textbox', { name: 'Add a label' }).fill('Android');
  await form.getByRole('textbox', { name: 'Add a label' }).press('Enter');
  await form.getByRole('button', { name: 'Save' }).click();
  await form.getByRole('status').getByText('Saved.').waitFor();
  assert.deepEqual(run.writes(), [
    ['task', 'edit', '--goal=Users can log in again.', '--kind=docs', '--json', '--', ref('fix-login')],
    ['notes', 'label', 'add', `--task=${ref('fix-login')}`, '--json', '--', 'android'],
    ['notes', 'label', 'remove', `--task=${ref('fix-login')}`, '--json', '--', 'stale'],
  ]);
  assert.equal(await form.getByRole('textbox', { name: 'Goal' }).inputValue(), 'Users can log in again.', 'the editor shows the record read after the save');
  await form.getByRole('button', { name: 'Close' }).click();
  await page.getByRole('button', { name: 'Edit', exact: true }).waitFor();
});

test('parking with a reason runs task park, and a reason left empty is refused in the page before any request', async (t) => {
  const run = editorRunner();
  const page = await editing(t, run);
  const form = page.getByRole('form', { name: 'Edit fix-login' });
  await form.getByRole('radio', { name: 'Parked' }).check();
  await form.getByRole('button', { name: 'Save' }).click();
  await form.getByRole('alert').getByText('A parked task needs a reason.').waitFor();
  assert.deepEqual(run.writes(), []);
  await form.getByRole('textbox', { name: 'Reason' }).fill('Waits for the design.');
  await form.getByRole('textbox', { name: 'Reason' }).press('Enter');
  await form.getByRole('status').getByText('Saved.').waitFor();
  assert.deepEqual(run.writes(), [['task', 'park', '--reason=Waits for the design.', '--json', '--', ref('fix-login')]]);
});

test('adding a note and removing another runs one notes batch, the remove first, and the list shows the record after it', async (t) => {
  const run = editorRunner();
  const page = await editing(t, run);
  const form = page.getByRole('form', { name: 'Edit fix-login' });
  assert.equal(await form.getByRole('button', { name: 'Remove note 2' }).count(), 0, 'a copied heading has no remove control');
  await form.getByRole('button', { name: 'Remove note 1' }).click();
  await form.getByRole('button', { name: 'New note' }).click();
  const adding = form.getByRole('group', { name: 'New note' });
  await adding.getByRole('textbox', { name: 'Note' }).fill('Checked on Safari too.');
  await adding.getByRole('textbox', { name: 'Note' }).press('Enter');
  await form.getByRole('button', { name: 'Save' }).click();
  await form.getByRole('status').getByText('Saved.').waitFor();
  assert.deepEqual(run.lastWrite(), { args: NOTES_BATCH, kind: 'write', stdin: JSON.stringify([['remove', 'note', '1'], ['note', '--', 'Checked on Safari too.']]) });
  const notes = form.getByRole('list', { name: 'Notes' });
  await notes.getByText('Checked on Safari too.').waitFor();
  assert.equal(await notes.getByText('Seen on the login page.').count(), 0);
  assert.equal(await notes.getByRole('button', { name: 'Remove note 1' }).count(), 1, 'the added note is note 1 now, before the copied heading');
  assert.equal(await notes.getByRole('button', { name: 'Remove note 2' }).count(), 0, 'the copied heading is note 2 still');
});

test('adding a decision sends its text, reason and tag', async (t) => {
  const run = editorRunner();
  const page = await editing(t, run);
  const form = page.getByRole('form', { name: 'Edit fix-login' });
  await form.getByRole('button', { name: 'New decision' }).click();
  const adding = form.getByRole('group', { name: 'New decision' });
  await adding.getByRole('button', { name: 'Add' }).click();
  await adding.getByRole('alert').getByText('The decision is empty.').waitFor();
  await adding.getByRole('textbox', { name: 'Decision' }).fill('Use the system keychain.');
  await adding.getByRole('textbox', { name: 'Because' }).fill('it survives reinstalls');
  await adding.getByRole('combobox', { name: 'How it is known' }).selectOption('confirmed');
  await adding.getByRole('button', { name: 'Add' }).click();
  await form.getByRole('button', { name: 'Save' }).click();
  await form.getByRole('status').getByText('Saved.').waitFor();
  const item = ['decide', '--because=it survives reinstalls', '--tag=confirmed', '--', 'Use the system keychain.'];
  assert.deepEqual(run.lastWrite(), { args: NOTES_BATCH, kind: 'write', stdin: JSON.stringify([item]) });
});

test('Escape cancels the editor and writes nothing', async (t) => {
  const run = editorRunner();
  const page = await editing(t, run);
  const form = page.getByRole('form', { name: 'Edit fix-login' });
  await form.getByRole('textbox', { name: 'Next step' }).fill('Ask the operator.');
  await form.getByRole('textbox', { name: 'Next step' }).press('Escape');
  await page.getByRole('button', { name: 'Edit', exact: true }).waitFor();
  assert.equal(await page.getByRole('form', { name: 'Edit fix-login' }).count(), 0);
  assert.deepEqual(run.writes(), []);
});

test('discarding a backlog task asks first: Cancel writes nothing, Delete runs task discard and clears the selection', async (t) => {
  const run = editorRunner();
  const page = await editing(t, run, 'tidy-docs');
  await page.getByRole('button', { name: 'Discard' }).click();
  const confirm = page.getByRole('alertdialog', { name: 'Discard tidy-docs' });
  await confirm.getByText('Delete tidy-docs? Its ledger is deleted, with no copy in the archive, so its goal and notes are lost.').waitFor();
  await confirm.getByRole('button', { name: 'Cancel' }).click();
  assert.equal(await confirm.count(), 0);
  assert.deepEqual(run.writes(), []);

  await page.getByRole('button', { name: 'Discard' }).click();
  await confirm.getByRole('button', { name: 'Delete' }).click();
  await page.getByRole('region', { name: 'Details' }).getByText('Next up', { exact: true }).waitFor();
  assert.doesNotMatch(page.url(), /tidy-docs/);
  assert.deepEqual(run.lastWrite(), { args: ['task', 'discard', '--json', '--', 'tidy-docs'], kind: 'write', cwd: MAIN });
});

test('a discard whose answer is lost says it is not known whether the task was deleted, and to check the board', async (t) => {
  const run = editorRunner();
  const page = await editing(t, run, 'tidy-docs');
  await page.route('**/discard', (route) => route.abort());
  await page.getByRole('button', { name: 'Discard' }).click();
  const confirm = page.getByRole('alertdialog', { name: 'Discard tidy-docs' });
  await confirm.getByRole('button', { name: 'Delete' }).click();
  await confirm.getByRole('alert').getByText('It is not known whether the task was deleted. Check the board.', { exact: false }).waitFor();
  assert.equal(await page.getByText('not deleted', { exact: false }).count(), 0);
});

test('a discard refused after its editor closed says on the page that the task was not deleted, and why', async (t) => {
  const { held, release } = gate();
  const run = editorRunner({ answer: async (args) => (args[1] === 'discard' ? held.then(() => refusal('tidy-docs has notes.')) : undefined) });
  const page = await editing(t, run, 'tidy-docs');
  await page.getByRole('button', { name: 'Discard' }).click();
  await page.getByRole('alertdialog', { name: 'Discard tidy-docs' }).getByRole('button', { name: 'Delete' }).click();
  await until(() => run.writes().length === 1, 'the discard');
  await page.getByRole('region', { name: 'Details' }).getByRole('button', { name: 'Hide details' }).click();
  release();
  await page.getByRole('status').getByText('tidy-docs: Not deleted. ledger task discard exited 1: tidy-docs has notes.').waitFor();
});

test('a discard whose answer is lost after its editor closed says on the page it is not known whether the task was deleted', async (t) => {
  const { held, release } = gate();
  let asked = false;
  const run = editorRunner();
  const page = await editing(t, run, 'tidy-docs');
  await page.route('**/discard', async (route) => {
    asked = true;
    await held;
    await route.abort();
  });
  await page.getByRole('button', { name: 'Discard' }).click();
  await page.getByRole('alertdialog', { name: 'Discard tidy-docs' }).getByRole('button', { name: 'Delete' }).click();
  await until(() => asked, 'the discard request');
  await page.getByRole('region', { name: 'Details' }).getByRole('button', { name: 'Hide details' }).click();
  release();
  await page
    .getByRole('status')
    .getByText(/^tidy-docs: Could not reach ledger serve: .+ It is not known whether the task was deleted\. Check the board\.$/)
    .waitFor();
  assert.equal(await page.getByText('not deleted', { exact: false }).count(), 0);
});

test('parking a backlog task keeps it in the backlog, so it can still be discarded, and so does unparking it', async (t) => {
  const run = editorRunner();
  const page = await editing(t, run, 'tidy-docs');
  const form = page.getByRole('form', { name: 'Edit tidy-docs' });
  await form.getByRole('radio', { name: 'Parked' }).check();
  await form.getByRole('textbox', { name: 'Reason' }).fill('Later.');
  await form.getByRole('button', { name: 'Save' }).click();
  await form.getByRole('status').getByText('Saved.').waitFor();
  assert.equal(await page.getByRole('button', { name: 'Discard' }).count(), 1, 'parked');
  await form.getByRole('radio', { name: 'Not held' }).check();
  await form.getByRole('button', { name: 'Save' }).click();
  await form.getByRole('status').getByText('Saved.').waitFor();
  assert.equal(await page.getByRole('button', { name: 'Discard' }).count(), 1, 'unparked');
  assert.deepEqual(
    run.writes().map((args) => args.slice(0, 2)),
    [
      ['task', 'park'],
      ['task', 'unpark'],
    ],
  );
});

test('an active task shows the retire command to copy, and no discard button', async (t) => {
  const run = editorRunner();
  const page = await editing(t, run);
  assert.equal(await page.getByRole('button', { name: 'Discard' }).count(), 0);
  await page.getByText('Only a backlog task can be deleted here. To retire this one, run:').waitFor();
  await page.getByRole('button', { name: 'Copy the retire command' }).click();
  await page.getByRole('status').getByText('Copied.').waitFor();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), '/ledger:retire fix-login');
});

test('New task makes a backlog task in the repo chosen and selects it once the board has it', async (t) => {
  const run = editorRunner();
  const page = await opened(t, run);
  await page.getByRole('button', { name: 'New task' }).click();
  const dialog = page.getByRole('dialog', { name: 'New task' });
  await dialog.getByRole('textbox', { name: 'Slug' }).fill('Bad Slug');
  await dialog.getByRole('textbox', { name: 'Goal' }).fill('Users cannot log out.');
  await dialog.getByRole('button', { name: 'Create' }).click();
  await dialog.getByRole('alert').getByText(/"Bad Slug" cannot name a new task/).waitFor();
  assert.deepEqual(run.writes(), []);

  await dialog.getByRole('textbox', { name: 'Slug' }).fill('fix-logout');
  await dialog.getByRole('textbox', { name: 'Add a label' }).fill('ios');
  await dialog.getByRole('button', { name: 'Add label' }).click();
  await dialog.getByRole('textbox', { name: 'Add a requirement' }).fill('xcode>=27.3');
  await dialog.getByRole('textbox', { name: 'Add a requirement' }).press('Enter');
  await dialog.getByRole('button', { name: 'Create' }).click();
  await page.getByRole('region', { name: 'Details' }).getByRole('heading', { level: 2, name: 'Users cannot log out.' }).waitFor();
  assert.equal(await dialog.count(), 0);
  assert.deepEqual(run.lastWrite(), {
    args: ['task', 'new', `--repo=${MAIN}`, '--goal=Users cannot log out.', '--kind=code', '--label=ios', '--requires=xcode>=27.3', '--json', '--', 'fix-logout'],
    kind: 'write',
    cwd: MAIN,
  });
});

test('a write the CLI refuses shows its error, and names the writes that went through before it', async (t) => {
  const error = 'The task is claimed by another session.';
  const run = editorRunner({ answer: (args) => (args[1] === 'park' ? { code: 1, stdout: JSON.stringify({ ok: false, error }), stderr: '' } : undefined) });
  const page = await editing(t, run);
  const form = page.getByRole('form', { name: 'Edit fix-login' });
  await form.getByRole('textbox', { name: 'Goal' }).fill('Users can log in again.');
  await form.getByRole('radio', { name: 'Parked' }).check();
  await form.getByRole('textbox', { name: 'Reason' }).fill('Later.');
  await form.getByRole('button', { name: 'Save' }).click();
  const alert = form.getByRole('alert');
  await alert.getByText(`The ledger refused parking the task: ledger task park exited 1: ${error}`).waitFor();
  await alert.getByText('It may have changed part of the task before it was refused.').waitFor();
  await alert.getByText('Saved before it: the goal.').waitFor();
  await until(() => run.writes().length === 2, 'the edit and the park');
  assert.equal(await form.getByRole('textbox', { name: 'Reason' }).inputValue(), 'Later.', 'what was not saved stays in the form');
});

test('a write that needs the operator says it must be settled at the command line', async (t) => {
  const error = 'Two live ledgers of the repo have the slug fix-login.';
  const run = editorRunner({ answer: (args) => (args[1] === 'edit' ? { code: 6, stdout: JSON.stringify({ ok: false, error }), stderr: '' } : undefined) });
  const page = await editing(t, run);
  const form = page.getByRole('form', { name: 'Edit fix-login' });
  await form.getByRole('combobox', { name: 'Kind' }).selectOption('investigation');
  await form.getByRole('button', { name: 'Save' }).click();
  const alert = form.getByRole('alert');
  await alert.getByText(`The ledger refused the kind: ledger task edit exited 6: ${error} The operator needs to settle this at the command line.`).waitFor();
  await alert.getByText('No change was saved before it.').waitFor();
  assert.equal(await alert.getByText('Nothing was saved').count(), 0, 'the refused command may have written part of the task');
});

test('a task whose ledger has no record says the page cannot change it', async (t) => {
  const run = editorRunner();
  run.records.delete('fix-login');
  const page = await opened(t, run);
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await page.getByText('fix-login has a ledger in the old Markdown form, so the page cannot change it. Change it with the ledger CLI.').waitFor();
  assert.equal(await page.getByRole('form', { name: 'Edit fix-login' }).count(), 0);
});

test('a task changed elsewhere since the form opened is not saved: the form shows it as it is now, keeps the typed goal, and drops staged note changes', async (t) => {
  let shows = 0;
  const run = editorRunner({
    answer: (args) => {
      // The read before the save finds a note a session added at the top, so note 1 names another note now.
      if (args[0] === 'show' && ++shows === 2) run.records.get('fix-login')?.notes.unshift({ text: 'Written by a session.', removable: true });
      return undefined;
    },
  });
  const page = await editing(t, run);
  const form = page.getByRole('form', { name: 'Edit fix-login' });
  await form.getByRole('textbox', { name: 'Goal' }).fill('Users can log in again.');
  await form.getByRole('button', { name: 'Remove note 1' }).click();
  await form.getByRole('button', { name: 'Save' }).click();
  const alert = form.getByRole('alert');
  await alert.getByText('The task changed elsewhere since you opened it, so nothing was saved.', { exact: false }).waitFor();
  await alert.getByText('Your note changes were dropped', { exact: false }).waitFor();
  assert.deepEqual(run.writes(), []);
  await form.getByRole('list', { name: 'Notes' }).getByText('Written by a session.').waitFor();
  assert.equal(await form.getByRole('button', { name: 'Undo remove note 1' }).count(), 0, 'the staged remove is dropped');
  assert.equal(await form.getByRole('textbox', { name: 'Goal' }).inputValue(), 'Users can log in again.');

  await form.getByRole('button', { name: 'Save' }).click();
  await form.getByRole('status').getByText('Saved.').waitFor();
  assert.deepEqual(run.writes(), [['task', 'edit', '--goal=Users can log in again.', '--json', '--', ref('fix-login')]]);
});

test('a save stopped at a field write, after the notes changed elsewhere, drops the staged note changes and says so', async (t) => {
  const run = editorRunner({
    answer: (args) => {
      if (args[1] !== 'park') return undefined;
      // A session adds a note at the top while the save runs, so note 1 names another note in the record read after the stop.
      run.records.get('fix-login')?.notes.unshift({ text: 'Written by a session.', removable: true });
      return refusal('The task is claimed by another session.');
    },
  });
  const page = await editing(t, run);
  const form = page.getByRole('form', { name: 'Edit fix-login' });
  await form.getByRole('radio', { name: 'Parked' }).check();
  await form.getByRole('textbox', { name: 'Reason' }).fill('Later.');
  await form.getByRole('button', { name: 'Remove note 1' }).click();
  await form.getByRole('button', { name: 'Save' }).click();
  const alert = form.getByRole('alert');
  await alert.getByText('Your note changes were dropped', { exact: false }).waitFor();
  await alert.getByText('The ledger refused parking the task', { exact: false }).waitFor();
  await form.getByRole('list', { name: 'Notes' }).getByText('Written by a session.').waitFor();
  assert.equal(await form.getByRole('button', { name: 'Undo remove note 1' }).count(), 0, 'the staged remove is dropped');
  assert.deepEqual(
    run.writes().map((args) => args.slice(0, 2)),
    [['task', 'park']],
  );
});

test('a save whose requirements write moves the notes sends no staged note change, says so, and says the requirements were saved', async (t) => {
  const run = editorRunner();
  const stored = run.records.get('fix-login');
  // A record keeps a - requires: line it cannot place under a copy of ## Location in its notes, and task requires clears
  // that copy, so every note after it moves up two.
  if (stored) {
    stored.notes = [
      { text: 'Seen on the login page.', removable: true },
      { text: '## Location', removable: false },
      { text: '- requires: xcode=28', removable: true },
      { text: '## Review', removable: false },
      { text: 'Checked on Safari.', removable: true },
      { text: 'Checked on Firefox.', removable: true },
      { text: 'Checked on Chrome.', removable: true },
    ];
  }
  const page = await editing(t, run);
  const form = page.getByRole('form', { name: 'Edit fix-login' });
  await form.getByRole('button', { name: 'Remove note 5' }).click();
  await form.getByRole('textbox', { name: 'Add a requirement' }).fill('xcode>=27.3');
  await form.getByRole('textbox', { name: 'Add a requirement' }).press('Enter');
  await form.getByRole('button', { name: 'Save' }).click();
  const alert = form.getByRole('alert');
  await alert.getByText('Saved: the requirements.').waitFor();
  await alert.getByText('Your note changes were dropped, as the notes may have moved. Make them again.').waitFor();
  assert.deepEqual(run.writes(), [['task', 'requires', '--json', '--', ref('fix-login'), 'xcode>=27.3']]);
  const notes = form.getByRole('list', { name: 'Notes' });
  for (const kept of ['Checked on Safari.', 'Checked on Firefox.', 'Checked on Chrome.']) assert.equal(await notes.getByText(kept).count(), 1, kept);
  assert.equal(await notes.getByText('- requires: xcode=28').count(), 0, 'task requires cleared the copied line');
  assert.equal(await form.getByRole('button', { name: /^Undo remove/ }).count(), 0, 'the staged remove is dropped');
});

test('a changed next step goes last in the one notes batch of a save, so a refused batch saves neither it nor the note changes', async (t) => {
  const error = 'Note 1 of fix-login is gone.';
  // Only a batch with a remove is refused, so a next step sent in a write of its own would be saved before the refusal.
  const run = editorRunner({ answer: (args) => (args[1] === 'batch' && run.calls.at(-1)?.stdin?.includes('"remove"') ? refusal(error) : undefined) });
  const page = await editing(t, run);
  const form = page.getByRole('form', { name: 'Edit fix-login' });
  await form.getByRole('textbox', { name: 'Next step' }).fill('Ask the operator.');
  await form.getByRole('button', { name: 'Remove note 1' }).click();
  await form.getByRole('button', { name: 'Save' }).click();
  await form.getByRole('alert').getByText(`The ledger refused the notes and the next step: ledger notes batch exited 1: ${error}`).waitFor();
  const batch = [['remove', 'note', '1'], ['next', '--', 'Ask the operator.']];
  assert.deepEqual(
    run.calls.filter((call) => call.kind === 'write'),
    [{ args: NOTES_BATCH, kind: 'write', stdin: JSON.stringify(batch) }],
  );
  assert.equal(run.records.get('fix-login')?.next, 'Find the cause.', 'the next step is not saved');
  assert.equal(await form.getByRole('textbox', { name: 'Next step' }).inputValue(), 'Ask the operator.', 'it stays in the form');
  await form.getByRole('button', { name: 'Undo remove note 1' }).waitFor();
});

test('a task that cannot be parked any more, found by the read before Save, loses the edited park, and the page says which edit and why', async (t) => {
  let shows = 0;
  const run = editorRunner({
    answer: (args) => {
      // The read before the save finds the task waiting, and only an active task can be parked.
      if (args[0] === 'show' && ++shows === 2) run.setState('fix-login', 'waiting');
      return undefined;
    },
  });
  const page = await editing(t, run);
  const form = page.getByRole('form', { name: 'Edit fix-login' });
  await form.getByRole('textbox', { name: 'Goal' }).fill('Users can log in again.');
  await form.getByRole('radio', { name: 'Parked' }).check();
  await form.getByRole('textbox', { name: 'Reason' }).fill('Waits for the design.');
  await form.getByRole('button', { name: 'Save' }).click();
  const alert = form.getByRole('alert');
  await alert.getByText('The task changed elsewhere since you opened it, so nothing was saved. The form shows it as it is now, with your other edits kept.').waitFor();
  await alert.getByText('Your park with the reason "Waits for the design." was dropped, as the task is waiting now, and only an active task can be parked or blocked.').waitFor();
  assert.equal(await alert.getByText('with your edits kept', { exact: false }).count(), 0);
  await form.getByText('This task is waiting, so it cannot be parked or blocked.').waitFor();
  assert.equal(await form.getByRole('textbox', { name: 'Goal' }).inputValue(), 'Users can log in again.');
  assert.deepEqual(run.writes(), []);
});

test('a task changed elsewhere whose one edit was a park the form drops says no edit was kept', async (t) => {
  let shows = 0;
  const run = editorRunner({
    answer: (args) => {
      if (args[0] === 'show' && ++shows === 2) run.setState('fix-login', 'waiting');
      return undefined;
    },
  });
  const page = await editing(t, run);
  const form = page.getByRole('form', { name: 'Edit fix-login' });
  await form.getByRole('radio', { name: 'Parked' }).check();
  await form.getByRole('textbox', { name: 'Reason' }).fill('Waits for the design.');
  await form.getByRole('button', { name: 'Save' }).click();
  const alert = form.getByRole('alert');
  await alert.getByText('The task changed elsewhere since you opened it, so nothing was saved. The form shows it as it is now.', { exact: true }).waitFor();
  await alert.getByText('Your park with the reason "Waits for the design." was dropped', { exact: false }).waitFor();
  assert.equal(await alert.getByText('kept', { exact: false }).count(), 0);
});

test('a task changed elsewhere whose one edit was a staged note change says no edit was kept', async (t) => {
  let shows = 0;
  const run = editorRunner({
    answer: (args) => {
      if (args[0] === 'show' && ++shows === 2) run.records.get('fix-login')?.notes.unshift({ text: 'Written by a session.', removable: true });
      return undefined;
    },
  });
  const page = await editing(t, run);
  const form = page.getByRole('form', { name: 'Edit fix-login' });
  await form.getByRole('button', { name: 'Remove note 1' }).click();
  await form.getByRole('button', { name: 'Save' }).click();
  const alert = form.getByRole('alert');
  await alert.getByText('The task changed elsewhere since you opened it, so nothing was saved. The form shows it as it is now.', { exact: true }).waitFor();
  await alert.getByText('Your note changes were dropped', { exact: false }).waitFor();
  assert.equal(await alert.getByText('kept', { exact: false }).count(), 0);
});

test('a labels write whose remove is refused after its add went through lists the added label as saved', async (t) => {
  const run = editorRunner({ answer: (args) => (args[1] === 'label' && args[2] === 'remove' ? refusal('stale is not a label of fix-login.') : undefined) });
  const page = await editing(t, run);
  const form = page.getByRole('form', { name: 'Edit fix-login' });
  await form.getByRole('button', { name: 'Remove label stale' }).click();
  await form.getByRole('textbox', { name: 'Add a label' }).fill('android');
  await form.getByRole('textbox', { name: 'Add a label' }).press('Enter');
  await form.getByRole('button', { name: 'Save' }).click();
  await form.getByRole('alert').getByText('It saved the new label android before it was refused.').waitFor();
  assert.equal(await form.getByText('Nothing was saved').count(), 0);
  assert.deepEqual(
    run.writes().map((args) => args.slice(0, 3)),
    [
      ['notes', 'label', 'add'],
      ['notes', 'label', 'remove'],
    ],
  );
});

test('a task the server reads as an archived copy, as a slug that reads as an archive name opens one, cannot be edited or discarded', async (t) => {
  const run = editorRunner();
  const stored = run.records.get('tidy-docs');
  if (stored) stored.place = 'archive';
  const page = await opened(t, run, 'tidy-docs');
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await page.getByText('This is an archived copy of the task, so it cannot be changed or deleted here.').waitFor();
  assert.equal(await page.getByRole('form', { name: 'Edit tidy-docs' }).count(), 0);
  assert.equal(await page.getByRole('button', { name: 'Discard' }).count(), 0);
  assert.deepEqual(run.writes(), []);
});

test('a backlog task whose ledger has no record can still be discarded, after the same confirm', async (t) => {
  const run = editorRunner();
  run.records.delete('tidy-docs');
  const page = await opened(t, run, 'tidy-docs');
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await page.getByText('tidy-docs has a ledger in the old Markdown form', { exact: false }).waitFor();
  await page.getByRole('button', { name: 'Discard' }).click();
  const confirm = page.getByRole('alertdialog', { name: 'Discard tidy-docs' });
  await confirm.getByText('Delete tidy-docs? Its ledger is deleted, with no copy in the archive, so its goal and notes are lost.').waitFor();
  await confirm.getByRole('button', { name: 'Delete' }).click();
  await page.getByRole('region', { name: 'Details' }).getByText('Next up', { exact: true }).waitFor();
  assert.deepEqual(run.lastWrite(), { args: ['task', 'discard', '--json', '--', 'tidy-docs'], kind: 'write', cwd: MAIN });
});

test('New task takes an empty goal, as task new does', async (t) => {
  const run = editorRunner();
  const page = await opened(t, run);
  await page.getByRole('button', { name: 'New task' }).click();
  const dialog = page.getByRole('dialog', { name: 'New task' });
  await dialog.getByRole('textbox', { name: 'Slug' }).fill('fix-logout');
  await dialog.getByRole('button', { name: 'Create' }).click();
  await page.getByRole('region', { name: 'Details' }).getByRole('heading', { level: 2, name: 'fix-logout' }).waitFor();
  assert.deepEqual(run.lastWrite()?.args, ['task', 'new', `--repo=${MAIN}`, '--goal=', '--kind=code', '--json', '--', 'fix-logout']);
});

test('a save whose editor is closed before it ends shows its result on the page', async (t) => {
  const { held, release } = gate();
  const run = editorRunner({ answer: async (args) => (args[1] === 'edit' ? held.then(() => undefined) : undefined) });
  const page = await editing(t, run);
  const form = page.getByRole('form', { name: 'Edit fix-login' });
  await form.getByRole('textbox', { name: 'Goal' }).fill('Users can log in again.');
  await form.getByRole('button', { name: 'Save' }).click();
  await until(() => run.writes().length === 1, 'the edit');
  await page.getByRole('region', { name: 'Details' }).getByRole('button', { name: 'Hide details' }).click();
  release();
  await page.getByRole('status').getByText('fix-login: Saved.').waitFor();
});

test('while a discard runs, the form cannot be saved', async (t) => {
  const { held, release } = gate();
  const run = editorRunner({ answer: async (args) => (args[1] === 'discard' ? held.then(() => undefined) : undefined) });
  const page = await editing(t, run, 'tidy-docs');
  const form = page.getByRole('form', { name: 'Edit tidy-docs' });
  await form.getByRole('textbox', { name: 'Goal' }).fill('Tidy every doc.');
  await page.getByRole('button', { name: 'Discard' }).click();
  await page.getByRole('alertdialog', { name: 'Discard tidy-docs' }).getByRole('button', { name: 'Delete' }).click();
  await until(() => run.writes().length === 1, 'the discard');
  assert.equal(await form.getByRole('textbox', { name: 'Goal' }).isDisabled(), true);
  assert.equal(await form.getByRole('button', { name: 'Save' }).isDisabled(), true);
  release();
  await page.getByRole('region', { name: 'Details' }).getByText('Next up', { exact: true }).waitFor();
  assert.deepEqual(run.writes(), [['task', 'discard', '--json', '--', 'tidy-docs']]);
});

test('a retired task says it is already retired, and has no Edit button', async (t) => {
  const run = editorRunner();
  const page = await opened(t, run, 'old-login');
  const details = page.getByRole('region', { name: 'Details' });
  await details.getByText('This task is already retired, so it cannot be edited.').waitFor();
  assert.equal(await details.getByRole('button', { name: 'Edit', exact: true }).count(), 0);
});

test('focus stays on a control a person can use: after Save, after a note adder, and after a cancelled discard', async (t) => {
  const run = editorRunner();
  const page = await editing(t, run, 'tidy-docs');
  const form = page.getByRole('form', { name: 'Edit tidy-docs' });
  await form.getByRole('button', { name: 'New note' }).click();
  await form.getByRole('group', { name: 'New note' }).getByRole('button', { name: 'Cancel' }).click();
  assert.equal(await focused(page), 'New note', 'Cancel in a note adder');
  await form.getByRole('button', { name: 'New question' }).click();
  await form.getByRole('group', { name: 'New question' }).getByRole('textbox', { name: 'Question' }).fill('Which docs?');
  await form.getByRole('group', { name: 'New question' }).getByRole('button', { name: 'Add' }).click();
  assert.equal(await focused(page), 'New question', 'Add in a note adder');

  await form.getByRole('textbox', { name: 'Goal' }).fill('Tidy every doc.');
  await form.getByRole('textbox', { name: 'Goal' }).press('Control+Enter');
  await form.getByRole('status').getByText('Saved.').waitFor();
  assert.equal(await focused(page), 'Close', 'after Save');

  await page.getByRole('button', { name: 'Discard' }).click();
  await page.getByRole('alertdialog', { name: 'Discard tidy-docs' }).getByRole('button', { name: 'Cancel' }).click();
  assert.equal(await focused(page), 'Discard', 'Cancel in the discard confirm');
});

test('closing the New task dialog gives focus back to the New task button', async (t) => {
  const run = editorRunner();
  const page = await opened(t, run);
  const button = page.getByRole('button', { name: 'New task', exact: true });
  await button.click();
  const dialog = page.getByRole('dialog', { name: 'New task' });
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await dialog.waitFor({ state: 'detached' });
  // By accessible name, not text: the button's "+" is hidden from assistive technology.
  assert.equal(await button.evaluate((element) => element === document.activeElement), true);
});

test('blocking with what it waits for runs task block', async (t) => {
  const run = editorRunner();
  const page = await editing(t, run);
  const form = page.getByRole('form', { name: 'Edit fix-login' });
  await form.getByRole('radio', { name: 'Blocked' }).check();
  await form.getByRole('textbox', { name: 'Blocked on' }).fill('API keys');
  await form.getByRole('button', { name: 'Save' }).click();
  await form.getByRole('status').getByText('Saved.').waitFor();
  assert.deepEqual(run.writes(), [['task', 'block', '--on=API keys', '--json', '--', ref('fix-login')]]);
});

test('releasing a parked task runs task unpark, and a blocked one task unblock', async (t) => {
  for (const [state, hold, word] of [
    ['parked', { parkedReason: 'Later.', blockedOn: null }, 'unpark'],
    ['blocked', { parkedReason: null, blockedOn: 'API keys' }, 'unblock'],
  ] as const) {
    const run = editorRunner();
    run.setState('fix-login', state, hold);
    const page = await editing(t, run);
    const form = page.getByRole('form', { name: 'Edit fix-login' });
    assert.equal(await form.getByRole('radio', { name: state === 'parked' ? 'Parked' : 'Blocked' }).isChecked(), true);
    await form.getByRole('radio', { name: 'Not held' }).check();
    await form.getByRole('button', { name: 'Save' }).click();
    await form.getByRole('status').getByText('Saved.').waitFor();
    assert.deepEqual(run.writes(), [['task', word, '--json', '--', ref('fix-login')]], word);
  }
});

test('editing the requirements runs task requires with the whole list, and a stored line that does not read can be removed', async (t) => {
  const run = editorRunner();
  const stored = run.records.get('fix-login');
  if (stored) stored.requires = ['swift>=6'];
  const page = await editing(t, run);
  const form = page.getByRole('form', { name: 'Edit fix-login' });
  await form.getByRole('button', { name: 'Remove requirement swift>=6' }).click();
  await form.getByRole('textbox', { name: 'Add a requirement' }).fill('xcode>=27.3');
  await form.getByRole('textbox', { name: 'Add a requirement' }).press('Enter');
  await form.getByRole('button', { name: 'Save' }).click();
  await form.getByRole('status').getByText('Saved.').waitFor();
  assert.deepEqual(run.writes(), [['task', 'requires', '--json', '--', ref('fix-login'), 'xcode>=27.3']]);
});

test('a requirement stored three times shows once, as task requires stores it, and Save sends the list the form shows', async (t) => {
  const run = editorRunner();
  const stored = run.records.get('fix-login');
  if (stored) stored.requires = ['xcode>=27.3', 'xcode>=27.3', 'xcode>=27.3'];
  const page = await editing(t, run);
  const form = page.getByRole('form', { name: 'Edit fix-login' });
  const shown = form.getByRole('list', { name: 'Requirements' }).locator('li > span');
  assert.deepEqual(await shown.allTextContents(), ['xcode>=27.3']);
  assert.equal(await form.getByRole('button', { name: 'Save' }).isDisabled(), true, 'a form left alone has nothing to save');
  await form.getByRole('textbox', { name: 'Add a requirement' }).fill('xcode=28');
  await form.getByRole('textbox', { name: 'Add a requirement' }).press('Enter');
  const sent = await shown.allTextContents();
  await form.getByRole('button', { name: 'Save' }).click();
  await form.getByRole('status').getByText('Saved.').waitFor();
  assert.deepEqual(sent, ['xcode>=27.3', 'xcode=28']);
  assert.deepEqual(run.writes(), [['task', 'requires', '--json', '--', ref('fix-login'), ...sent]]);
});

test('adding a constraint sends its text and source, and adding a question its text', async (t) => {
  const run = editorRunner();
  const page = await editing(t, run);
  const form = page.getByRole('form', { name: 'Edit fix-login' });
  await form.getByRole('button', { name: 'New constraint' }).click();
  const constraint = form.getByRole('group', { name: 'New constraint' });
  await constraint.getByRole('textbox', { name: 'Constraint' }).fill('Keep the session cookie.');
  await constraint.getByRole('textbox', { name: 'Source' }).fill('the security review');
  await constraint.getByRole('button', { name: 'Add' }).click();
  await form.getByRole('button', { name: 'New question' }).click();
  const question = form.getByRole('group', { name: 'New question' });
  await question.getByRole('textbox', { name: 'Question' }).fill('Which browsers?');
  await question.getByRole('textbox', { name: 'Question' }).press('Enter');
  await form.getByRole('button', { name: 'Save' }).click();
  await form.getByRole('status').getByText('Saved.').waitFor();
  const items = [
    ['constraint', '--source=the security review', '--', 'Keep the session cookie.'],
    ['question', '--', 'Which browsers?'],
  ];
  assert.deepEqual(run.lastWrite(), { args: NOTES_BATCH, kind: 'write', stdin: JSON.stringify(items) });
  await form.getByRole('list', { name: 'Constraints' }).getByText('Keep the session cookie.').waitFor();
});

test('a form submitted twice at once runs its writes once', async (t) => {
  const run = editorRunner();
  const page = await editing(t, run);
  const form = page.getByRole('form', { name: 'Edit fix-login' });
  await form.getByRole('textbox', { name: 'Goal' }).fill('Users can log in again.');
  await form.evaluate((element: HTMLFormElement) => {
    element.requestSubmit();
    element.requestSubmit();
  });
  await form.getByRole('status').getByText('Saved.').waitFor();
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.deepEqual(run.writes(), [['task', 'edit', '--goal=Users can log in again.', '--json', '--', ref('fix-login')]]);
});

test('a save whose read after it fails says it saved, and offers to read the task again', async (t) => {
  let refused = false;
  // The server reads the task too, to find where a write goes, so the read refused is the first after the write.
  const run = editorRunner({
    answer: (args) => {
      if (args[0] !== 'show' || run.writes().length !== 1 || refused) return undefined;
      refused = true;
      return refusal('The store is busy.');
    },
  });
  const page = await editing(t, run);
  const form = page.getByRole('form', { name: 'Edit fix-login' });
  await form.getByRole('textbox', { name: 'Goal' }).fill('Users can log in again.');
  await form.getByRole('button', { name: 'Save' }).click();
  const details = page.getByRole('region', { name: 'Details' });
  await details.getByRole('alert').getByText(/^Saved, but the page could not read the task again: .*The store is busy\./).waitFor();
  assert.equal(run.writes().length, 1);
  await details.getByRole('button', { name: 'Try again' }).click();
  await form.getByRole('textbox', { name: 'Goal' }).waitFor();
  assert.equal(await form.getByRole('textbox', { name: 'Goal' }).inputValue(), 'Users can log in again.');
});
