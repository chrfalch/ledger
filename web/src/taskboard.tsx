import { useEffect, useRef, type ReactNode } from 'react';
import type { BoardTask, DesignRef, TaskBoard, TaskColumn } from '../../tools/ledger/board.ts';
import { machineNames } from './activity.ts';
import { cardState, childState, stateCounts, stateShown, toggleState, waitState, type CardState, type StateFilter } from './cardstate.ts';
import { boardLabels, countedTasks, labelShown, labelTextColour, taskShown, toggleLabel, viewTasks, type LabelFilter } from './labelfilter.ts';
import type { Machine } from './machines.ts';
import { nextUp } from './nextup.ts';
import { prTag, type PullRequest } from './prtag.ts';
import { runControls } from './runcontrol.ts';
import { RunControls, useRunControl } from './runcontrol.tsx';
import { searchCount, searchMark, type SearchMark } from './search.ts';
import { childColumn, columnShown, toggleColumn, type StatusFilter } from './statusfilter.ts';
import { blockedBy, CARD_HEIGHT, unblocksOf, waitsFor } from './taskgraph.ts';
import { threadUrl } from './threadlink.ts';
import { AddChild, AddDependency, MoveButtons, RemoveButton, SetParent, useTreeEdit, WriteStatus } from './treeedit.tsx';
import { canEditTree, canReorder, canSetParent, dependsAfterRemoving, dependsRequest, moveChild, orderChildrenRequest, removeChildRequest, type TaskName } from './treewrite.ts';
import { waitChip } from './waitchip.ts';

// six columns in the order a task moves through them
export const TASK_COLUMNS: { id: TaskColumn; title: string; rule: string; empty: string }[] = [
  { id: 'backlog', title: 'Backlog', rule: 'Written down, no worktree yet.', empty: 'The backlog is empty.' },
  { id: 'active', title: 'Active', rule: 'Has a worktree and a branch.', empty: 'No task has a worktree.' },
  { id: 'ready', title: 'Ready for review', rule: 'Active, with an open pull request that is not a draft.', empty: 'No task has a pull request ready for review.' },
  {
    id: 'review',
    title: 'In review',
    rule: 'Ready for review, with its review stage passed in Ledger and every review thread on GitHub resolved.',
    empty: 'No task has passed its review yet.',
  },
  { id: 'parked', title: 'Parked', rule: 'Has a worktree, set aside with a reason.', empty: 'Nothing is parked.' },
  { id: 'retired', title: 'Done', rule: 'Marked done in Ledger, or retired and archived with its worktree gone.', empty: 'Nothing is done yet.' },
];

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

const STATE_TITLES: { state: CardState; title: string }[] = [
  { state: 'done', title: 'Done' },
  { state: 'review', title: 'In review' },
  { state: 'ready-for-review', title: 'Ready for review' },
  { state: 'ready-to-close', title: 'Ready to close' },
  { state: 'working', title: 'Working' },
  { state: 'parked', title: 'Parked' },
  { state: 'ready', title: 'Ready' },
  { state: 'blocked', title: 'Blocked' },
];

interface StateFilterProps {
  stateFilter: StateFilter;
  onStateFilter: (filter: StateFilter) => void;
}

type StateCounts = ReturnType<typeof stateCounts>;

/** A thin bar and "N of M done". */
function DoneProgress({ counts }: { counts: StateCounts }) {
  return (
    <span className="state-count">
      <span className="state-progress" aria-hidden="true">
        <span className="state-progress-done" style={{ width: `${counts.total ? (100 * counts.done) / counts.total : 0}%` }} />
      </span>
      {counts.done} of {counts.total} done
    </span>
  );
}

/** How many of the tasks are in each state, each a toggle that shows only the ticked states. */
// a state's count ticks it; the counts ignore the ticked states, so a count never zeroes itself
function StateToggles({ counts, stateFilter, onStateFilter }: StateFilterProps & { counts: StateCounts }) {
  return STATE_TITLES.map(({ state, title }) => (
    <button
      key={state}
      className={`state-count${counts[state] ? '' : ' muted'}`}
      aria-pressed={stateFilter.has(state)}
      onClick={() => onStateFilter(toggleState(stateFilter, state))}
    >
      <span className={`column-mark state-${state}`} aria-hidden="true" />
      {title} <strong>{counts[state]}</strong>
    </button>
  ));
}

/** The line of the tasks by state: `DoneProgress`, where a view does not show it elsewhere, then `StateToggles`. */
export function StateSummary({ children }: { children: ReactNode }) {
  return (
    <div className="state-summary" role="group" aria-label="Tasks by state">
      {children}
    </div>
  );
}

interface FilterProps {
  filter: StatusFilter;
  onFilter: (filter: StatusFilter) => void;
}

// one filter for the board and the tree
/** "All" and one chip per column, each counting the given tasks in its column. */
export function StatusFilterBar({ tasks, filter, onFilter }: FilterProps & { tasks: BoardTask[] }) {
  return (
    <div className="status-filter" role="group" aria-label="Columns to show">
      <button className="status-chip" aria-pressed={filter.size === 0} onClick={() => onFilter(new Set())}>
        All
      </button>
      {TASK_COLUMNS.map(({ id, title }) => (
        <button key={id} className="status-chip" aria-pressed={filter.has(id)} onClick={() => onFilter(toggleColumn(filter, id))}>
          <span className={`column-mark task-${id}`} aria-hidden="true" />
          {title} <span className="muted">{tasks.filter((t) => t.column === id).length}</span>
        </button>
      ))}
    </div>
  );
}

/** A task's state as its mark and its word; a blocked task's says how many tasks it waits for. */
export function StatePill({ task, state }: { task: BoardTask; state: CardState }) {
  const blockers = state === 'blocked' ? blockedBy(task).length : 0;
  return <span className="medium-pill">{blockers ? `Blocked by ${blockers}` : STATE_TITLES.find((s) => s.state === state)?.title}</span>;
}

/** One of Ledger's task labels, in its colour; grey when Ledger gives none. */
export function LabelTag({ label, colours }: { label: string; colours: TaskBoard['labelColours'] }) {
  const hex = colours?.[label]?.hex;
  return (
    <span className={`pill label-tag${hex ? '' : ' tone-neutral'}`} style={hex ? { background: hex, color: labelTextColour(hex) } : undefined}>
      {label}
    </span>
  );
}

interface LabelFilterProps {
  labelFilter: LabelFilter;
  onLabelFilter: (filter: LabelFilter) => void;
}

interface LabelFilterBarProps extends LabelFilterProps {
  /** The tasks the view can show; their labels get a chip. */
  offered: BoardTask[];
  /** The tasks each chip counts. */
  counted: BoardTask[];
  colours: TaskBoard['labelColours'];
}

// one label filter for the board and the tree, shown only when the view has labels
/** "All labels" and one chip per label the view can show. */
export function LabelFilterBar({ offered, counted, colours, labelFilter, onLabelFilter }: LabelFilterBarProps) {
  const labels = boardLabels(offered);
  if (labels.length === 0) return null;
  return (
    <div className="status-filter" role="group" aria-label="Labels to show">
      <button className="status-chip" aria-pressed={labelFilter.size === 0} onClick={() => onLabelFilter(new Set())}>
        All labels
      </button>
      {labels.map((label) => {
        const hex = colours?.[label]?.hex;
        return (
          <button key={label} className="status-chip" aria-pressed={labelFilter.has(label)} onClick={() => onLabelFilter(toggleLabel(labelFilter, label))}>
            <span className="label-mark" style={hex ? { background: hex } : undefined} aria-hidden="true" />
            {label} <span className="muted">{counted.filter((t) => t.labels?.includes(label)).length}</span>
          </button>
        );
      })}
    </div>
  );
}

/** A child's repo as Ledger keys it, "github.com/owner/name", shown as "owner/name". */
export const repoLabel = (repo: string) => repo.replace(/^github\.com\//, '');

/** "LLP 0009 · Task board", linked to the document on GitHub; just the number when the repo has no such document. */
export function DesignRefLink({ designRef: { ref, number, title, url } }: { designRef: DesignRef }) {
  const name = number ? `LLP ${number}` : ref;
  return url ? (
    <a className="llp-link" href={url} target="_blank" rel="noopener noreferrer" onClick={(e) => e.stopPropagation()}>
      {name} · {title}
    </a>
  ) : (
    <span className="llp-ref" title={number ? `No LLP ${number} in this repo's llp/` : undefined}>
      {name}
    </span>
  );
}

/** Ledger writes "Parked: <date> — <reason>" first under the next step. */
const parkedReason = (task: BoardTask) => /^Parked:\s*(.*)$/m.exec(task.next)?.[1];

function shortDate(iso: string) {
  const date = new Date(iso.length === 10 ? `${iso}T12:00:00` : iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

export function PrTag({ pr, column }: { pr: PullRequest; column?: TaskColumn }) {
  const { text, tone } = prTag(pr, column);
  const name = `Pull request ${pr.repo ?? ''}#${pr.number}`;
  return (
    <a
      className={`pill tone-${tone}`}
      href={pr.url}
      target="_blank"
      rel="noreferrer"
      title={pr.state ? `${name} is ${pr.state.toLowerCase()}. Open it on GitHub` : `${name}; its state is not known. Open it on GitHub`}
      onClick={(e) => e.stopPropagation()}
    >
      {text}
    </a>
  );
}

export function ThreadTag({ task }: { task: Pick<BoardTask, 'thread' | 'environment'> }) {
  const url = threadUrl(task);
  if (!url) return null;
  return (
    <a className="pill tone-neutral" href={url} title="Open the task's thread in T3 Code" onClick={(e) => e.stopPropagation()}>
      T3 thread
    </a>
  );
}

const dateTime = (iso: string) => {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
};

/** The task's session waits on the operator's answer to a question box; the tag opens its thread when Ledger knows it. */
export function QuestionTag({ task, since = false }: { task: Pick<BoardTask, 'questionOpen' | 'thread' | 'environment'>; since?: boolean }) {
  if (!task.questionOpen) return null;
  const at = dateTime(task.questionOpen);
  const url = threadUrl(task);
  const text = since ? `Question waiting since ${at}` : 'question waiting';
  const className = `pill question-chip${since ? ' question-badge' : ''}`;
  return url ? (
    <a className={className} href={url} title={`A question has waited for an answer since ${at}. Open the task's thread in T3 Code`} onClick={(e) => e.stopPropagation()}>
      {text}
    </a>
  ) : (
    <span className={className} title={`A question has waited for an answer since ${at}. Ledger knows no thread of the task to open`}>
      {text}
    </span>
  );
}

/** The children a parent's thread waits on: the first named, the rest counted, and each in the tooltip. */
export function WaitTag({ waiting, className = 'pill' }: { waiting: BoardTask['waiting']; className?: string }) {
  const chip = waitChip(waiting);
  if (chip === null) return null;
  return (
    <span className={`${className} wait-chip`} title={chip.title}>
      <span className="wait-text">{chip.text}</span>
      {chip.more > 0 && <span className="wait-more">+{chip.more}</span>}
    </span>
  );
}

/** One segment per column the children are in, sized by count. */
function ChildProgress({ children, board }: { children: BoardTask['children']; board: Pick<TaskBoard, 'tasks'> }) {
  const counts = TASK_COLUMNS.map(({ id, title }) => ({ id, title, count: children.filter((c) => childColumn(c, board.tasks) === id).length })).filter(
    (c) => c.count > 0,
  );
  return (
    <>
      <span className="progress-bar" aria-hidden="true">
        {counts.map(({ id, count }) => (
          <span key={id} className={`column-mark task-${id}`} style={{ flexGrow: count }} />
        ))}
      </span>
      <span className="progress-counts">{counts.map(({ count, title }) => `${count} ${title.toLowerCase()}`).join(' · ')}</span>
    </>
  );
}

const UnblocksTag = ({ count }: { count: number }) => (
  <span className="tag unblocks-tag" title={`${plural(count, 'unfinished task')} ${count === 1 ? 'waits' : 'wait'} for this one, directly or through others`}>
    unblocks {count}
  </span>
);

interface TaskCardProps {
  task: BoardTask;
  board: Pick<TaskBoard, 'labelColours' | 'defaultBranch' | 'tasks'>;
  selected: boolean;
  onSelect: (slug: string) => void;
  onOnlyParent: (slug: string) => void;
  /** The board's search mark; the graph marks its nodes instead. */
  searched?: SearchMark;
}

/** A task's card on the board. */
export function TaskCard({ task, board, selected, onSelect, onOnlyParent, searched }: TaskCardProps) {
  const parked = task.column === 'parked' ? parkedReason(task) : undefined;
  const wt = task.worktree;
  const state = cardState(task);
  return (
    // The title is the keyboard target; its click bubbles to the card.
    // every task card has one fixed height on the board; long text ends in an ellipsis and the detail panel shows it whole
    <article
      className={`card board-card task-board-card status-${task.status} area-state-${state}${selected ? ' selected' : ''}${searched ? ` ${searched}` : ''}`}
      style={{ height: CARD_HEIGHT }}
      onClick={() => onSelect(task.slug)}
    >
      <div className="card-head">
        <button className="board-open task-title" title={task.goal}>
          {task.title || task.slug}
        </button>
        <StatePill task={task} state={state} />
        <QuestionTag task={task} />
      </div>
      <code className="task-slug">{task.slug}</code>
      {parked && <p className="board-text small">Parked {parked}</p>}
      <div className="board-tags">
        {task.labels?.map((label) => <LabelTag key={label} label={label} colours={board.labelColours} />)}
        {task.status === 'lost' && <span className="pill tone-bad" title="Ledger lists a worktree that is no longer on disk.">worktree lost</span>}
        {task.branch && task.branch !== task.slug && task.status !== 'retired' && task.column !== 'backlog' && (
          <span className="tag branch-tag" title={wt?.path ?? task.branch}>
            {task.branch}
          </span>
        )}
        {wt && (
          <span className="tag" title={`${plural(wt.files.length, 'file')} differ from ${board.defaultBranch}`}>
            {plural(wt.files.length, 'file')} <span className="added">+{wt.added}</span> <span className="removed">−{wt.removed}</span>
          </span>
        )}
        {wt?.dirty && <span className="tag" title="Uncommitted changes in the worktree">uncommitted</span>}
        {task.pr && <PrTag pr={task.pr} column={task.column} />}
        <WaitTag waiting={task.waiting} />
        <ThreadTag task={task} />
        {task.step && task.column !== 'retired' && (
          <span className="tag" title={task.step.text}>
            step {task.step.number}: {task.step.status}
          </span>
        )}
        {task.parent && (
          <button
            className="tag parent-tag"
            title={task.parent.elsewhere ? `Child of ${task.parent.slug}, a task of another repo` : `Child of ${task.parent.slug}. Show it`}
            onClick={(e) => {
              e.stopPropagation();
              if (!task.parent!.elsewhere) onSelect(task.parent!.slug);
            }}
          >
            ↳ {task.parent.slug}
          </button>
        )}
        {task.archived && <span className="muted small">done {shortDate(task.archived)}</span>}
      </div>
      {task.children.length > 0 && (
        <button
          className="change-progress"
          aria-label={`${plural(task.children.length, 'child task')}. Show only ${task.slug} and its children`}
          title="Show only this task and its children"
          onClick={(e) => {
            e.stopPropagation();
            onOnlyParent(task.slug);
          }}
        >
          <span className="progress-counts">{task.children.length === 1 ? '1 child' : `${task.children.length} children`}</span>
          <ChildProgress children={task.children} board={board} />
        </button>
      )}
    </article>
  );
}

interface SearchProps {
  query: string;
  onQuery: (query: string) => void;
}

const inTextField = (target: EventTarget | null) => target instanceof HTMLElement && (target.isContentEditable || target.matches('input, textarea, select'));

interface SearchBoxProps extends SearchProps {
  /** The tasks the other filters show, and how many of them the search finds. */
  total: number;
  found: number;
  onSubmit?: () => void;
}

// `/` focuses the search unless a text field has the keys, and Escape in it clears it
function SearchBox({ query, onQuery, total, found, onSubmit }: SearchBoxProps) {
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const focusOnSlash = (event: KeyboardEvent) => {
      if (event.key !== '/' || event.metaKey || event.ctrlKey || event.altKey || event.defaultPrevented || inTextField(event.target)) return;
      event.preventDefault();
      input.current?.focus();
    };
    document.addEventListener('keydown', focusOnSlash);
    return () => document.removeEventListener('keydown', focusOnSlash);
  }, []);
  return (
    <div className="task-search" role="search">
      <span className="task-search-field">
        <input
          ref={input}
          type="search"
          aria-label="Search tasks"
          placeholder="Search"
          value={query}
          onChange={(e) => onQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.preventDefault();
              onQuery('');
            } else if (e.key === 'Enter') onSubmit?.();
          }}
        />
        {query && (
          <button
            className="task-search-clear"
            aria-label="Clear the search"
            title="Clear the search"
            onClick={() => {
              onQuery('');
              input.current?.focus();
            }}
          >
            ×
          </button>
        )}
      </span>
      <span className="task-search-count muted" aria-live="polite">
        {query.trim() && `${found} of ${total}`}
      </span>
    </div>
  );
}

interface BoardFilterProps extends FilterProps, StateFilterProps, LabelFilterProps, SearchProps {
  board: TaskBoard;
  onlyParent: string | undefined;
  onOnlyParent: (slug: string | undefined) => void;
}

interface FilterControlProps extends BoardFilterProps {
  onSearchSubmit?: () => void;
}

/**
 * The filter controls of the board and the graph, one by one, for a view to place: the "N of M done" bar, the state toggles,
 * the search box, the column and label filters, and the chip that ends "Only <slug> and its children".
 */
export function filterControls({ board, onlyParent, onOnlyParent, filter, onFilter, stateFilter, onStateFilter, labelFilter, onLabelFilter, query, onQuery, onSearchSubmit }: FilterControlProps) {
  const inView = viewTasks(board.tasks, 'board', onlyParent);
  const counted = countedTasks(board.tasks, onlyParent, labelFilter);
  const shown = inView.filter((t) => taskShown(t, filter, labelFilter) && stateShown(t, stateFilter));
  const parent = onlyParent && board.tasks.find((t) => t.slug === onlyParent);
  const counts = stateCounts(counted);
  return {
    progress: <DoneProgress counts={counts} />,
    states: <StateToggles counts={counts} stateFilter={stateFilter} onStateFilter={onStateFilter} />,
    search: <SearchBox query={query} onQuery={onQuery} {...searchCount(shown, query)} onSubmit={onSearchSubmit} />,
    columns: <StatusFilterBar tasks={counted} filter={filter} onFilter={onFilter} />,
    labels: (
      <LabelFilterBar
        offered={inView}
        counted={inView.filter((t) => columnShown(t.column, filter))}
        colours={board.labelColours}
        labelFilter={labelFilter}
        onLabelFilter={onLabelFilter}
      />
    ),
    onlyParent: onlyParent && (
      <button className="highlight-chip" onClick={() => onOnlyParent(undefined)} aria-label={`Only ${onlyParent} and its children. Show every task`} title="Show every task">
        <strong>{parent ? parent.slug : onlyParent}</strong> <span aria-hidden>×</span>
      </button>
    ),
  };
}

function BoardFilterBar(props: BoardFilterProps) {
  const { progress, states, search, columns, labels, onlyParent } = filterControls(props);
  return (
    <div className="board-filter">
      <StateSummary>
        {progress}
        {states}
      </StateSummary>
      {search}
      {columns}
      {labels}
      {onlyParent}
    </div>
  );
}

interface BoardProps extends BoardFilterProps {
  selected: string | undefined;
  onSelect: (slug: string) => void;
}

export function TaskBoardView({ board, selected, onSelect, onlyParent, onOnlyParent, filter, onFilter, stateFilter, onStateFilter, labelFilter, onLabelFilter, query, onQuery }: BoardProps) {
  // a parent is one card with its children's progress; the filter keeps it and its children
  const inView = viewTasks(board.tasks, 'board', onlyParent);
  const shown = inView.filter((t) => labelShown(t, labelFilter) && stateShown(t, stateFilter));
  const filteredOut =
    stateFilter.size === 0 ? 'No task here has the chosen labels.' : labelFilter.size === 0 ? 'No task here is in the chosen states.' : 'No task here has the chosen labels and states.';

  return (
    <div className="board task-board">
      <BoardFilterBar
        board={board}
        onlyParent={onlyParent}
        onOnlyParent={onOnlyParent}
        filter={filter}
        onFilter={onFilter}
        stateFilter={stateFilter}
        onStateFilter={onStateFilter}
        labelFilter={labelFilter}
        onLabelFilter={onLabelFilter}
        query={query}
        onQuery={onQuery}
      />
      <div className="board-columns">
        {TASK_COLUMNS.filter(({ id }) => columnShown(id, filter)).map(({ id, title, rule, empty }) => {
          const inColumn = shown.filter((t) => t.column === id);
          const hidden = id === 'retired' && !onlyParent ? board.retired.total - board.retired.shown : 0;
          return (
            <section key={id} className="board-column" aria-label={`${title}: ${plural(inColumn.length, 'task')}`}>
              <h2 title={rule}>
                <span className={`column-mark task-${id}`} aria-hidden="true" />
                {title} <span className="muted">{inColumn.length}</span>
              </h2>
              <div className="board-cards">
                {inColumn.length > 0 ? (
                  inColumn.map((task) => (
                    <TaskCard key={task.slug} task={task} board={board} selected={task.slug === selected} onSelect={onSelect} onOnlyParent={onOnlyParent} searched={searchMark(task, query)} />
                  ))
                ) : (
                  <p className="muted small board-empty">{inView.some((t) => t.column === id) ? filteredOut : empty}</p>
                )}
                {hidden > 0 && (
                  <p className="muted small board-empty">
                    The newest {board.retired.limit} of {board.retired.total} retired tasks are shown.
                  </p>
                )}
              </div>
            </section>
          );
        })}
      </div>
    </div>
  );
}

interface TaskChipProps {
  slug: string;
  state: CardState;
  /** Ledger's key of the task's repo when it is not this one. */
  repo: string | null;
  /** Set when the task is on this board. */
  onSelect?: () => void;
}

// a task the panel names takes its state's wash; one on this board selects it, one elsewhere says where it is
function TaskChip({ slug, state, repo, onSelect }: TaskChipProps) {
  const title = STATE_TITLES.find((s) => s.state === state)?.title;
  const className = `task-chip area-state-${state}`;
  return onSelect ? (
    <button className={className} title={`${title}. Show ${slug}`} onClick={onSelect}>
      <code>{slug}</code>
    </button>
  ) : (
    <span className={className} title={title}>
      <code>{slug}</code>
      {repo && <span className="muted"> in {repoLabel(repo)}</span>}
    </span>
  );
}

interface NextUpRowProps {
  task: BoardTask;
  state: CardState;
  unblocks: number;
  onSelect: (slug: string) => void;
}

function NextUpRow({ task, state, unblocks, onSelect }: NextUpRowProps) {
  return (
    // A link may not sit inside a button, so the row takes the click and the button is the keyboard target.
    <li className={`next-up-row area-state-${state}`} onClick={() => onSelect(task.slug)}>
      <button className="next-up-open" title={task.title || task.slug}>
        <code className="task-slug">{task.slug}</code>
        {task.title && <span className="next-up-title">{task.title}</span>}
      </button>
      {unblocks > 0 && <UnblocksTag count={unblocks} />}
      {(state === 'review' || state === 'ready-for-review') && task.pr && <PrTag pr={task.pr} column={task.column} />}
      <QuestionTag task={task} />
      <ThreadTag task={task} />
    </li>
  );
}

/** With nothing selected, the tasks to pick up next, out of the tasks the parent and label filters let through. */
export function NextUpQueue({ tasks, onSelect }: { tasks: BoardTask[]; onSelect: (slug: string) => void }) {
  const { ready, review, readyForReview, readyToClose, working } = nextUp(tasks);
  const unranked = (rows: BoardTask[]) => rows.map((task) => ({ task, unblocks: 0 }));
  const groups = [
    { state: 'ready', title: 'Ready next', rows: ready },
    { state: 'review', title: 'In review', rows: unranked(review) },
    { state: 'ready-for-review', title: 'Ready for review', rows: unranked(readyForReview) },
    { state: 'ready-to-close', title: 'Ready to close', rows: unranked(readyToClose) },
    { state: 'working', title: 'Working', rows: unranked(working) },
  ] as const;
  const shown = groups.filter((g) => g.rows.length > 0);
  return (
    <aside className="detail next-up">
      {shown.length === 0 && <p className="muted small">Nothing is ready to start, ready for review, ready to close, in review or being worked on.</p>}
      {shown.map(({ state, title, rows }) => (
        <section key={state}>
          <h3>
            <span className={`column-mark state-${state}`} aria-hidden="true" />
            {title} · {rows.length}
          </h3>
          <ul className="next-up-list">
            {rows.map(({ task, unblocks }) => (
              <NextUpRow key={task.slug} task={task} state={state} unblocks={unblocks} onSelect={onSelect} />
            ))}
          </ul>
        </section>
      ))}
    </aside>
  );
}

export function taskPanelHeading(board: TaskBoard, selected: string | undefined) {
  const task = board.tasks.find((t) => t.slug === selected);
  return task ? { title: task.title || task.slug, verdict: task.status } : { title: 'Tasks' };
}

interface DetailProps {
  /** Ledger's key of the board's repo, which a write names. */
  repo: string;
  board: TaskBoard;
  /** Every repo's board, by Ledger's repo key: a task may wait for a task of another repo. */
  boards: Record<string, TaskBoard>;
  /** The cluster's machines, which a task's machine and the Start choices are named by. */
  machines: readonly Machine[] | undefined;
  selected: string | undefined;
  onSelect: (slug: string | undefined) => void;
  onOnlyParent: (slug: string) => void;
  /** Controls shown under the task's title. */
  actions?: ReactNode;
}

export function TaskDetail({ repo, board, boards, machines, selected, onSelect, onOnlyParent, actions }: DetailProps) {
  const ref = useRef<HTMLElement>(null);
  const edit = useTreeEdit(repo, board.tasks, selected);
  const run = useRunControl(repo, board.tasks, selected);
  useEffect(() => {
    ref.current?.scrollTo({ top: 0 });
  }, [selected]);
  const task = board.tasks.find((t) => t.slug === selected);
  const onBoard = new Set(board.tasks.map((t) => t.slug));
  const slugLink = (slug: string) =>
    onBoard.has(slug) ? (
      <button className="link" onClick={() => onSelect(slug)}>
        {slug}
      </button>
    ) : (
      <code>{slug}</code>
    );

  if (!task) {
    return (
      <aside ref={ref} className="detail">
        <h2>Ledger tasks</h2>
        <p className="muted small">
          {board.repo}, from Ledger's store, as of {board.asOf ? new Date(board.asOf).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : 'unknown'}.
          Select a task to read its goal and changed files.
        </p>
        <dl className="facts">
          {TASK_COLUMNS.map(({ id, title }) => {
            const count = board.tasks.filter((t) => t.column === id && !t.pastLimit).length;
            const hidden = id === 'retired' ? board.retired.total - board.retired.shown : 0;
            return (
              <div key={id} style={{ display: 'contents' }}>
                <dt>{title}</dt>
                <dd>
                  {count}
                  {hidden > 0 && <span className="muted"> of {count + hidden}, newest shown</span>}
                </dd>
              </div>
            );
          })}
        </dl>
        <p className="muted small">
          Refresh with <code>npm run taskboard -- &lt;repo&gt;</code>; the viewer rebuilds when the file changes.
        </p>
      </aside>
    );
  }

  const wt = task.worktree;
  const parked = parkedReason(task);
  const waits = waitsFor(task);
  const unblocks = unblocksOf(task, board.tasks);
  const editable = canEditTree(task);
  const movable = canSetParent(task, board);
  const controls = runControls(task);
  const thread = threadUrl(task);
  const reorderable = canReorder(task.children, board.tasks);
  const move = (child: string, direction: 'up' | 'down') => {
    const order = reorderable ? moveChild(task.children, child, direction) : undefined;
    return order && (() => edit.send('children', orderChildrenRequest(repo, task.slug, order), { action: 'order', children: order }));
  };
  const stopWaiting = (w: TaskName) => {
    const on = dependsAfterRemoving(task, repo, w);
    return edit.send('waits', dependsRequest(repo, task.slug, on), { action: 'depends', on });
  };
  return (
    <aside ref={ref} className="detail">
      <h2>{task.title || task.slug}</h2>
      {actions}
      <dl className="facts">
        <dt>Task</dt>
        <dd>
          <code>{task.slug}</code>
        </dd>
        <dt>Status</dt>
        <dd>
          {task.status}
          {task.archived && <span className="muted"> on {task.archived}</span>}
        </dd>
        {task.labels && (
          <>
            <dt>Labels</dt>
            <dd className="label-tags">
              {task.labels.map((label) => (
                <LabelTag key={label} label={label} colours={board.labelColours} />
              ))}
            </dd>
          </>
        )}
        {task.updated && (
          <>
            <dt>Updated</dt>
            <dd>{new Date(task.updated).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}</dd>
          </>
        )}
        {task.branch && (
          <>
            <dt>Branch</dt>
            <dd>
              <code>{task.branch}</code>
            </dd>
          </>
        )}
        {wt && (
          <>
            <dt>Worktree</dt>
            <dd>
              <code>{wt.path}</code>
              {wt.dirty && <span className="muted"> · uncommitted changes</span>}
            </dd>
          </>
        )}
        {task.pr && (
          <>
            <dt>PR</dt>
            <dd>
              <PrTag pr={task.pr} column={task.column} />
            </dd>
          </>
        )}
        {(task.parent || movable) && (
          <>
            <dt>Parent</dt>
            <dd>
              {!task.parent ? <span className="muted">none</span> : task.parent.elsewhere ? <code>{task.parent.slug}</code> : slugLink(task.parent.slug)}
              {task.parent?.elsewhere && <span className="muted"> (another repo)</span>}
            </dd>
          </>
        )}
      </dl>
      {movable && (
        <>
          <SetParent key={task.slug} edit={edit} task={task} board={board} />
          <WriteStatus edit={edit} section="parent" />
        </>
      )}
      {parked && <p>Parked {parked}</p>}

      {(task.machine || thread || task.questionOpen || controls.start || controls.park || controls.resume) && (
        <>
          <h3>Run</h3>
          {task.questionOpen && (
            <p>
              <QuestionTag task={task} since />
            </p>
          )}
          {(task.machine || thread) && (
            <dl className="facts">
              {task.machine && (
                <>
                  <dt>Machine</dt>
                  <dd title={task.machine}>{machineNames(machines)(task.machine)}</dd>
                </>
              )}
              {thread && (
                <>
                  <dt>Thread</dt>
                  <dd>
                    <ThreadTag task={task} />
                  </dd>
                </>
              )}
            </dl>
          )}
          <RunControls key={task.slug} run={run} task={task} machines={machines} />
        </>
      )}

      <h3>Goal</h3>
      <p className="task-goal">{task.goal || <span className="muted">No goal written.</span>}</p>

      {task.designRefs && (
        <>
          <h3>Design</h3>
          <ul className="sheet-list">
            {task.designRefs.map((r) => (
              <li key={r.number ?? r.ref}>
                <DesignRefLink designRef={r} />
              </li>
            ))}
          </ul>
        </>
      )}

      {task.step && (
        <>
          <h3>Current step</h3>
          <p>
            {task.step.number}. {task.step.text} <span className="muted">({task.step.status})</span>
          </p>
        </>
      )}
      {task.next && !parked && (
        <>
          <h3>Next step</h3>
          <p className="task-goal">{task.next}</p>
        </>
      )}

      {(waits.length > 0 || editable) && (
        <>
          <h3>Waits for · {waits.length}</h3>
          <div className="task-chips">
            {waits.map((w) => (
              <span key={`${w.repo ?? ''}/${w.slug}`} className="task-chip-edit">
                <TaskChip slug={w.slug} state={waitState(w, board.tasks)} repo={w.repo} onSelect={w.repo === null && onBoard.has(w.slug) ? () => onSelect(w.slug) : undefined} />
                {editable && (
                  <RemoveButton
                    label={`Stop waiting for ${w.slug}${w.repo ? ` in ${repoLabel(w.repo)}` : ''}`}
                    disabled={edit.held('waits')}
                    onClick={() => stopWaiting(w)}
                  />
                )}
              </span>
            ))}
          </div>
          {editable && <AddDependency key={task.slug} edit={edit} task={task} boards={boards} />}
          <WriteStatus edit={edit} section="waits" />
        </>
      )}
      {unblocks.length > 0 && (
        <>
          <h3>Unblocks · {unblocks.length}</h3>
          <div className="task-chips">
            {unblocks.map((t) => (
              <TaskChip key={t.slug} slug={t.slug} state={cardState(t)} repo={null} onSelect={() => onSelect(t.slug)} />
            ))}
          </div>
        </>
      )}

      {(task.children.length > 0 || editable) && (
        <>
          <h3>Children · {task.children.length}</h3>
          {task.children.length > 0 && (
            <button className="focus-button" onClick={() => onOnlyParent(task.slug)}>
              Show only this parent and its children
            </button>
          )}
          <ul className="sheet-list">
            {task.children.map((c) => (
              <li key={`${c.repo ?? ''}/${c.slug}`}>
                <span className={`column-mark state-${childState(c, board.tasks)} inline-mark`} aria-hidden="true" />{' '}
                {c.repo ? <code>{c.slug}</code> : slugLink(c.slug)} <span className="muted small">{c.status}</span>
                {c.repo && <span className="muted small"> · in {repoLabel(c.repo)}</span>}
                {/* A tree write names a child by its slug in the parent's repo only, and tree remove refuses a retired child or one on another machine. */}
                {editable && c.repo === null && c.status !== 'retired' && !board.tasks.find((t) => t.slug === c.slug)?.onOtherMachine && (
                  <>
                    <MoveButtons slug={c.slug} disabled={edit.held('children')} up={move(c.slug, 'up')} down={move(c.slug, 'down')} />
                    <RemoveButton
                      label={`Remove ${c.slug} from this tree`}
                      disabled={edit.held('children')}
                      onClick={() => edit.send('children', removeChildRequest(repo, task.slug, c.slug), { action: 'remove', child: c.slug })}
                    />
                  </>
                )}
              </li>
            ))}
          </ul>
          {editable && <AddChild key={task.slug} edit={edit} task={task} board={board} />}
          <WriteStatus edit={edit} section="children" />
        </>
      )}

      {wt && (
        <>
          <h3>
            Changed files · {wt.files.length} <span className="added">+{wt.added}</span> <span className="removed">−{wt.removed}</span>
          </h3>
          {wt.files.length === 0 ? (
            <p className="muted small">Nothing differs from {board.defaultBranch}.</p>
          ) : (
            <ul className="evidence">
              {wt.files.map((f) => (
                <li key={f.path}>
                  <code>{f.path}</code>
                  <span className="muted">
                    {' '}
                    {f.status !== 'modified' && `${f.status} · `}+{f.added} −{f.removed}
                  </span>
                </li>
              ))}
            </ul>
          )}
          <p className="muted small">Against the merge base with {board.defaultBranch}, uncommitted and untracked files included.</p>
        </>
      )}
    </aside>
  );
}
