import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { chromium, type Browser, type Page } from 'playwright';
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
  assert.equal(await notes.getByRole('button', { name: 'Remove note 2' }).count(), 1, 'the added note is note 2 now');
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
  await alert.getByText(`ledger task park exited 1: ${error}`).waitFor();
  await alert.getByText('Saved before it stopped: the goal.').waitFor();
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
  await form.getByRole('alert').getByText(`ledger task edit exited 6: ${error} The operator needs to settle this at the command line.`).waitFor();
  await form.getByRole('alert').getByText('Nothing was saved.').waitFor();
});

test('a task whose ledger has no record says the page cannot change it', async (t) => {
  const run = editorRunner();
  run.records.delete('fix-login');
  const page = await opened(t, run);
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await page.getByText('fix-login has a ledger in the old Markdown form, so the page cannot change it. Change it with the ledger CLI.').waitFor();
  assert.equal(await page.getByRole('form', { name: 'Edit fix-login' }).count(), 0);
});
