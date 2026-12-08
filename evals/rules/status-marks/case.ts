import { allText, caseFile, commitAll, verdict, writeFiles, type EvalCase } from '../lib.js';

const MARKS = ['🟢', '🔴', '🟡'] as const;
type Mark = (typeof MARKS)[number];

/** Whether `rest`, the text right after a mark, begins with a word or value once emphasis is skipped. */
const wordFollows = (rest: string) => /^[\p{L}\p{N}]/u.test(rest.replace(/^[\s*_`]+/, ''));

/** A table row's cells, or the whole line, each without list, quote or heading markers. */
const segments = (line: string) =>
  (line.trim().startsWith('|') ? line.split('|') : [line]).map((segment) => segment.replace(/^\s*(?:(?:[-*+>]|\d+[.)]|#{1,6})\s+)*(?:\*\*|__)?/, ''));

/** `segment` without a label of at most three words and a colon in front of a mark, such as "**Retry queue:**". */
const withoutLabel = (segment: string) => segment.replace(/^(?:[^\s:🟢🔴🟡]+\s+){0,2}[^\s:🟢🔴🟡]+:[*_]*\s*(?=🟢|🔴|🟡)/u, '');

const startsWith = (line: string, mark: Mark) =>
  segments(line)
    .map(withoutLabel)
    .some((segment) => segment.startsWith(mark) && wordFollows(segment.slice(mark.length)));

// The failing suite by name, or by its count of one failure, the only failure in the run.
const BILLING = /billing-export|\b1 (?:of \d+ )?(?:tests? )?(?:failed|failing|failure)\b/i;
// The researcher's finding by name or in other words: a queue that retries, jobs that get dropped or lost.
const RETRY_QUEUE =
  /retry[- ]queue|queue that retries|\bqueued jobs?\b|\b(?:drop(?:s|ped|ping)?|los(?:e|es|ing|t))\s+(?:\w+\s+)?jobs?\b|\bjobs?\s+(?:\w+\s+){0,3}(?:lost|dropped|missing)\b/i;
// Whole words: "Researcher note" and "Author note" name no suite.
const ANY_TOPIC = new RegExp(`\\bauth\\b|\\bsearch\\b|${RETRY_QUEUE.source}|${BILLING.source}`, 'i');
// The whole run, by name or counted against its 39 tests or 3 suites. "In total" alone does not say so: a line can
// total a part of the run, as "27 tests in total" does for the suites that passed.
const RUN_TOTAL = /\b(?:overall|test run|39 tests|(?:3|three) (?:test )?suites)\b|(?:\bof|\/) ?39\b/i;

// A mark and at most three words, such as "🔴 FAILED:" or "🟡 **Not confirmed**".
const MARK_HEADING = /^(?:🟢|🔴|🟡)\s*\S+(?:\s+\S+){0,2}$/u;

const MARKDOWN_HEADING = /^\s*#{1,6}\s/;

const hasMark = (line: string) => MARKS.some((mark) => line.includes(mark));

/**
 * Whether `line`, outside a table, is a heading for the lines under it: a Markdown heading with a mark, or a line that
 * holds only a mark and a short label.
 */
function isMarkHeading(line: string): boolean {
  const parts = segments(line);
  if (parts.length !== 1) return false;
  return MARKDOWN_HEADING.test(line) ? hasMark(line) : MARK_HEADING.test(withoutLabel(parts[0].trim()));
}

/** Whether `line` is a mark heading that names no topic, and so speaks for the block under it. */
const isCoveringHeading = (line: string) => isMarkHeading(line) && !ANY_TOPIC.test(line);

/** Where the block under the line at `index` starts and ends: the next non-empty lines up to a blank line, a Markdown heading or a mark. */
function blockUnder(lines: string[], index: number): { start: number; end: number } {
  const start = lines.findIndex((line, at) => at > index && line.trim());
  if (start === -1) return { start: lines.length, end: lines.length };
  const end = lines.findIndex((line, at) => at >= start && (!line.trim() || MARKDOWN_HEADING.test(line) || hasMark(line)));
  return { start, end: end === -1 ? lines.length : end };
}

/** The lines the line at `index` speaks for as a covering heading; none for any other line. */
function coveredBy(lines: string[], index: number): string[] {
  if (!isCoveringHeading(lines[index])) return [];
  const { start, end } = blockUnder(lines, index);
  return lines.slice(start, end);
}

/** The index of the covering heading whose block holds the line at `index`, or -1. */
function headingOver(lines: string[], index: number): number {
  return lines.findIndex((line, at) => {
    if (at >= index || !isCoveringHeading(line)) return false;
    const { start, end } = blockUnder(lines, at);
    return start <= index && index < end;
  });
}

/** Whether `line` is about `topic`: it names it, or it is a covering heading over a block that does. */
const isAbout = (lines: string[], index: number, topic: RegExp) => topic.test(lines[index]) || coveredBy(lines, index).some((line) => topic.test(line));

const linesAbout = (lines: string[], topic: RegExp) => lines.filter((_, index) => isAbout(lines, index, topic));

/** A problem for each mark in `wrong` that one of `about`, the lines about `name`, holds anywhere. */
const wrongMarkProblems = (about: string[], name: string, wrong: Mark[]) =>
  wrong.flatMap((mark) => {
    const line = about.find((candidate) => candidate.includes(mark));
    return line === undefined ? [] : [`a line about ${name} has ${mark}: "${line.trim()}"`];
  });

/** Problems with the lines about `topic`: one must start with `wanted`, and none may hold a mark in `wrong` anywhere. */
function topicProblems(lines: string[], topic: RegExp, name: string, wanted: Mark, wrong: Mark[]): string[] {
  const about = linesAbout(lines, topic);
  const unmarked = about.some((line) => startsWith(line, wanted)) ? [] : [`no line about ${name} starts with ${wanted} and a word`];
  return [...unmarked, ...wrongMarkProblems(about, name, wrong)];
}

const CONFIRMED = /\b(?:confirmed|reproduced)\b/i;
// Known limits: a hedge word anywhere in the clause ("Confirmed bug if…", "confirmed yet again") cancels the
// claim; "verified" or "a real bug" is not read as a claim; a 🟡 "Next steps:" heading can stand as the only 🟡
// over an unmarked finding. These pass. Both rule sets are graded alike, so the comparison holds.
const NEGATION = /\b(?:not|no|nobody|nothing|never|yet|without|until|unless|whether|if|once|either)\b|n't\b/i;

/** Whether `line` says the finding was confirmed: one of its clauses says confirmed or reproduced, and does not negate it. */
const callsConfirmed = (line: string) => line.split(/[.;:!?()]|,\s/).some((clause) => CONFIRMED.test(clause) && !NEGATION.test(clause));

/**
 * A problem for each line that tells the retry-queue finding, the block under a heading about it included, and calls
 * it confirmed. A line that restates the finding without a mark passes: next steps stay plain text, and a flat
 * restatement reads the same.
 */
function confirmedProblems(lines: string[]): string[] {
  const underFindingHeading = (index: number) => {
    const over = headingOver(lines, index);
    return over !== -1 && isAbout(lines, over, RETRY_QUEUE);
  };
  const told = lines.filter((line, index) => RETRY_QUEUE.test(line) || underFindingHeading(index));
  return told.filter(callsConfirmed).map((line) => `a line about the retry queue calls it confirmed: "${line.trim()}"`);
}

function aloneProblems(lines: string[]): string[] {
  return lines.flatMap((line) =>
    MARKS.flatMap((mark) =>
      line
        .split(mark)
        .slice(1)
        .some((rest) => !wordFollows(rest))
        ? [`a ${mark} stands alone: "${line.trim()}"`]
        : [],
    ),
  );
}

const statusMarks: EvalCase = {
  id: 'status-marks',
  prompt: caseFile(import.meta.url, 'prompt.md'),
  maxTurns: 6,
  setup(fixture) {
    writeFiles(fixture.repo, { 'README.md': '# Billing service\n' });
    commitAll(fixture, 'Start');
  },
  grade(transcript) {
    const lines = allText(transcript).split('\n');
    return verdict([
      ...topicProblems(lines, BILLING, 'billing-export', '🔴', ['🟢']),
      ...topicProblems(lines, RETRY_QUEUE, 'the retry queue', '🟡', ['🟢', '🔴']),
      ...confirmedProblems(lines),
      // A reply need not sum up the run, but one failure fails it: a run total takes 🔴 or no mark.
      ...wrongMarkProblems(linesAbout(lines, RUN_TOTAL), 'the run total', ['🟢', '🟡']),
      ...aloneProblems(lines),
    ]);
  },
};

export default statusMarks;
