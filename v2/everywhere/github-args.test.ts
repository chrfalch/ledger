import assert from 'node:assert/strict';
import test from 'node:test';

const { githubArgs, schema } = await import(new URL('./client.mjs', import.meta.url).href);

test('--stacked needs a merge delivery with an explicit final base', () => {
  const link = ['link-pr', 'task', 'owner/repo#1'];
  const parsed = githubArgs([...link, '--delivery', '--base', 'main', '--stacked', '--revision', '1']);
  assert.deepEqual([parsed.kind, parsed.base, parsed.stacked, parsed.revision], ['delivery', 'main', true, 1]);
  assert.equal('stacked' in githubArgs([...link, '--delivery', '--base', 'main']), false);
  for (const bad of [['--delivery', '--stacked'], ['--track', '--stacked'], ['--require', 'review', '--base', 'main', '--stacked'],
    ['--delivery', '--base', 'main', '--stacked', '--stacked']])
    assert.throws(() => githubArgs([...link, ...bad]), /Expected --space/);
  assert.throws(() => githubArgs(['unlink-pr', 'task', 'owner/repo#1', '--revision', '1', '--stacked']), /Expected --space/);
  assert.match(schema(['link-pr']).stacked, /final branch/);
});
