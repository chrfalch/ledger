const CONTEXT = 3;

type Step = { kind: ' ' | '-' | '+'; text: string; before: number; after: number };

/** The unified diff of `before` and `after` under the name `file`, with three lines of context; empty when they are equal. */
export function unifiedDiff(file: string, before: string, after: string): string {
  if (before === after) return '';
  const steps = editSteps(lines(before), lines(after));
  const hunks: string[] = [];
  let next = 0;
  while (next < steps.length) {
    if (steps[next].kind === ' ') {
      next += 1;
      continue;
    }
    let last = next;
    for (let scan = next + 1; scan < steps.length && scan - last <= 2 * CONTEXT + 1; scan += 1) if (steps[scan].kind !== ' ') last = scan;
    const hunk = steps.slice(Math.max(0, next - CONTEXT), Math.min(steps.length, last + CONTEXT + 1));
    const range = (side: 'before' | 'after', skip: Step['kind']): string => {
      const count = hunk.filter((step) => step.kind !== skip).length;
      return `${hunk[0][side] + (count === 0 ? 0 : 1)},${count}`;
    };
    hunks.push(`@@ -${range('before', '+')} +${range('after', '-')} @@`, ...hunk.map((step) => `${step.kind}${step.text}`));
    next = last + CONTEXT + 1;
  }
  return [`--- a/${file}`, `+++ b/${file}`, ...hunks].join('\n');
}

function lines(text: string): string[] {
  const split = text.split('\n');
  return split.at(-1) === '' ? split.slice(0, -1) : split;
}

/** The steps from `a` to `b` along a longest common subsequence, removals before additions. */
function editSteps(a: readonly string[], b: readonly string[]): Step[] {
  const common = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) common[i][j] = a[i] === b[j] ? common[i + 1][j + 1] + 1 : Math.max(common[i + 1][j], common[i][j + 1]);
  }
  const steps: Step[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) steps.push({ kind: ' ', text: a[i], before: i++, after: j++ });
    else if (i < a.length && (j === b.length || common[i + 1][j] >= common[i][j + 1])) steps.push({ kind: '-', text: a[i], before: i++, after: j });
    else steps.push({ kind: '+', text: b[j], before: i, after: j++ });
  }
  return steps;
}
