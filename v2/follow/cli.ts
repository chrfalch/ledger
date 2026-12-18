import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { readGitHub } from './github.js';
import { parseReference } from './reference.js';
import { FollowStore } from './store.js';

const usage = 'Expected FILE list | changes [CURSOR] | follow REF [TASK] | check REF | unfollow REF [TASK]';

export async function run(store: FollowStore, args: string[], read = readGitHub) {
  const [action, input, task] = args;
  if (action === 'list' && args.length === 1) return store.list();
  if (action === 'changes' && args.length <= 2 && (input === undefined || /^\d+$/.test(input)))
    return store.changes(Number(input ?? 0));
  if (!['follow', 'unfollow', 'check'].includes(action) || !input || args.length > 3 ||
      (task !== undefined && (action === 'check' || !/^[a-zA-Z0-9_-]{1,128}$/.test(task)))) throw Error(usage);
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
    if (result.ref.number !== ref.number || existing && result.ref.repoId !== existing.repoId)
      throw Error('Repository identity changed');
  } catch (error) {
    if (existing) store.gap(existing, started);
    throw error;
  }
  if (action === 'follow') store.follow(result.ref, task);
  return store.observe(result.ref, result.observation);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [file, ...args] = process.argv.slice(2);
  let db: DatabaseSync | undefined;
  try {
    if (!file || !args.length) throw Error(usage);
    process.umask(0o077);
    db = new DatabaseSync(file);
    db.exec('PRAGMA busy_timeout=2000');
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name NOT IN ('github_follows','github_changes','sqlite_sequence')").get())
      throw Error('Use a separate PR tracking database');
    console.log(JSON.stringify(await run(new FollowStore(db), args)));
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Follow operation failed');
    process.exitCode = 1;
  } finally { db?.close(); }
}
