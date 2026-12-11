import path from 'node:path';
import { fail, needsOperator } from './failure.js';
import { isFolder } from './files.js';
import { parseLedger, type Ledger, type Section } from './format.js';
import { mainCheckout } from './git.js';
import { parseArchiveName } from './paths.js';
import { KNOWN } from './record.js';
import { withHint } from './migrate-repo-ids.js';
import { isRepoKey, repoKey, repoLabel } from './repo-key.js';
import { stateOf } from './states.js';
import { keyAndAliases, type Archive, type LedgerStore, type StoredLedger } from './store.js';
import { asActiveTask, findNamedOfOneRepo, findTasks, removableNote, taskStatus, type Place } from './tasks.js';
import { currentTask, markMergedDone, type Context, type MergedCheck } from './write.js';

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The newest archive copy of `slug`: by date, then by the -N that retire adds to a name already taken that day, as a
 * number. A copy of a task whose slug ends in -N matches too; a full archive name picks one copy exactly.
 */
function newestCopy(archive: Archive, repos: string[], slug: string): StoredLedger | undefined {
  const copyOf = new RegExp(`^(\\d{4}-\\d{2}-\\d{2})-${escapeRegExp(slug)}(?:-(\\d+))?$`);
  const copies = repos.flatMap((repo) => archive.list(repo)).flatMap((ledger) => {
    const [, date, n] = copyOf.exec(ledger.name) ?? [];
    return date === undefined ? [] : [{ ledger, date, n: n === undefined ? 1 : Number(n) }];
  });
  copies.sort((a, b) => b.date.localeCompare(a.date) || b.n - a.n);
  return copies[0]?.ledger;
}

/** A name that stays one entry of the store: a file store joins it into a path. */
const isPlainName = (name: string): boolean => name !== '' && !/\.\.|[/\\]/.test(name);

/**
 * Why `--repo <named>` is unclear: it is the label of each repo of `keys`. A key that is a path no folder here holds may
 * be a checkout of another machine, which no message prints (LLP 0001 D65), so such keys are only counted.
 */
function ambiguousLabel(named: string, keys: readonly string[]): string {
  const shown = keys.filter((key) => !path.isAbsolute(key) || isFolder(key));
  const hidden = keys.length - shown.length;
  if (hidden === 0) return `--repo ${named} names ${keys.length} repos: ${shown.join(', ')}. Pass the one you mean.`;
  const listed = shown.length === 0 ? ', none of them on this machine' : `: ${shown.join(', ')}, and ${hidden} not on this machine`;
  return `--repo ${named} names ${keys.length} repos${listed}. Pass the key of the one you mean.`;
}

/**
 * The repo `named` means, the key it is an alias of or the key itself, else the one key with that label, of the store,
 * its active tasks of other machines included, or of the clone `main`; with its old keys, so a ledger the conversion left
 * under one is found too. The key comes first. With `labels` false, `named` is a key or an alias, never a label.
 */
export function namedRepos(store: LedgerStore, named: string, main: string | undefined, { labels = true } = {}): string[] {
  if (!isRepoKey(named)) fail(`--repo "${named}" cannot name a repo. A repo is not empty, holds no \\, and has no . or .. between slashes.`);
  const aliases = store.aliases.read();
  const keys = [...new Set([...store.backlog.repos(), ...store.active.repos(), ...store.archive.repos(), ...aliases.values(), ...(main === undefined ? [] : [repoKey(main)])])];
  const labelled = (): string => {
    const found = keys.filter((key) => repoLabel(key) === named);
    if (found.length > 1) needsOperator(ambiguousLabel(named, found));
    return found[0] ?? named;
  };
  const key = !labels || keys.includes(named) || aliases.has(named) ? named : labelled();
  return keyAndAliases(aliases, aliases.get(key) ?? key);
}

/** Without `prCheck`, gh is not asked whether the PR of an active task is merged, so showing it never marks it done. */
export type ShowOptions = { prCheck?: boolean };

/** The ledger `ledger show` prints without a slug: that of the active task of the worktree you are in. */
export function ownLedger(context: Context, { prCheck = true }: ShowOptions = {}): ShownLedger {
  const { cwd, store } = context;
  const task = currentTask(store, cwd) ?? fail('No active task has the worktree you are in, so name one: ledger show <slug>');
  return shownActive(context, store.active.read(task.repo, task.name) ?? fail(`The ledger ${task.file} is gone.`), prCheck);
}

/**
 * `host` names the machine whose worktree holds the ledger of an active task that is not on this one. `notice` is the
 * stderr line of the merged-PR check: that showing it marked the task done, or why it did not.
 */
export type ShownLedger = StoredLedger & { place: Place; host?: string; notice?: string };

const numbered = <T extends object>(entry: T, index: number) => ({ ...entry, number: index + 1 });

/**
 * The fields of `record` a person can change. `status` is where the task is kept, so a backlog task is backlog; `state` is
 * its state as tools/ledger/states.ts moves it, so a parked backlog task is parked. `requires` holds each stored line as it
 * is, one that does not read too, so that a person can see it and remove it. `place` is where the ledger shown is kept: an
 * archive copy, which a slug shaped like an archive name opens before the live task, is not the task a write changes.
 */
export function shownRecord({ record, place }: ShownLedger, ledger: Ledger) {
  if (record === undefined) return null;
  const { status } = record;
  return {
    goal: record.goal || null,
    kind: record.kind ?? null,
    status: taskStatus(place, ledger),
    state: stateOf(ledger.location),
    labels: record.labels ?? [],
    requires: [...(record.requires ?? []), ...(record.badRequires === undefined ? [] : [record.badRequires])],
    next: record.next || null,
    decisions: record.decisions.map(numbered),
    constraints: record.constraints.map(numbered),
    questions: record.questions.map(numbered),
    notes: record.notes.map((text, index) => ({ ...numbered({ text }, index), removable: removableNote(text) })),
    parkedReason: status?.value === 'parked' ? (status.detail ?? null) : null,
    blockedOn: status?.value === 'blocked' ? (status.detail ?? null) : null,
    place,
  };
}

/** `entry`, an active record, marked done when `prCheck` is on and its merged PR makes it so, with the machine its task is on when that is another one. */
function shownActive(context: Context, entry: StoredLedger, prCheck: boolean): ShownLedger {
  const task = asActiveTask(context.store, entry);
  const { marked, notice }: MergedCheck = prCheck ? markMergedDone(context, task) : { marked: false };
  const shown = marked ? (context.store.active.read(entry.repo, entry.name) ?? entry) : entry;
  return { ...shown, place: 'active', ...(task.host === undefined ? {} : { host: task.host }), ...(notice === undefined ? {} : { notice }) };
}

/**
 * The ledger `ledger show <slug>` prints from the repo `repo`, or by default the repo that holds the folder you are in:
 * the archive copy named `slug`, else the active ledger of `slug`, else the backlog ledger of `slug`, else the newest
 * archive copy of `slug`. The store is searched under the repo's key and its old keys together; a slug the repo you are
 * in lacks is then looked for by folder name, as findNamed does. With `archived`, the active and backlog ledgers are skipped.
 */
export function shownLedger(
  context: Context,
  slug: string,
  { repo: named, archived = false, prCheck = true }: { repo?: string; archived?: boolean } & ShowOptions,
): ShownLedger {
  const { cwd, store } = context;
  const active = (repo: string): ShownLedger | undefined => {
    const entry = store.active.read(repo, slug);
    return entry && shownActive(context, entry, prCheck);
  };
  if (!isPlainName(slug)) fail(`"${slug}" cannot name a ledger. A name is not empty and holds no .., / or \\.`);
  const main = mainCheckout(cwd);
  const repos =
    named === undefined
      ? keyAndAliases(store.aliases.read(), main === undefined ? fail(`Could not tell which repo ${cwd} is in. It is not inside a git repository. Pass --repo <repo>.`) : repoKey(main))
      : namedRepos(store, named, main);
  const atPlace = (place: Place, entry: StoredLedger | undefined): ShownLedger | undefined => entry && { ...entry, place };
  const ledgerIn = (keys: readonly string[]): ShownLedger | undefined => {
    const firstIn = (read: (repo: string) => ShownLedger | undefined): ShownLedger | undefined => keys.map(read).find((found) => found !== undefined);
    return (
      (parseArchiveName(slug) === undefined ? undefined : firstIn((repo) => atPlace('archive', store.archive.read(repo, slug)))) ??
      (archived ? undefined : firstIn(active)) ??
      (archived ? undefined : firstIn((repo) => atPlace('backlog', store.backlog.read(repo, slug)))) ??
      atPlace('archive', newestCopy(store.archive, [...keys], slug))
    );
  };
  const byFolderName = (): ShownLedger | undefined => {
    const [task] = named === undefined && main !== undefined ? findNamedOfOneRepo(findTasks(store), { slug, main }) : [];
    return task && ledgerIn(task.repoKeys);
  };
  const found = ledgerIn(repos) ?? byFolderName();
  if (found !== undefined) return found;
  const [repo] = repos;
  if (archived && repos.some((each) => store.backlog.has(each, slug))) fail(`${slug} has no archived copy in the repo ${repoLabel(repo)}. It is only in the backlog.`);
  const searched = archived ? 'the backlog or the archive' : 'the active tasks, the backlog or the archive';
  return fail(withHint(store, `No ledger named ${slug} is in ${searched} of the repo ${repoLabel(repo)}.`));
}

/**
 * The ledger `ledger link <name>` names, as shownLedger finds it, without asking gh: `<slug>` in the repo you are in,
 * `<slug>@<path>` in the checkout that holds the folder <path>, else `<slug>@<repo>` as --repo <repo> names it.
 */
export function linkedLedger(context: Context, name: string): ShownLedger {
  const at = name.indexOf('@');
  if (at === -1) return shownLedger(context, name, { prCheck: false });
  const slug = name.slice(0, at);
  const named = name.slice(at + 1);
  const folder = path.resolve(context.cwd, named);
  if (named !== '' && isFolder(folder) && mainCheckout(folder) !== undefined) return shownLedger({ paths: context.paths, store: context.store, cwd: folder }, slug, { prCheck: false });
  return shownLedger(context, slug, { repo: named, prCheck: false });
}

/** The slug of `found` and the key its repo is listed under now, which the task page names it by. */
export function linkTarget(store: LedgerStore, found: StoredLedger): { slug: string; repo: string } {
  return { slug: parseLedger(found.text).slug ?? found.name, repo: store.aliases.read().get(found.repo) ?? found.repo };
}

/** A heading without its parenthesised note, as `Plan (approved 2026-11-01)` is `Plan`, in lower case with spaces. */
const sectionKey = (name: string): string => name.split(' (')[0].toLowerCase().replaceAll('-', ' ');
const SHORT_NAMES: Readonly<Record<string, string>> = { next: 'next step' };
const hyphenated = (name: string): string => name.toLowerCase().replaceAll(' ', '-');

/**
 * The sections of `text` that `names` choose, in that order and each once, without the title line. A known section
 * the ledger lacks gives nothing; a name neither known nor a heading of `text` fails before anything is chosen.
 */
export function sectionText(text: string, names: readonly string[]): string {
  const { sections } = parseLedger(text);
  const valid = new Set([...KNOWN, ...sections.map(({ heading }) => heading)].map(sectionKey));
  const keys = names.map((name) => {
    const key = sectionKey(name);
    const full = SHORT_NAMES[key] ?? key;
    if (!valid.has(full)) fail(`--section "${name}" names no section of this ledger. Use one of: ${[...valid].map(hyphenated).join(', ')}, or next for next-step.`);
    return full;
  });
  const chosen = new Set<Section>(keys.flatMap((key) => sections.filter(({ heading }) => sectionKey(heading) === key)));
  const lines = text.split('\n');
  const texts = [...chosen].map(({ start, end }) => {
    const body = lines.slice(start, end);
    while (body.at(-1)?.trim() === '') body.pop();
    return body.join('\n');
  });
  return texts.length === 0 ? '' : `${texts.join('\n\n')}\n`;
}
