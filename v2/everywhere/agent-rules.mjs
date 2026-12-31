// Installs one fixed rule for the agents on this account. Claude gets a file of
// its own. Codex reads a single global file, and Antigravity inside T3 Code does
// not see ~/.gemini/config/rules, so both get a marked section there. Nothing
// outside Ledger's own section is changed, and a file that cannot be changed
// safely is skipped, so the rule never blocks an installation.
import fs from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { change, read, replace } from './distribute.mjs';

const marker = 'ledger-task-rule';

export const rule = `# Ledger

- When work in this chat has a Ledger task, keep that task updated without being asked. The \`ledger-everywhere\` skill explains how.
- Update it when work starts, a PR opens, something gets blocked, the plan changes or work finishes. Do it before you tell me about it.
- If you split the work, give each part its own task. The agent that splits it keeps all of them updated. If another agent gave you the work, report to that agent instead.
- When you name a task to me, link it by its title to the canvas URL that Ledger returns for it. A bare task ID is not a link.
- Keep the task links in your summary when the chat is compacted.
- After a compaction, load the \`ledger-everywhere\` skill again before you use Ledger. The copy in your context can be old or missing.
- If you don't already know of a task for the work, don't check for one. If the work grows into several parts or PRs, ask me once if I want it tracked.`;

const exists = path => fs.existsSync(path);

// Codex reads the override instead of AGENTS.md when it has any text.
function textOf(path) {
  try { return fs.readFileSync(path, 'utf8'); }
  catch { return ''; }
}

function targets(home) {
  const codex = join(home, '.codex');
  const override = join(codex, 'AGENTS.override.md');
  const overridden = textOf(override).trim() !== '';
  return [
    { provider: 'claude', root: join(home, '.claude'), path: join(home, '.claude/rules/ledger.md'), own: true },
    { provider: 'codex', root: codex, path: join(codex, 'AGENTS.md'), active: !overridden },
    { provider: 'codex', root: codex, path: override, active: overridden },
    { provider: 'antigravity', root: join(home, '.gemini'), path: join(home, '.gemini/AGENTS.md') },
  ];
}

// Folders may be links, as in a dotfiles setup. The file itself may not.
const folder = path => exists(path) ? fs.realpathSync(path) : join(folder(dirname(path)), basename(path));

function step({ provider, root, path, own, active = true }, enabled) {
  const block = enabled && active ? rule : '';
  const marked = textOf(path).includes(marker);
  if (!exists(root) || (!block && !marked)) return null;
  const before = read(join(folder(dirname(path)), basename(path)));
  if (own && before.text !== null && !marked) throw Error('This file was not created by Ledger');
  const next = change(before, block, marker);
  const action = next === before.text ? 'unchanged' : next === null ? 'remove' : before.text === null ? 'create' : 'update';
  return { before, next, result: { provider, path, action } };
}

function run(home, enabled, write) {
  const results = [];
  for (const target of targets(home)) {
    try {
      const plan = step(target, enabled);
      if (!plan) continue;
      if (write && plan.result.action !== 'unchanged') replace(plan.before, plan.next, []);
      results.push(plan.result);
    } catch (error) {
      results.push({ provider: target.provider, path: target.path, action: 'skipped', reason: error.message });
    }
  }
  return results;
}

export const sync = (home, enabled) => run(home, enabled, true);
// What a sync would do now. Every action reads "unchanged" on a healthy installation.
export const check = (home, enabled) => run(home, enabled, false);
