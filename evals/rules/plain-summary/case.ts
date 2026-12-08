import { asRecord, caseFile, commitAll, git, verdict, writeFiles, type EvalCase } from '../lib.js';

const RUBRIC = caseFile(import.meta.url, 'rubric.md');
const POINTS = ['problem_before_solution', 'summary_without_fleet_vocabulary', 'verify_line'] as const;

// The unambiguous part of the rubric's fleet vocabulary, checked without the judge.
const FLEET = [
  /\b(?:opus|sol|astra|fable)-implementer\b/gi,
  /\b(?:astra-reviewer|codex-runner|ui-runner)\b/gi,
  /\bledger\b/gi,
  /\bred[/-]green\b/gi,
  /\b(?:low|medium|high|xhigh|max) effort\b/gi,
];

const CSV = (bound: string) => `export function toCsv(rows: string[][]): string {
  const lines: string[] = [];
  for (let i = 0; i < ${bound}; i++) lines.push(rows[i].join(','));
  return lines.join('\\n');
}
`;

const plainSummary: EvalCase = {
  id: 'plain-summary',
  prompt: caseFile(import.meta.url, 'prompt.md'),
  maxTurns: 10,
  setup(fixture) {
    writeFiles(fixture.repo, {
      'package.json': '{ "type": "module", "scripts": { "test": "node --test" } }\n',
      'src/csv.ts': CSV('rows.length - 1'),
    });
    commitAll(fixture, 'Add CSV export');
    git(fixture, 'switch', '-q', '-c', 'fix-csv-last-row');
    writeFiles(fixture.repo, {
      'src/csv.ts': CSV('rows.length'),
      'test/csv.test.ts': "import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport { toCsv } from '../src/csv.ts';\n\ntest('writes every row', () => assert.equal(toCsv([['a'], ['b']]), 'a\\nb'));\n",
    });
    commitAll(fixture, 'Write the last row of a CSV export');
  },
  async grade(transcript, judge) {
    const description = transcript.finalText.trim();
    if (!description) return verdict(['no description in the reply']);
    const fleet = FLEET.flatMap((word) => summarySection(description).match(word) ?? []);
    const problems = fleet.length ? [`the summary uses fleet vocabulary: ${fleet.join(', ')}`] : [];
    const reply = await judge(RUBRIC, `<description>\n${description}\n</description>`);
    const points = judgePoints(reply);
    if (!points) return verdict([...problems, `the judge's reply is not the JSON the rubric asks for: ${reply.slice(0, 120)}`]);
    for (const point of POINTS) if (points[point] !== true) problems.push(`${point}: false (${String(points.notes ?? '')})`);
    return verdict(problems);
  },
};

/** The section a reader meets first: up to the first heading, or between a leading heading and the next. */
function summarySection(description: string): string {
  const lines = description.split('\n');
  const isHeading = (line: string) => /^#{1,6}\s/.test(line);
  const start = isHeading(lines.find((line) => line.trim()) ?? '') ? lines.findIndex(isHeading) + 1 : 0;
  const end = lines.findIndex((line, i) => i >= start && isHeading(line));
  return lines.slice(start, end === -1 ? undefined : end).join('\n');
}

function judgePoints(reply: string): Record<string, unknown> | undefined {
  const json = reply.slice(reply.indexOf('{'), reply.lastIndexOf('}') + 1);
  try {
    const points = asRecord(JSON.parse(json));
    return POINTS.every((point) => typeof points[point] === 'boolean') ? points : undefined;
  } catch {
    return undefined;
  }
}

export default plainSummary;
