import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { REPO } from './helpers.js';

const WRAPPERS = ['sol-implementer', 'astra-implementer', 'astra-reviewer', 'codex-runner'] as const;

function splitAgent(agent: string): { tools: string[]; body: string } {
  const text = readFileSync(path.join(REPO, 'agents', `${agent}.md`), 'utf8');
  const [, frontmatter = '', body = ''] = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text) ?? [];
  const tools = /^tools:(.*)$/m.exec(frontmatter)?.[1] ?? '';
  return { tools: tools.split(',').map((tool) => tool.trim()), body };
}

/** A rule and the note of the same topic, which holds the text the trim moved out of the rule. */
function rule(name: string): string {
  const note = path.join(REPO, 'notes', name.replace(/^\d+-/, ''));
  return [readFileSync(path.join(REPO, 'rules', name), 'utf8'), ...(existsSync(note) ? [readFileSync(note, 'utf8')] : [])].join('\n');
}

const START_FLAGS: Record<(typeof WRAPPERS)[number], RegExp> = {
  'sol-implementer': /`codex-run start <prompt-file> -- exec -m gpt-6\.2-sol -c model_reasoning_effort=<effort>`/,
  'astra-implementer': /`codex-run start <prompt-file> -- exec -m gpt-6\.2-astra -c model_reasoning_effort=<effort>`/,
  'astra-reviewer': /`codex-run start <prompt-file> -- exec -s read-only -m gpt-6\.2-astra -c model_reasoning_effort=high`/,
  'codex-runner': /`codex-run start <prompt-file> -- exec -s read-only -m gpt-6\.2-sol`/,
};

for (const agent of WRAPPERS) {
  test(`Codex wrapper ${agent} starts Codex with codex-run and keeps its own flags`, () => {
    assert.ok(existsSync(path.join(REPO, 'agents', `${agent}.md`)), `agents/${agent}.md exists`);
    const { tools, body } = splitAgent(agent);
    assert.ok(!tools.includes('Monitor'), `tools do not include Monitor: ${JSON.stringify(tools)}`);
    assert.match(body, START_FLAGS[agent]);
    assert.doesNotMatch(body, /\bMonitor\b|done-file|run_in_background/);
    assert.ok(!body.includes('does not apply to a background command'), 'no claim that timeout skips background commands');
  });

  test(`Codex wrapper ${agent} waits in the foreground and never ends its turn while Codex runs`, () => {
    const wait = /\*\*Wait for Codex to end\.\*\*[\s\S]*?(?=\n\d+\. \*\*|$)/.exec(splitAgent(agent).body)?.[0] ?? '';
    assert.ok(wait, 'the body has a "Wait for Codex to end" step');
    assert.match(wait, /`codex-run wait <dir>`/);
    assert.match(wait, /`timeout: 600000`/);
    assert.match(wait, /`state: running`/);
    assert.match(wait, /\bagain\b/);
    assert.match(wait, /\bnever end (your|the) turn\b/i);
    assert.match(wait, /`failed`[\s\S]*`killed`[\s\S]*\bblocked\b/);
  });
}

test('astra-reviewer runs only codex exec read-only, never codex review', () => {
  assert.ok(!splitAgent('astra-reviewer').body.includes('codex review'));
});

test('astra-implementer states the approval policy codex exec runs with, and still forbids changing it', () => {
  const { body } = splitAgent('astra-implementer');
  assert.doesNotMatch(body, /approval policy at\s+`on-request`/);
  assert.match(body, /approval_policy `never`/);
  assert.match(body, /Do not pass `--approve-for-me`, `-a never`/);
  assert.ok(!body.includes('every run reports'), 'no claim that every run reports approval_policy never');
});

test('astra-reviewer can report a run that did not finish as blocked', () => {
  const { body } = splitAgent('astra-reviewer');
  assert.match(body, /^- \*\*Verdict\*\*: .*\| blocked$/m);
});

test('rule 60 sends the wrappers\' wait through codex-run', () => {
  const text = rule('60-subagent-mechanics.md');
  assert.match(text, /`codex-run start`/);
  assert.match(text, /`codex-run wait`/);
  assert.match(text, /`failed` or `killed`[^.]*blocked/);
  assert.doesNotMatch(text, /done-file|\bMonitor\b/);
});

test('the routing rule sends Codex work to a wrapper, not to codex exec', () => {
  assert.ok(!rule('40-model-routing.md').includes('codex exec'), 'rules/40-model-routing.md does not run codex exec');
});

test('the orchestrator never runs the Codex CLI itself', () => {
  assert.ok(
    rule('60-subagent-mechanics.md').includes('never runs `codex exec` or `codex review` itself'),
    'rules/60-subagent-mechanics.md says the orchestrator never runs codex exec or codex review itself',
  );
});
