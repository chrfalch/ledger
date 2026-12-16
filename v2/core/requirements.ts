// Each category is optional and single-valued. Normalize equivalent drafts
// before comparing them or binding a retry to its immutable input.
export function requirements(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 3) throw Error('Invalid task requirements');
  const labels = [...value];
  const used = new Set<string>();
  for (const label of labels) {
    if (typeof label !== 'string' || label.length > 48 ||
        !/^(repo\.[a-z0-9_-]+\.[a-z0-9_-]+|runtime\.node[1-9][0-9]{0,2}|tool\.xcode)$/.test(label)) {
      throw Error('Invalid task requirement');
    }
    const category = label.split('.')[0];
    if (used.has(category)) throw Error('Duplicate task requirement');
    used.add(category);
  }
  return labels.sort();
}
