import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { readChecksEvidence } from './checks-gate.js';
import { gh, readGitHub } from './github.js';
import { parseReference } from './reference.js';
import { withObserverState } from './observer-state.js';
import { limitedRunner } from './budget.js';
import { FollowStore } from './store.js';

const usage = 'Expected FILE list | unread READER | inbox READER [CURSOR] | item READER CURSOR [SPACE] | mark-read READER CURSOR | changes [CURSOR] | follow REF [TASK] | check REF | check-required REF | unfollow REF [TASK]';

export async function run(store: FollowStore, args: string[], read = readGitHub, runner = gh) {
  const [action, input, task] = args;
  if (action === 'unread' && args.length === 2) return store.unread(input);
  if (action === 'inbox' && (args.length === 2 || (args.length === 3 && /^\d+$/.test(task))))
    return store.inbox(input, Number(task ?? 0));
  if (action === 'item' && (args.length === 3 || args.length === 4) && /^\d+$/.test(task)) {
    const item = store.item(input, Number(task));
    const space = args[3];
    if (space === undefined) return item;
    if (!space.trim()) throw Error(usage);
    return { ...item, links: item.record.tasks.map(id => `#${encodeURIComponent(space)}?task=${encodeURIComponent(id)}`) };
  }
  if (action === 'mark-read' && args.length === 3 && /^\d+$/.test(task))
    return store.markRead(input, Number(task));
  if (action === 'list' && args.length === 1) return store.list();
  if (action === 'changes' && args.length <= 2 && (input === undefined || /^\d+$/.test(input)))
    return store.changes(Number(input ?? 0));
  if (!['follow', 'unfollow', 'check', 'check-required'].includes(action) || !input || args.length > 3 ||
      (task !== undefined && (action.startsWith('check') || !/^[a-zA-Z0-9_-]{1,128}$/.test(task)))) throw Error(usage);
  const ref = parseReference(input);
  const current = store.list().filter(r => r.repo === ref.repo && r.number === ref.number);
  if (current.length > 1) throw Error('Ambiguous PR identity');
  const existing = current[0];
  if (!existing && action !== 'follow') throw Error('PR is not followed');
  if (action === 'unfollow') return store.unfollow(existing, task);
  const started = Date.now();
  let result;
  try {
    result = await read(ref);
    // A connector may have established identity with GitHub's numeric REST
    // repository ID. Accept that only on an exact match from the same query.
    if (existing && result.databaseId && existing.repoId === String(result.databaseId)) {
      result = { ...result, ref: { ...result.ref, repoId: existing.repoId } };
    }
    if (result.ref.number !== ref.number || existing && result.ref.repoId !== existing.repoId)
      throw Error('Repository identity changed');
  } catch (error) {
    if (existing) store.gap(existing, started);
    throw error;
  }
  if (action === 'follow') store.follow(result.ref, task);
  const { observation, ref: key } = result;
  if (action === 'check-required' && observation.base) {
    const { head, base, at } = observation;
    const checksEvidence = await readChecksEvidence(runner, { ...key, head, base, at });
    return store.observe(key, { ...observation, checksEvidence });
  }
  return store.observe(key, observation);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [file, ...args] = process.argv.slice(2);
  let db: DatabaseSync | undefined;
  try {
    if (!file || !args.length) throw Error(usage);
    process.umask(0o077);
    db = new DatabaseSync(file);
    db.exec('PRAGMA busy_timeout=2000');
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name NOT IN ('github_follows','github_changes','github_reads','github_refreshes','pr_lookups','github_intents','issue_sources','issue_links','issue_operations','sqlite_sequence')").get())
      throw Error('Use a separate PR tracking database');
    const store = new FollowStore(db);
    const result = ['follow','check','check-required'].includes(args[0])
      ? await withObserverState(file, async (state,persist) => {
          const runner = limitedRunner(state.budget,persist);
          if (!runner.available() || state.budget.calls.filter(c=>c.detail).length >= 30)
            throw Error('PR read budget paused. Retry later.');
          return run(store,args,ref=>readGitHub(ref,runner.run),runner.run);
        })
      : await run(store,args);
    console.log(JSON.stringify(result));
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Follow operation failed');
    process.exitCode = 1;
  } finally { db?.close(); }
}
