import assert from 'node:assert/strict';
import { test } from 'node:test';
import { taskLink } from '../../tools/ledger/task-link.ts';
import { parseAddress, type AddressRepo } from './urlstate.ts';

const task = (slug: string) => ({ slug, status: 'active', updated: '2026-11-20' });
const TABS = ['board', 'tree', 'graph'] as const;

test('the page opens a taskLink on its repo, the graph tab and its task, where another repo has the same slug', () => {
  const repos: AddressRepo[] = [
    { name: 'github.com/me/app', tabs: TABS, tasks: [task('shared')] },
    { name: '/Users/me/repos/tool', tabs: TABS, tasks: [task('shared'), task('solo')] },
  ];
  for (const [repo, slug] of [
    ['/Users/me/repos/tool', 'shared'],
    ['github.com/me/app', 'shared'],
    ['/Users/me/repos/tool', 'solo'],
  ]) {
    const { address, unknownTask } = parseAddress(new URL(taskLink('http://localhost:7420', repo, slug)).search, repos);
    assert.deepEqual({ repo: address.repo, tab: address.tab, task: address.task, unknownTask }, { repo, tab: 'graph', task: slug, unknownTask: undefined });
  }
});
