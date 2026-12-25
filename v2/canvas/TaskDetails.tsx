import { useEffect, useState, type ReactNode } from 'react';
import type { SpaceView } from '../core/planning.js';
import { Coordinator } from './Coordinator';
import { Execution } from './Execution';
import { runLabel } from './flow';
import { Icon } from './icons';
import { Ago } from './Ago';
import { PlacementPreview } from './PlacementPreview';
import { UpdateHistory } from './UpdateHistory';
import { Usage } from './Usage';
import { Worktree } from './Worktree';
import { Attempts } from './Attempts';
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
      <Ago at={update.at} />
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
export function TaskDetails({ entry, space, visit, history, children, entries, parent, visible, changed = () => {} }: {
  /** An answer about an attempt changed the task. */
  changed?: () => void;
  entry: Entry;
  space: SpaceView['space'];
  visit: (id: string) => void;
  /** False inside a folded task. Its reports are not here then. */
  visible: boolean;
  /** The title history panel. Mounted only while the History view is showing. */
  history?: ReactNode;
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
  const latest = entry.updates?.[0];
  const views: View[] = [...(visible ? ['reports'] as const : []), ...(task ? ['updates', 'execution'] as const : [])];
  if (history) views.push('history');
  const [activity, setActivity] = useState(false);
  const [run, setRun] = useState(false);
  const [picked, setView] = useState<View>();
  // Open on reports when there are some, otherwise on the first view that has something to load.
  const view = picked && views.includes(picked) ? picked : reports ? 'reports' : views[1] ?? 'reports';
  return <div className="task-details">
    <details className="task-disclosure" data-details="activity" onToggle={e => setActivity(e.currentTarget.open)}>
      <summary>Activity<small>{!visible ? 'Unfold the task above to see its reports' :
        reports > 4 ? 'Last 5 reports' : reports ? reports + (reports === 1 ? ' report' : ' reports') : 'No reports yet'}</small></summary>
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
      <summary>{task ? 'Run & details' : 'Details'}<small>{task ? runLabel(entry) ?? 'Worktree, machines, usage and ID' : 'ID and space'}</small></summary>
      <div className="run-details">
        {task && run && <>
          <Attempts space={space.id} task={item.id} changed={changed} />
          {visible && !item.parentId && <Coordinator space={space.id} root={item.id} />}
          <Worktree spaceId={space.id} itemId={item.id} />
          <PlacementPreview entry={entry} />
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
    {latest && <p className="task-updated">Updated <Ago at={latest.at} /> by {latest.agent}</p>}
  </div>;
}
