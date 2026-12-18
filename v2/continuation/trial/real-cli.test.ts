import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { BUDGET_LIMIT, createCliRunner, createRunSession, generateTrialFixtures } from './index.js';

test('trial sessions read generated fixtures through the shipped CLI', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-real-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const trial = generateTrialFixtures(dir);
  const main = fileURLToPath(new URL('../main.ts', import.meta.url));
  const cli = createCliRunner([process.execPath, '--no-warnings', '--import', 'tsx', main]);

  for (const { tier, runs } of trial.pairs) {
    for (const run of runs) {
      await t.test(`${tier} / ${run.arm}`, async () => {
        const session = createRunSession(run, cli);
        const index = await session.readIndex();
        assert.equal(index.exitCode, 0, index.error ?? "CLI read failed");
        const { token, used, sections } = index.parsed as {
          token: string;
          used: number;
          sections: { key: string; characters: number }[];
        };
        assert.equal(used, sections.reduce((sum, section) => sum + section.characters, 0));
        if (tier === 'small') assert.ok(used > 0 && used < 6_000);
        if (tier === 'near') assert.ok(used >= 14_000 && used < BUDGET_LIMIT);
        if (tier === 'over') assert.ok(used > BUDGET_LIMIT);
        const meter = { used, limit: BUDGET_LIMIT, overflow: tier === 'over' };
        assert.deepEqual(session.trace().meter, meter);

        const blocked = run.arm === 'full' && meter.overflow;
        if (run.arm === 'full') {
          const full = await session.readFull(token);
          if (blocked) {
            assert.equal(full.exitCode, 1);
            assert.match(full.error ?? '', /exceeds the active budget/);
            assert.equal(full.stdoutBytes, 0);
          } else {
            assert.equal(full.exitCode, 0, full.error ?? "CLI read failed");
            const { text } = full.parsed as { text: string };
            assert.equal(Array.from(text).length, used);
            assert.ok(text.includes(`## Task ${run.taskId}\n`));
          }
        }

        if (run.arm === 'selective' || blocked) {
          const key = `${trial.fixtures[tier].parentId}/description`;
          assert.ok(sections.some(section => section.key === key));
          const result = await session.readSection(key, token);
          assert.equal(result.exitCode, 0, result.error ?? "CLI read failed");
          const { section } = result.parsed as { section: { key: string; text: string } };
          assert.equal(section.key, key);
          assert.match(section.text, /Goal: .+/);
        }

        const trace = session.trace();
        assert.equal(trace.ledgerReads, blocked ? 3 : 2);
        assert.equal(trace.fullBlockedByOverflow, blocked);
        assert.deepEqual(trace.meter, meter);
        assert.ok(trace.stdoutBytes > index.stdoutBytes);
        assert.equal(trace.stdoutBytes, trace.steps.reduce((sum, step) => sum + step.stdoutBytes, 0));
        const integrity = session.verifyIntegrity();
        assert.ok(integrity.ok, integrity.reason ?? "Database changed");
      });
    }
  }
});
