import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import * as path from 'node:path';
import { REPO, run } from './helpers.js';

export const DEPLOY = [path.join(REPO, 'bin/deploy')] as const;

export function markdownNames(directory: string): string[] {
  if (!existsSync(directory)) return [];
  return readdirSync(directory)
    .filter((name) => name.endsWith('.md'))
    .sort();
}

export function rulesIn(home: string): string[] {
  return markdownNames(path.join(home, '.claude', 'rules'));
}

export function agentsIn(home: string): string[] {
  return markdownNames(path.join(home, '.claude', 'agents')).map((name) =>
    path.parse(name).name,
  );
}

export function ruleHashes(): Record<string, string> {
  return Object.fromEntries(
    markdownNames(path.join(REPO, 'rules')).map((name) => [
      name,
      createHash('sha256')
        .update(readFileSync(path.join(REPO, 'rules', name)))
        .digest('hex'),
    ]),
  );
}

export const T3_TEXT = ['delegate_task', 'T3', 'gemini-4-neon', 'Antigravity'];

/** Every deployed rule and note, joined. */
export function rulesAndNotesIn(home: string): string {
  return ['rules', 'notes']
    .flatMap((folder) => markdownNames(path.join(home, '.claude', folder)).map((name) => readFileSync(path.join(home, '.claude', folder, name), 'utf8')))
    .join('\n');
}

/** The T3-only phrases found in the deployed rules and notes, with line breaks read as spaces. */
export function t3TextIn(home: string): string[] {
  const blob = rulesAndNotesIn(home).replace(/\s+/g, ' ');
  return T3_TEXT.filter((phrase) => blob.includes(phrase));
}

/**
 * The issue lines of the drift hook's message, without the one on how far this checkout is behind origin, which depends on
 * when the tests run.
 */
export function driftLines(home: string): string[] {
  const { status, stdout, stderr } = run(home, [path.join(home, '.claude/hooks/deploy-drift.sh')]);
  assert.equal(status, 0, stderr);
  if (stdout === '') return [];
  const { systemMessage } = JSON.parse(stdout) as { systemMessage: string };
  const [header, ...lines] = systemMessage.split('\n').filter((line) => line !== '');
  assert.equal(
    header,
    'ledger: ~/.claude differs from the ledger repo. bin/deploy fixes links, rules and policy entries; check the rest by hand.',
  );
  return lines.filter((line) => !line.startsWith('  ledger checkout is '));
}
