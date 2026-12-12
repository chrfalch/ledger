import { statSync } from 'node:fs';
import path from 'node:path';
import { isLabel } from './labels.js';
import { absoluteMain } from './paths.js';
import { readRequiresLine } from './requires.js';

// Not starting with a dot, so a slug never names ., .. or a hidden folder when it becomes a worktree folder.
const READABLE_SLUG = /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/;
const NEW_SLUG = /^[a-z0-9][a-z0-9-]*$/;

/** A slug an existing ledger may carry. */
export const isReadableSlug = (slug: string): boolean => READABLE_SLUG.test(slug);

/** A host name or IPv6 address in brackets, and an optional port: no scheme, user or other colon. */
const HOST = /^(?:[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*|\[[0-9A-Fa-f:.]+\])(?::\d+)?$/;

/** A repo key in the shape repoKey gives it: `host[:port]/path`, or a main checkout's absolute path; no folder is empty, . or .., and none holds a \. */
export function isRepoKeyShape(key: string): boolean {
  const [host, ...folders] = key.split('/');
  return folders.length > 0 && !key.includes('\\') && (host === '' || HOST.test(host)) && folders.every((folder) => folder !== '' && folder !== '.' && folder !== '..');
}

/** A slug a new task may take. */
export const isNewSlug = (slug: string): boolean => NEW_SLUG.test(slug);

/** A task by slug; `main` is its main checkout when the ledger names one. */
export type TaskRef = { slug: string; main?: string };

/**
 * A task that must be done before another starts. `repo` is the key of its repo (D10), such as github.com/o/r; it is
 * left out for a task in the repo of the task that waits for it.
 */
export type Dependency = { slug: string; repo?: string };

/** `start` is the heading line; `end` is the next heading line, or the line count. */
export type Section = { heading: string; start: number; end: number };

/** `since` and `active` are UTC times to the second, as 2026-11-20T10:00:00Z. */
export type Claim = { session: string; since: string; active: string };

export type Location = {
  worktree?: string;
  host?: string;
  branch?: string;
  base?: { ref: string; commit?: string };
  main?: string;
  designRefs?: string[] | 'none';
  labels?: string[];
  /** A `- main:` value that is a relative path, such as `.`: it names no main, as it would resolve against the cwd. */
  relativeMain?: string;
  /** The line of `- main:`, also when its value names no main. */
  mainLine?: number;
  parent?: TaskRef & { line: number };
  claim?: Claim;
  thread?: string;
  environment?: string;
  startedBy?: string;
  start?: Start;
  /** Since when the session that holds the claim waits on the operator's answer to a question box. */
  questionOpen?: string;
  pr?: string;
  status?: Status;
  order?: number;
  dependencies?: Dependency[];
  /** What a machine must have to start the task, such as xcode>=27.3 (D86). */
  requires?: string[];
  /** A `- requires:` line that does not read, or a second one, kept so that the task starts on no machine until it is fixed. */
  badRequires?: string;
  lost?: Lost;
  moved?: Moved;
};

export const STATUS_VALUES = ['parked', 'blocked', 'waiting', 'done'] as const;
export type StatusValue = (typeof STATUS_VALUES)[number];

/** Where an active task stands, written by the tool as `- status: <value>[ <date>][ — <detail>]`; none is plain active. */
export type Status = { value: StatusValue; date?: string; detail?: string };

/** An active task whose folder is gone for good, by `ledger store repair --lost`. */
export type Lost = { date: string };

/**
 * The mark `ledger task move` leaves on an active task until `ledger go` on its new host gives it a worktree there:
 * the host it left, when, and the commit of its branch it pushed, as toISOString and git rev-parse write them.
 */
export type Moved = { from: string; at: string; commit: string };

export type ChildMark = { kind: 'retired' | 'started'; date: string };

/** A line under ## Children. `suffix` is the text after the slug and main, as written. `mark` is only a hint. */
export type Child = TaskRef & { line: number; suffix: string; mark?: ChildMark };

/**
 * One ledger file. `lines` is the text split on \n, each line keeping its own \r, so serializing is a join and an edit
 * that replaces one line leaves every other byte as it was.
 */
export type Ledger = {
  lines: readonly string[];
  slug?: string;
  sections: readonly Section[];
  location: Location;
  children: readonly Child[];
  /** The line `location.status` is read from: its `- status:` bullet, a legacy `- state:` bullet, or a legacy `Parked:` marker. */
  statusLine?: number;
  goal: string;
  next: string;
  report: readonly string[];
};

const TITLE = /^# Task ledger[ \t]*[—-][ \t]*(.*)$/;
const HEADING = /^## (.*)$/;
const FIELD = /^- ([a-z][a-z ]*):[ \t]*(.*)$/;
const REF = /^([A-Za-z0-9._-]+)(?:[ \t]*@[ \t]*(\/\S*))?$/;
const DEPENDENCY = /^([A-Za-z0-9._-]+)(?:[ \t]*@[ \t]*([^\s,]+))?$/;
const ORDER = /^(0|[1-9]\d*)$/;
// The text after a child's slug and main is a mark or note in parentheses; any other text makes the bullet prose.
const CHILD = /^- ([A-Za-z0-9._-]+)(?:[ \t]*@[ \t]*(\/\S*))?(?:[ \t]+(\(.*))?$/;
const MARK = /^\((retired|started) (\d{4}-\d\d-\d\d)\b/;
const PARKED = /^Parked:[ \t]*(\d{4}-\d{2}-\d{2})[ \t]*[—-][ \t]*(.*)$/;
const STATUS = /^([a-z]+)(?: (\d{4}-\d\d-\d\d))?(?: — (\S(?:.*\S)?))?$/;
const CLAIM = /^session (\S+) since (\S+), active (\S+)$/;

export const isPlaceholder = (text: string): boolean => /^<.*>$/.test(text);

/** The text after `# Task ledger —` on a title line; undefined for any other line. */
export const titleText = (line: string): string | undefined => TITLE.exec(line)?.[1].trim();

/** `slug` or `slug @ /main`, as a `- parent:` bullet names a task. */
export function parseRef(text: string): TaskRef | undefined {
  const [, slug, main] = REF.exec(text) ?? [];
  return slug === undefined ? undefined : { slug, ...(main === undefined ? {} : { main }) };
}

/** A UTC time to the second that names a real moment, such as 2026-11-20T10:00:00Z. */
export function isClaimTime(text: string): boolean {
  const time = Date.parse(text);
  return /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(text) && !Number.isNaN(time) && new Date(time).toISOString() === text.replace('Z', '.000Z');
}

/** The value of a `- claim:` bullet, `session <id> since <time>, active <time>`; undefined for any other text. */
export function parseClaim(text: string): Claim | undefined {
  const [, session, since, active] = CLAIM.exec(text) ?? [];
  return session !== undefined && isClaimTime(since) && isClaimTime(active) ? { session, since, active } : undefined;
}

export const claimText = ({ session, since, active }: Claim): string => `session ${session} since ${since}, active ${active}`;

/** In the order a start goes through them; a merge keeps the later one (LLP 0004, "Reservation and store sync"). */
export const START_STATES = ['reserved', 'launching', 'launched', 'arrived'] as const;
export type StartState = (typeof START_STATES)[number];

/** The parent run that reserved a start: the parent's repo key and slug, and its T3 thread and environment. */
export type StartParent = { repoKey: string; slug: string; thread: string; environment: string };

/**
 * A start's reservation of its task, so that two callers never both open a thread. `host` is the machine it opens the
 * thread on. `since` is when the start id was first reserved, which a takeover keeps for the thread lookup; `expires`
 * is 10 minutes after the latest reservation or takeover; `attempt` is when the latest launch began. `thread` is the T3
 * thread once launched. Times are as toISOString writes them.
 */
export type Start = { id: string; state: StartState; host: string; caller: string; since: string; expires: string; attempt?: string; parent?: StartParent; thread?: string };

const START =
  /^([A-Za-z0-9_-]+) (reserved|launching|launched|arrived) on ([^\s,]+) by ([^\s,]+) since ([^\s,]+), expires ([^\s,]+)(?:, attempt ([^\s,]+))?(?:, parent (\S+)\/([^\s/,]+) ([^\s@,]+)@([^\s,]+))?(?:, thread ([^\s,]+))?$/;

const isIsoText = (text: string): boolean => !Number.isNaN(Date.parse(text)) && new Date(text).toISOString() === text;

export const startText = ({ id, state, host, caller, since, expires, attempt, parent, thread }: Start): string =>
  [
    `${id} ${state} on ${host} by ${caller} since ${since}, expires ${expires}`,
    ...(attempt === undefined ? [] : [`attempt ${attempt}`]),
    ...(parent === undefined ? [] : [`parent ${parent.repoKey}/${parent.slug} ${parent.thread}@${parent.environment}`]),
    ...(thread === undefined ? [] : [`thread ${thread}`]),
  ].join(', ');

/** The value of a `- start:` bullet, as startText writes it; undefined for any other text. */
export function parseStart(text: string): Start | undefined {
  const [, id, state, host, caller, since, expires, attempt, repoKey, slug, parentThread, environment, thread] = START.exec(text) ?? [];
  if (id === undefined || !isIsoText(since) || !isIsoText(expires) || (attempt !== undefined && !isIsoText(attempt))) return undefined;
  if (repoKey !== undefined && (!isRepoKeyShape(repoKey) || !isReadableSlug(slug))) return undefined;
  return {
    id,
    state: state as StartState,
    host,
    caller,
    since,
    expires,
    ...(attempt === undefined ? {} : { attempt }),
    ...(repoKey === undefined ? {} : { parent: { repoKey, slug, thread: parentThread, environment } }),
    ...(thread === undefined ? {} : { thread }),
  };
}

/** A start that holds its task: not arrived, and not expired. Expiry is lazy: no process clears an expired block. */
export const isLiveStart = (start: Start | undefined, now: Date): boolean => start !== undefined && start.state !== 'arrived' && now.getTime() < Date.parse(start.expires);

/** A start that may have opened a thread: a takeover keeps its id, so the thread lookup and the idempotency key still match it. */
export const mayHaveThread = (start: Start | undefined): start is Start => start?.state === 'launching' || start?.state === 'launched';

/** `start` without the optional fields it leaves undefined, so it equals the block read back from its line. */
export const startBlock = ({ attempt, parent, thread, ...start }: Start): Start => ({
  ...start,
  ...(attempt === undefined ? {} : { attempt }),
  ...(parent === undefined ? {} : { parent }),
  ...(thread === undefined ? {} : { thread }),
});

/** `old`, an expired start that may have opened a thread, taken over by the caller of `by`: its id, state, host, thread and times go on. */
export const takenOver = (old: Start, { caller, parent, expires }: Pick<Start, 'caller' | 'parent' | 'expires'>): Start => startBlock({ ...old, caller, parent, expires });

/** A start that expired before it arrived, which `ledger list` shows until the next start replaces it. */
export const isExpiredStart = (start: Start | undefined, now: Date): boolean => start !== undefined && start.state !== 'arrived' && !isLiveStart(start, now);

const QUESTION_OPEN = /^open since (\S+)$/;

/** The time of a `- question:` bullet, `open since <time>` with the time as toISOString writes it; undefined for any other text. */
export function parseQuestionOpen(text: string): string | undefined {
  const at = QUESTION_OPEN.exec(text)?.[1];
  return at !== undefined && !Number.isNaN(Date.parse(at)) && new Date(at).toISOString() === at ? at : undefined;
}

export const questionOpenText = (at: string): string => `open since ${at}`;

/**
 * The value of a `- lost:` bullet that is exactly what `lostText` writes for the recorded `worktree`, so rendering the
 * mark gives the same line back. Any other `- lost:` line is a person's note, kept as it is.
 */
export function parseLost(text: string, worktree: string | undefined): Lost | undefined {
  const date = /^\d{4}-\d\d-\d\d/.exec(text)?.[0];
  return date !== undefined && text === lostText({ date }, worktree) ? { date } : undefined;
}

export const lostText = ({ date }: Lost, worktree: string | undefined): string => (worktree === undefined ? date : `${date} — folder ${worktree} not found`);

export const LOST_BULLET = '- lost: ';

// A SHA-1 repo names a commit with up to 40 hex digits, a SHA-256 repo with up to 64.
const MOVED = /^from (\S+) at (\S+), branch ([0-9a-f]{7,64})$/;

/** The value of a `- moved:` bullet, `from <host> at <time>, branch <commit>`; undefined for any other text. */
export function parseMoved(text: string): Moved | undefined {
  const [, from, at, commit] = MOVED.exec(text) ?? [];
  return from !== undefined && !Number.isNaN(Date.parse(at)) && new Date(at).toISOString() === at ? { from, at, commit } : undefined;
}

export const movedText = ({ from, at, commit }: Moved): string => `from ${from} at ${at}, branch ${commit}`;

/** The lost mark a Location line is: only the exact line setLostMark writes, with no other spacing or indent. */
export const lostMark = (line: string, worktree: string | undefined): Lost | undefined =>
  line.startsWith(LOST_BULLET) ? parseLost(line.slice(LOST_BULLET.length), worktree) : undefined;

export const isStatusValue = (value: unknown): value is StatusValue => STATUS_VALUES.some((each) => each === value);

/** The value of a `- status:` bullet, exactly as `statusText` writes it; undefined for any other text. */
export function parseStatus(text: string): Status | undefined {
  const [, value, date, detail] = STATUS.exec(text) ?? [];
  return isStatusValue(value) ? { value, ...(date === undefined ? {} : { date }), ...(detail === undefined ? {} : { detail }) } : undefined;
}

export const statusText = ({ value, date, detail }: Status): string => `${value}${date === undefined ? '' : ` ${date}`}${detail === undefined ? '' : ` — ${detail}`}`;

/** The value of an `- order:` bullet: a whole number. */
export const parseOrder = (text: string): number | undefined => (ORDER.test(text) ? Number(text) : undefined);

/** `a, b @ github.com/o/r`, as a `- depends on:` bullet names tasks; undefined when any item is no dependency. */
export function parseDependencies(text: string): Dependency[] | undefined {
  const dependencies: Dependency[] = [];
  for (const item of text.split(',')) {
    const [, slug, repo] = DEPENDENCY.exec(item.trim()) ?? [];
    if (slug === undefined || !isReadableSlug(slug) || (repo !== undefined && !isRepoKeyShape(repo))) return undefined;
    dependencies.push(repo === undefined ? { slug } : { slug, repo });
  }
  return dependencies;
}

/** The value of a `- design refs:` bullet: 'none', or each comma-separated ref as written; undefined when a ref is empty. */
export function parseDesignRefs(text: string): string[] | 'none' | undefined {
  if (text === 'none') return 'none';
  const refs = text.split(',').map((ref) => ref.trim());
  return refs.includes('') ? undefined : refs;
}

/** The value of a `- labels:` bullet: each comma-separated label; undefined unless each is a label, and none repeats. */
export function parseLabels(text: string): string[] | undefined {
  const labels = text.split(',').map((label) => label.trim());
  return labels.every(isLabel) && new Set(labels).size === labels.length ? labels : undefined;
}

export const showDependencies = (dependencies: readonly Dependency[]): string => dependencies.map(({ slug, repo }) => (repo === undefined ? slug : `${slug} @ ${repo}`)).join(', ');

/** Whether `line` reads as the parked marker when it is the first text under ## Next step. */
export const isParkedMarker = (line: string): boolean => PARKED.test(line.trim());

/** A line as the parser reads it: without its \r and trailing whitespace. */
export const plainLine = (line: string): string => line.replace(/\r$/, '').trimEnd();

/** `## Plan (approved 2026-11-01)` is the Plan section: a heading may add a parenthesised note. */
export const isNamed = (heading: string, name: string): boolean => heading === name || heading.startsWith(`${name} (`);

export const findSection = (sections: readonly Section[], name: string): Section | undefined => sections.find(({ heading }) => isNamed(heading, name));

/** `home` reads a `- main:` value under ~; without it, such a value names no main. */
export function parseLedger(text: string, { home }: { home?: string } = {}): Ledger {
  const lines = text.split('\n');
  const plain = lines.map(plainLine);
  const sections = findSections(plain);
  const range = (name: string): number[] => {
    const section = findSection(sections, name);
    return section ? Array.from({ length: section.end - section.start - 1 }, (_, offset) => section.start + 1 + offset) : [];
  };
  const texts = (name: string, skipped?: number): string[] =>
    range(name)
      .filter((index) => index !== skipped)
      .map((index) => plain[index].trim())
      .filter((line) => line !== '' && !isPlaceholder(line));
  const titled = plain.map((line) => TITLE.exec(line)?.[1].trim()).find((slug) => slug !== undefined);
  const { location, status: bullet } = parseLocation(plain, range('Location'), home);
  const status = bullet ?? parseParked(plain, range('Next step'));
  if (status !== undefined) location.status = status.status;
  return {
    lines,
    ...(titled !== undefined && isReadableSlug(titled) ? { slug: titled } : {}),
    sections,
    location,
    children: parseChildren(plain, range('Children')),
    ...(status === undefined ? {} : { statusLine: status.line }),
    goal: texts('Goal')[0] ?? '',
    next: texts('Next step', status?.line)[0] ?? '',
    report: range('Report').map((index) => plain[index]).filter((line) => line.trim() !== '' && !isPlaceholder(line.trim())),
  };
}

export const serializeLedger = (ledger: Ledger): string => ledger.lines.join('\n');

/** `text` with the slug of its title line as `name` writes it; as it is when no title names a slug parseLedger reads. */
export function withTitleSlug(text: string, name: (slug: string) => string): string {
  const lines = text.split('\n');
  const index = lines.findIndex((line) => TITLE.test(plainLine(line)));
  const slug = TITLE.exec(plainLine(lines[index] ?? ''))?.[1].trim();
  if (slug === undefined || !isReadableSlug(slug)) return text;
  const line = lines[index];
  // The slug ends the title, and "ledger" before it may be the slug too.
  const at = line.lastIndexOf(slug);
  lines[index] = `${line.slice(0, at)}${name(slug)}${line.slice(at + slug.length)}`;
  return lines.join('\n');
}

export type PlanStep = { number: string; step: string; status: string };

/** `current` is the first plan row not finished; `finished` holds when the plan has rows and every one is finished. */
export type PlanProgress = { current: PlanStep | null; finished: boolean };

const FINISHED_STEP = /^(done|accepted|reviewed|dropped|skipped)\b/i;

/** The numbered rows of the ## Plan table, read as the ledger plugin reads them. */
export function planProgress({ lines, sections }: Ledger): PlanProgress {
  const plan = findSection(sections, 'Plan');
  const rows = (plan === undefined ? [] : lines.slice(plan.start + 1, plan.end))
    .map(plainLine)
    .filter((line) => line.trim().startsWith('|'))
    .map((line) => line.split('|').slice(1, -1).map((cell) => cell.trim()))
    .map(([number = '', step = '', status = '']) => ({ number, step, status }))
    .filter(({ number }) => /^\d+$/.test(number));
  const current = rows.find(({ status }) => !FINISHED_STEP.test(status)) ?? null;
  return { current, finished: rows.length > 0 && current === null };
}

/** The fence run that opens a CommonMark code fence; a backtick fence's info text holds no backtick. */
export function openingFence(line: string): string | undefined {
  const [, run, info] = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line) ?? [];
  return run === undefined || (run[0] === '`' && info.includes('`')) ? undefined : run;
}

const closesFence = (line: string, run: string): boolean => {
  const [, closing] = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line) ?? [];
  return closing !== undefined && closing[0] === run[0] && closing.length >= run.length;
};

/** Unlike CommonMark, an unclosed fence ends at the next heading, so a stray fence cannot hide the rest of a ledger. */
function findSections(plain: string[]): Section[] {
  const starts: number[] = [];
  for (let index = 0; index < plain.length; index++) {
    const run = openingFence(plain[index]);
    if (run === undefined) {
      if (HEADING.test(plain[index])) starts.push(index);
      continue;
    }
    const close = plain.findIndex((line, after) => after > index && closesFence(line, run));
    if (close !== -1) index = close;
    else {
      const heading = plain.findIndex((line, after) => after > index && HEADING.test(line));
      index = heading === -1 ? plain.length : heading - 1;
    }
  }
  return starts.map((start, position) => ({
    heading: (HEADING.exec(plain[start])?.[1] ?? '').trim(),
    start,
    end: starts[position + 1] ?? plain.length,
  }));
}

/** Only a path stat says is not there; one it cannot read may be there. */
function isMissing(file: string): boolean {
  try {
    statSync(file);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

/** A path value without the backticks of the code span it starts with, as people and agents write paths as code. */
function unquoted(value: string): string {
  return value.replace(/^`([^`]+)`/, '$1');
}

/**
 * A `- main:` value, without the note in parentheses people add at its end: all from its first ` (`, notes in notes too.
 * The whole value stays when it is the absolute path of a folder on disk, as `engine (legacy)` can be. Backticks around
 * the path are dropped first, and a lone one at either end or before the note, as a code span cut short leaves; ~ is
 * `home`. A relative path, such as `.`, names no main, and is never looked up: it would be read against the folder the
 * process runs in.
 */
function mainPath(raw: string, home: string | undefined): Pick<Location, 'main' | 'relativeMain'> {
  const saved = unquoted(raw).replace(/^`|`$/g, '');
  const value = absoluteMain(saved, home) ?? saved;
  const bare = value.replace(/\s+\(.*\)$/, '').replace(/`$/, '');
  const main = bare === value || (path.isAbsolute(value) && !isMissing(value)) ? value : bare;
  if (path.isAbsolute(main)) return { main };
  return /^~(\/|$)/.test(main) ? {} : { relativeMain: main };
}

type StatusAt = { status: Status; line: number };

/** The status is its `- status:` bullet, else a legacy `- state:` bullet with a status value, wherever each stands. */
function parseLocation(plain: string[], range: number[], home: string | undefined): { location: Location; status?: StatusAt } {
  const location: Location = {};
  const lost: string[] = [];
  let bullet: StatusAt | undefined;
  let state: StatusAt | undefined;
  for (const index of range) {
    const [, name, raw] = FIELD.exec(plain[index].trim()) ?? [];
    const value = raw?.trim();
    // Before the placeholder skip, as only a whole <...> is a placeholder here: a line cut short must not require nothing.
    if (name === 'requires' && value) {
      readRequiresLine(location, value);
      continue;
    }
    if (name === undefined || !value || value.startsWith('<')) continue;
    if (name === 'main' && location.mainLine === undefined) {
      location.mainLine = index;
      Object.assign(location, mainPath(value, home));
    }
    else if (name === 'worktree') location.worktree ??= unquoted(value);
    else if (name === 'host' || name === 'branch' || name === 'pr' || name === 'thread' || name === 'environment') location[name] ??= value;
    else if (name === 'started by') location.startedBy ??= value;
    else if (name === 'moved') location.moved ??= parseMoved(value);
    else if (name === 'base' && location.base === undefined) {
      const [ref, commit] = value.split(/[ \t]+@[ \t]+/);
      location.base = commit === undefined ? { ref } : { ref, commit };
    } else if (name === 'parent' && location.parent === undefined) {
      const [, slug, main] = REF.exec(value) ?? [];
      if (slug !== undefined) location.parent = { slug, ...(main === undefined ? {} : { main }), line: index };
    } else if (name === 'claim') location.claim ??= parseClaim(value);
    else if (name === 'start') location.start ??= parseStart(value);
    else if (name === 'question') location.questionOpen ??= parseQuestionOpen(value);
    else if (name === 'status' && bullet === undefined) {
      const status = parseStatus(value);
      if (status !== undefined) bullet = { status, line: index };
    } else if (name === 'state' && state === undefined && isStatusValue(value)) state = { status: { value }, line: index };
    else if (name === 'order' && location.order === undefined) {
      const order = parseOrder(value);
      if (order !== undefined) location.order = order;
    } else if (name === 'design refs' && location.designRefs === undefined) {
      const designRefs = parseDesignRefs(value);
      if (designRefs !== undefined) location.designRefs = designRefs;
    } else if (name === 'labels' && location.labels === undefined) {
      const labels = parseLabels(value);
      if (labels !== undefined) location.labels = labels;
    } else if (name === 'depends on' && location.dependencies === undefined) {
      const dependencies = parseDependencies(value);
      if (dependencies !== undefined) location.dependencies = dependencies;
    } else if (name === 'lost') lost.push(plain[index]);
  }
  // Read once the worktree is known, as a lost mark names it.
  const mark = lost.flatMap((line) => lostMark(line, location.worktree) ?? [])[0];
  if (mark !== undefined) location.lost = mark;
  const status = bullet ?? state;
  return status === undefined ? { location } : { location, status };
}

function parseMark(suffix: string): ChildMark | undefined {
  const [, kind, date] = MARK.exec(suffix) ?? [];
  return kind === 'retired' || kind === 'started' ? { kind, date } : undefined;
}

function parseChildren(plain: string[], range: number[]): Child[] {
  return range.flatMap((index): Child[] => {
    const [, slug, main, suffix = ''] = CHILD.exec(plain[index].trim()) ?? [];
    if (slug === undefined) return [];
    const mark = parseMark(suffix);
    return [{ slug, ...(main === undefined ? {} : { main }), line: index, suffix, ...(mark === undefined ? {} : { mark }) }];
  });
}

/** The legacy parked marker, which only counts as the first text under ## Next step. */
function parseParked(plain: string[], range: number[]): StatusAt | undefined {
  const line = range.find((index) => plain[index].trim() !== '');
  if (line === undefined) return undefined;
  const [, date, reason] = PARKED.exec(plain[line].trim()) ?? [];
  const detail = reason?.trim();
  return date === undefined ? undefined : { status: { value: 'parked', date, ...(detail ? { detail } : {}) }, line };
}
