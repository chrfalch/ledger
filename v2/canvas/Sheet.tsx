import { Learning } from './Learning';
import { DeliveryOrder } from './DeliveryOrder';
import { TaskNpm } from './TaskNpm';
import { nextCheck, reviewerNames } from './progress';
import { TaskReason, taskReason } from './TaskReason';
import { Relations } from './Relations';
import { TaskDetails } from './TaskDetails';
import { TaskIssues } from './TaskIssues';
import { TaskPulls } from './TaskPulls';
import './task-sheet.css';
import { stateLabel } from './delivery';
import { ProposalReview } from './ProposalReview';
import { PullLink, WhatsNew } from './Changes';
import { SelectForAgent } from './AgentSelection';
import { Step } from './Step';
import { DescriptionEditor } from './Description';
import { TaskImages } from './TaskImages';
import { useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type Ref } from 'react';
import type { FixtureCommand } from '../server/commands.js';
import { spaceChoices } from './spaceTree';
import type { Item, Space, SpaceView } from '../core/planning.js';
import { visibleTaskIds } from '../core/visibility.js';
import { loadHistory, newItem, uuid, type ItemHistoryEntry } from './api';
import { Icon } from './icons';
import { taskReference } from './reference';
import { cardState } from './Canvas';
import { runLabel } from './flow';
import { displayStage, usesChildProgress } from '../core/parent-progress.js';

import { needsOperator, runPlace, runRows } from './runRows';
import { RunRows } from './OwnedRuns';

export type Panel = { type: 'add'; kind?: Item['kind'] }
  | { type: 'create-space'; parentSpaceId?: string }
  | { type: 'rename-space' }
  | { type: 'details'; id: string; trail?: string[]; approval?: string }
  | { type: 'row'; id: string; rowId?: string };
type Entry = SpaceView['entries'][number];

function Coordinator({ space, root }: { space: string; root: string }) {
  const [state, setState] = useState<import('../core/report-owner.js').CoordinatorSnapshot>();
  useEffect(() => {
    const controller = new AbortController();
    const path = '/api/spaces/' + encodeURIComponent(space) + '/items/' + encodeURIComponent(root) + '/coordinator';
    fetch(path, { cache: 'no-store', signal: controller.signal })
      .then(response => response.ok ? response.json() : null)
      .then(snapshot => { if (!controller.signal.aborted && snapshot) setState(snapshot); })
      .catch(() => {}); // Optional evidence. A reporter is never the fallback owner.
    return () => controller.abort();
  }, [space, root]);
  if (!state) return null;
  const { owner, generation, observedAt, mandate, workers, deadline, hold, lastStop } = state;
  return <section aria-label="Coordinator snapshot">
    <p>Coordinator · <b>{owner}</b> · generation {generation} · as of {new Date(observedAt).toLocaleString()}</p>
    {mandate && <p>{mandate.used}{mandate.limit !== null && ' of ' + mandate.limit} starts used
      {deadline !== null && ' · deadline ' + new Date(deadline).toLocaleString()}</p>}
    <p>Last assessed running · {workers.running} · uncertain · {workers.uncertain} · awaiting verification · {workers.reported}</p>
    {hold && <p>On hold · {hold}</p>}
    {lastStop && <p>Last stop · {lastStop}</p>}
  </section>;
}

function ReviewHandoff({ entry }: { entry: Entry }) {
  const latest = entry.updates?.[0];
  if (latest?.stage !== 'Review') return null;
  const { review } = latest;
  const date = new Date(review?.since ?? latest.at);
  return <section className="review-handoff" aria-label="Review details">
    <dl>
      <dt>Reviewer</dt><dd>{review ? reviewerNames[review.reviewer] : 'Not recorded'}</dd>
      <dt>{review ? 'In review since' : 'Last report'}</dt>
      <dd><time dateTime={date.toISOString()}>{date.toLocaleString()}</time></dd>
      {review ? <>
        <dt>Check</dt><dd>{review.check}</dd>
        <dt>Evidence</dt><dd>{review.evidence}</dd>
      </> : <><dt>Note</dt><dd>{latest.note}</dd></>}
    </dl>
  </section>;
}

// A status is only shown for the revision it was copied from.
function useCopyForT3(spaceId: string | undefined, item: Item | undefined) {
  const [result, setResult] = useState<{ reference: string; status: 'copied' | 'manual' }>();
  const reference = spaceId && item ? taskReference(spaceId, item) : '';

  async function copy() {
    try {
      await navigator.clipboard.writeText(reference);
      setResult({ reference, status: 'copied' });
    } catch {
      setResult({ reference, status: 'manual' });
    }
  }

  return { reference, copy, status: result?.reference === reference ? result.status : undefined };
}

function formatHistory(entries: ItemHistoryEntry[]) {
  return entries.map((entry, index) => {
    const previous = entries[index - 1];
    let change: string;
    let title: string | undefined = entry.title;
    if (!previous) {
      change = `Created as ${entry.kind}`;
    } else if (entry.kind !== previous.kind && entry.title !== previous.title) {
      change = `Promoted from ${previous.kind} to ${entry.kind} and renamed`;
    } else if (entry.kind !== previous.kind) {
      change = `Promoted from ${previous.kind} to ${entry.kind}`;
      title = undefined;
    } else if (entry.title !== previous.title) {
      change = 'Renamed';
    } else {
      change = 'Updated';
    }
    return { revision: entry.revision, change, title };
  }).reverse();
}

function History({ spaceId, itemId, revision }: { spaceId: string; itemId: string; revision: number }) {
  const [state, setState] = useState<
    | { status: 'loading' }
    | { status: 'ready'; entries: ItemHistoryEntry[] }
    | { status: 'error'; message: string }
  >({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setState({ status: 'loading' });
    void loadHistory(spaceId, itemId, controller.signal).then(
      entries => { if (!controller.signal.aborted) setState({ status: 'ready', entries }); },
      cause => {
        if (controller.signal.aborted) return;
        setState({ status: 'error', message: cause instanceof Error ? cause.message : 'Request failed' });
      },
    );
    return () => controller.abort();
  }, [spaceId, itemId, revision, attempt]);

  const rows = state.status === 'ready' ? formatHistory(state.entries) : [];
  return (
    <div className="history" role="region" aria-labelledby="history-heading">
      <div className="history-header">
        <h4 id="history-heading">History</h4>
        {state.status === 'ready' && <small>{rows.length} {rows.length === 1 ? 'revision' : 'revisions'}</small>}
      </div>
      <p>Title and promotion revisions for this item.</p>
      {state.status === 'loading' && <p role="status">Loading history…</p>}
      {state.status === 'error' && <div className="history-error" role="status">
        <span>Could not load history. {state.message}</span>
        <button type="button" className="secondary" onClick={() => setAttempt(count => count + 1)}>Retry</button>
      </div>}
      {state.status === 'ready' && (rows.length ? <ol reversed>
        {rows.map(row => <li key={row.revision}>
          <code className="rev">r{row.revision}</code>
          <span className="change">{row.change}</span>
          {row.title && <span className="snapshot">{row.title}</span>}
        </li>)}
      </ol> : <p>No recorded revisions.</p>)}
    </div>
  );
}

export function Sheet({ docked, leaveGuard, onWorkflow, refresh, spaces, panel, view, entry, close, disabled, save, notice, share, visit, showRelated, explicit }: {
  onWorkflow: (id?: string) => void;
  refresh: () => Promise<void>;
  explicit: boolean;
  docked: boolean;
  leaveGuard: Ref<() => boolean>;
  share?: ReactNode;
  showRelated: (id: string) => void;
  panel: Panel;
  spaces: Space[];
  view?: SpaceView;
  entry?: Entry;
  close: () => void;
  disabled: boolean;
  save: (commands: FixtureCommand[]) => Promise<boolean>;
  notice: ReactNode;
  visit: (id: string, trail?: string[]) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const { item, placement } = entry ?? {};
  const space = view?.space;
  const editingRow = panel.type === 'row';
  const row = editingRow ? entry?.rows?.find(r => r.rowId === panel.rowId) : undefined;
  const parentEntry = item?.parentId ? view?.entries.find(e => e.item.id === item.parentId) : undefined;
  const initialTitle = editingRow ? row?.title : panel.type === 'rename-space' ? space!.title : item?.title;
  // On conflict, keep edited fields and pick up fresh values for untouched ones.
  const [note, setNote] = useState('');
  const initialRepos = panel.type === 'rename-space' ? space!.repositories?.join(', ') ?? '' : '';
  const [draftRepos, setRepoText] = useState<string>();
  const repoText = draftRepos ?? initialRepos;
  const editingSpace = panel.type === 'rename-space';
  const initialParent = editingSpace ? space!.parentSpaceId ?? '' : '';
  const [draftParent, setParent] = useState(panel.type === 'create-space' ? panel.parentSpaceId : undefined);
  const parentId = draftParent ?? initialParent;
  const parents = editingSpace || panel.type === 'create-space' ? spaceChoices(spaces).filter(row =>
    !editingSpace || (row.space.id !== space!.id && !row.ancestors.includes(space!.id))) : [];
  const missingParent = !!parentId && !parents.some(row => row.space.id === parentId);
  const repositories = repoText.split(',').map(r => r.trim()).filter(Boolean);
  const [draftTitle, setTitle] = useState<string>();
  const [draftLink, setLink] = useState<string>();
  const title = draftTitle ?? initialTitle ?? '';
  const link = draftLink ?? row?.link ?? '';
  const [kind, setKind] = useState<Item['kind']>(panel.type === 'add' ? panel.kind ?? 'idea' : 'idea');
  const [newId] = useState(uuid);
  const [confirm, setConfirm] = useState(false);
  // The details sheet names itself after its item; the smaller form panels keep a generic heading.
  const details = panel.type === 'details' && !!item;
  const visible = details && view && (item.kind === 'idea' || visibleTaskIds(view.entries).has(item.id));
  const [npmRequest, setNpmRequest] = useState(0);
  const [issueRequest, setIssueRequest] = useState(0);
  const [addRequest, setAddRequest] = useState(0);
  const trail = panel.type === 'details' ? panel.trail ?? [] : [];
  const tasks = useMemo(() => new Map(view?.entries.map(e => [e.item.id, e])), [view]);
  // A listed run opens from its owner, so it always has a way back there.
  const place = details ? runPlace(item.id, tasks) : undefined;
  const home = place && (item?.id === place.root ? place.owner : item?.parentId);
  const previous = tasks.get(trail.at(-1) ?? home ?? '');
  const inRun = !!place && !!previous && previous.item.id === home;
  const runRoot = !!place && place.root === item?.id;
  const [allRuns, setAllRuns] = useState(false);
  const runs = useMemo(() => {
    if (!details || !view || place) return;
    const list = runRows(view.entries).entries.find(e => e.item.id === item.id)?.runs;
    return list && { ...list, open: allRuns };
  }, [details, view, item?.id, place?.root, allRuns]);
  const asks = runRoot && view ? view.entries.filter(e =>
    runPlace(e.item.id, tasks)?.root === place.root && needsOperator(e, tasks)) : [];
  const reason = details && entry && view && !entry.template ? taskReason(entry, new Map(view.entries.map(e => [e.item.id, e])), view.prNodes) : undefined;
  const latest = entry?.updates?.[0];
  const handoff = latest?.stage === 'Review';
  const showReportedAt = !handoff || (latest.review && latest.review.since !== latest.at);
  const showNote = latest && !reason?.report && (!handoff || (latest.review &&
    latest.note !== latest.review.check && latest.note !== latest.review.evidence));
  const next = details && entry && item.kind === 'task' && view && nextCheck(entry, view.entries, !!visible);
  const remaining = details && visible && entry?.completion?.reasons.filter(text =>
    text !== entry?.stepState?.reason && text !== reason?.text && !(reason?.delivery && text.startsWith(reason.delivery.label + ' · ')) &&
    !(next && text === '1 unmet prerequisite') &&
    !(reason?.target === 'task-dependencies' && !reason.report && text === '1 unfinished subtask'));
  function navigate(id: string) {
    if (item && id !== item.id && canLeaveTask()) visit(id, [...trail, item.id]);
  }
  const editTitleButton = useRef<HTMLButtonElement>(null);
  function endTitleEdit() {
    setTitle(undefined);
    requestAnimationFrame(() => editTitleButton.current?.focus());
  }
  async function saveTitle() {
    if (!item || disabled || !title.trim() || title.trim() === item.title) return;
    const saved = await save([{ action: 'rename', operation: uuid(), id: item.id,
      revision: item.revision, title: title.trim() }]);
    if (saved) endTitleEdit();
  }
  function hasUnsaved() {
    return details && ((draftTitle !== undefined && title.trim() !== initialTitle) ||
      dialog.current?.querySelector('[data-unsaved-step="true"], [data-unsaved-description="true"], [data-unsaved-relation="true"], [data-unsaved-pr="true"], [data-unsaved-npm="true"], [data-unsaved-order="true"], [data-unsaved-requirements="true"], [data-unsaved-proposal="true"]'));
  }
  function canLeaveTask() {
    return !hasUnsaved() || window.confirm('Discard unsaved changes and leave this task? Cancel to keep editing or save.');
  }
  useImperativeHandle(leaveGuard, () => canLeaveTask);
  function requestClose() {
    if (canLeaveTask()) close();
  }
  const menu = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const [editStep, setEditStep] = useState<string>();
  const [workflowTask, setWorkflowTask] = useState<string>();
  const [more, setMore] = useState(false);
  useEffect(() => {
    if (!more) return;
    function dismiss(event: Event) {
      if (!menu.current?.contains(event.target as Node) && !trigger.current?.contains(event.target as Node)) setMore(false);
    }
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('focusin', dismiss);
    menu.current?.querySelector('button')?.focus();
    return () => {
      document.removeEventListener('pointerdown', dismiss);
      document.removeEventListener('focusin', dismiss);
    };
  }, [more]);
  const [sharing, setSharing] = useState(false);
  const copyForT3 = useCopyForT3(space?.id, item);
  const stage = details && !entry!.template ? displayStage(entry!) : undefined;
  const label = details ? stateLabel(entry!) : undefined;
  const description = details && entry && view && space && visible && <>
    <DescriptionEditor item={item} llps={entry.llps}
      entries={view.entries} visit={navigate} repositories={space.repositories} disabled={disabled} save={save} />
    <TaskImages key={'images-' + item.id} space={space.id} item={item.id} images={entry.images} links={item.description?.links} />
  </>;
  const heading = {
    row: row ? 'Edit subtask' : 'Add subtask',
    add: 'Add item', 'create-space': panel.type === 'create-space' && panel.parentSpaceId ? 'New subspace' : 'New space', 'rename-space': 'Rename or move space', details: 'Item details',
  }[panel.type];

  useLayoutEffect(() => {
    const element = dialog.current!;
    if (docked) element.show();
    else element.showModal();
    if (panel.type !== 'details') element.querySelector('input')?.focus();
    return () => element.close();
  }, [panel.type, docked]);

  function dismiss() {
    if (more) { setMore(false); trigger.current?.focus(); }
    else if (confirm) setConfirm(false);
    else if (details && draftTitle !== undefined) endTitleEdit();
    else requestClose();
  }

  // A non-modal dialog doesn't receive the native Escape cancellation.
  useEffect(() => {
    if (!docked) return;
    function escape(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing ||
          document.querySelector('dialog:modal, .topbar-popover, .change-preview, .edge-tip')) return;
      event.preventDefault();
      dismiss();
    }
    window.addEventListener('keydown', escape);
    return () => window.removeEventListener('keydown', escape);
  });

  function submit() {
    const name = title.trim();
    if (!name || disabled) return;
    switch (panel.type) {
      case 'add':
        return save([{ ...newItem(space!.id, kind, name, newId), ...(note.trim() ? {
          description: { context: note.trim(), goal: '', acceptanceCriteria: '', links: [] },
        } : {}) }]);
      case 'create-space':
        return save([{ action: 'create-space', repositories, parentSpaceId: parentId || null, operation: uuid(), spaceId: uuid(), title: name }]);
      case 'rename-space':
        return save([{ action: 'rename-space', repositories, parentSpaceId: parentId || null, operation: uuid(), spaceId: space!.id, revision: space!.revision, title: name }]);
      case 'row': {
        const fields = { operation: uuid(), parentId: panel.id, title: name, link: link.trim() || null };
        if (panel.rowId) {
          if (!row || row.promoted) return;
          return save([{ ...fields, action: 'edit-row', rowId: row.rowId, revision: row.revision }]);
        }
        return save([{ ...fields, action: 'create-row', rowId: uuid(), revision: 0 }]);
      }
      case 'details':
        return save([{ action: 'rename', operation: uuid(), id: item!.id, revision: item!.revision, title: name }]);
    }
  }

  return (
    <dialog ref={dialog} aria-labelledby="heading" className={details ? 'item-sheet details-sheet' : 'item-sheet'}
      onCancel={event => {
        event.preventDefault();
        dismiss();
      }}
      onClick={event => { if (event.target === dialog.current) requestClose(); }}>
      <div className="sheet">
        <header>
          {details ? <div className={'sheet-heading ' + item!.kind}>
            <div className="task-path">
            {previous && <button type="button" className={'task-back' + (inRun ? ' run-back' : '')} disabled={disabled}
              aria-label={'Back to ' + previous.item.title} title={'Back to ' + previous.item.title}
              onClick={() => { if (canLeaveTask()) visit(previous.item.id, trail.slice(0, -1)); }}>
              <Icon name="unfold" />{inRun ? <span>Back to {previous.item.title}</span> : 'Back'}
            </button>}
            {inRun ? null : parentEntry ? <button type="button" className="parent-crumb" disabled={disabled}
              aria-label={'Parent · ' + parentEntry.item.title}
              onClick={() => navigate(parentEntry.item.id)}>
              <Icon name="branch" /><span>{parentEntry.item.title}</span>
            </button> : <span className="kind"><Icon name={item!.kind} />{item!.kind}</span>}
            {entry?.repeatableId && <a className="kind" href={'#' + space?.id + '?workflow=' + entry.repeatableId}
              title="Open the saved workflow and its runs">↻ Workflow and runs</a>}
            </div>
            <div className="task-title-row">
              <h2 id="heading" className={draftTitle !== undefined ? 'sr-only' : undefined}>{item!.title}</h2>
              {draftTitle === undefined ? <button type="button" ref={editTitleButton} aria-label="Edit title"
                title="Edit title" disabled={disabled} onClick={() => {
                  const pending = dialog.current?.querySelector<HTMLElement>('[data-description-editing] input, [data-description-editing] textarea');
                  if (pending) pending.focus();
                  else setTitle(item!.title);
                }}><Icon name="edit" /></button> :
                <form className="inline-title-form" data-description-editing="" onKeyDown={e => { if (e.key === 'Escape') { e.preventDefault(); endTitleEdit(); } }} onSubmit={event => { event.preventDefault(); void saveTitle(); }}>
                  <input aria-label="Title" required autoFocus onFocus={event => event.target.select()}
                    value={title} disabled={disabled} onChange={event => setTitle(event.target.value)} />
                  <button type="button" disabled={disabled} onClick={endTitleEdit}>Cancel</button>
                  <button className="primary" aria-label="Save name" disabled={disabled || !title.trim() || title.trim() === item!.title}>Save</button>
                  <small>Saved title: {item!.title} · Renames in every space</small>
                </form>}
            </div>
          </div> : <h2 id="heading">{heading}</h2>}
          <button aria-label="Close" title="Close" onClick={requestClose}><Icon name="close" /></button>
        </header>
        {details && space && <>
          <div className={'sheet-toolbar state-' + cardState(entry!)} role="group"
            aria-label={item!.kind === 'task' ? 'Task actions' : 'Idea actions'}>
            {stage ? <span className={'chip report ' + stage} title={'State · ' + label}>
              <span className="chip-text">{label}</span>
            </span> : item!.kind === 'task' && <span className="chip" title={'State · ' + (entry!.template ? 'Template' : 'Planned')}>
              {entry!.template ? <><Icon name="workflow" />Template</> : 'Planned'}</span>}
            {item!.kind === 'task' ? <button type="button" aria-label="Focus on related tasks"
              title="Focus on related tasks" disabled={disabled} onClick={() => { if (canLeaveTask()) showRelated(item!.id); }}>
              <Icon name="branch" />Focus
            </button> : <button type="button" className="secondary" disabled={disabled || title !== item!.title}
              onClick={() => { if (canLeaveTask()) void save([{ action: 'promote', operation: uuid(), id: item!.id, revision: item!.revision }]); }}>
              <Icon name="promote" />Promote to task
            </button>}
            <button type="button" ref={trigger} className="task-more" aria-expanded={more} aria-label="More task actions"
              onClick={() => setMore(!more)}>•••</button>
            {more && <div className="task-menu" ref={menu}>
              {item!.kind === 'task' && <SelectForAgent id={item!.id} />}
              {item!.kind === 'task' && <button type="button" disabled={disabled || draftTitle !== undefined}
                onClick={() => {
                  setMore(false);
                  trigger.current?.focus();
                  if (hasUnsaved()) return window.alert('Save or discard your edits before making a workflow.');
                  setWorkflowTask(item!.id);
                }}>
                <Icon name="agent" />{entry?.repeatableId ? 'Update workflow' : 'Make repeatable'}
              </button>}
              {item!.kind === 'task' && visible && !entry!.workflowRun && !item!.step &&
                <button type="button" disabled={disabled || draftTitle !== undefined} onClick={() => {
                  setMore(false);
                  setEditStep(item!.id);
                }}><Icon name="branch" />Add step rule</button>}
              {share && <button type="button" aria-label="Share across spaces" aria-expanded={sharing}
                onClick={() => { setSharing(!sharing); setMore(false); trigger.current?.focus(); }}>
                <Icon name="share" />Share across spaces
              </button>}
              <button type="button" title="Copies a reference only. Grants no permission to edit."
                onClick={() => { void copyForT3.copy(); setMore(false); trigger.current?.focus(); }}><Icon name="copy" />Copy for T3</button>
              <button type="button" className="danger" disabled={disabled}
                onClick={() => { setConfirm(true); setMore(false); }}>Remove from space</button>
            </div>}
            <span role="status" className="toolbar-status">{copyForT3.status === 'copied' ? 'Reference copied.' :
              copyForT3.status === 'manual' ? 'Clipboard unavailable. Copy the reference below.' : ''}</span>
          </div>
          {copyForT3.status === 'manual' && <div className="sheet-panel">
            <textarea aria-label="T3 reference" readOnly rows={5} value={copyForT3.reference}
              autoFocus onFocus={event => event.target.select()} />
          </div>}
          {workflowTask === item!.id && <Learning spaceId={space!.id} repositories={space!.repositories ?? []}
            source={{ id: item!.id, title: item!.title }} close={(id, changed) => { setWorkflowTask(undefined); if (id || changed) onWorkflow(id); }} />}
          {sharing && share && <div id="share-panel" className="sheet-panel">
            <button className="close-share" onClick={() => setSharing(false)} aria-label="Close sharing"><Icon name="close" /></button>{share}
          </div>}
          {confirm && placement && <div className="sheet-panel remove">
            <p>Remove this card from {space.title}? It stays in Ledger and in any other spaces.</p>
            <button className="danger" disabled={disabled} onClick={() => { if (canLeaveTask()) void save([{
              action: 'remove-placement', operation: uuid(), spaceId: space.id, itemId: item!.id, revision: placement.revision,
            }]); }}>Confirm removal</button>
            <button autoFocus onClick={() => { setConfirm(false); trigger.current?.focus(); }}>Cancel</button>
          </div>}
        </>}
        {reason && entry && <TaskReason entry={entry} reason={reason} />}
        <div className="sheet-body">
        {notice}
        {details && (visible || panel.approval) && item?.kind === 'task' && entry && space &&
          <Step key={item.id + ':' + (panel.approval ?? '')} approval={panel.approval} entry={entry} space={space.id} disabled={disabled} save={save} refresh={refresh}
            blocked={!!entry.missingDependency || !!entry.dependencyIds?.some(id => {
              const stage = view!.entries.find(e => e.item.id === id)?.completion?.stage;
              return stage !== 'Verified' && stage !== 'Skipped';
            })}
            editing={editStep === item.id && !entry.workflowRun} edit={open => setEditStep(open ? item.id : undefined)}/>}
        {details && item?.kind === 'task' && space && <WhatsNew key={space.id + ':' + item.id}
          space={space.id} task={item.id} shownDelivery={reason?.delivery} automatic={explicit} entries={view!.entries}
          visit={navigate} />}
        {asks.length > 0 && <section className="run-waiting" aria-label="Waiting for you">
          {asks.map(step => <button type="button" key={step.item.id} disabled={disabled} onClick={() => navigate(step.item.id)}>
            <span>{step.item.title}</span><span className="chip run-needs">Needs you</span></button>)}
        </section>}
        {runs && <RunRows runs={runs} disabled={disabled} open={navigate} toggle={() => setAllRuns(!allRuns)} />}
        {details && entry && <ReviewHandoff entry={entry} />}
        {details && entry?.template && <div className="task-now">
          <p>Template · Nothing here is waiting to be done. Each run of the workflow is listed here and on its card.</p>
        </div>}
        {details && entry && !entry.template && <div className="task-now">
          {entry.run && <p>{runLabel(entry, true)}{entry.reviewSubject && <> · head <code title={entry.reviewSubject.head}>{
            entry.reviewSubject.head.slice(0, 8)}</code>{entry.reviewSubject.superseded && ' · older head'}</>}</p>}
          {usesChildProgress(entry) && (!reason || entry.childrenProgress?.incomplete) && <p>From children · {label}{entry.childrenProgress?.incomplete && ' · Some paths are unavailable in this space'}</p>}
          {item.kind === 'task' && visible && (latest ? <>
            <p>{entry.completion && latest.stage !== label && <>Last report · {latest.stage} · </>}Reported by <b>{latest.agent}</b>{showReportedAt
              ? <> · <time dateTime={new Date(latest.at).toISOString()}>{new Date(latest.at).toLocaleString()}</time></>
              : null}</p>
            {latest.needs && <p><b>{latest.operatorDone ? 'You marked this done' : 'Needs you'}</b> · {latest.needs}</p>}
            {showNote && <p>Latest note · {latest.note}</p>}
          </> : !usesChildProgress(entry) && <p>No progress report yet</p>)}
          {visible && view && item.kind === 'task' && !item.parentId &&
            <Coordinator key={view.space.id + '/' + item.id} space={view.space.id} root={item.id} />}
          {remaining && remaining.length > 0 && <p className="completion-reasons"><b>Remaining</b> · {remaining.join(' · ')}</p>}
          {next && <p><b>Next</b> · {next}</p>}
          {item?.completed && <p>Completed</p>}
        </div>}
        {item && !details && <div className={item.kind}>
          <span className="kind"><Icon name={item.kind} />{item.kind}</span>
          <h3>{row?.title ?? item.title}</h3>
          {row && <p>{item.title}{row.link && <> · <PullLink url={row.link} fallback={row.link} /></>}</p>}
        </div>}
        {!details && <form onSubmit={event => { event.preventDefault(); submit(); }}>
          <fieldset disabled={disabled}>
            {panel.type === 'add' && <div className="kinds">
              {(['idea', 'task'] as const).map(value =>
                <button type="button" className={value} key={value} aria-pressed={kind === value}
                  onClick={() => setKind(value)}><Icon name={value} />{value}</button>)}
            </div>}
            <label>{panel.type.endsWith('space') ? 'Space name' : 'Title'}
              <input required value={title} placeholder={panel.type === 'add' ? `Give your ${kind} a title` : ''}
                onChange={event => setTitle(event.target.value)} />
            </label>
            {panel.type === 'add' && <label>Note (optional)
              <textarea rows={3} value={note} onChange={event => setNote(event.target.value)}
                placeholder="What should you remember?" />
            </label>}
            {panel.type === 'add' && <TaskImages space={space!.id} item={newId} draft />}
            {panel.type.endsWith('space') && <label>Parent space
              <select aria-label="Parent space" value={parentId} onChange={event => setParent(event.target.value)}>
                <option value="">Top level</option>
                {missingParent && <option disabled value={parentId}>Unavailable — choose another parent</option>}
                {parents.map(({space, label}) => <option key={space.id} value={space.id}>{label}</option>)}
              </select>
              <small>{editingSpace ? 'Child spaces move with this space. Links and tasks stay the same.' :
                'Each space has its own tasks and repository settings.'}</small>
            </label>}
            {panel.type.endsWith('space') && <label>Repositories (optional)
              <input value={repoText} onChange={event => setRepoText(event.target.value)}
                placeholder="expo/expo, facebook/react-native" />
              <small>Comma-separated owner/repo names. Planning context only.</small>
            </label>}
            {editingRow && <label>Link (optional)
              <input type="url" value={link} placeholder="https:// or t3-thread://" onChange={event => setLink(event.target.value)} />
            </label>}
            {item && <p>{editingRow ? 'Subtask edits apply in every space.' : 'Renaming or promoting this item changes it in every space.'}</p>}
            <button className="primary" disabled={!title.trim() || missingParent ||
              (parentId === initialParent && title.trim() === initialTitle && repoText === initialRepos && link.trim() === (row?.link ?? ''))}>
              {editingRow ? (row ? 'Save subtask' : 'Add subtask') :
                editingSpace && parentId !== initialParent ? 'Save changes' : item || editingSpace ? 'Save name' : panel.type === 'add' ? `Add ${kind}` : 'Create space'}
            </button>
          </fieldset>
        </form>}
        {details && entry && view && item && space && <>
          {!runRoot && description}
          {item.link && !/^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/\d+$/.test(item.link) &&
            <a className="task-link" href={item.link} rel="noreferrer" target="_blank">{item.link}</a>}
          {visible && <section className="task-section task-links" aria-label="Relationships">
            {item.kind === 'task' && <TaskIssues key={item.id} task={item.id} view={view} disabled={disabled}
              refresh={refresh} addRequest={issueRequest} />}
            {item.kind === 'task' && <TaskNpm entry={entry} space={space.id} disabled={disabled} refresh={refresh} addRequest={npmRequest} />}
            <TaskPulls entry={entry} view={view} disabled={disabled} save={save} refresh={refresh} addRequest={addRequest} />
            {item.kind === 'task' && <DeliveryOrder key={'order-' + item.id} entry={entry} view={view} disabled={disabled} refresh={refresh} />}
            {item.kind === 'task' && <Relations entry={entry} entries={view.entries} disabled={disabled}
              save={save} visit={navigate} addNpm={() => setNpmRequest(n => n + 1)} addIssue={() => setIssueRequest(n => n + 1)} addPull={() => setAddRequest(n => n + 1)} />}
          </section>}
          {/* A run leads with its steps. */}
          {runRoot && description}
          <TaskDetails entry={entry} space={space} entries={view.entries} parent={parentEntry?.item} disabled={disabled} save={save} visit={navigate}
            history={<History spaceId={space.id} itemId={item.id} revision={item.revision} />}
            technical={visible && <DescriptionEditor mode="technical" item={item} repositories={space.repositories} disabled={disabled} save={save} />}>
            {item.kind === 'task' && <ProposalReview entry={entry} space={space} disabled={disabled} save={save} />}
          </TaskDetails>
        </>}
        </div>
      </div>
    </dialog>
  );
}
