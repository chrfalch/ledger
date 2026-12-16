import assert from 'node:assert/strict';
import test from 'node:test';
import { tools } from './tools.js';

test('only verified, explicitly named checkouts and working tools leave the machine', async () => {
  const config = JSON.stringify({ 'org/project': '/private/path', 'org/other': '/another', 'org/broken': '/broken' });
  const result = await tools(config, async (cmd, args, cwd) => {
    if (cmd === 'xcodebuild') return 'Xcode 27.2';
    if (args[0] === 'remote') return cwd === '/broken' ? 'https://github.com/org/broken' : 'git@github.com:org/project.git';
    if (args[1] === '--verify' && cwd === '/broken') throw Error('no commit');
    return 'true';
  });
  assert.deepEqual(result.slice(1), ['repo.org.project', 'tool.xcode']);
  assert.deepEqual(await tools(config, async () => { throw Error('private'); }), [result[0]]);
});
