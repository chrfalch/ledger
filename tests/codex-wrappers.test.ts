import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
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

  test(`Codex wrapper ${agent} waits by the codex-wait note and reads only the output tail`, () => {
    const wait = /\*\*Wait for Codex to end\.\*\*[\s\S]*?(?=\n\d+\. \*\*|$)/.exec(splitAgent(agent).body)?.[0] ?? '';
    assert.ok(wait, 'the body has a "Wait for Codex to end" step');
    assert.match(wait, /`~\/\.claude\/notes\/codex-wait\.md`/);
    assert.ok(!wait.includes('timeout: 600000'), 'the wait step leaves the timeout to the note');
    assert.ok(!wait.includes('state: running'), 'the wait step leaves the loop to the note');
    assert.doesNotMatch(splitAgent(agent).body, /full output/i);
  });
}

test('the codex-wait note holds the wait steps: foreground, --wait, loop, never end the turn, blocked, tail', () => {
  const note = readFileSync(path.join(REPO, 'notes', 'codex-wait.md'), 'utf8');
  assert.match(note, /^---\nneeds: codex\n---\n/);
  assert.match(note, /Never run `codex` directly/);
  assert.match(note, /`codex-run wait --wait \d+ <dir>`/);
  assert.match(note, /`timeout: 600000`/);
  assert.match(note, /`state: running`/);
  assert.match(note, /\bagain\b/);
  assert.match(note, /\bnever end (your|the) turn\b/i);
  assert.match(note, /`failed`[\s\S]*`killed`[\s\S]*\bblocked\b/);
  assert.match(note, /`tail -n 200 <dir>\/output`/);
  assert.doesNotMatch(note, /\bMonitor\b|done-file|run_in_background/);
});

test('only the codex-wait note writes out the wait steps', () => {
  const hits = ['agents', 'rules', 'notes'].flatMap((dir) =>
    readdirSync(path.join(REPO, dir))
      .filter((name) => name.endsWith('.md'))
      .map((name) => `${dir}/${name}`)
      .filter((file) => /timeout: 600000|state: running/.test(readFileSync(path.join(REPO, file), 'utf8'))),
  );
  assert.deepEqual(hits, ['notes/codex-wait.md']);
});

test('astra-implementer reads the diff stat and per-file diffs, never the full diff', () => {
  const { body } = splitAgent('astra-implementer');
  assert.match(body, /`git diff --stat`/);
  assert.match(body, /`git diff -- <file>`/);
  assert.doesNotMatch(body, /`git diff`/);
});

test('runner waits for long commands by exit notice, not by polling', () => {
  const text = readFileSync(path.join(REPO, 'agents', 'runner.md'), 'utf8');
  assert.doesNotMatch(text, /\bpoll/i);
  assert.match(text, /`timeout`/);
  assert.match(text, /600000/);
});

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
  assert.match(text, /`~\/\.claude\/notes\/codex-wait\.md`/);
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
