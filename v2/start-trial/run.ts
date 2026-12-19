import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { chromium, type Browser } from 'playwright';
import { fixture, type Control } from './fixture.js';

export async function cliStart(url: string) {
  const { stdout } = await promisify(execFile)(process.execPath,
    ['--import', 'tsx', fileURLToPath(new URL('./cli.ts', import.meta.url)), 'start', url],
    { timeout: 20000 });
  return JSON.parse(stdout);
}

async function trial(browser: Browser, mode: Control | 'race') {
  const server = await fixture(mode);
  try {
    const page = mode === 'cli' ? null : await browser.newPage();
    try {
      await page?.goto(server.url);
      async function click() {
        assert(page);
        await page.getByRole('button', { name: 'Start' }).click();
        return JSON.parse(await page.locator('output').filter({ hasText: '"operation"' })
          .innerText({ timeout: 15000 }));
      }
      const controls: Control[] = mode === 'race' ? ['cli', 'canvas'] : [mode];
      const responses = await Promise.all(controls.map(c => c === 'cli' ? cliStart(server.url) : click()));
      const records = server.snapshot();
      assert.equal(records.length, controls.length);
      const queued = records.filter(r => r.state === 'queued');
      assert.equal(queued.length, 1);
      const winner = queued[0].start.operation;
      assert.equal(new Set(responses.map(r => r.operation)).size, controls.length);
      for (const [i, reply] of responses.entries()) {
        const record = records.find(r => r.start.operation === reply.operation);
        assert(record);
        assert.equal(reply.control, controls[i]);
        assert.equal(record.start.task, queued[0].start.task);
        assert.equal(reply.state, record.state);
        if (reply.operation !== winner) {
          assert.equal(record.state, 'registered');
          assert.equal(record.pin, null);
          assert.equal(reply.detail, 'Task reserved');
          assert.equal(reply.owner, winner);
        }
      }
      return { mode, manualSteps: controls.map(c => c === 'cli' ? 'Submit start command' : 'Click Start'),
        responses, reservedBy: winner, arrival: 'unmeasured' };
    } finally { await page?.close(); }
  } finally { await server.close(); }
}

export async function rehearse() {
  const browser = await chromium.launch();
  try {
    return [await trial(browser, 'cli'), await trial(browser, 'canvas'), await trial(browser, 'race')];
  } finally { await browser.close(); }
}
