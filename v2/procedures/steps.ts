// Only short, closed-vocabulary plans are stored. No free-form prompts or executable commands.
export const steps = {
  'expo-bot': 'Ask before requesting @expo-bot as reviewer',
  'wait-review': 'Check for review updates on request',
  'check-backport': 'Check whether the target SDK backport landed before suggesting closure',
  triage: 'Summarize checks and outstanding feedback',
  review: 'Draft a review for the operator',
  rereview: 'Revisit earlier findings against the new head',
  approvals: 'Check required approvals',
  reply: 'Draft replies for separate sign-off',
} as const;
export const maxSteps = 6;
