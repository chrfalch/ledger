import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { visibleTaskIds } from '../core/visibility.js';
import { pullDetail, workDetail, type Projected } from '../follow/detail.js';
import { mergeFreshnessMs } from '../follow/merge.js';
import { applyHandled } from '../follow/recent.js';
import { FollowStore } from '../follow/store.js';
import { access, noticeColumns } from '../follow/work.js';
import { quietEvents } from '../follow/quiet.js';
import { operatorDone } from './inbox.js';
import { attentionDetail, githubRows, pulls, routeChanges, unseen, type Sources } from './changes.js';

const limit = 20;
type Row = (Projected | { source: 'attention'; cursor: number; detail: Projected['detail'] }) & { task: string };
const journalOrder = { pr: 0, work: 1, attention: 2 };
function recorded(row: Row): row is Projected & { task: string } {
  return row.source !== 'attention';
}
type Page = { task?: string; pr: number; work: number; after: string; attention?: number; journal: Row['source']; cursor: number };
type Receipt = { task: string; pr: number[]; work: number[]; attention?: number[]; digest: string };

function signature(secret: string, space: string, purpose: string, body: string) {
  if (!secret) throw Error('Invalid cursor');
  return createHmac('sha256', secret)
    .update(JSON.stringify(['changes-v1', space, purpose, body]))
    .digest('base64url');
}

function sign(secret: string, space: string, purpose: string, value: Page | Receipt) {
  const body = Buffer.from(JSON.stringify(value)).toString('base64url');
  return body + '.' + signature(secret, space, purpose, body);
}

function verify<T>(secret: string, space: string, purpose: string, token: string): T {
  if (typeof token !== 'string' || !/^[\w-]{1,2048}\.[\w-]{43}$/.test(token)) throw Error('Invalid cursor');
  const [body, mac] = token.split('.');
  if (!timingSafeEqual(Buffer.from(mac), Buffer.from(signature(secret, space, purpose, body))))
    throw Error('Invalid cursor');
  return JSON.parse(Buffer.from(body, 'base64url').toString());
}

function scope({ store }: Sources, space: string, task?: string) {
  const view = store.view(space);
  if (!view) throw Error('Unknown space');
  const visible = visibleTaskIds(view.entries);
  if (task !== undefined && !visible.has(task)) throw Error('Unknown task');
  return new Map(
    view.entries
      .filter((e) => visible.has(e.item.id) && (task === undefined || task === e.item.id))
      .map((e) => [e.item.id, e.item.title]),
  );
}

function digest(rows: Projected[]) {
  return createHash('sha256')
    .update(JSON.stringify(rows.map((r) => [r.source, r.cursor, r.digest])))
    .digest('base64url');
}

function update({ source, detail }: Row) {
  const age = detail.observedAt === undefined ? undefined : Date.now() - detail.observedAt;
  const freshness =
    detail.kind === 'gap'
      ? 'gap'
      : age === undefined
        ? 'unknown'
        : age >= 0 && age < mergeFreshnessMs
          ? 'fresh'
          : 'stale';
  return { ...detail, source: detail.issue ? 'issue' : source, freshness };
}

// Each journal has its own ceiling. Seek by task, then journal and cursor,
// so intervening acknowledgements cannot shift the next page's offset.
export function catchup(s: Sources, space: string, input: { cursor?: string; task?: string }, secret: string) {
  if (
    !input ||
    typeof input !== 'object' ||
    Array.isArray(input) ||
    Object.keys(input).some((k) => !['cursor', 'task'].includes(k))
  )
    throw Error('Invalid request');
  const page = input.cursor === undefined ? undefined : verify<Page>(secret, space, 'page', input.cursor);
  if (page && input.task !== undefined && input.task !== page.task) throw Error('Invalid cursor');
  const task = page?.task ?? input.task;
  const titles = scope(s, space, task);
  const tasks = JSON.stringify([...titles.keys()]);
  const rows: Row[] = [];
  const attention = s.store.attention(space);
  const snapshot = { task, attention: page ? page.attention ?? 0 : attention.at(-1)?.id ?? 0, pr: page?.pr ?? 0, work: page?.work ?? 0 };
  const after = page?.after ?? '';
  pulls(s.inboxFile, false, (db) => {
    if (!page) snapshot.pr = new FollowStore(db, false).cursor();
    const { links } = s.store.readPrRequirements(space, task);
    const { journal } = routeChanges(db, links);
    const quiet = quietEvents(db, s.store, links, journal);
    const sql =
      unseen +
      ` AND c.cursor<=? AND t.value IN (SELECT value FROM json_each(?))
      AND (t.value,c.cursor)>(?,?) ORDER BY t.value,c.cursor`;
    const start = page && page.journal !== 'pr' ? snapshot.pr : (page?.cursor ?? 0);
    for (const n of db.prepare(sql).iterate(snapshot.pr, tasks, after, start)) {
      if (quiet(n)) continue;
      rows.push({
        task: String(n.task),
        ...pullDetail(
          n,
          links.filter((l) => l.taskId === n.task),
        ),
      });
      if (rows.length > limit) break;
    }
  });
  if (s.workFile)
    access(s.workFile, 'read', (db) => {
      if (!page) snapshot.work = Number(db.prepare('SELECT max(cursor) AS last FROM notices').get()!.last);
      const sent = noticeColumns(db).has('sentAt') ? 'sentAt' : 'NULL AS sentAt';
      const sql = `SELECT id,space,task,cursor,kind,message,answer IS NULL AS unanswered,${sent}
      FROM notices WHERE seen=0 AND cursor<=? AND task IN (SELECT value FROM json_each(?))
      AND (task,cursor)>(?,?) ORDER BY task,cursor`;
      const start = page?.journal === 'attention' ? snapshot.work : page?.journal === 'work' ? page.cursor : 0;
      let count = 0;
      for (const n of db.prepare(sql).iterate(snapshot.work, tasks, after, start)) {
        const placement = s.store.getPlacement(String(n.space), String(n.task));
        if (!placement || 'removed' in placement) continue;
        const row = workDetail(n);
        if (typeof n.sentAt === 'number') row.detail.observedAt = n.sentAt;
        rows.push({ task: String(n.task), ...row });
        if (++count > limit) break;
      }
    });
  // Keep the graph journal separate so a late acknowledgement cannot
  // consume a replacement signal or a work notice with the same number.
  for (const row of attention) {
    if (!titles.has(row.task) || row.id > snapshot.attention || row.task < after ||
        (row.task === after && page?.journal === 'attention' && row.id <= page.cursor)) continue;
    rows.push({ task: row.task, source: 'attention', cursor: row.id, detail: attentionDetail(row) });
  }
  rows.sort((a, b) => a.task !== b.task ? (a.task < b.task ? -1 : 1)
    : journalOrder[a.source] - journalOrder[b.source] || a.cursor - b.cursor);
  const last = rows[limit - 1];
  const cursor =
    rows.length > limit
      ? sign(secret, space, 'page', {
          ...snapshot,
          after: last.task,
          journal: last.source,
          cursor: last.cursor,
        })
      : undefined;
  const groups = new Map<string, Row[]>();
  for (const row of rows.slice(0, limit)) {
    if (!groups.has(row.task)) groups.set(row.task, []);
    groups.get(row.task)!.push(row);
  }
  const items = [...groups].map(([task, group]) => {
    const events = group.filter(recorded);
    if (s.handledFile) applyHandled(s.handledFile, task, events);
    const ids = (source: Row['source']) => group.filter((r) => r.source === source).map((r) => r.cursor);
    const through = sign(secret, space, 'seen', { task, pr: ids('pr'), work: ids('work'), attention: ids('attention'), digest: digest(events) });
    return {
      task,
      title: titles.get(task)!,
      url: '#' + space + '?task=' + task,
      through,
      updates: group.map(update),
    };
  });
  // Current state, so it stays until the agent reports again. Only the first page has it.
  const done = page ? [] : operatorDone(s.store, space, titles);
  return { space, items, ...(done.length && { operatorDone: done }), ...(cursor && { cursor }) };
}

// Revalidate routing and identities even for a retry after a lost response.
// Only write the exact events on this page. Another page may still be unread.
export function acknowledge(s: Sources, space: string, input: { task: string; through: string }, secret: string) {
  if (!input || Object.keys(input).length !== 2) throw Error('Invalid request');
  const { task, through } = input;
  const receipt = verify<Receipt>(secret, space, 'seen', through);
  if (receipt.task !== task) throw Error('Invalid cursor');
  scope(s, space, task);
  const rows: Projected[] = [];
  function markWork() {
    if (!receipt.work.length) {
      if (digest(rows) !== receipt.digest) throw Error('Invalid cursor');
      return;
    }
    if (
      !s.workFile ||
      !access(s.workFile, 'write', (db) => {
        const ids = JSON.stringify(receipt.work);
        for (const n of db
          .prepare(
            `SELECT id,space,kind,message,cursor FROM notices WHERE task=? AND cursor IN
        (SELECT value FROM json_each(?)) ORDER BY cursor`,
          )
          .all(task, ids)) {
          const p = s.store.getPlacement(String(n.space), task);
          if (!p || 'removed' in p) throw Error('Invalid cursor');
          rows.push(workDetail(n));
        }
        if (digest(rows) !== receipt.digest) throw Error('Invalid cursor');
        db.prepare('UPDATE notices SET seen=1 WHERE task=? AND cursor IN (SELECT value FROM json_each(?))').run(
          task,
          ids,
        );
        return true;
      })
    )
      throw Error('Invalid cursor');
  }
  if (!receipt.pr.length) markWork();
  else {
    pulls(s.inboxFile, true, (db) => {
      routeChanges(db, s.store.readPrRequirements(space, task).links);
      for (const n of db
        .prepare(
          githubRows +
            ` AND t.value=? AND c.cursor IN
        (SELECT value FROM json_each(?)) ORDER BY c.cursor`,
        )
        .all(task, JSON.stringify(receipt.pr))) {
        rows.push(pullDetail(n));
      }
      markWork();
      const mark = db.prepare('INSERT OR IGNORE INTO github_reads(reader,cursor) VALUES (?,?)');
      for (const cursor of receipt.pr) mark.run('task:' + task, cursor);
    });
    if (!rows.length) throw Error('Invalid cursor');
  }
  if (receipt.attention?.length) s.store.acknowledgeAttention(task, receipt.attention, space);
  return { seen: true };
}
