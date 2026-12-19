import { PrReference } from './ChangeVisual';
import { stateLabel } from './delivery';
import { ProposalReview } from './ProposalReview';
import { UpdateHistory } from './UpdateHistory';
import { PullLink, WhatsNew } from './Changes';
import { SelectForAgent } from './AgentSelection';
import { Usage } from './Usage';
import { DescriptionEditor, FieldHelp } from './Description';
import { Execution } from './Execution';
import { Worktree } from './Worktree';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { FixtureCommand } from '../server/commands.js';
import type { Item, SpaceView } from '../core/planning.js';
import { visibleTaskIds } from '../core/visibility.js';
import { loadHistory, newItem, prerequisite, uuid, type ItemHistoryEntry } from './api';
import { PlacementPreview } from './PlacementPreview';
import { Icon } from './icons';
import { cardState } from './Canvas';
import { displayStage, usesChildProgress } from '../core/parent-progress.js';

export type Panel = { type: 'add'; kind?: Item['kind'] }
  | { type: 'create-space' | 'rename-space' }
  | { type: 'details'; id: string }
  | { type: 'row'; id: string; rowId?: string };
type Entry = SpaceView['entries'][number];

function ReviewHandoff({ entry }: { entry: Entry }) {
  const latest = entry.updates?.[0];
  if (latest?.stage !== 'Review') return null;
  const { review } = latest;
  const date = new Date(review?.since ?? latest.at);
  const roles = { orchestrator: 'Orchestrator', independent: 'Independent agent', operator: 'Operator' };
  return <section className="review-handoff" aria-label="Review details">
    <dl>
      <dt>Reviewer</dt><dd>{review ? roles[review.reviewer] : 'Not recorded'}</dd>
      <dt>{review ? 'In review since' : 'Last report'}</dt>
      <dd><time dateTime={date.toISOString()}>{date.toLocaleString()}</time></dd>
      {review ? <>
        <dt>Check</dt><dd>{review.check}</dd>
        <dt>Evidence</dt><dd>{review.evidence}</dd>
      </> : <><dt>Note</dt><dd>{latest.note}</dd></>}
    </dl>
  </section>;
}

// The reference grants nothing by itself. A status is only shown for the revision it was copied from.
function useCopyForT3(spaceId: string | undefined, item: Item | undefined) {
  const [result, setResult] = useState<{ reference: string; status: 'copied' | 'manual' }>();
  const reference = spaceId && item ? [
    `Space ID: ${spaceId}`, `Item ID: ${item.id}`,
    `Title: ${JSON.stringify(item.title)}`, `Item revision: ${item.revision}`,
  ].join('\n') : '';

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

function Prerequisites({ entry, entries, disabled, save }: {
  entry: Entry;
  entries: Entry[];
  disabled: boolean;
  save: (commands: FixtureCommand[]) => void;
}) {
  const [choice, setChoice] = useState('');
  const visible = visibleTaskIds(entries);
  if (!visible.has(entry.item.id)) return null;
  const others = entries.filter(e => e.item.id !== entry.item.id && visible.has(e.item.id));
  const active = (e: Entry) => entry.dependencyIds?.includes(e.item.id);
  const waitingFor = others.filter(active);
  const choices = others.filter(e => !active(e));
  const selected = choices.find(e => e.item.id === choice);
  return (
    <fieldset className="prerequisites" disabled={disabled}>
      <legend className="prerequisites-caption"><span className="field-caption">
        Prerequisites
        <FieldHelp label="Prerequisites" text="This task waits for the tasks listed here. Add a visible task from this space. Edits apply across spaces and keep parent links intact." />
      </span></legend>
      <div role="status">
        {waitingFor.length ? <ul className="prerequisite-list">
          {waitingFor.map(({ item }) => <li className="prerequisite" key={item.id}>
            <span>{item.title} <code>{item.id}</code></span>
            <button aria-label={`Remove prerequisite ${item.title} (${item.id})`} title="Remove prerequisite"
              onClick={() => save([prerequisite('remove-dependency', entry, item.id)])}><Icon name="close" /></button>
          </li>)}
        </ul> : <p>No visible prerequisites.</p>}
      </div>
      {choices.length > 0 && <div className="prerequisite-add">
        <select aria-label="Choose a prerequisite" value={selected ? choice : ''}
          onChange={event => setChoice(event.target.value)}>
          <option value="" disabled>Select a visible task</option>
          {choices.map(({ item }) => <option key={item.id} value={item.id}>{item.title} · {item.id}</option>)}
        </select>
        <button className="secondary" aria-label="Add prerequisite" disabled={!selected} onClick={() => {
          if (selected) save([prerequisite('add-dependency', entry, selected.item.id)]);
          setChoice('');
        }}>Add</button>
      </div>}
    </fieldset>
  );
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

export function Sheet({ panel, view, entry, close, disabled, save, notice, share, visit, showRelated, explicit }: {
  explicit: boolean;
  share?: ReactNode;
  showRelated: (id: string) => void;
  panel: Panel;
  view?: SpaceView;
  entry?: Entry;
  close: () => void;
  disabled: boolean;
  save: (commands: FixtureCommand[]) => Promise<boolean>;
  notice: ReactNode;
  visit: (id: string) => void;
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
  const [repoText, setRepoText] = useState(initialRepos);
  const repositories = repoText.split(',').map(r => r.trim()).filter(Boolean);
  const [draftTitle, setTitle] = useState<string>();
  const [draftLink, setLink] = useState<string>();
  const title = draftTitle ?? initialTitle ?? '';
  const link = draftLink ?? row?.link ?? '';
  const [kind, setKind] = useState<Item['kind']>(panel.type === 'add' ? panel.kind ?? 'idea' : 'idea');
  const [confirm, setConfirm] = useState(false);
  // The details sheet names itself after its item; the smaller form panels keep a generic heading.
  const details = panel.type === 'details' && !!item;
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
  function canLeaveTask() {
    const unsaved = details && (title.trim() !== initialTitle || dialog.current?.querySelector('[data-unsaved-description="true"]'));
    return !unsaved || window.confirm('Discard unsaved changes and leave this task? Cancel to keep editing or save.');
  }
  function requestClose() {
    if (canLeaveTask()) close();
  }
  const [sharing, setSharing] = useState(false);
  const copyForT3 = useCopyForT3(space?.id, item);
  const stage = details ? displayStage(entry!) : undefined;
  const label = details ? stateLabel(entry!) : undefined;
  const heading = {
    row: row ? 'Edit subtask' : 'Add subtask',
    add: 'Add item', 'create-space': 'New space', 'rename-space': 'Rename space', details: 'Item details',
  }[panel.type];

  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    if (panel.type !== 'details') element.querySelector('input')?.focus();
    return () => element.close();
  }, [panel.type]);

  function submit() {
    const name = title.trim();
    if (!name || disabled) return;
    switch (panel.type) {
      case 'add':
        return save([{ ...newItem(space!.id, kind, name), ...(note.trim() ? {
          description: { context: note.trim(), goal: '', acceptanceCriteria: '', links: [] },
        } : {}) }]);
      case 'create-space':
        return save([{ action: 'create-space', repositories, operation: uuid(), spaceId: uuid(), title: name }]);
      case 'rename-space':
        return save([{ action: 'rename-space', repositories, operation: uuid(), spaceId: space!.id, revision: space!.revision, title: name }]);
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
      onCancel={event => { event.preventDefault(); requestClose(); }}
      onClick={event => { if (event.target === dialog.current) requestClose(); }}>
      <div className="sheet">
        <header>
          {details ? <div className={'sheet-heading ' + item!.kind}>
            <span className="kind"><Icon name={item!.kind} />{item!.kind}</span>
            <div className="task-title-row">
              <h2 id="heading" className={draftTitle !== undefined ? 'sr-only' : undefined}>{item!.title}</h2>
              {draftTitle === undefined ? <button type="button" ref={editTitleButton} aria-label="Edit title"
                title="Edit title" disabled={disabled} onClick={() => setTitle(item!.title)}><Icon name="edit" /></button> :
                <form className="inline-title-form" onSubmit={event => { event.preventDefault(); void saveTitle(); }}>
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
            </span> : item!.kind === 'task' && <span className="chip kind" title="State · Planned">Planned</span>}
            {item!.kind === 'task' && <SelectForAgent id={item!.id} />}
            {share && <button type="button" aria-label="Share across spaces" title="Share across spaces"
              aria-expanded={sharing} aria-controls="share-panel" onClick={() => setSharing(open => !open)}>
              <Icon name="share" />Share
            </button>}
            {item!.kind === 'task' && <button type="button" aria-label="Focus on related tasks"
              title="Focus on related tasks" disabled={disabled} onClick={() => { if (canLeaveTask()) showRelated(item!.id); }}>
              <Icon name="branch" />Focus
            </button>}
            <button type="button" title="Copies a reference only. Grants no permission to edit."
              onClick={copyForT3.copy}><Icon name="copy" />Copy for T3</button>
            {parentEntry && <button type="button" className={'parent-action state-' + cardState(parentEntry)} disabled={disabled}
              title={'Parent · ' + parentEntry.item.title + ' · ' + (displayStage(parentEntry) ?? 'Planned')}
              onClick={() => { if (canLeaveTask()) visit(parentEntry.item.id); }}>
              <Icon name="branch" /><span>Parent · {parentEntry.item.title}</span>
            </button>}
            {item!.kind === 'idea' && <button type="button" className="secondary" disabled={disabled || title !== item!.title}
              onClick={() => save([{ action: 'promote', operation: uuid(), id: item!.id, revision: item!.revision }])}>
              <Icon name="promote" />Promote to task
            </button>}
            <span role="status" className="toolbar-status">{copyForT3.status === 'copied' ? 'Reference copied.' :
              copyForT3.status === 'manual' ? 'Clipboard unavailable. Copy the reference below.' : ''}</span>
          </div>
          {copyForT3.status === 'manual' && <div className="sheet-panel">
            <textarea aria-label="T3 reference" readOnly rows={5} value={copyForT3.reference}
              autoFocus onFocus={event => event.target.select()} />
          </div>}
          {sharing && share && <div id="share-panel" className="sheet-panel">{share}</div>}
        </>}
        <div className="sheet-body">
        {notice}
        {details && item?.kind === 'task' && space && <WhatsNew key={space.id + ':' + item.id}
          space={space.id} task={item.id} automatic={explicit} entries={view!.entries}
          visit={id => { if (canLeaveTask()) visit(id); }} />}
        {details && entry && <ReviewHandoff entry={entry} />}
        {details && item?.kind === 'task' && space && entry && <ProposalReview key={space.id + item.id} entry={entry} space={space} disabled={disabled} save={save} />}
        {details && item?.kind === 'task' && space && <UpdateHistory space={space.id} task={item.id} entries={view!.entries} visit={id => { if (canLeaveTask()) visit(id); }} />}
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
            {panel.type.endsWith('space') && <label>Repositories (optional)
              <input value={repoText} onChange={event => setRepoText(event.target.value)}
                placeholder="expo/expo, facebook/react-native" />
              <small>Comma-separated owner/repo names. Planning context only.</small>
            </label>}
            {editingRow && <label>Link (optional)
              <input type="url" value={link} placeholder="https:// or t3-thread://" onChange={event => setLink(event.target.value)} />
            </label>}
            {item && <p>{editingRow ? 'Subtask edits apply in every space.' : 'Renaming or promoting this item changes it in every space.'}</p>}
            <button className="primary" disabled={!title.trim() ||
              (title.trim() === initialTitle && repoText === initialRepos && link.trim() === (row?.link ?? ''))}>
              {editingRow ? (row ? 'Save subtask' : 'Add subtask') :
                item || panel.type === 'rename-space' ? 'Save name' : panel.type === 'add' ? `Add ${kind}` : 'Create space'}
            </button>
          </fieldset>
        </form>}
        {!editingRow && item && placement && space && <>
          {(item.kind === 'idea' || visibleTaskIds(view!.entries).has(item.id)) &&
            <DescriptionEditor key={item.id} item={item} repositories={space.repositories} disabled={disabled} save={save} />}
          {(item.kind === 'task' || !!entry?.updates?.length) && <section className="task-section" aria-label="Status">
            <h3>Status</h3>
            {entry?.delivery && <section aria-label="Delivery requirements">
              <h4>Delivery requirements</h4>
              {entry.delivery.requirements.map(r => {
                const pr = view?.prNodes?.find(n => n.repo === r.repo && n.number === r.number);
                return <p key={r.repo + '#' + r.number}>
                  <PrReference label={r.repo + '#' + r.number} url={'https://github.com/' + r.repo + '/pull/' + r.number}
                    state={pr?.state === 'draft' ? 'open' : pr?.state === 'unknown' ? undefined : pr?.state}
                    draft={pr?.state === 'draft'} /> · {r.condition} · {r.reason}
                </p>;
              })}
              {!entry.delivery.localWorkComplete && <p>Local work has not been marked complete.</p>}
            </section>}
            {entry && usesChildProgress(entry) && <p>From children · {label}
              {entry.childrenProgress?.incomplete && ' · Some paths are unavailable in this space'}</p>}
        {entry?.updates?.length ? <section className="reports" aria-label="Progress reports">
          <h4>Progress reports</h4>
          {entry.updates.map(update => <div key={update.revision}>
            <span className={'chip report ' + update.stage}>
              <span className="chip-text">{update.stage} · {update.agent}</span>
            </span>
            <time dateTime={new Date(update.at).toISOString()}>{new Date(update.at).toLocaleString()}</time>
            <p>{update.note}</p>
          </div>)}
        </section> : null}
            {item.kind === 'task' && <Prerequisites entry={entry!} entries={view!.entries} disabled={disabled} save={save} />}
          </section>}
          {item.kind === 'task' && <section className="task-section run-section" aria-label="Run">
            <h3>Run</h3>
          <Execution key={JSON.stringify([space.id, item.id])} spaceId={space.id} itemId={item.id}
            parent={parentEntry?.item} />
          <Worktree key={JSON.stringify(['worktree', space.id, item.id])} spaceId={space.id} itemId={item.id} />
          <Usage key={JSON.stringify(['usage', space.id, item.id])} spaceId={space.id} itemId={item.id} />
            <PlacementPreview entry={entry!} disabled={disabled} save={save} />
          </section>}
          <section className="task-section" aria-label="Record">
            <h3>Record</h3>
          <dl>
            {item.completed !== undefined && <><dt>Progress</dt><dd>{item.completed ? 'Completed' : 'Open'}</dd></>}
            {item.link && <><dt>Link</dt><dd><PullLink url={item.link} fallback={<a href={item.link} rel="noreferrer" target="_blank">{item.link}</a>} /></dd></>}
            <dt>Item ID</dt><dd><code>{item.id}</code></dd>
            <dt>Revision</dt><dd>{item.revision}</dd>
            <dt>Space</dt><dd>{space.title}</dd>
            <dt>Position</dt><dd>{placement.position ?
              `${Math.round(placement.position.x)}, ${Math.round(placement.position.y)}` : 'Automatic'}</dd>
          </dl>
          <History spaceId={space.id} itemId={item.id} revision={item.revision} />
          </section>
          <div className="remove">
            {confirm && <p>Remove this card from {space.title}? The item stays in Ledger and in any other spaces.</p>}
            <button className="danger" disabled={disabled} onClick={() => confirm ?
              save([{ action: 'remove-placement', operation: uuid(), spaceId: space.id, itemId: item.id, revision: placement.revision }]) :
              setConfirm(true)}>{confirm ? 'Confirm removal' : 'Remove from space'}</button>
            {confirm && <button onClick={() => setConfirm(false)}>Cancel</button>}
          </div>
        </>}
        </div>
      </div>
    </dialog>
  );
}
