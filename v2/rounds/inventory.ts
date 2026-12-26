import { visibleTaskIds } from '../core/visibility.js';
import { pullDetail } from '../follow/detail.js';
import { issueLinks } from '../follow/issues.js';
import { mergeFreshnessMs } from '../follow/merge.js';
import { quietEvents } from '../follow/quiet.js';
import { parseReference } from '../follow/reference.js';
import { FollowStore, type Ref } from '../follow/store.js';
import { access } from '../follow/work.js';
import { attentionDetail, pulls, routeChanges, unseen, type Receipt, type Sources } from '../server/changes.js';

type Link = {
  kind: 'pr' | 'issue';
  number: number;
  taskId: string;
  passive: boolean;
  stale: boolean;
};
type Unread = Receipt & { title: string; count: number; summaries: string[] };

// Host planner only. Join local journals in bulk and expose no notice bodies,
// decision tickets or acknowledgement signatures. Cursors are high-water marks.
export function inventory(
  { store, inboxFile, workFile }: Sources,
  space: string,
  repo: string,
  repoId: string,
) {
  const view = store.view(space);
  if (!view) throw Error('Unknown space');
  repo = parseReference(repo + '#1').repo;
  const gaps = new Set<string>();
  if (!repoId) gaps.add('repository-identity');
  const visible = visibleTaskIds(view.entries);
  const titles = new Map(
    view.entries.filter((e) => e.item.kind === 'task').map((e) => [e.item.id, e.item.title]),
  );
  const links = new Map<string, Link>();
  const unread = new Map<string, Unread>();
  function add(link: Link) {
    if (!titles.has(link.taskId)) return;
    const key = link.kind + ':' + link.number + ':' + link.taskId;
    const old = links.get(key);
    if (!old || (old.passive && !link.passive)) links.set(key, link);
  }
  function typed(kind: Link['kind'], ref: Ref, taskId: string, removed: boolean, stale: boolean) {
    if (!titles.has(taskId) || !repoId) return;
    if (ref.repoId !== repoId) {
      if (ref.repo.toLowerCase() === repo) gaps.add('Repository identity mismatch for ' + repo);
      return;
    }
    // Stable repository IDs survive renames. A detached link is a hold.
    add({ kind, number: ref.number, taskId, passive: removed, stale: stale || removed });
  }
  function mention(taskId: string, link?: string | null) {
    const m = link?.match(/^https?:\/\/github\.com\/([^/]+\/[^/]+)\/(pull|issues)\/([1-9]\d*)(?:[/?#]|$)/i);
    if (!m || m[1].toLowerCase() !== repo || !Number.isSafeInteger(Number(m[3]))) return;
    add({
      taskId,
      kind: m[2].toLowerCase() === 'pull' ? 'pr' : 'issue',
      number: Number(m[3]),
      passive: true,
      stale: true,
    });
  }
  for (const { item, rows } of view.entries) {
    if (item.kind !== 'task') continue;
    // The ordinary space projection strips folded descriptions. Only recover
    // their structured URLs locally so hidden tasks still prevent duplicates.
    const description = visible.has(item.id) ? item.description : store.get(item.id)?.description;
    mention(item.id, item.link);
    mention(item.id, description?.pullRequest);
    for (const url of description?.links ?? []) mention(item.id, url);
    for (const row of rows ?? []) if (!row.childId) mention(item.id, row.link);
  }
  function note(task: string, source: 'work' | 'pr' | 'attention', cursor: number, summary: string) {
    const title = titles.get(task);
    if (!title) return;
    const row: Unread = unread.get(task) ?? { task, title, work: 0, pr: 0, count: 0, summaries: [] };
    if (source === 'attention') (row.attention ??= []).push(cursor);
    else row[source] = cursor;
    row.count++;
    if (visible.has(task)) {
      row.summaries.push(summary);
      if (row.summaries.length > 3) row.summaries.shift();
    } else row.summaries = ['Unfold the parent to inspect updates'];
    unread.set(task, row);
  }
  const requirements = store.readPrRequirements(space).links;
  const fresh = new Set<number>();
  const now = Date.now();
  let opened = false;
  pulls(inboxFile, false, (db) => {
    opened = true;
    for (const r of new FollowStore(db, false).list()) {
      const at = r.observation?.at;
      const stale = r.gapAt !== null || at === undefined || now < at || now - at > mergeFreshnessMs;
      if (!stale && r.repoId === repoId) fresh.add(r.number);
      for (const task of r.tasks) typed('pr', r, task, false, stale);
    }
    for (const link of issueLinks(db)) typed('issue', link, link.taskId, link.removed, !link.fresh);
    const { journal } = routeChanges(db, requirements);
    const quiet = quietEvents(db, store, requirements, journal);
    for (const row of db
      .prepare(unseen + ' AND t.value IN (SELECT value FROM json_each(?)) ORDER BY c.cursor')
      .iterate(JSON.stringify([...titles.keys()]))) {
      if (quiet(row)) continue;
      const { detail } = pullDetail(row, requirements.filter((link) => link.taskId === row.task));
      note(String(row.task), 'pr', Number(row.cursor), detail.label + ' · ' + detail.text);
    }
  });
  if (!opened) gaps.add('Missing GitHub observation journal');
  for (const { taskId, pr, removed } of requirements) typed('pr', pr, taskId, removed, !fresh.has(pr.number));
  if (workFile)
    access(workFile, 'read', (db) => {
      for (const row of db
        .prepare('SELECT task,cursor,kind FROM notices WHERE space=? AND seen=0 ORDER BY cursor')
        .iterate(space)) {
        note(String(row.task), 'work', Number(row.cursor), 'Work · ' + row.kind);
      }
    });
  for (const row of store.attention(space)) {
    const detail = attentionDetail(row);
    note(row.task, 'attention', row.id, detail.label + ' · ' + detail.text);
  }
  return {
    links: [...links.values()],
    unread: [...unread.values()].sort((a, b) => a.task.localeCompare(b.task)),
    gaps: [...gaps],
  };
}
