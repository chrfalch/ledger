import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test, type TestContext } from 'node:test';
import { A, B, commandIn, form, host, numberOf, setup, shell, type Hub } from './fixture.js';

// The commands that a round returns, run as an agent runs them: the real signed
// client against a real host, in a real shell. Only GitHub is a stand-in.
const base = 'ledger-v2 --space garden on-call-round team/garden';
const text = 'It\'s "fine" $(touch x) `y`\n\n```ts\nconst a = 1;\n```\n\n@later \\n end';
const closing = 'Solved by "#9". $(touch x) `y`\n\nThank you!';
const last = (answer: any) => /ledger-v2 .+$/.exec([answer.next].flat().at(-1))![0];
const choice = (answer: any, label: string) => answer.choices.find((c: any) => c.label.startsWith(label)).run;
const todo = (answer: any) => answer.next.filter((line: string) => /^(Post the|Close it|Ask the review bot|Approve)/.test(line)).map(commandIn);
const methods = (hub: Hub) => hub.writes.map(call => call.split(' ')[2]);
const requested = (login: string, at: number): Hub['events'][string][number] =>
  ({ event: 'review_requested', created_at: new Date(at).toISOString().slice(0, 19) + 'Z', review_requester: { login }, requested_reviewer: { login: 'garden-bot' } });

async function rehearse(t: TestContext, count = 1, draft = form('comment', text)) {
  const f = setup(t);
  t.mock.timers.reset();
  for (let n = 1; n <= count; n++) f.pull(n);
  const s = shell(f, (await host(t, f)).url);
  const prepare = async (answer: any) => {
    while (answer.phase === 'prepare') {
      writeFileSync(join(f.dir, 'FILE'), draft);
      for (const item of answer.prepare) await s.cli(item.save);
      answer = await s.cli(last(answer));
    }
    return answer;
  };
  const question = async () => prepare(await s.cli(last(await s.cli(last(await s.cli(base))))));
  return { ...s, f, prepare, question,
    state: (number: number) => s.cli(`${base} left ${number}`),
    async post() { const q = await question(); return s.cli(choice(q, 'Post')); } };
}

// Most of the time goes to starting programs, so the tests run side by side.
describe('a round in a real shell', { concurrency: 4 }, () => {
  test('a whole round: posted, sent to the bot, closed, left for later and one that moved', async t => {
    const r = await rehearse(t, 6);
    r.f.pulls.set(1, { ...r.f.pulls.get(1)!, awaiting: 2, checks: 'ACTION_REQUIRED', ci: 'CI has not run, 2 CI runs wait for approval' });
    r.hub({ runs: ['11', '12'] });
    let answer = await r.question();
    const asked: number[] = [];
    for (const label of ['Post', 'Ask the bot first', 'Close', 'Later', 'Post', 'Post']) {
      assert.equal(answer.phase, 'question');
      const number = numberOf(answer);
      asked.push(number);
      if (asked.length === 5) { r.f.pulls.set(5, { ...r.f.pulls.get(5)!, head: B }); r.hub({ heads: { 5: B } }); r.f.observe(5, { head: B }); }
      answer = await r.cli(choice(answer, label));
      if (answer.phase === 'closing') {
        writeFileSync(join(r.f.dir, 'FILE'), closing);
        answer = await r.cli(commandIn(answer.next.at(-1)));
        assert.equal(answer.comment, closing);
        answer = await r.cli(/^Yes: `(.*)`$/.exec(answer.next.find((line: string) => line.startsWith('Yes')))![1]);
      }
      if (answer.phase === 'agreed') {
        const [account, head] = [...answer.next[0].matchAll(/`(gh .*?)`/g)].map(m => m[1]);
        assert.equal((await r.run(account)).out, 'robin\n');
        assert.equal((await r.run(head)).out, `OPEN ${number === 5 ? B : A}\n`);
        for (const command of todo(answer)) { const { code, err } = await r.run(command); assert.equal(code, 0, err); }
        answer = await r.cli(last(answer));
      }
      answer = await r.prepare(answer);
    }
    assert.deepEqual([asked, answer.phase, answer.moreWaiting], [[1, 2, 3, 4, 5, 5], 'done', 1]);
    const { reviews, comments, closed, requested, runs, writes } = r.hub();
    assert.deepEqual(Object.values(reviews).flat().map(({ body, commit_id, state }) => [body, commit_id, state]), [[text, A, 'COMMENTED'], [text, B, 'COMMENTED']]);
    assert.deepEqual([comments[3].map(c => c.body), closed, requested, runs, writes.length], [[closing], ['3'], { 2: ['garden-bot'] }, [], 7]);
    const summary = await r.cli(`${base} finish ${answer.token}`);
    assert.deepEqual(summary.agreed.map((i: any) => i.parts), [{ post: 'done', ci: 'done' }, { bot: 'done' }, { close: 'done' }, { post: 'done' }]);
    assert.ok(summary.agreed.every((i: any) => !i.todo));
  });

  test('cut off right after the post: another chat finds the review and only records it', async t => {
    const r = await rehearse(t);
    const agreed = await r.post();
    r.hub({ cut: 'POST repos/team/garden/pulls/1/reviews' });
    assert.notEqual((await r.run(commandIn(agreed.next[1]))).code, 0);
    const open = await r.cli(base);
    assert.equal(open.wrong.items[0].why, 'You agreed, but it is not known if posting our review happened');
    // It can still be running, so nobody else may begin.
    const busy = await r.cli(open.wrong.items[0].todo);
    assert.deepEqual([busy.parts, todo(busy)], [{ post: 'not known yet' }, []]);
    assert.match(busy.next.join(), /less than 5 minutes ago/);
    r.wait();
    r.hub({ cut: undefined });
    const left = await r.cli(open.wrong.items[0].todo);
    assert.match(left.next[1], /first looks/);
    assert.equal((await r.run(todo(left)[0])).code, 0);
    assert.equal(r.hub().reviews[1].length, 1);
    assert.deepEqual((await r.state(1)).parts, { post: 'done' });
  });

  test('two agents at once post one review', async t => {
    const r = await rehearse(t);
    const agreed = await r.post(), other = await r.state(1);
    r.hub({ slow: 150 });
    const done = await Promise.all([agreed, agreed, other, other].map(a => r.run(commandIn(a.next[1]))));
    assert.deepEqual(done.map(d => d.code).sort(), [0, 1, 1, 1]);
    assert.match(done.find(d => d.code)!.err, /Another agent|already done/);
    assert.equal(r.hub().reviews[1].length, 1);
    // One that lost reports it late.
    const late = await r.cli(`${base} record 1 ${A} post failed "refused"`);
    assert.deepEqual(late.parts, { post: 'done' });
    assert.equal((await r.run(commandIn(agreed.next[1]))).code, 1);
    assert.equal(r.hub().reviews[1].length, 1);
  });

  test('a lost answer from GitHub is no reason to post again, and only our own review counts', async t => {
    const r = await rehearse(t);
    const command = commandIn((await r.post()).next[1]), theirs = { body: text, html_url: 'x', state: 'COMMENTED' };
    r.hub({ lose: 'POST repos/team/garden/pulls/1/reviews', reviews: { 1: [
      { ...theirs, user: { login: 'kim-soil' }, commit_id: A }, { ...theirs, user: { login: 'robin' }, commit_id: B },
      { ...theirs, user: { login: 'robin' }, commit_id: A, body: 'Another text' }, { ...theirs, user: { login: 'robin' }, commit_id: A, state: 'APPROVED' }] } });
    assert.notEqual((await r.run(command)).code, 0);
    assert.equal(r.hub().reviews[1].length, 5);
    await r.cli(`${base} record 1 ${A} post failed "connection lost"`);
    const left = await r.state(1);
    assert.equal((await r.run(commandIn(left.next[1]))).code, 0);
    assert.equal(r.hub().reviews[1].length, 5);
    assert.deepEqual((await r.state(1)).parts, { post: 'done' });
  });

  test('a closing comment whose close failed is not written twice', async t => {
    const r = await rehearse(t);
    const ask = await r.cli(choice(await r.question(), 'Close'));
    writeFileSync(join(r.f.dir, 'FILE'), closing);
    const shown = await r.cli(commandIn(ask.next.at(-1)));
    const agreed = await r.cli(commandIn(shown.next.find((line: string) => line.startsWith('Yes'))));
    r.hub({ fail: 'pr close' });
    assert.notEqual((await r.run(commandIn(agreed.next[1]))).code, 0);
    await r.cli(`${base} record 1 ${A} close failed "HTTP 502"`);
    r.hub({ fail: undefined });
    assert.equal((await r.run(commandIn((await r.state(1)).next[1]))).code, 0);
    assert.deepEqual([r.hub().comments[1].map(c => c.body), r.hub().closed], [[closing], ['1']]);
  });

  test('every command stops with an error when a lookup or a write fails, in each shell', async t => {
    const r = await rehearse(t, 3);
    for (const n of [1, 2]) r.f.pulls.set(n, { ...r.f.pulls.get(n)!, awaiting: 2, checks: 'ACTION_REQUIRED' });
    const ids = { runs: ['11', '12'] };
    const first = await r.cli(choice(await r.question(), 'Post'));
    const second = await r.cli(choice(await r.cli(last(first)), 'Ask the bot first'));
    const ask = await r.cli(choice(await r.cli(last(second)), 'Close'));
    writeFileSync(join(r.f.dir, 'FILE'), closing);
    const third = await r.cli(commandIn((await r.cli(commandIn(ask.next.at(-1)))).next.find((line: string) => line.startsWith('Yes'))));
    const [[post, ci], [bot], [close]] = [first, second, third].map(todo);
    const cases: [string, number, string, string[]][] = [
      [ci, 1, 'ci', ['actions/runs?', 'runs/11/approve', 'runs/12/approve']],
      [post, 1, 'post', ['pulls/1/reviews --jq', 'POST']],
      [bot, 2, 'bot', ['api repos/team/garden/pulls/2/requested_reviewers', 'DELETE', 'POST']],
      [close, 3, 'close', ['comments --jq', 'POST', 'pr close']],
    ];
    for (const [command, number, part, calls] of cases) {
      for (const [i, fail] of calls.entries()) {
        r.hub({ ...ids, fail, requested: { 2: ['garden-bot'] } });
        const sh = ['zsh', 'bash', 'sh'][i], { code } = await r.run(command, sh);
        assert.notEqual(code, 0, `${part} ${fail} ${sh}`);
        assert.notEqual((await r.state(number)).parts[part], 'done', part + ' ' + fail);
        await r.cli(`${base} record ${number} ${A} ${part} failed "HTTP 502"`);
      }
    }
    r.hub({ ...ids, fail: undefined });
    for (const [i, [command, number, part]] of cases.entries()) {
      const { code, err } = await r.run(command, ['zsh', 'bash', 'sh', 'zsh'][i]);
      assert.equal(code, 0, err);
      assert.equal((await r.state(number)).parts[part], 'done');
    }
    assert.deepEqual([r.hub().runs, r.hub().requested, r.hub().reviews[1].length, r.hub().comments[3].length], [[], { 2: ['garden-bot'] }, 1, 1]);
  });

  test('the command of a replaced answer sends nothing, and the current one still works', async t => {
    const r = await rehearse(t, 2);
    const close = await r.cli(last(await r.cli(base)));
    const agree = async (comment: string) => {
      writeFileSync(join(r.f.dir, 'FILE'), comment);
      const shown = await r.cli(`${base} close ${close.token} 1 - < FILE`);
      return commandIn((await r.cli(commandIn(shown.next[0]))).next[1]);
    };
    const first = await agree('Solved by #8.'), current = await agree(closing);
    const refused = await r.run(first);
    assert.deepEqual([refused.code, r.hub().writes, (await r.state(1)).parts], [1, [], { close: 'not started' }]);
    assert.match(refused.err, /later answer replaced this text. Nothing was sent/);
    // One that was already sending must not mark the corrected text as posted.
    assert.notEqual((await r.run(first.slice(first.lastIndexOf('ledger-v2')))).code, 0);
    assert.equal((await r.run(current)).code, 0);
    assert.deepEqual([r.hub().comments[1].map(c => c.body), r.hub().closed, (await r.state(1)).parts], [[closing], ['1'], { close: 'done' }]);

    // The author pushes and goes back to the commit that already had a yes to Post.
    const old = commandIn((await r.cli(choice(await r.prepare(await r.cli(`${base} next ${close.token}`)), 'Post'))).next[1]);
    r.f.observe(2, { head: B });
    const again = await r.cli(last(await r.cli(base)));
    r.f.observe(2);
    r.f.draft({ task: r.f.card(2), head: A }, form('comment', 'Corrected.'));
    const corrected = commandIn((await r.cli(choice(await r.prepare(await r.cli(last(again))), 'Post'))).next[1]);
    assert.equal((await r.run(old)).code, 1);
    assert.equal(r.hub().reviews[2], undefined);
    assert.equal((await r.run(corrected)).code, 0);
    assert.deepEqual([r.hub().reviews[2].map(c => c.body), (await r.state(2)).parts], [['Corrected.'], { post: 'done' }]);
  });

  test('"Later" ends the yes to CI that nobody had started', async t => {
    const r = await rehearse(t);
    const waits = { awaiting: 2, checks: 'ACTION_REQUIRED' };
    r.f.pulls.set(1, { ...r.f.pulls.get(1)!, ...waits });
    r.hub({ runs: ['11', '12'] });
    const [bot, ci] = todo(await r.cli(choice(await r.question(), 'Ask the bot first')));
    assert.equal((await r.run(bot)).code, 0);
    const now = Date.now();
    r.f.observe(1, { ...waits, triage: { asked: [{ at: now, trusted: true }], bot: now, decision: { value: 'ready', at: now, head: A } } });
    const question = await r.question();
    assert.equal(question.pullRequest.why, 'The review bot answered');
    const done = await r.cli(choice(question, 'Later'));
    const left = await r.state(1);
    assert.deepEqual([left.phase, JSON.stringify(left).includes('actions/runs')], ['gone', false]);
    assert.equal((await r.run(ci)).code, 1);
    assert.deepEqual([r.hub().runs, r.hub().writes.length], [['11', '12'], 1]);
    assert.equal(done.phase, 'done');
  });

  test('a lost answer to the bot request is no reason to ask again', async t => {
    const r = await rehearse(t);
    const [bot] = todo(await r.cli(choice(await r.question(), 'Ask the bot first')));
    r.hub({ lose: 'POST repos/team/garden/pulls/1/requested_reviewers' });
    assert.notEqual((await r.run(bot)).code, 0);
    await r.cli(`${base} record 1 ${A} bot failed "connection lost"`);
    assert.equal((await r.run(todo(await r.state(1))[0])).code, 0);
    assert.deepEqual([methods(r.hub()), (await r.state(1)).parts], [['POST'], { bot: 'done' }]);
  });

  test('a bot request from before the answer, or by someone else, does not count as ours', async t => {
    const r = await rehearse(t);
    await r.cli(choice(await r.question(), 'Ask the bot first'));
    r.hub({ requested: { 1: ['garden-bot'] }, events: { 1: [requested('robin', Date.now() - 3 * 3600_000), requested('sprout', Date.now() + 1000)] } });
    // It was begun and cut off before anything was sent.
    await r.cli(`${base} record 1 ${A} bot started`);
    r.wait();
    assert.equal((await r.run(todo(await r.state(1))[0])).code, 0);
    assert.deepEqual([methods(r.hub()), (await r.state(1)).parts], [['DELETE', 'POST'], { bot: 'done' }]);
  });

  test('without the agreed text nothing is sent', async t => {
    const r = await rehearse(t);
    const agreed = await r.post(), { item, placement } = r.f.entries().find(e => e.item.id === r.f.card(1))!;
    r.f.sources.store.apply({ action: 'remove-placement', operation: 'gone', spaceId: 'garden', itemId: item.id, revision: placement.revision });
    for (const sh of ['sh', 'bash', 'zsh']) assert.notEqual((await r.run(commandIn(agreed.next[1]), sh)).code, 0);
    assert.deepEqual([r.hub().writes, (await r.state(1)).parts], [[], { post: 'not started' }]);
  });
});
