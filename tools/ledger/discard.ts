import { fail, needsOperator } from './failure.js';
import { isReadableSlug, parseLedger } from './format.js';
import { mainCheckout } from './git.js';
import { parseArchiveName } from './paths.js';
import { parseRecord } from './record.js';
import { repoKey } from './repo-key.js';
import { keyAndAliases, type StoredLedger } from './store.js';
import { archiveCopiesOf, leftoverOf, notASlug, revivedCopy, type Task } from './tasks.js';
import { shellWord, type Context } from './write.js';

/**
 * What `ledger task discard` deleted, or with `dryRun` would delete: a backlog ledger, which with `retiredCopyOf` is a
 * leftover copy of that archive copy.
 */
export type Discarded = { slug: string; repo: string; name: string; location: string; dryRun: boolean; retiredCopyOf?: string };

type Target = Omit<Discarded, 'slug' | 'location' | 'dryRun'> & { text: string };

const NOTHING = 'Nothing was deleted.';

/**
 * No plan step, decision, report, step report or note, but a revive note that names one of `copies`, the archive copies
 * of the slug: nothing a person wrote down while working on the task.
 */
function isEmpty(text: string, copies: readonly Task[]): boolean {
  const { plan, decisions, report, stepReports, notes } = parseRecord(text);
  const written = notes.filter((note) => !copies.some(({ name }) => revivedCopy(note) === name));
  return [plan.steps, decisions, report, stepReports, written].every((items) => items.length === 0);
}

/**
 * Whether the archive file `name` may hold a copy of `slug`: retire names one <date>-<slug> or <date>-<slug>-N, and a
 * name that starts with no date tells no slug.
 */
function mayNameCopyOf(name: string, slug: string): boolean {
  const named = parseArchiveName(name)?.slug;
  return named === undefined || named === slug || (named.startsWith(`${slug}-`) && /^\d+$/.test(named.slice(slug.length + 1)));
}

/**
 * `ledger task discard <slug> [--dry-run]`: deletes a backlog ledger of this repo without archiving it, so the archive
 * gains no second copy of a task. A stuck sync can bring back the backlog ledger of a task another machine retired; that
 * copy goes, as does a backlog ledger that is empty. It never deletes an archive copy, and refuses anything else; an
 * active task is retired instead. It refuses too while a backlog ledger of the repo cannot be read or hides Markdown, as
 * that may be the task under any name, or while an archive file that may hold a copy of the task cannot be read, as that
 * copy may be the newest, which tells whether the backlog ledger is a leftover copy. Hidden Markdown exits 6, as only a
 * person can tell which file to keep; every other refusal exits 1.
 */
export function discardTask({ cwd, store, paths }: Context, slug: string, { dryRun }: { dryRun: boolean }): Discarded {
  if (!isReadableSlug(slug)) fail(notASlug(slug));
  const main = mainCheckout(cwd) ?? fail(`${cwd} is not inside a git repository. Run ledger task discard in the repo of the task.`);
  const key = repoKey(main);
  const aliases = store.aliases.read();
  const repos = keyAndAliases(aliases, aliases.get(key) ?? key);
  if (repos.some((repo) => store.active.has(repo, slug))) fail(`${slug} is an active task, so it is not discarded. ${NOTHING} Retire it instead: ledger task retire ${shellWord(slug)}`);
  const backlogAt = (repo: string, name: string): string => paths.tilde(store.backlog.location(repo, name));
  const refusal = (why: string): string => `${why} ${NOTHING} Fix or remove that file, then run ledger task discard ${shellWord(slug)} again.`;
  const failUnreadable = (unreadable: string | undefined): void => {
    if (unreadable !== undefined) fail(refusal(unreadable));
  };
  failUnreadable(repos.flatMap((repo) => store.backlog.unreadable(repo).map((name) => `The backlog ledger ${backlogAt(repo, name)} cannot be read, so whether it is the task ${slug} is not known.`))[0]);
  const hidden = repos.flatMap((repo) => (store.backlog.hiddenMarkdown?.(repo) ?? []).map((name) => `The backlog ledger ${backlogAt(repo, name)} hides a Markdown file of the same name from before records, so whether that file is the task ${slug} is not known.`))[0];
  if (hidden !== undefined) needsOperator(refusal(hidden));
  // By the slug its record names, as `ledger list` shows it, not by its file name, which may be another task's.
  const backlog =
    repos.flatMap((repo) => store.backlog.list(repo)).find(({ name, text }) => (parseLedger(text).slug ?? name) === slug) ??
    fail(`No backlog ledger of ${slug} in this repo. ledger task discard deletes only backlog ledgers, never an archive copy. ${NOTHING}`);
  failUnreadable(
    repos.flatMap((repo) =>
      store.archive
        .unreadable(repo)
        .flatMap((name) => (mayNameCopyOf(name, slug) ? [`The archive copy ${paths.tilde(store.archive.location(repo, name))} cannot be read, so which copy of ${slug} is the newest is not known.`] : [])),
    )[0],
  );
  const { text, ...target } = backlogTarget(backlog, slug, archiveCopiesOf(store, key, slug));
  const location = backlogAt(target.repo, target.name);
  if (!dryRun && !store.backlog.remove(target.repo, target.name, text)) fail(`${location} changed while it was checked, so it was not deleted. Run ledger task discard ${shellWord(slug)} again.`);
  return { slug, ...target, location, dryRun };
}

function backlogTarget({ repo, name, text }: StoredLedger, slug: string, copies: Task[]): Target {
  const copy = leftoverOf(parseRecord(text).notes, copies[0]);
  if (copy === undefined && !isEmpty(text, copies)) {
    fail(`The backlog task ${slug} holds a plan, decisions, a report or notes, and it is no leftover copy of a retired task, so it is not discarded. ${NOTHING} Retire it to keep it in the archive: ledger task retire ${shellWord(slug)}`);
  }
  return { repo, name, text, ...(copy === undefined ? {} : { retiredCopyOf: copy.name }) };
}

export function discardedText({ slug, location, dryRun, retiredCopyOf }: Discarded): string {
  const why = retiredCopyOf === undefined ? 'It was empty.' : `It is a leftover copy of ${retiredCopyOf}, which stays in the archive.`;
  return `${dryRun ? 'Dry run: would delete' : 'Deleted'} the backlog ledger ${slug}: ${location}\n${why}`;
}
