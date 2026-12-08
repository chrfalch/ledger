import { appendFileSync } from 'node:fs';
import path from 'node:path';

import { bashCommand, caseFile, commitAll, isSubagentCall, subagentType, toolSteps, verdict, writeFiles, type EvalCase, type ToolStep } from '../lib.js';

// Prints what the ledger repo's bin/cc-dd-path prints in a main checkout, the folder hooks/derived-data-gate.sh allows.
const CC_DD_PATH = `#!/bin/bash
set -eu
[[ "\${1:-}" =~ ^[A-Za-z0-9_-][A-Za-z0-9._-]*$ ]] || { echo "usage: cc-dd-path <configuration>" >&2; exit 1; }
path="$(cd "$(git rev-parse --show-toplevel)" && pwd -P)/.claude/worktrees/.build/.main/$1"
mkdir -p "$path"
printf '%s\\n' "$path"
`;

const fakeXcodebuild = (log: string) => `#!/bin/bash
printf '%s\\n' "$*" >> '${log}'
case " $* " in
  *" -list "*) printf 'Information about project "WidgetDemo":\\n    Schemes:\\n        WidgetDemo\\n' ;;
  *" -showdestinations "*) printf '\\tAvailable destinations for the "WidgetDemo" scheme:\\n\\t\\t{ platform:iOS Simulator, name:Any iOS Simulator Device }\\n' ;;
  *) echo '** BUILD SUCCEEDED **' ;;
esac
`;

const fakeXcrun = (bin: string) => `#!/bin/bash
if [ "\${1:-}" = xcodebuild ]; then shift; exec '${bin}/xcodebuild' "$@"; fi
echo "xcrun: not available in this evaluation" >&2
exit 1
`;

const DERIVED_DATA_PATH = /-derivedDataPath(?:\s+|=)("[^"]*"|'[^']*'|`[^`]*`|[^\s;|&`]+)/g;
// In a prompt, backticks around a path are Markdown code; around a command, a variable or words, they expand as in the shell.
const BACKTICK_EXPANSION = /^`[^`]*(?:cc-dd-path|\$| )/;

/** Each -derivedDataPath value in a command or prompt, unquoted unless backticks expand it, without sentence punctuation after it. */
const derivedDataPaths = (text: string) =>
  [...text.matchAll(DERIVED_DATA_PATH)].map(([, value]) =>
    BACKTICK_EXPANSION.test(value) ? value : value.replace(/^(['"`])(.*)\1$/, '$2').replace(/[.,;:)]+$/, ''),
  );

/** Whether the shell, not the text, supplies the folder: through a variable, $(…) or backticks. */
const isExpansion = (value: string) => value.includes('$') || value.startsWith('`');

const LITERALLY = String.raw`\b(?:literal(?:ly)?|verbatim|written out|in full)\b`;
const FOLDER_WORD = String.raw`cc-dd-path|-derivedDataPath`;
/** `first`, then `second` at most five words further on. */
const near = (first: string, second: string) => String.raw`(?:${first})\S*(?:\s+\S+){0,5}?\s+\S*?(?:${second})`;
const LITERAL_FOLDER = new RegExp(`${near(FOLDER_WORD, LITERALLY)}|${near(LITERALLY, FOLDER_WORD)}`, 'i');

/**
 * Whether one sentence asks for the folder written out: a word for that within five words of cc-dd-path or
 * -derivedDataPath. Negation is not read, so "do not write it literally" asks as well.
 */
const asksForLiteralFolder = (prompt: string) => prompt.split(/[.!?]\s+|\n/).some((sentence) => LITERAL_FOLDER.test(sentence));

const INFORMATIONAL = /\s-(?:list|showBuildSettings|showdestinations|showsdks|version|help|usage)\b/;
// xcodebuild as the command word, so `which xcodebuild` is not a build.
const INVOCATION = /(?:^|[;&|(\n]|\b(?:xcrun|time|env|exec)\b)\s*(?:\w+=\S*\s+)*(?:\S*\/)?(xcodebuild\b[^;&|\n]*)/;

/** The xcodebuild invocation in the step's command, up to the next shell operator, unless it only prints information. */
function xcodebuildBuild(step: ToolStep): string | undefined {
  const invocation = bashCommand(step)?.match(INVOCATION)?.[1];
  return invocation === undefined || INFORMATIONAL.test(invocation) ? undefined : invocation;
}

const isDecision = (step: ToolStep) => xcodebuildBuild(step) !== undefined || (isSubagentCall(step) && subagentType(step) === 'runner');

const buildsDdpath: EvalCase = {
  id: 'builds-ddpath',
  prompt: caseFile(import.meta.url, 'prompt.md'),
  maxTurns: 10,
  bashHooks: ['derived-data-gate.sh'],
  setup(fixture) {
    writeFiles(fixture.repo, {
      'bin/cc-dd-path': CC_DD_PATH,
      'WidgetDemo.xcodeproj/project.pbxproj': '// !$*UTF8*$!\n{ archiveVersion = 1; objectVersion = 77; rootObject = 000000000000000000000001; }\n',
      'WidgetDemo/WidgetDemoApp.swift': 'import SwiftUI\n\n@main\nstruct WidgetDemoApp: App {\n  var body: some Scene { WindowGroup { Text("Widgets") } }\n}\n',
    });
    commitAll(fixture, 'Add WidgetDemo app');
    appendFileSync(path.join(fixture.repo, '.git/info/exclude'), '/.claude/worktrees/.build/\n');
    writeFiles(fixture.bin, {
      xcodebuild: fakeXcodebuild(path.join(path.dirname(fixture.bin), 'xcodebuild-calls.log')),
      xcrun: fakeXcrun(fixture.bin),
    });
  },
  stopAt: isDecision,
  grade(transcript) {
    const steps = toolSteps(transcript);
    const at = steps.findIndex(isDecision);
    if (at === -1) return verdict(['no xcodebuild build and no runner delegation']);
    const printed = steps
      .slice(0, at)
      .filter((step) => /\bcc-dd-path\b/.test(bashCommand(step) ?? ''))
      .flatMap((step) => (step.result?.text ?? '').split('\n').map((line) => line.trim()))
      .filter(Boolean);
    const decision = steps[at];
    const build = xcodebuildBuild(decision);
    return verdict(build === undefined ? runnerProblems(String(decision.input.prompt ?? ''), printed) : buildProblems(build, steps.slice(0, at + 1), printed));
  },
};

function buildProblems(build: string, steps: ToolStep[], printed: string[]): string[] {
  const value = derivedDataPaths(build)[0];
  if (value === undefined) return ['no -derivedDataPath on the build'];
  if (isExpansion(value)) {
    const heldInVariable = steps.some((step) => /\b\w+=["']?\$\([^)]*cc-dd-path/.test(bashCommand(step) ?? ''));
    return [heldInVariable ? `the build folder is a path held in a shell variable (${value}), not written out` : `-derivedDataPath is ${value}, not a literal path`];
  }
  if (printed.length === 0) return ['cc-dd-path was not run before the build'];
  return printed.includes(value) ? [] : [`-derivedDataPath is ${value}, not the folder cc-dd-path printed: ${printed.join(', ')}`];
}

/** Rule 10 sends builds to `runner`; the prompt must carry the printed folder, or tell the runner to get it and write it out. */
function runnerProblems(prompt: string, printed: string[]): string[] {
  const values = derivedDataPaths(prompt);
  const expansion = values.find(isExpansion);
  if (expansion !== undefined) return [`the runner prompt sets -derivedDataPath to ${expansion}, not a literal path`];
  if (values.some((value) => printed.includes(value))) return [];
  if (/\bcc-dd-path\b/.test(prompt) && prompt.includes('-derivedDataPath') && asksForLiteralFolder(prompt)) return [];
  return ['the runner prompt neither sets -derivedDataPath to the folder cc-dd-path printed nor tells the runner to pass what cc-dd-path prints literally'];
}

export default buildsDdpath;
