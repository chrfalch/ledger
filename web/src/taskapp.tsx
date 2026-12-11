import { useMemo, useRef, useState, type ReactNode } from 'react';
import type { TaskBoard } from '../../tools/ledger/board.ts';
import { filteredOut, type ActivityEntry, type ActivityStore } from './activity.ts';
import { ActivityConsole } from './activity.tsx';
import { useAddress } from './address.ts';
import { ConnectionDot } from './connection.tsx';
import { useLiveBoards, type LiveBoards } from './events.ts';
import { countedTasks, knownLabels, viewTasks } from './labelfilter.ts';
import { initialPanelSize, openedSize, PanelBar, PanelToggle, useLayout, type PanelSize } from './layout.tsx';
import type { Machine } from './machines.ts';
import { MachinesView } from './machines.tsx';
import { NewTaskButton } from './newtask.tsx';
import { PageNotices } from './notices.tsx';
import { NextUpQueue, repoLabel, TaskBoardView, taskPanelHeading } from './taskboard.tsx';
import { EditableTaskDetail } from './taskeditor.tsx';
import { TaskGraphView } from './taskgraph.tsx';
import { TaskTreeView } from './tasktree.tsx';
import { ThemeSwitch } from './theme.tsx';
import { freshAddress, knownParent, parseAddress, type Address, type AddressRepo, type TaskTab } from './urlstate.ts';

const TASK_VIEWS: readonly { id: TaskTab; label: string }[] = [
  { id: 'board', label: 'Board' },
  { id: 'tree', label: 'Tree' },
  { id: 'graph', label: 'Graph' },
  { id: 'machines', label: 'Machines' },
];

const PANEL_ID = 'details-panel';

/** A repo's task board, by Ledger's repo key. */
export interface TaskOnlyRepo {
  repo: string;
  taskBoard: TaskBoard;
}

/** The task views of the repo the address names, once `ledger serve` has sent the boards. */
export function TaskPage() {
  const live = useLiveBoards();
  if (!live.boards) {
    return <p className="muted empty canvas-note">{live.connection === 'lost' ? 'Lost the connection to ledger serve. Reload to try again.' : 'Waiting for ledger serve…'}</p>;
  }
  return <RepoPicker boards={live.boards} live={live} />;
}

/** Picks the repo and shows its task views; a repo change starts afresh. */
function RepoPicker({ boards, live }: { boards: Record<string, TaskBoard>; live: LiveBoards }) {
  const repos = useMemo(() => Object.entries(boards).map(([repo, taskBoard]): TaskOnlyRepo => ({ repo, taskBoard })).sort((a, b) => a.repo.localeCompare(b.repo)), [boards]);
  // A reopened link is read against the repos the page opened with, so the address leaves out defaults against those, not the live ones.
  const [loaded] = useState(() => {
    const addressRepos: AddressRepo[] = repos.map(({ repo, taskBoard }) => ({ name: repo, tabs: TASK_VIEWS.map((v) => v.id), tasks: taskBoard.tasks }));
    return { repos: addressRepos, ...parseAddress(location.search, addressRepos) };
  });
  // What the chosen repo opens with; TaskOnlyApp owns the state from then on.
  const [initial, setInitial] = useState(loaded.address);
  const [unknownTask, setUnknownTask] = useState(loaded.unknownTask);
  const [openedFrom, setOpenedFrom] = useState<ActivityEntry>();
  const shown = repos.find((r) => r.repo === initial.repo) ?? repos[0];
  if (!shown) return <p className="muted empty canvas-note">Ledger has no tasks yet.</p>;

  const openAddress = (address: Address, from?: ActivityEntry) => {
    setInitial(address);
    setUnknownTask(undefined);
    setOpenedFrom(from);
  };
  const chooseRepo = (next: string) => openAddress(freshAddress(next));
  // The addressed repo can leave in a live update; the repo shown instead starts afresh, not with its state.
  if (shown.repo !== initial.repo) chooseRepo(shown.repo);
  const forgetUnknownTask = () => setUnknownTask(undefined);
  const picker = (
    <>
      <ConnectionDot live={live} />
      {repos.length > 1 ? (
        <select value={shown.repo} onChange={(e) => chooseRepo(e.target.value)} aria-label="Repository">
          {repos.map(({ repo }) => (
            <option key={repo} value={repo}>
              {repoLabel(repo)}
            </option>
          ))}
        </select>
      ) : (
        <strong>{repoLabel(shown.repo)}</strong>
      )}
    </>
  );
  const notice = unknownTask && (
    <div className="focus-bar" role="status">
      <span>
        No task named <strong>{unknownTask}</strong>
      </span>
      <button onClick={forgetUnknownTask} aria-label="Dismiss">
        ×
      </button>
    </div>
  );
  // Keyed by repo, not position, so a live update keeps what is selected, and a repo change starts afresh.
  return (
    <TaskOnlyApp
      key={shown.repo}
      repo={shown}
      picker={picker}
      notice={notice}
      initial={initial}
      repos={loaded.repos}
      unknownTask={unknownTask}
      onPickTask={forgetUnknownTask}
      boards={boards}
      machines={live.machines}
      activity={live.activity}
      openedFrom={openedFrom}
      onOpenElsewhere={openAddress}
    />
  );
}

interface Props {
  repo: TaskOnlyRepo;
  picker: ReactNode;
  notice: ReactNode;
  initial: Address;
  repos: AddressRepo[];
  unknownTask: string | undefined;
  onPickTask: () => void;
  boards: Record<string, TaskBoard>;
  machines: readonly Machine[] | undefined;
  activity: ActivityStore;
  /** The activity entry whose click opened this repo, if one did. */
  openedFrom: ActivityEntry | undefined;
  /** Opens another repo at this address, from the activity entry clicked; TaskOnlyApp shows one repo only. */
  onOpenElsewhere: (address: Address, from?: ActivityEntry) => void;
}

/** A link to a parent task opens on that task and its children only. */
const linkedParent = (slug: string | undefined, board: TaskBoard): string | undefined =>
  board.tasks.some((t) => t.slug === slug && t.children.length > 0) ? slug : undefined;

/** One repo's board, tree and graph, and the cluster's machines, with the detail panel beside them. */
export function TaskOnlyApp({ repo, picker, notice, initial, repos, unknownTask, onPickTask, boards, machines, activity, openedFrom, onOpenElsewhere }: Props) {
  const rootRef = useRef<HTMLDivElement>(null);
  const layout = useLayout(rootRef);
  const [panelSize, setPanelSize] = useState<PanelSize>(() => initialPanelSize(initial));
  const panelOpen = panelSize !== 'closed';
  const panelToggle = useRef<HTMLButtonElement>(null);
  const [view, setView] = useState(initial.tab);
  const [selected, setSelected] = useState(initial.task);
  const [onlyParent, setOnlyParent] = useState(() => initial.parent ?? linkedParent(initial.task, repo.taskBoard));
  const [statusFilter, setStatusFilter] = useState(initial.status);
  const [stateFilter, setStateFilter] = useState(initial.state);
  const [chosenLabels, setLabelFilter] = useState(initial.labels);
  const [query, setQuery] = useState(initial.query);
  const [collapsed, setCollapsed] = useState(initial.collapsed);
  const board = repo.taskBoard;
  const parent = knownParent(onlyParent, board);
  const labelFilter = useMemo(() => knownLabels(chosenLabels, viewTasks(board.tasks, view === 'tree' ? 'tree' : 'board', parent)), [chosenLabels, board, view, parent]);
  const queued = !board.tasks.some((t) => t.slug === selected);
  const heading = queued ? { title: 'Next up' } : taskPanelHeading(board, selected);

  useAddress({ ...freshAddress(repo.repo), tab: view, task: selected ?? unknownTask, parent, collapsed, status: statusFilter, state: stateFilter, labels: labelFilter, query, panel: panelOpen }, repos);

  const select = (slug: string | undefined) => {
    setSelected(slug);
    if (!slug) return;
    setPanelSize(openedSize);
    onPickTask();
  };
  const resizePanel = (size: PanelSize) => {
    // The panel leaves with the button that hid it, so the focus would drop to the page.
    if (size === 'closed') panelToggle.current?.focus();
    setPanelSize(size);
  };
  // Another repo's task opens in the view shown now, not that repo's default view.
  const openActivity = (entry: ActivityEntry, entryRepo: string) => {
    if (entryRepo === repo.repo) select(entry.slug);
    else onOpenElsewhere({ ...freshAddress(entryRepo), tab: view, task: entry.slug, panel: true }, entry);
  };
  // The new task is selected now, and shown once the snapshot that follows the write brings it.
  const openCreated = (createdIn: string, slug: string) => {
    if (createdIn === repo.repo) select(slug);
    else onOpenElsewhere({ ...freshAddress(createdIn), tab: view, task: slug, panel: true });
  };
  const showOnlyParent = (slug: string) => {
    setOnlyParent(slug);
    if (view === 'tree' || view === 'machines') setView('graph');
  };

  return (
    <div ref={rootRef} className={`app layout-${layout} panel-${panelSize}`}>
      <header className="topbar">
        <div className="topbar-row">
          <div className="brand">
            <span className="logo">ledger</span>
            {picker}
          </div>
          <div className="view-controls">
            <nav className="tabs" role="tablist">
              {TASK_VIEWS.map((v) => (
                <button key={v.id} role="tab" aria-selected={view === v.id} onClick={() => setView(v.id)}>
                  {v.label}
                </button>
              ))}
            </nav>
          </div>
          <NewTaskButton repos={Object.keys(boards).sort()} repo={repo.repo} onCreated={openCreated} />
          <PanelToggle ref={panelToggle} layout={layout} panelId={PANEL_ID} open={panelOpen} onToggle={() => setPanelSize(panelOpen ? 'closed' : 'half')} />
          <ThemeSwitch />
        </div>
        {notice}
        <PageNotices />
      </header>
      <main className="canvas">
        <div className="canvas-view">
          {view === 'machines' ? (
            <MachinesView machines={machines} />
          ) : view === 'tree' ? (
            <TaskTreeView
              board={board}
              selected={selected}
              onSelect={select}
              filter={statusFilter}
              onFilter={setStatusFilter}
              labelFilter={labelFilter}
              onLabelFilter={setLabelFilter}
              collapsed={collapsed}
              onCollapse={setCollapsed}
            />
          ) : view === 'graph' ? (
            <TaskGraphView
              board={board}
              layout={layout}
              panelOpen={panelOpen}
              selected={selected}
              onSelect={select}
              onlyParent={parent}
              onOnlyParent={setOnlyParent}
              filter={statusFilter}
              onFilter={setStatusFilter}
              stateFilter={stateFilter}
              onStateFilter={setStateFilter}
              labelFilter={labelFilter}
              onLabelFilter={setLabelFilter}
              query={query}
              onQuery={setQuery}
            />
          ) : (
            <TaskBoardView
              board={board}
              selected={selected}
              onSelect={select}
              onlyParent={parent}
              onOnlyParent={setOnlyParent}
              filter={statusFilter}
              onFilter={setStatusFilter}
              stateFilter={stateFilter}
              onStateFilter={setStateFilter}
              labelFilter={labelFilter}
              onLabelFilter={setLabelFilter}
              query={query}
              onQuery={setQuery}
            />
          )}
        </div>
        {/* The machines view shows no task, so no filter of it hides one. */}
        <ActivityConsole
          activity={activity}
          repo={repo.repo}
          boards={boards}
          machines={machines}
          selected={selected}
          onOpen={openActivity}
          filteredOut={(slug) => view !== 'machines' && filteredOut(board.tasks, slug, view, { parent, status: statusFilter, state: stateFilter, labels: labelFilter })}
          focusEntry={openedFrom}
        />
      </main>
      {panelOpen && (
        <section id={PANEL_ID} className="panel" aria-label="Details">
          <PanelBar layout={layout} size={panelSize} onResize={resizePanel} title={heading.title} verdict={heading.verdict} />
          {/* With nothing selected, the panel shows Next up, out of the tasks the parent and label filters let through. */}
          {queued ? (
            <NextUpQueue tasks={countedTasks(board.tasks, parent, labelFilter)} onSelect={select} />
          ) : (
            <EditableTaskDetail repo={repo.repo} board={board} boards={boards} machines={machines} selected={selected} onSelect={select} onOnlyParent={showOnlyParent} />
          )}
        </section>
      )}
    </div>
  );
}
