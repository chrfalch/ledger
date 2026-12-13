import { useMemo } from 'react';
import type { BoardTask, TaskBoard } from '../../tools/ledger/board.ts';
import { cardState, childState } from './cardstate.ts';
import { labelShown, type LabelFilter } from './labelfilter.ts';
import { columnShown, type StatusFilter } from './statusfilter.ts';
import { DesignRefLink, LabelFilterBar, LabelTag, PrTag, QuestionTag, repoLabel, StatusFilterBar, ThreadTag, WaitTag } from './taskboard.tsx';
import { taskTree, type TreeEntry } from './tree.ts';

interface Props {
  board: TaskBoard;
  selected: string | undefined;
  onSelect: (slug: string) => void;
  filter: StatusFilter;
  onFilter: (filter: StatusFilter) => void;
  labelFilter: LabelFilter;
  onLabelFilter: (filter: LabelFilter) => void;
  /** The slugs of the parents whose subtree is folded away. */
  collapsed: ReadonlySet<string>;
  onCollapse: (collapsed: ReadonlySet<string>) => void;
}

function slugsIn(entries: TreeEntry<BoardTask>[]): string[] {
  return entries.flatMap((e) => (e.kind === 'task' ? [e.task.slug, ...slugsIn(e.children)] : []));
}

function ParentTag({ parent, onBoard, onSelect }: { parent: NonNullable<BoardTask['parent']>; onBoard: boolean; onSelect: (slug: string) => void }) {
  if (parent.elsewhere) return <span className="tag" title={`Child of ${parent.slug}, a task of another repo`}>↳ {parent.slug} · another repo</span>;
  if (!onBoard) return <span className="tag" title={`Child of ${parent.slug}, which is not on this board`}>↳ {parent.slug}</span>;
  return (
    <button
      className="tag parent-tag"
      title={`Child of ${parent.slug}. Show it`}
      onClick={(e) => {
        e.stopPropagation();
        onSelect(parent.slug);
      }}
    >
      ↳ {parent.slug}
    </button>
  );
}

function noMatch(filter: StatusFilter, labelFilter: LabelFilter) {
  if (labelFilter.size === 0) return 'No task is in the chosen columns.';
  return filter.size === 0 ? 'No task has the chosen labels.' : 'No task in the chosen columns has the chosen labels.';
}

// parents and children as one indented tree, beside the board's one card per parent
export function TaskTreeView({ board, selected, onSelect, filter, onFilter, labelFilter, onLabelFilter, collapsed, onCollapse }: Props) {
  const forest = useMemo(() => taskTree(board.tasks, { filter, labels: labelFilter }), [board, filter, labelFilter]);
  const inTree = useMemo(() => new Set(slugsIn(forest)), [forest]);
  const toggle = (slug: string) => {
    const next = new Set(collapsed);
    if (!next.delete(slug)) next.add(slug);
    onCollapse(next);
  };

  const renderEntry = (entry: TreeEntry<BoardTask>, isRoot: boolean) => {
    if (entry.kind === 'other') {
      return (
        <li key={`${entry.repo ?? ''}/${entry.slug}`}>
          <div className="tree-row tree-other">
            <span className="tree-disclosure" />
            <span className={`column-mark state-${childState({ slug: entry.slug, status: entry.status, repo: entry.repo }, [])} inline-mark`} aria-hidden="true" />
            <span className="tree-main">
              <code className="task-slug">{entry.slug}</code>
              <span className="muted small">
                {entry.status} · {entry.repo ? `in ${repoLabel(entry.repo)}` : 'not on this board'}
              </span>
            </span>
          </div>
        </li>
      );
    }
    const { task, context, children } = entry;
    const open = !collapsed.has(task.slug);
    return (
      <li key={task.slug}>
        {/* The title is the keyboard target; its click bubbles to the row. */}
        <div className={`tree-row status-${task.status}${context ? ' context' : ''}${task.slug === selected ? ' selected' : ''}`} onClick={() => onSelect(task.slug)}>
          {children.length > 0 ? (
            <button
              className="tree-disclosure"
              aria-expanded={open}
              aria-label={`${open ? 'Collapse' : 'Expand'} ${task.slug}`}
              onClick={(e) => {
                e.stopPropagation();
                toggle(task.slug);
              }}
            >
              {open ? '▾' : '▸'}
            </button>
          ) : (
            <span className="tree-disclosure" />
          )}
          <span className={`column-mark state-${cardState(task)} inline-mark`} aria-hidden="true" />
          <span className="tree-main">
            <button className="tree-open" title={task.goal}>
              {task.title || task.slug}
            </button>
            <code className="task-slug">{task.slug}</code>
            <span className="muted small">{task.status}</span>
            <QuestionTag task={task} />
            <WaitTag waiting={task.waiting} />
            {task.labels?.map((label) => <LabelTag key={label} label={label} colours={board.labelColours} />)}
            {task.pr && <PrTag pr={task.pr} />}
            <ThreadTag task={task} />
            {context && (
              <span className="muted small" title={labelFilter.size > 0 ? 'Outside the chosen columns or labels; shown for the tasks under it' : 'Not in the chosen columns; shown for the tasks under it'}>
                · for context
              </span>
            )}
            {isRoot && task.parent && <ParentTag parent={task.parent} onBoard={inTree.has(task.parent.slug)} onSelect={onSelect} />}
            {!open && <span className="muted small">{children.length === 1 ? '1 child' : `${children.length} children`}</span>}
            {task.designRefs?.map((r) => <DesignRefLink key={r.number ?? r.ref} designRef={r} />)}
          </span>
        </div>
        {open && children.length > 0 && <ul className="tree-list">{children.map((c) => renderEntry(c, false))}</ul>}
      </li>
    );
  };

  const olderRetired = board.retired.total - board.retired.shown;
  return (
    <div className="task-tree">
      <div className="tree-bar">
        <StatusFilterBar tasks={board.tasks.filter((t) => labelShown(t, labelFilter))} filter={filter} onFilter={onFilter} />
        <LabelFilterBar
          offered={board.tasks}
          counted={board.tasks.filter((t) => columnShown(t.column, filter))}
          colours={board.labelColours}
          labelFilter={labelFilter}
          onLabelFilter={onLabelFilter}
        />
        {columnShown('retired', filter) && olderRetired > 0 && (
          <span className="muted small">
            The newest {board.retired.limit} of {board.retired.total} retired tasks are shown, and older ones whose parent is live.
          </span>
        )}
      </div>
      {forest.length > 0 ? (
        <ul className="tree-list tree-roots">{forest.map((node) => renderEntry(node, true))}</ul>
      ) : (
        <p className="muted small">{board.tasks.length > 0 ? noMatch(filter, labelFilter) : 'Ledger has no tasks for this repo.'}</p>
      )}
    </div>
  );
}
