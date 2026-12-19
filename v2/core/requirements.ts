export function validXcodeVersion(value: string) {
  return /^[1-9][0-9]{0,2}(?:\.(?:0|[1-9][0-9]{0,2})){0,2}$/.test(value);
}

function xcodeConstraint(label: string) {
  const match = /^tool\.xcode(>=|=)(.+)$/.exec(label);
  if (match && validXcodeVersion(match[2])) return { exact: match[1] === '=', version: match[2] };
}

// Only one selected developer directory can supply the active Xcode.
// Compare numeric components, so 27.10 > 27.3 and 27.3 = 27.3.0.
export function meetsRequirement(capabilities: readonly string[], label: string) {
  if (!label.startsWith('tool.xcode')) return capabilities.includes(label);
  const versions = capabilities.filter(c => typeof c === 'string' && c.startsWith('tool.xcode.'))
    .map(c => c.slice('tool.xcode.'.length));
  const known = versions.length === 1 && validXcodeVersion(versions[0]);
  if (label === 'tool.xcode') return known || capabilities.includes(label);
  const constraint = xcodeConstraint(label);
  if (!known || !constraint) return false;
  const actual = versions[0].split('.').map(Number);
  const wanted = constraint.version.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    const diff = (actual[i] ?? 0) - (wanted[i] ?? 0);
    if (diff) return !constraint.exact && diff > 0;
  }
  return true;
}

// Each category is optional and single-valued. Normalize equivalent drafts
// before comparing them or binding a retry to its immutable input.
export function requirements(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 3) throw Error('Invalid task requirements');
  const labels = [...value];
  const used = new Set<string>();
  for (const label of labels) {
    if (typeof label !== 'string' || label.length > 48 ||
        !xcodeConstraint(label) &&
        !/^(repo\.[a-z0-9_-]+\.[a-z0-9_-]+|runtime\.node[1-9][0-9]{0,2}|tool\.xcode)$/.test(label)) {
      throw Error('Invalid task requirement');
    }
    const category = label.split('.')[0];
    if (used.has(category)) throw Error('Duplicate task requirement');
    used.add(category);
  }
  return labels.sort();
}
