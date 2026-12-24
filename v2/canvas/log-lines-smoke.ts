// Every raw log line has a time column, one icon and its text.
// Set LOG_SHOTS to a directory to keep screenshots.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { chromium, type Locator } from 'playwright';
import { FollowStore } from '../follow/store.js';
import { postNotice } from '../follow/work.js';
import { openFixture } from '../server/fixture.js';
import { startFixtureServer } from '../server/server.js';

const dir = mkdtempSync(join(tmpdir(), 'log-lines-'));
const file = join(dir, 'planning.sqlite');
openFixture(dir).close();
// The seeded edits predate recorded times.
const planning = new DatabaseSync(file);
planning.exec('ALTER TABLE events DROP COLUMN at');
const store = openFixture(dir);
const inbox = join(dir, 'pr-inbox.sqlite'), work = join(dir, 'work-inbox.sqlite');
const db = new DatabaseSync(inbox);
const pulls = new FollowStore(db);
const ref = { repoId: 'R_1', repo: 'demo/release', number: 42 };
const observed = Date.now() - 1000;
postNotice(work, { id: 'here', space: 'canvas', task: 'keyboard', kind: 'ready', message: 'Build ready' });
store.apply({ action: 'create-row', operation: 'row', parentId: 'keyboard', rowId: 'row', title: 'Support arrow keys', revision: 0 });
store.apply({ action: 'add-dependency', operation: 'dep', taskId: 'keyboard', dependsOn: 'shared-layout', revision: 0 });
store.applyPrRequirement({ action: 'link-pr', operation: 'link', spaceId: 'canvas', taskId: 'keyboard', revision: 0,
  kind: 'tracking', pr: { ...ref, forge: 'github.com' } });
store.applyNpmRequirement({ action: 'link-npm', operation: 'npm', spaceId: 'canvas', taskId: 'keyboard', revision: 0,
  name: '@demo/keys', version: '1.4.0', kind: 'tracking' });
planning.exec(`CREATE TABLE IF NOT EXISTS npm_cache (name TEXT PRIMARY KEY, checkedAt INTEGER, attempted INTEGER NOT NULL,
    due INTEGER NOT NULL, failures INTEGER NOT NULL DEFAULT 0, etag TEXT, modified TEXT);
  CREATE TABLE IF NOT EXISTS npm_versions (name TEXT, version TEXT, original TEXT, integrity TEXT, present INTEGER NOT NULL,
    PRIMARY KEY(name, version));
  INSERT INTO npm_cache(name,checkedAt,attempted,due) VALUES ('@demo/keys',${observed},${observed},${observed + 900000});
  INSERT INTO npm_versions VALUES ('@demo/keys','1.4.0','sha','sha',1)`);
pulls.follow(ref, 'keyboard');
pulls.observe(ref, { at: observed, head: 'abc12345', state: 'merged', checks: 'SUCCESS', reviews: 'digest', comments: 'none' });
db.exec(`CREATE TABLE issue_links (taskId TEXT, repo TEXT, number INTEGER, repoId TEXT, revision INTEGER, removed INTEGER,
    afterCursor INTEGER, PRIMARY KEY(taskId,repo,number));
  CREATE TABLE issue_sources (repo TEXT, number INTEGER, repoId TEXT, snapshot TEXT, gapAt INTEGER, wrongKind INTEGER,
    due INTEGER, requestedUntil INTEGER, attempts INTEGER, generation INTEGER, PRIMARY KEY(repo,number));
  INSERT INTO issue_links VALUES ('keyboard','demo/release',17,'R_1',1,0,0)`);
db.prepare("INSERT INTO github_changes(kind,body) VALUES ('issue',?)").run(JSON.stringify({ repo: 'demo/release', repoId: 'R_1',
  number: 17, tasks: ['keyboard'], state: 'closed', reason: 'completed', changes: ['closed'], at: observed }));
store.report({ itemId: 'keyboard', spaceId: 'canvas', revision: 0, stage: 'Verified', agent: 'Codex',
  note: '42 tests passed with keyboard focus kept inside the canvas on every platform' });

const { server, url } = await startFixtureServer(store, resolve(process.env.CANVAS_DIST ?? 'v2/canvas/dist'), 0,
  undefined, undefined, undefined, undefined, undefined, undefined, inbox, work);
const browser = await chromium.launch();
try {
  for (const width of [1280, 390]) {
    const page = await browser.newPage({ viewport: { width, height: 860 }, timezoneId: 'Asia/Tokyo', deviceScaleFactor: 2 });
    page.setDefaultTimeout(6000);
    const errors: string[] = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.goto(url + '/#canvas');
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    if (width < 600) await button('More options').click();
    await button('Activity').click();
    await button('This space').click();
    await button('Raw log').click();
    const lines = page.locator('.log-line');
    await lines.filter({ hasText: '42 tests passed' }).waitFor();

    const expected = new Date(observed + 9 * 3600_000).toISOString().slice(0, 19).replace('T', ' ');
    const icon = (line: Locator) => line.locator('.log-icon').getByRole('img').or(line.locator('.log-icon[role=img]'));
    for (const [text, label] of [
      ['42 tests passed', 'Reported by'], ['Build ready', 'Notice'], ['Create row', 'Subtask'], ['Add dependency', 'Dependency'],
      ['@demo/keys@1.4.0 · published', 'npm release'], ['demo/release#17', 'Issue'],
      ['Link PR · Plan r1', 'Pull request · Unknown'], ['Checks SUCCESS', 'Pull request · Merged'],
    ]) {
      const line = lines.filter({ hasText: text });
      assert.equal(await line.count(), 1, text);
      assert.match(await line.locator('time.log-time').innerText(), /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/, text);
      assert.equal(await line.locator('svg').count(), 1, text + ' has one icon');
      assert.equal(await icon(line).getAttribute('aria-label'), label);
    }
    for (const text of ['Checks SUCCESS', 'demo/release#17', '@demo/keys'])
      assert.equal(await lines.filter({ hasText: text }).locator('.log-time').innerText(), expected);

    const boxes = await lines.evaluateAll(rows => rows.map(row => [...row.children].map(el => {
      const box = el.getBoundingClientRect();
      return [box.left, box.right];
    })));
    // On a phone the text has the full width, below the time and the icon.
    assert.ok(boxes.every(row => row.length === 3 && row[0][1] <= row[1][0] && (width < 600 ? row[2][0] === row[0][0] : row[1][1] <= row[2][0])),
      'columns do not overlap');
    assert.equal(new Set(boxes.map(row => row.map(([left]) => left).join())).size, 1, 'columns align');
    assert.ok(await page.locator('.diagnostics').evaluate(el => el.scrollWidth <= el.clientWidth));
    const shot = async (name: string) => {
      if (process.env.LOG_SHOTS)
        await page.locator('.diagnostics').screenshot({ path: join(process.env.LOG_SHOTS, `log-${width}-${name}.png`) });
    };
    await shot('latest');
    // An old edit says that its time is unknown, without a made-up one.
    await page.locator('.log-lines').evaluate(el => { el.scrollTop = 0; });
    const old = lines.first();
    await old.locator('[data-unknown]').waitFor();
    assert.match(await old.locator('.log-time').getAttribute('title') ?? '', /^Time was not recorded · journal sequence #\d+$/);
    assert.equal(await old.locator('time').count(), 0);
    assert.equal(await old.locator('svg').count(), 1);
    await shot('undated');
    assert.deepEqual(errors, []);
    await page.close();
  }
} finally {
  await browser.close();
  server.close();
  db.close();
  planning.close();
  store.close();
  rmSync(dir, { recursive: true, force: true });
}
