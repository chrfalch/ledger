import { useEffect, useState, type ReactNode } from 'react';
import type { SpaceView } from '../core/planning.js';
import type { FixtureCommand } from '../server/commands.js';
import { Execution } from './Execution';
import { Icon } from './icons';
import { PlacementPreview, useRequirementsDraft } from './PlacementPreview';
import { UpdateHistory } from './UpdateHistory';
import { Usage } from './Usage';
import { Worktree } from './Worktree';
import './task-details.css';

type Entry = SpaceView['entries'][number];
type View = 'reports' | 'updates' | 'execution' | 'history';

const VIEW_LABELS: Record<View, string> = {
  reports: 'Reports', updates: 'Past updates', execution: 'Execution', history: 'History',
};

function Reports({ updates = [] }: { updates: Entry['updates'] }) {
  if (!updates.length) return <p role="status">No progress reports yet.</p>;
  return <section className="reports" aria-label="Progress reports">
    {updates.map(update => <div key={update.revision}>
      <span className={'chip report ' + update.stage}>
        <span className="chip-text">{update.stage} · {update.agent}</span>
      </span>
      <time dateTime={new Date(update.at).toISOString()}>{new Date(update.at).toLocaleString()}</time>
      <p>{update.note}</p>
    </div>)}
  </section>;
}

function CopyId({ id }: { id: string }) {
  const [status, setStatus] = useState<'copied' | 'manual'>();
  useEffect(() => {
    if (!status) return;
    const timer = window.setTimeout(() => setStatus(undefined), 4000);
    return () => window.clearTimeout(timer);
  }, [status]);
  return <>
    <code>{id}</code>
    <button type="button" className="inline-edit" aria-label="Copy item ID" title="Copy item ID" onClick={async () => {
      try {
        await navigator.clipboard.writeText(id);
        setStatus('copied');
      } catch {
        setStatus('manual');
      }
    }}><Icon name="copy" /></button>
    <span role="status" className="copy-status">{status === 'copied' ? 'Copied' :
      status === 'manual' ? 'Clipboard unavailable. Select the ID to copy it.' : ''}</span>
  </>;
}

// Activity and Run & details start closed. Their fetching and polling parts mount only while showing.
export function TaskDetails({ entry, space, disabled, save, visit, history, technical, children, entries, parent }: {
  entry: Entry;
  space: SpaceView['space'];
  disabled: boolean;
  save: (commands: FixtureCommand[]) => Promise<boolean>;
  visit: (id: string) => void;
  /** The title history panel. Mounted only while the History view is showing. */
  history?: ReactNode;
  /** The repository and branch inline editor. Stays mounted so its draft survives a collapse. */
  technical?: ReactNode;
  /** The proposal review. Stays mounted so its draft survives a collapse. */
  children?: ReactNode;
  /** Every entry in the space, so plan history can name and link other tasks. Defaults to this entry. */
  entries?: SpaceView['entries'];
  /** The parent task, listed under the execution technical IDs. */
  parent?: { id: string; title: string };
}) {
  const { item } = entry;
  const task = item.kind === 'task';
  const reports = entry.updates?.length ?? 0;
  const views: View[] = task ? ['reports', 'updates', 'execution'] : ['reports'];
  if (history) views.push('history');
  const [activity, setActivity] = useState(false);
  const [run, setRun] = useState(false);
  const [picked, setView] = useState<View>();
  // Open on reports when there are some, otherwise on the first view that has something to load.
  const view = picked && views.includes(picked) ? picked : reports ? 'reports' : views[1] ?? 'reports';
  const draft = useRequirementsDraft(item);
  return <div className="task-details" data-unsaved-requirements={task && draft.unsaved}>
    <details className="task-disclosure" data-details="activity" onToggle={e => setActivity(e.currentTarget.open)}>
      <summary>Activity{reports > 0 && <small>{reports} {reports === 1 ? 'report' : 'reports'}</small>}</summary>
      {activity && <>
        {views.length > 1 && <div className="detail-switch" role="group" aria-label="Activity view">
          {views.map(value => <button type="button" key={value} data-view={value} aria-pressed={view === value}
            onClick={() => setView(value)}>{VIEW_LABELS[value]}</button>)}
        </div>}
        <div className="activity-view" data-view={view}>
          {view === 'reports' && <Reports updates={entry.updates} />}
          {view === 'updates' && <UpdateHistory space={space.id} task={item.id} entries={entries ?? [entry]} visit={visit} />}
          {view === 'execution' && <Execution spaceId={space.id} itemId={item.id} parent={parent} />}
          {view === 'history' && history}
        </div>
      </>}
    </details>
    <details className="task-disclosure" data-details="run" onToggle={e => setRun(e.currentTarget.open)}>
      <summary>{task ? 'Run & details' : 'Details'}
        {task && draft.unsaved && <small className="unsaved">Unsaved requirements</small>}</summary>
      <div className="run-details">
        {technical}
        {task && run && <>
          <Worktree spaceId={space.id} itemId={item.id} />
          <PlacementPreview entry={entry} disabled={disabled} save={save} draft={draft} />
          <Usage spaceId={space.id} itemId={item.id} />
        </>}
        <dl className="task-record">
          <dt>Item ID</dt><dd><CopyId id={item.id} /></dd>
          <dt>Revision</dt><dd>{item.revision}</dd>
          <dt>Space</dt><dd>{space.title}</dd>
        </dl>
        {children}
      </div>
    </details>
  </div>;
}
