import { maxSteps, steps } from './steps.js';
import type { Blueprint } from './types.js';

// Preserve the operator's actual selection and order. The text here is
// reviewed in the conversion preview before it becomes ordinary task data.
const review: Record<keyof typeof steps, [string, string]> = {
  triage: ['Triage the PR', 'Report checks, feedback and outstanding risks. Distinguish missing evidence from passing checks.'],
  'expo-bot': ['Check whether an expo-bot review is needed',
    'Check existing reviews. Record why no request is needed, the operator’s decision to skip, or the result of a separately approved request. Obtain separate approval before starting CI.'],
  'wait-review': ['Wait for review',
    'Record the relevant review for this head or an explicit waiver. Keep this task waiting while feedback is outstanding.'],
  review: ['Draft the review', 'Present findings and a recommendation for this head. Publishing or approving requires a separate decision.'],
  rereview: ['Revisit earlier findings', 'Record which findings the new head resolves and which still apply.'],
  approvals: ['Check approvals', 'Report required approvals and identify any still missing on the current head.'],
  reply: ['Draft replies', 'Show each draft and its destination. Ask separately before posting.'],
  'check-backport': ['Check the SDK backport', 'Record applicability and evidence of the target SDK backport. Identify missing follow-up before suggesting closure.'],
};

export function legacyPlan(selected: string[]): Blueprint {
  if (!Array.isArray(selected) || !selected.length || selected.length > maxSteps ||
      new Set(selected).size !== selected.length ||
      !selected.every(step => typeof step === 'string' && Object.hasOwn(steps, step))) {
    throw Error('Expected one to six distinct supported workflow steps');
  }
  const context = 'Repository {{repo}} · PR {{pr}} · head {{head}}. Recheck the head before acting. No GitHub actions are authorised by this plan.';
  return {
    key: 'review-plan',
    title: 'Review PR {{pr}}',
    containerOnly: true,
    description: {
      context,
      goal: 'Review this pull request against the selected procedure.',
      acceptanceCriteria: 'All selected steps are accounted for on the specified head.',
      links: [],
    },
    children: selected.map((step, i) => {
      const code = step as keyof typeof steps;
      const [title, acceptanceCriteria] = review[code];
      return {
        key: code,
        title,
        description: { context, goal: steps[code], acceptanceCriteria, links: [] },
        ...(i > 0 && { dependsOn: [selected[i - 1]] }),
      };
    }),
  };
}
