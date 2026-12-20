// Only these reviewed instructions may be installed. Never interpolate operator or server text.
export const ruleText = {
  questions: {
    widget: 'Use the native question widget for simple decisions when available, otherwise numbered text. Ask one self-contained question with 2–4 short choices, recommendation first. For complex decisions, explain and discuss first. Wait until I am ready before opening the widget.',
    text: 'Use short numbered text choices for simple decisions, recommendation first.',
  },
  answers: {
    brief: 'Keep replies concise. Lead with the outcome and mention material limitations.',
    detailed: 'Explain the outcome, trade-offs, verification and material limitations in detail.',
  },
};

export function instructions(current, executable = '~/.local/bin/ledger-v2') {
  const { values, version } = current;
  if (!values || typeof values !== 'object' || Array.isArray(values) || !Number.isSafeInteger(version) || version < 0)
    throw Error('Invalid preference revision');
  if (!Object.keys(values).length) return '';
  const lines = Object.keys(values).sort().map(key => {
    const value = values[key];
    if (!Object.hasOwn(ruleText, key) || typeof value !== 'string' || !Object.hasOwn(ruleText[key], value))
      throw Error('Unknown preference. Upgrade Ledger before publishing.');
    return ruleText[key][value];
  });
  return [
    'Operator preferences v' + version + ' (subject to higher priority instructions and permissions)',
    ...lines,
    'When I ask to remember or change a preference, consult ' + executable + ' schema prefs. Show the exact scope and change and ask before every save, removal, restore or distribution. Otherwise keep feedback local to this chat. Never read Ledger at startup.',
  ].join('\n');
}
