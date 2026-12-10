import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { freshAddress, knownParent, parseAddress, serializeAddress, type Address, type AddressRepo } from './urlstate.ts';

const task = (slug: string, status = 'active', updated = '2026-11-20', labels?: string[]) => ({ slug, status, updated, ...(labels && { labels }) });

const TABS = ['board', 'tree', 'graph', 'machines'] as const;
const repos: AddressRepo[] = [
  { name: 'alpha', tabs: TABS, tasks: [task('alpha-task', 'active', '2026-11-20', ['sdk-59', 'ios']), task('shared', 'retired', '2026-11-26', ['android'])] },
  { name: 'beta', tabs: TABS, tasks: [task('only-task', 'active', '2026-11-20', ['beta-only']), task('shared', 'retired', '2026-11-25')] },
  { name: 'gamma', tabs: TABS, tasks: [task('shared', 'active', '2026-11-01')] },
];

const parse = (search: string) => parseAddress(search, repos);
const serialize = (address: Address, search = '') => serializeAddress(address, search, repos);

const everything: Address = {
  repo: 'alpha',
  tab: 'tree',
  task: 'shared',
  parent: 'alpha-task',
  collapsed: new Set(['a', 'b']),
  status: new Set(['active', 'retired'] as const),
  state: new Set(['review', 'ready-for-review', 'ready'] as const),
  labels: new Set(['android', 'ios']),
  query: 'sdk ios',
  panel: false,
};
const EVERYTHING =
  '?repo=alpha&tab=tree&task=shared&parent=alpha-task&collapsed=a,b&status=active,retired&state=review,ready-for-review,ready&labels=android,ios&q=sdk+ios&panel=closed';

describe('parseAddress', () => {
  test('an empty address opens the first repo on its board, with nothing chosen', () => {
    assert.deepEqual(parse(''), { address: freshAddress('alpha'), unknownTask: undefined });
  });

  test('reads every key', () => assert.deepEqual(parse(EVERYTHING), { address: everything, unknownTask: undefined }));

  describe('old ?task= links', () => {
    test("open the task's repo on its board", () => {
      assert.deepEqual(parse('?task=only-task').address, { ...freshAddress('beta'), task: 'only-task', panel: true });
    });

    test('pick the live task when the slug is in several repos', () => {
      assert.deepEqual(parse('?task=shared').address, { ...freshAddress('gamma'), task: 'shared', panel: true });
    });

    test('name an unknown slug, and open the page as usual', () => {
      assert.deepEqual(parse('?task=nope'), { address: { ...freshAddress('alpha'), panel: true }, unknownTask: 'nope' });
    });
  });

  describe('repo', () => {
    test('an explicit repo wins over the repo of the task', () => {
      assert.deepEqual(parse('?repo=gamma&task=alpha-task'), { address: { ...freshAddress('gamma'), panel: true }, unknownTask: 'alpha-task' });
    });

    test('an explicit repo that has the task opens it there', () => {
      assert.deepEqual(parse('?repo=beta&task=shared').address, { ...freshAddress('beta'), task: 'shared', panel: true });
    });

    test('an unknown repo counts as no repo', () => {
      assert.deepEqual(parse('?repo=nowhere&task=only-task').address, { ...freshAddress('beta'), task: 'only-task', panel: true });
      assert.equal(parse('?repo=nowhere').address.repo, 'alpha');
    });

    test('is undefined when there is no repo at all', () => assert.equal(parseAddress('?repo=alpha', []).address.repo, undefined));
  });

  describe('ignores invalid values', () => {
    test('a tab no repo has', () => assert.equal(parse('?tab=bogus').address.tab, 'board'));
    test('keeps the tree tab', () => assert.equal(parse('?repo=beta&tab=tree').address.tab, 'tree'));
    test('keeps the graph tab', () => assert.equal(parse('?repo=beta&tab=graph').address.tab, 'graph'));
    test('keeps the machines tab', () => assert.equal(parse('?repo=beta&tab=machines').address.tab, 'machines'));
    test('a parent the repo has no task for', () => {
      assert.equal(parse('?parent=nope').address.parent, undefined);
      assert.equal(parse('?repo=beta&parent=alpha-task').address.parent, undefined);
      assert.equal(parse('?parent=alpha-task').address.parent, 'alpha-task');
    });
    test('status names that are not columns', () => {
      assert.deepEqual([...parse('?status=active,lost,ACTIVE,,parked').address.status], ['active', 'parked']);
    });
    test('state names that are not card states', () => {
      assert.deepEqual([...parse('?state=ready,lost,READY,,+blocked+,backlog').address.state], ['ready', 'blocked']);
    });
    test("labels no task of the chosen repo carries", () => {
      assert.deepEqual([...parse('?labels=ios,gone,,beta-only,+sdk-59+').address.labels], ['ios', 'sdk-59']);
      assert.deepEqual([...parse('?repo=beta&labels=ios,beta-only').address.labels], ['beta-only']);
    });
    test('spaces and empty items in lists', () => {
      const { address } = parse('?status=+active+,,+parked&collapsed=+a+,+,b');
      assert.deepEqual([...address.status], ['active', 'parked']);
      assert.deepEqual([...address.collapsed], ['a', 'b']);
    });
    test('empty values', () => assert.deepEqual(parse('?task=&parent=&collapsed=,&q=&panel=').address, freshAddress('alpha')));
    test('a panel value other than open or closed, which reads as absent', () => {
      for (const value of ['', 'OPEN', 'Closed', 'shown', 'true', '1', 'toString']) {
        assert.equal(parse(`?panel=${value}`).address.panel, false, value);
        assert.equal(parse(`?task=alpha-task&panel=${value}`).address.panel, true, value);
      }
    });
    test('a blank search', () => assert.equal(parse('?q=+%09+').address.query, ''));
  });

  test('reads the search trimmed, keeping the spaces between its words', () => {
    assert.equal(parse('?q=+Sdk++ios+').address.query, 'Sdk  ios');
    assert.equal(parse('?q=a%2Cb%3Ac%26d').address.query, 'a,b:c&d');
  });

  describe('the panel', () => {
    test('a link naming a task opens it', () => assert.equal(parse('?task=alpha-task').address.panel, true));
    test('a link naming a task with the panel closed keeps it hidden', () => assert.equal(parse('?task=alpha-task&panel=closed').address.panel, false));
    test('a link naming no task keeps it hidden', () => assert.equal(parse('?tab=graph').address.panel, false));
    test('a link naming no task with the panel open shows it', () => assert.deepEqual(parse('?panel=open').address, { ...freshAddress('alpha'), panel: true }));
  });

  test('ignores arrange, so an old link of any arrangement opens the graph by level', () => {
    const plain = parse('?repo=beta&tab=graph').address;
    for (const value of ['', 'readiness', 'level', 'depth', 'parent', 'Depth', 'bogus']) {
      const { address } = parse(`?repo=beta&tab=graph&arrange=${value}`);
      assert.equal('arrange' in address, false, value);
      assert.deepEqual(address, plain, value);
    }
  });
});

describe('serializeAddress', () => {
  test('writes every key that differs from its default', () => assert.equal(serialize(everything), EVERYTHING));

  test('round-trips every key', () => assert.deepEqual(parse(serialize(everything)).address, everything));

  test('omits every default', () => assert.equal(serialize(freshAddress('alpha')), ''));

  test("leaves the theme switch's key alone", () => {
    assert.equal(serialize({ ...freshAddress('alpha'), query: 'x' }, '?theme=dark'), '?theme=dark&q=x');
    assert.equal(serialize(freshAddress('alpha'), '?theme=light&q=x'), '?theme=light');
  });

  test("round-trips a repo's graph tab", () => {
    const graph: Address = { ...freshAddress('beta'), tab: 'graph' };
    assert.equal(serialize(graph), '?repo=beta&tab=graph');
    assert.deepEqual(parse(serialize(graph)).address, graph);
  });

  test('round-trips the machines tab', () => {
    const machines: Address = { ...freshAddress('alpha'), tab: 'machines' };
    assert.equal(serialize(machines), '?tab=machines');
    assert.deepEqual(parse(serialize(machines)).address, machines);
  });

  test('writes an old ?task= link back as it was', () => {
    for (const search of ['?task=alpha-task', '?task=only-task', '?task=shared']) assert.equal(serialize(parse(search).address), search);
  });

  test('keeps an unknown task while the page names it', () => {
    assert.equal(serialize({ ...freshAddress('alpha'), task: 'nope', panel: true }), '?task=nope');
  });

  test('writes the repo when it is not the one the task would pick', () => {
    assert.equal(serialize({ ...freshAddress('beta'), task: 'shared', panel: true }), '?repo=beta&task=shared');
  });

  test('lists collapsed slugs in the order they were folded and status columns in board order', () => {
    const address = { ...freshAddress('alpha'), collapsed: new Set(['b', 'a']), status: new Set(['retired', 'backlog'] as const) };
    assert.equal(serialize(address), '?collapsed=b,a&status=backlog,retired');
  });

  test('round-trips the In review column, in board order', () => {
    const { address } = parse('?status=parked,review');
    assert.deepEqual([...address.status], ['parked', 'review']);
    assert.equal(serialize(address), '?status=review,parked');
  });

  test('round-trips the Ready for review column, in board order before In review', () => {
    const { address } = parse('?status=review,ready');
    assert.deepEqual([...address.status], ['review', 'ready']);
    assert.equal(serialize(address), '?status=ready,review');
    assert.deepEqual(parse(serialize(address)).address, address);
  });

  test('lists card states in the summary order, round-trips them and leaves the key out when none is ticked', () => {
    const { address } = parse('?state=blocked,working,done');
    assert.deepEqual([...address.state], ['blocked', 'working', 'done']);
    assert.equal(serialize(address), '?state=done,working,blocked');
    assert.deepEqual(parse(serialize(address)).address, address);
    assert.equal(serialize({ ...address, state: new Set() }, '?state=done'), '');
  });

  test('lists labels sorted, and leaves the key out when none is ticked', () => {
    assert.equal(serialize({ ...freshAddress('alpha'), labels: new Set(['sdk-59', 'ios']) }), '?labels=ios,sdk-59');
    assert.equal(serialize({ ...freshAddress('alpha'), labels: new Set() }, '?labels=ios'), '');
  });

  test('round-trips labels on their own, leaving the other keys at their defaults', () => {
    const address = { ...freshAddress('beta'), labels: new Set(['beta-only']) };
    assert.deepEqual(parse(serialize(address)).address, address);
  });

  test('writes the search trimmed, round-trips it and leaves the key out when it is blank', () => {
    const searching: Address = { ...freshAddress('beta'), query: 'needle & thread' };
    assert.equal(serialize(searching), '?repo=beta&q=needle+%26+thread');
    assert.deepEqual(parse(serialize(searching)).address, searching);
    assert.equal(serialize({ ...searching, query: ' needle ' }), '?repo=beta&q=needle');
    for (const query of ['', '  ']) assert.equal(serialize({ ...searching, query }, '?repo=beta&q=needle'), '?repo=beta', JSON.stringify(query));
  });

  test('does not rewrite the search while a space is typed after it', () => {
    assert.equal(serialize({ ...freshAddress('alpha'), query: 'needle ' }, '?q=needle'), '?q=needle');
  });

  describe('the panel', () => {
    const named: Address = { ...freshAddress('beta'), task: 'only-task', panel: true };

    test('with no task: writes a shown panel as open, and leaves a hidden one out', () => {
      assert.equal(serialize({ ...freshAddress('alpha'), panel: true }), '?panel=open');
      assert.equal(serialize({ ...freshAddress('alpha'), panel: false }, '?panel=open'), '');
    });

    test('with a task: writes a hidden panel as closed, and leaves a shown one out', () => {
      assert.equal(serialize({ ...named, panel: false }, '?task=only-task'), '?task=only-task&panel=closed');
      assert.equal(serialize(named, '?task=only-task&panel=closed'), '?task=only-task');
    });

    test('a task link stays as it is when the panel opens on it', () => assert.equal(serialize(parse('?task=only-task').address, '?task=only-task'), '?task=only-task'));

    test('selecting a task while the panel is open drops the key', () => assert.equal(serialize(named, '?panel=open'), '?task=only-task'));

    test('a reload keeps the panel as it was, for each of the four ways', () => {
      for (const address of [named, { ...named, panel: false }, { ...freshAddress('alpha'), panel: true }, freshAddress('alpha')]) {
        assert.deepEqual(parse(serialize(address)).address, address, JSON.stringify(address));
      }
    });
  });

  test('never writes arrange', () => {
    for (const value of ['readiness', 'level', 'depth', 'parent', 'bogus']) {
      assert.doesNotMatch(serialize(parse(`?repo=beta&tab=graph&arrange=${value}`).address), /arrange/, value);
    }
    assert.doesNotMatch(serialize(everything), /arrange/);
  });

  test('keeps an old link’s arrange as a key it does not own', () => {
    assert.match(serialize({ ...parse('?repo=beta&tab=graph&arrange=depth').address, query: 'x' }, '?repo=beta&tab=graph&arrange=depth'), /arrange=depth/);
  });

  test('never rewrites folded rows only because they are in another order', () => {
    assert.equal(serialize(parse('?collapsed=b,a').address, '?collapsed=b,a'), '?collapsed=b,a');
    assert.equal(serialize({ ...freshAddress('alpha'), collapsed: new Set(['a', 'b']) }, '?collapsed=b,a'), '?collapsed=b,a');
  });

  test('adds a newly folded row last, and tidies a list it was given without reordering it', () => {
    assert.equal(serialize({ ...freshAddress('alpha'), collapsed: new Set(['b', 'a', 'c']) }, '?collapsed=b,a'), '?collapsed=b,a,c');
    const search = '?collapsed=+b+,,a,b';
    assert.equal(serialize(parse(search).address, search), '?collapsed=b,a');
  });

  test('drops invalid values it was given', () => {
    const search = '?tab=bogus&status=lost&state=lost&labels=gone&q=+&parent=nope&panel=yes&panel=closed';
    assert.equal(serialize(parse(search).address, search), '');
  });

  test('keeps keys it does not know, in place', () => {
    assert.equal(serialize({ ...freshAddress('alpha'), tab: 'tree' }, '?utm=x&tab=graph&ref=y'), '?utm=x&tab=tree&ref=y');
  });

  test('keeps the text of keys it does not own exactly as written', () => {
    const search = '?flag&src=a%20b%2Cc&tab=graph&ref=~x';
    assert.equal(serialize({ ...freshAddress('alpha'), tab: 'tree' }, search), '?flag&src=a%20b%2Cc&tab=tree&ref=~x');
    assert.equal(serialize(freshAddress('alpha'), search), '?flag&src=a%20b%2Cc&ref=~x');
  });

  test('rewrites its own keys in place, drops their repeats and adds new ones last, in key order', () => {
    assert.equal(
      serialize({ ...freshAddress('alpha'), tab: 'graph', parent: 'alpha-task', query: 'q' }, '?x=1&tab=board&y=2&tab=tree'),
      '?x=1&tab=graph&y=2&parent=alpha-task&q=q',
    );
  });

  test('changing repo clears every other key and keeps unknown ones', () => {
    const search = '?repo=gamma&tab=tree&task=shared&parent=shared&status=active&labels=ios&q=x&panel=open&utm=campaign';
    assert.equal(serialize(freshAddress('beta'), search), '?repo=beta&utm=campaign');
  });

  test('returns the same string when nothing changed, however it was written', () => {
    for (const search of ['', '?utm', '?utm=a%20b&tab=tree', '?task=alpha-task&x=1+2', EVERYTHING]) {
      assert.equal(serialize(parse(search).address, search), search, search);
    }
  });

  test('is idempotent', () => {
    const once = serialize(everything, '?utm=1&tab=board');
    assert.equal(serialize(everything, once), once);
  });
});

describe('knownParent', () => {
  const board = { tasks: [task('epic'), task('child')] };
  test('names a parent the board has', () => assert.equal(knownParent('epic', board), 'epic'));
  test('drops a parent whose task a live update removed', () => assert.equal(knownParent('gone', board), undefined));
  test('drops the parent of a repo that lost its board', () => assert.equal(knownParent('epic', undefined), undefined));
  test('leaves out no parent', () => assert.equal(knownParent(undefined, board), undefined));
});
