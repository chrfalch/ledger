import { useEffect, useRef, useState } from 'react';
import { workflowRequest } from './api';
import type { Binding, Blueprint, Catalog, Change, Definition, Field, Preview, Run } from '../procedures/types.js';
import './workflows.css';

const fields: Record<Field, string> = {
  machine: 'Target machine', repo: 'Repository', pr: 'Pull request URL', head: 'Head SHA',
  package: 'Package', version: 'Version', branch: 'Branch',
};
const hints: Record<Field, string> = {
  machine: 'MBP M4 Max', repo: 'owner/repository', pr: 'https://github.com/owner/repository/pull/123',
  head: '40 lowercase hexadecimal characters', package: '@scope/package', version: '1.2.3', branch: 'main',
};
const confirmLabel = { save: 'Save workflow', copy: 'Make local copy', start: 'Start run', retire: 'Retire workflow', convert: 'Convert workflow' };
type Props = { spaceId: string; source?: {id:string; title:string}; close: (task: string) => void; changed: () => void };
type History = { runs: Run[]; versions: Definition[] };

function Tree({ plan }: { plan: Blueprint }) {
  const titles = new Map<string, string>();
  function index(node: Blueprint) {
    titles.set(node.key, node.title);
    node.children?.forEach(index);
  }
  index(plan);
  function nodeView(node: Blueprint) {
    const detail = node.description;
    return <li key={node.key}>
      <b>{node.title}</b>
      {!!node.dependsOn?.length && <p>Waits for {node.dependsOn.map(id => titles.get(id) ?? id).join(', ')}</p>}
      {detail && <details>
        <summary>Instructions</summary>
        {(detail.repository || detail.branch) && <p>{detail.repository} {detail.branch}</p>}
        {detail.pullRequest && <p>{detail.pullRequest}</p>}
        {detail.context && <p>{detail.context}</p>}
        {detail.goal && <p>{detail.goal}</p>}
        {detail.acceptanceCriteria && <p>Done when · {detail.acceptanceCriteria}</p>}
        {detail.links.map(url => <p key={url}>{url}</p>)}
      </details>}
      {node.requirements?.length ? <p>Requires {node.requirements.join(', ')}</p> : null}
      {!!node.rows?.length && <ul>{node.rows.map((row, i) => <li key={i}>{row.title} {row.link}</li>)}</ul>}
      {!!node.children?.length && <ol>{node.children.map(nodeView)}</ol>}
    </li>;
  }
  return <ol className="repeat-tree">{nodeView(plan)}</ol>;
}

function Outline({ definition: d }: { definition: Definition }) {
  return <section>
    <h3>{d.spaceTitle} · v{d.version}{d.retired && ' · Retired'}</h3>
    {!!d.fields.length && <p>Inputs · {d.fields.map(f => fields[f]).join(', ')}</p>}
    {d.legacy && <p>{d.legacy.repo} · {d.legacy.role} · {d.legacy.context} · converted from v{d.legacy.version}</p>}
    {d.includes.map(ref => <p key={ref.id}>Includes {ref.title} · v{ref.version}</p>)}
    <Tree plan={d.plan} />
  </section>;
}

function LegacyHistory({spaceId,repo,role,context}: {spaceId:string; repo:string; role:string; context:string}) {
  const [versions, setVersions] = useState<{steps:string[]; version:number}[]>();
  const [error, setError] = useState('');
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open || versions) return;
    const controller = new AbortController();
    setError('');
    workflowRequest<{history: NonNullable<typeof versions>}>(spaceId,
      {action:'history',repo,role,context},controller.signal)
      .then(result => setVersions(result.history))
      .catch(e => { if (!controller.signal.aborted) setError(e.message); });
    return () => controller.abort();
  }, [open,spaceId,repo,role,context,versions]);
  return <details onToggle={e => setOpen(e.currentTarget.open)}>
    <summary>PR procedure history</summary>
    {error && <p role="alert">{error}</p>}
    {versions?.map(v => <p key={v.version}>v{v.version} · {v.steps.join(' → ')}</p>)}
  </details>;
}

export function Workflows({ spaceId, source, close, changed }: Props) {
  const [catalog, setCatalog] = useState<Catalog>();
  const [selected, setSelected] = useState<Definition>();
  const [history, setHistory] = useState<History>();
  const [pending, setPending] = useState<{change: Change; preview: Preview}>();
  const [editing, setEditing] = useState(!!source);
  const [required, setRequired] = useState<Field[]>([]);
  const [includes, setIncludes] = useState<string[]>([]);
  const [inputs, setInputs] = useState<Binding>({});
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const controller = useRef<AbortController | undefined>(undefined);
  const body = useRef<HTMLDivElement>(null);
  const local = selected?.spaceId === spaceId;

  async function perform(fn: (signal: AbortSignal) => Promise<void>) {
    controller.current?.abort();
    const {signal} = controller.current = new AbortController();
    setBusy(true);
    setError('');
    setMessage('');
    try { await fn(signal); }
    catch (e) { if (!signal.aborted) setError(e instanceof Error ? e.message : 'Could not load workflows.'); }
    finally {
      if (!signal.aborted) {
        setBusy(false);
        body.current?.scrollTo(0, 0);
      }
    }
  }
  function load(fromTask = false) {
    setPending(undefined);
    setSelected(undefined);
    setHistory(undefined);
    setEditing(fromTask);
    setInputs({});
    void perform(async signal => {
      const data = await workflowRequest<Catalog>(spaceId, {action:'catalog'}, signal);
      if (signal.aborted) return;
      setCatalog(data);
      if (fromTask) choose(data.items.find(d => !d.retired && !d.legacy && d.spaceId === spaceId && d.sourceId === source?.id));
    });
  }
  useEffect(() => {
    load(!!source);
    return () => controller.current?.abort();
  }, [spaceId, source?.id]);

  function choose(d?: Definition) {
    setSelected(d);
    setRequired(d?.fields ?? []);
    setIncludes(d?.includes.map(ref => ref.id) ?? []);
  }
  function inspect(d: Definition) {
    choose(d);
    setInputs(d.legacy ? {repo:d.legacy.repo} : {});
    setEditing(false);
    setHistory(undefined);
    void perform(async signal => {
      const result = await workflowRequest<History>(spaceId, {action:'runs', id:d.id}, signal);
      if (!signal.aborted) setHistory(result);
    });
  }
  function preview(change: Change) {
    void perform(async signal => {
      const data = await workflowRequest<Preview>(spaceId, change, signal);
      if (!signal.aborted) setPending({change, preview:data});
    });
  }
  function confirm() {
    if (!pending) return;
    void perform(async signal => {
      const { definition, run } = await workflowRequest<{definition: Definition; run?:Run}>(spaceId,
        {...pending.change, confirm:pending.preview.digest}, signal);
      if (signal.aborted) return;
      setPending(undefined);
      if (run) {
        close(run.taskId);
        return;
      }
      changed();
      setEditing(false);
      setSelected(undefined);
      setCatalog(undefined);
      const data = await workflowRequest<Catalog>(spaceId, {action:'catalog'}, signal);
      if (signal.aborted) return;
      setCatalog(data);
      setMessage(definition.plan.title + (definition.retired ? ' retired.' : ' saved · v' + definition.version));
    });
  }
  const groups = [
    {name:'This space', items:catalog?.items.filter(d => !d.retired && d.spaceId === spaceId)},
    {name:'Inherited', items:catalog?.items.filter(d => !d.retired && d.spaceId !== spaceId)},
    {name:'Retired', items:catalog?.items.filter(d => d.retired)},
  ];
  const others = catalog?.items.filter(d => !d.retired && !d.legacy && d.id !== selected?.id) ?? [];
  return <div className="workflows workflow-body repeatable" ref={body} tabIndex={-1}>
    {message && <p role="status">{message}</p>}
    {error && <><p role="alert">{error}</p><button className="secondary" onClick={() => load(!!source)}>Reload</button></>}
    {busy && <p role="status">Loading…</p>}
    {(editing || selected || pending) && <button className="secondary" disabled={busy} onClick={() => load()}>← All workflows</button>}
    {pending ? <>
      <h3>Review · {confirmLabel[pending.change.action]}</h3>
      {pending.change.action === 'retire' && <p>Stop new runs. Existing runs and versions stay available.</p>}
      <p>{pending.preview.notice}</p>
      {pending.preview.previous && <details><summary>Previous version</summary><Outline definition={pending.preview.previous} /></details>}
      {pending.change.action === 'start' && <>
        {Object.entries(pending.change.inputs).map(([key,value]) => <p key={key}>{fields[key as Field]} · {value}</p>)}
      </>}
      <Outline definition={pending.preview.definition} />
      <footer>
        <button disabled={busy} onClick={() => { setPending(undefined); setError(''); }}>Cancel</button>
        <button className="primary" disabled={busy} onClick={confirm}>{confirmLabel[pending.change.action]}</button>
      </footer>
    </> : editing && source && catalog ? <section>
      <h3>Make repeatable · {source.title}</h3>
      <p>Save the current task and its subtasks. The original stays on the board.</p>
      <label>Destination
        <select value={selected?.id ?? ''} onChange={e => choose(catalog.items.find(d => d.id === e.target.value))}>
          <option value="">New workflow</option>
          {groups[0].items?.filter(d => !d.legacy).map(d => <option key={d.id} value={d.id}>Update {d.plan.title} · v{d.version}</option>)}
        </select>
      </label>
      <details open={!!required.length}><summary>Ask for inputs at each run</summary>
        <p>Use placeholders in titles, checklist text and descriptions, for example <code>{'{{machine}}'}</code>. Inputs are visible on the board. Keep secrets out.</p>
        {(Object.keys(fields) as Field[]).map(field => <label key={field} className="repeat-choice">
          <input type="checkbox" checked={required.includes(field)} onChange={e => setRequired(
            e.target.checked ? [...required,field] : required.filter(f => f !== field))} />{fields[field]} <code>{'{{' + field + '}}'}</code>
        </label>)}
      </details>
      {!!others.length && <details open={!!includes.length}><summary>Include other workflows</summary>
        <p>Each included tree becomes an independent child at the version shown.</p>
        {others.map(d => <label key={d.id} className="repeat-choice">
          <input type="checkbox" checked={includes.includes(d.id)} onChange={e => setIncludes(
            e.target.checked ? [...includes,d.id] : includes.filter(id => id !== d.id))} />
          {d.plan.title} · {d.spaceTitle} · v{d.version}
        </label>)}
      </details>}
      <button className="primary" disabled={busy} onClick={() => preview({action:'save',taskId:source.id,
        ...(selected && {id:selected.id}), fields:required, includes})}>Preview workflow</button>
    </section> : selected ? <>
      <Outline definition={selected} />
      {selected.legacy && local && <LegacyHistory spaceId={spaceId} {...selected.legacy} />}
      {local && selected.sourceId && <button disabled={busy} onClick={() => close(selected.sourceId!)}>Open source task</button>}
      {!selected.retired && <form onSubmit={e => { e.preventDefault(); preview({action:'start', id:selected.id, inputs}); }}>
        {selected.fields.map(f => <label key={f}>{fields[f]}
          <input required placeholder={hints[f]} readOnly={f === 'repo' && !!selected.legacy} value={inputs[f] ?? ''} onChange={e => setInputs({...inputs,[f]:e.target.value})} />
        </label>)}
        <button className="primary" disabled={busy}>Preview run</button>
      </form>}
      {history && <>
        <h3>Runs · {history.runs.length}</h3>
        {history.runs.map(run => <section key={run.id}>
          <button className="workflow-row" disabled={busy || run.stage === 'Removed'} onClick={() => close(run.taskId)}>
            {new Date(run.startedAt).toLocaleString()} · v{run.version} · {run.stage ?? 'Open run'}
            <span>{Object.entries(run.inputs).map(([key,value]) => fields[key as Field] + ' · ' + value).join(' / ')}</span>
          </button>
          {local && !selected.retired && selected.version === run.version && run.stage !== 'Removed' && run.spaceId === spaceId && <>
            {!!selected.includes.length && <p>Updating from a run saves included tasks as ordinary steps.</p>}
            <button disabled={busy} onClick={() => preview({action:'save',id:selected.id,taskId:run.taskId,
              fields:selected.fields,includes:[]})}>Preview update from run</button>
          </>}
        </section>)}
        <details><summary>Version history</summary>
          {history.versions.map(d => <Outline key={d.version} definition={d} />)}
        </details>
      </>}
      {!selected.retired && <button className="secondary" disabled={busy} onClick={() => preview({
        action:local ? 'retire' : 'copy',id:selected.id})}>{local ? 'Preview retirement' : 'Preview local copy'}</button>}
    </> : catalog && <>
      <p>Use <b>Make repeatable</b> in a task’s ••• menu to save its tree. Each run creates fresh tasks.</p>
      {groups.map(({name,items}) => items?.length ? <div key={name} className="repeat-group">
        <h3>{name}</h3>
        {items.map(d => <button key={d.id} className="workflow-row" disabled={busy} onClick={() => inspect(d)}>
          <b>↻ {d.legacy ? [d.legacy.repo, d.legacy.role, d.legacy.context].join(' · ') : d.plan.title}</b><span>{d.spaceTitle} · v{d.version}</span>
        </button>)}
      </div> : null)}
      {!!catalog.legacy.length && <><h3>PR review procedures</h3>
        {catalog.legacy.map(({repo,role,context,version,steps}) => <section key={[repo,role,context].join(':')}>
          <b>{repo} · {role} · {context} · v{version}</b>
          <p>{steps.join(' → ')}</p>
          <LegacyHistory spaceId={spaceId} repo={repo} role={role} context={context} />
          <button disabled={busy} className="secondary" onClick={() => preview({action:'convert',repo,role,context})}>Preview conversion</button>
        </section>)}
      </>}
    </>}
  </div>;
}
