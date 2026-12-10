import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent } from 'react';
import type { TaskBoard } from '../../tools/ledger/board.ts';
import {
  atEnd,
  boardKeys,
  boardRepoOf,
  clampHeight,
  CONSOLE_KEY,
  CONSOLE_MIN_HEIGHT,
  consoleMaxHeight,
  entryLine,
  machineNames,
  onBoard,
  readConsolePrefs,
  shownActivity,
  startsDay,
  unseenCount,
  type ActivityEntry,
  type ActivityStore,
  type ConsolePrefs,
  type EntryLine,
  type MachineName,
} from './activity.ts';
import type { Machine } from './machines.ts';
import { repoLabel } from './taskboard.tsx';

function storedPrefs() {
  try {
    return readConsolePrefs(localStorage.getItem(CONSOLE_KEY));
  } catch {
    return readConsolePrefs(null);
  }
}

function storePrefs(prefs: ConsolePrefs) {
  try {
    localStorage.setItem(CONSOLE_KEY, JSON.stringify(prefs));
  } catch {
    // Blocked storage still keeps the console as it is until the page closes.
  }
}

const NOTE_MS = 4000;
const RESIZE_STEP = 24;

const dayName = (at: string) => new Date(at).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });

/** The line shows a short name alone, so its hover gives the host label too. */
function machineTitle(host: string, nameOf: MachineName) {
  const name = nameOf(host);
  return name === host ? host : `${name} (${host})`;
}

function lineTitle(entry: ActivityEntry, entryRepo: string, onItsBoard: boolean, nameOf: MachineName) {
  const machine = entry.host ? machineTitle(entry.host, nameOf) : undefined;
  const how = entry.source === 'sync' ? [`sync${machine ? ` from ${machine}` : ''}`, entry.command] : [machine ? `${entry.command} on ${machine}` : entry.command];
  return [
    new Date(entry.at).toLocaleString(),
    `${repoLabel(entryRepo)}/${entry.slug}`,
    ...how,
    entry.exit === 0 || entry.result === `exit ${entry.exit}` ? entry.result : `exit ${entry.exit}: ${entry.result}`,
    ...(onItsBoard ? [] : ['not on the board']),
  ]
    .filter(Boolean)
    .join(' · ');
}

/** A key that stays with its entry as the list grows and drops its oldest lines. */
function entryKeys(entries: readonly ActivityEntry[]) {
  const counts = new Map<string, number>();
  return entries.map(({ at, repo, slug, source }) => {
    const base = `${at} ${repo} ${slug} ${source}`;
    const n = counts.get(base) ?? 0;
    counts.set(base, n + 1);
    return `${base} ${n}`;
  });
}

const LINE_KEYS: Record<string, (at: number, last: number) => number> = {
  ArrowUp: (at) => Math.max(0, at - 1),
  ArrowDown: (at, last) => Math.min(last, at + 1),
  Home: () => 0,
  End: (_, last) => last,
};

/** The list is one tab stop; the arrow keys, Home and End move between its lines. */
function moveBetweenLines(event: KeyboardEvent<HTMLOListElement>) {
  const move = LINE_KEYS[event.key];
  const lines = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('.activity-line')];
  const at = lines.findIndex((line) => line === document.activeElement);
  if (!move || at < 0) return;
  event.preventDefault();
  lines[move(at, lines.length - 1)].focus();
}

function Line({ line }: { line: EntryLine }) {
  return (
    <>
      <span className="activity-time">{line.time}</span>
      <span className="activity-task">
        {line.repo && <span className="activity-repo">{repoLabel(line.repo)}/</span>}
        {line.slug}
      </span>
      {line.machine && <span className="activity-host">{line.machine}</span>}
      <span className={line.sync ? 'activity-action sync' : 'activity-action'}>{line.action}</span>
      <span className={line.failed ? 'activity-result failed' : 'activity-result'}>{line.result}</span>
    </>
  );
}

interface Props {
  activity: ActivityStore;
  /** The repo the page shows: its entries name only the task. */
  repo: string;
  boards: Record<string, TaskBoard>;
  /** The cluster's machines, which give each line's machine its short name. */
  machines: readonly Machine[] | undefined;
  selected: string | undefined;
  /** Shows the entry's task, of the board `repo`; called only for a task that board holds. */
  onOpen: (entry: ActivityEntry, repo: string) => void;
  /** Whether the view's filters leave out this task of the repo shown. */
  filteredOut: (slug: string) => boolean;
  /** The line to focus once shown: the one that opened this repo, as the repo's views replace the ones it was in. */
  focusEntry?: ActivityEntry;
}

/** A terminal-like log of the changes to tasks under the view: a slim bar with the newest line, or the scrolling list. */
export function ActivityConsole({ activity, repo, boards, machines, selected, onOpen, filteredOut, focusEntry }: Props) {
  const entries = useSyncExternalStore(activity.subscribe, activity.entries);
  const onBoardKeys = useMemo(() => boardKeys(boards), [boards]);
  const repoOf = useMemo(() => boardRepoOf(boards), [boards]);
  const nameOf = useMemo(() => machineNames(machines), [machines]);
  const listId = useId();
  const [prefs, setPrefs] = useState(storedPrefs);
  useEffect(() => storePrefs(prefs), [prefs]);
  const [onlySelected, setOnlySelected] = useState(true);
  const filtering = onlySelected && selected !== undefined;
  const shown = useMemo(() => shownActivity(entries, { repo, selected, onlySelected, repoOf }), [entries, repo, selected, onlySelected, repoOf]);
  const newest = shown.at(-1);

  // What came in while the console was open counts as seen.
  const newestAt = entries.at(-1)?.at;
  const [seenAt, setSeenAt] = useState(newestAt);
  if (prefs.open && seenAt !== newestAt) setSeenAt(newestAt);
  const unseen = prefs.open ? 0 : unseenCount(shown, seenAt);

  const [note, setNote] = useState<{ text: string }>();
  useEffect(() => {
    if (!note) return;
    const timer = setTimeout(() => setNote(undefined), NOTE_MS);
    return () => clearTimeout(timer);
  }, [note]);
  const open = (entry: ActivityEntry) => {
    const entryRepo = repoOf(entry.repo);
    if (!onBoard(entry, onBoardKeys, repoOf)) return setNote({ text: `${entry.slug} is not on the ${repoLabel(entryRepo)} board` });
    onOpen(entry, entryRepo);
    setNote(entryRepo === repo && filteredOut(entry.slug) ? { text: `${entry.slug} is hidden by the current filters` } : undefined);
  };

  const lineKeys = useMemo(() => entryKeys(shown), [shown]);
  const [focusedKey, setFocusedKey] = useState<string>();
  const tabStop = focusedKey !== undefined && lineKeys.includes(focusedKey) ? focusedKey : lineKeys.at(-1);
  const now = new Date();

  const listRef = useRef<HTMLOListElement>(null);
  // Follows new lines only while the viewer is at the end, so reading back is not pulled away.
  const following = useRef(true);
  useLayoutEffect(() => {
    const list = listRef.current;
    if (list && following.current) list.scrollTop = list.scrollHeight;
  }, [shown, prefs.open]);
  const follow = () => {
    following.current = true;
  };
  // Only on mount: the entry is the one clicked in the console this one replaced.
  useEffect(() => {
    const at = focusEntry ? shown.indexOf(focusEntry) : -1;
    if (at >= 0) listRef.current?.querySelectorAll<HTMLButtonElement>('.activity-line')[at]?.focus();
  }, []);

  const sectionRef = useRef<HTMLElement>(null);
  const [available, setAvailable] = useState(() => window.innerHeight);
  const [chrome, setChrome] = useState(0);
  useLayoutEffect(() => {
    const section = sectionRef.current;
    const view = section?.parentElement;
    if (!section || !view) return;
    const measure = () => {
      setAvailable(view.clientHeight);
      setChrome(section.offsetHeight - (listRef.current?.offsetHeight ?? 0));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(view);
    observer.observe(section);
    return () => observer.disconnect();
  }, []);
  // The stored height stays as the viewer left it, so a view that shrinks and grows back gives it back.
  const height = clampHeight(prefs.height, available, chrome);
  const drag = useRef<{ y: number; height: number }>(undefined);
  const resize = (to: number) => setPrefs((was) => ({ ...was, height: clampHeight(to, available, chrome) }));
  const endDrag = () => {
    drag.current = undefined;
  };
  const resizeByKey = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = { ArrowUp: RESIZE_STEP, ArrowDown: -RESIZE_STEP }[event.key];
    if (step === undefined) return;
    event.preventDefault();
    resize(height + step);
  };

  return (
    <section ref={sectionRef} className={prefs.open ? 'activity open' : 'activity'} aria-label="Activity">
      {prefs.open && (
        <div
          className="activity-grip"
          role="separator"
          aria-orientation="horizontal"
          aria-label="Resize activity"
          aria-valuemin={Math.min(CONSOLE_MIN_HEIGHT, height)}
          aria-valuemax={consoleMaxHeight(available, chrome)}
          aria-valuenow={height}
          tabIndex={0}
          onKeyDown={resizeByKey}
          onPointerDown={(e) => {
            drag.current = { y: e.clientY, height };
            e.currentTarget.setPointerCapture(e.pointerId);
          }}
          onPointerMove={(e) => drag.current && resize(drag.current.height + drag.current.y - e.clientY)}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
        />
      )}
      <div className="activity-bar">
        <button
          className="activity-toggle"
          aria-expanded={prefs.open}
          aria-controls={prefs.open ? listId : undefined}
          onClick={() => {
            follow();
            setPrefs((was) => ({ ...was, open: !was.open }));
          }}
        >
          <span className="activity-chevron" aria-hidden="true">
            {prefs.open ? '▾' : '▸'}
          </span>
          <span className="activity-title">Activity</span>
          {unseen > 0 && <span className="activity-unseen">{unseen} new</span>}
          {!prefs.open && (
            <span className="activity-preview">{newest ? <Line line={entryLine(newest, repo, repoOf, nameOf)} /> : <span className="activity-time">No activity yet</span>}</span>
          )}
        </button>
        <span className="activity-note" role="status">
          {note?.text}
        </span>
        {selected !== undefined && (
          <button
            className="activity-filter"
            aria-pressed={onlySelected}
            title={onlySelected ? 'Show every task’s activity' : `Show only ${selected}’s activity`}
            onClick={() => {
              follow();
              setOnlySelected(!onlySelected);
            }}
          >
            Only {selected}
          </button>
        )}
      </div>
      {prefs.open && (
        <ol
          ref={listRef}
          id={listId}
          className="activity-list"
          aria-label={filtering ? `Activity of ${selected}` : 'Activity of every task'}
          style={{ height }}
          onScroll={(e) => {
            following.current = atEnd(e.currentTarget);
          }}
          onKeyDown={moveBetweenLines}
        >
          {shown.length === 0 && <li className="activity-empty">{filtering ? `No activity for ${selected} yet.` : 'No activity yet.'}</li>}
          {shown.flatMap((entry, i) => {
            const key = lineKeys[i];
            const entryRepo = repoOf(entry.repo);
            const onItsBoard = onBoard(entry, onBoardKeys, repoOf);
            const current = entryRepo === repo && entry.slug === selected;
            const line = (
              <li key={key}>
                <button
                  className={['activity-line', current && !filtering && 'current', !onItsBoard && 'gone'].filter(Boolean).join(' ')}
                  title={lineTitle(entry, entryRepo, onItsBoard, nameOf)}
                  tabIndex={key === tabStop ? 0 : -1}
                  onFocus={() => setFocusedKey(key)}
                  onClick={() => open(entry)}
                >
                  <Line line={entryLine(entry, repo, repoOf, nameOf)} />
                </button>
              </li>
            );
            if (!startsDay(entry.at, shown[i - 1]?.at, now)) return [line];
            return [
              <li key={`day ${key}`} className="activity-day">
                {dayName(entry.at)}
              </li>,
              line,
            ];
          })}
        </ol>
      )}
    </section>
  );
}
