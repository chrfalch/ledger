import { useEffect, useRef, useState } from 'react';
import { workflowRequest } from './api';
import { outline, WorkflowDiff, WorkflowEditor } from './WorkflowEditor';
import type { Revision, Proposal, Binding, Catalog, Change, Definition, Field, Preview, Run, RunSummary } from '../procedures/types.js';
import type { SubjectRef } from '../search/reference.js';
import { usePages, type InsightPage, type RunPage, type VersionPage } from './history';
import { Pager, Rounds, RunRow, SubjectHistory } from './Rounds';
import { WorkflowGraph } from './WorkflowGraph';
import './workflows.css';

const fields: Record<Field, string> = {
  machine: 'Target machine', repo: 'Repository', pr: 'Pull request URL', head: 'Head SHA',
  package: 'Package', version: 'Version', branch: 'Branch',
};
const hints: Record<Field, string> = {
  machine: 'MBP M4 Max', repo: 'owner/repository', pr: 'https://github.com/owner/repository/pull/123',
  head: '40 lowercase hexadecimal characters', package: '@scope/package', version: '1.2.3', branch: 'main',
};
const confirmLabel = { revise:'Publish version', save: 'Save workflow', copy: 'Make local copy', start: 'Start run', retire: 'Retire workflow' };
type Props = { spaceId: string; repositories: string[]; subject?: SubjectRef; workflow?: string; source?: {id:string; title:string}; close: (task: string) => void; changed: () => void };
type Page = { type: 'rounds'; repo: string; round?: string } | { type: 'subject'; subject: SubjectRef };

function VersionList({space, id}: {space: string; id: string}) {
  const [version, setVersion] = useState<number>();
  const list = usePages<VersionPage>((cursor, signal) =>
    workflowRequest(space, {action:'versions', id, limit:20, ...(cursor && {cursor})}, signal));
  const versions = list.pages.flatMap(page => page.versions);
  const current = versions.find(d => d.version === version) ?? versions[0];
  return <>
    {current && <>
      <label>Workflow version
        <select value={current.version} onChange={e => setVersion(Number(e.target.value))}>
          {versions.map(d => <option key={d.version} value={d.version}>v{d.version} · {d.plan.title}</option>)}
        </select>
      </label>
      <DefinitionGraph key={current.version} definition={current} />
    </>}
    <Pager list={list} label="versions" />
  </>;
}

function VersionHistory(props: {space: string; id: string}) {
  const [open, setOpen] = useState(false);
  return <details onToggle={e => setOpen(e.currentTarget.open)}>
    <summary>Version history</summary>
    {open && <VersionList {...props} />}
  </details>;
}

function Evidence({space,id,evidence,openRun,busy}:{
  space:string; id:string; evidence:string; openRun:(runId:string)=>void; busy:boolean;
}) {
  const [expanded,setExpanded]=useState(false);
  const list=usePages<InsightPage>((cursor,signal)=>workflowRequest(space,
    {action:'insights',id,evidence,...(cursor&&{cursor})},signal),expanded);
  const ids=list.pages.flatMap(page=>page.insights.flatMap(i=>i.runIds)).slice(3);
  return <details onToggle={e=>setExpanded(e.currentTarget.open)}>
    <summary>More examples</summary>
    <div className="run-examples">{ids.map((run,n)=><button key={run} disabled={busy}
      onClick={()=>openRun(run)}>Open example {n+4}</button>)}</div>
    <Pager list={list} label="examples" />
  </details>;
}

function Patterns({space, definition, busy, openRun}: {
  space: string; definition: Definition; busy: boolean; openRun: (id: string) => void;
}) {
  const list = usePages<InsightPage>((cursor, signal) =>
    workflowRequest(space, {action:'insights', id:definition.id, limit:20, ...(cursor && {cursor})}, signal));
  const insights = list.pages.flatMap(page => page.insights);
  const steps = insights.length ? outline(definition.plan) : undefined;
  if (list.error && !insights.length) return <Pager list={list} label="patterns" />;
  if (!insights.length) return null;
  return <details>
    <summary>Patterns across runs · {insights.length}{list.next && '+'}</summary>
    {insights.map((insight,i) => <section key={i}>
      <b>{steps?.get(insight.key)?.step.title}</b>
      <p>{insight.summary}</p>
      <div className="run-examples">{insight.runIds.slice(0,3).map((id,n) =>
        <button key={id} disabled={busy} onClick={() => openRun(id)}>Open example {n + 1}</button>)}</div>
      {insight.evidence && (insight.count??0)>3 && <Evidence key={insight.evidence} space={space}
        id={definition.id} evidence={insight.evidence} busy={busy} openRun={openRun} />}
    </section>)}
    <Pager list={list} label="patterns" />
  </details>;
}

function PreviousVersion({definition}: {definition: Definition}) {
  const [open, setOpen] = useState(false);
  return <details onToggle={e => setOpen(e.currentTarget.open)}>
    <summary>Previous version</summary>
    {open && <DefinitionGraph definition={definition} />}
  </details>;
}

function DefinitionGraph({ definition: d }: { definition: Definition }) {
  return <section className="workflow-definition">
    <h3>{d.spaceTitle} · v{d.version}{d.retired && ' · Retired'}</h3>
    {!!d.fields.length && <p>Inputs · {d.fields.map(f => fields[f]).join(', ')}</p>}
    {d.reviewer && <p>{d.reviewer.repo} · {d.reviewer.role} · {d.reviewer.context} {d.reviewer.version && '· migrated from v' + d.reviewer.version}</p>}
    {d.includes.map(ref => <p key={ref.id}>Includes {ref.title} · v{ref.version}</p>)}
    {d.improvement && <details><summary>Why this version</summary>
      <p>{d.improvement.rationale}</p>
      {d.improvement.evidence?.map((text,i) => <p key={i}>{text}</p>)}
    </details>}
    <WorkflowGraph plan={d.plan} />
  </section>;
}

type HistoryProps = {
  space: string; definition: Definition; heading: React.RefObject<HTMLHeadingElement | null>; busy: boolean;
  openTask: (id: string) => void; openRound: (repo: string, id: string) => void; update?: (run: RunSummary) => void;
};
function RunHistory(props: HistoryProps) {
  const [machine, setMachine] = useState('');
  return <>
    {props.definition.fields.includes('machine') && <form onSubmit={e => {
      e.preventDefault();
      setMachine(String(new FormData(e.currentTarget).get('machine')).trim());
    }} onReset={() => setMachine('')}>
      <label>Run history by machine<input name="machine" maxLength={100} placeholder="Exact machine name" /></label>
      <button type="submit">Filter runs</button>
      <button type="reset">All machines</button>
    </form>}
    <RunList key={machine} {...props} machine={machine} />
  </>;
}
function RunList({space, definition, heading, busy, openTask, openRound, update, machine}: HistoryProps & {machine:string}) {
  const list = usePages<RunPage>((cursor, signal) =>
    workflowRequest(space, {action:'history', id:definition.id, limit:20, ...(machine && {machine}), ...(cursor && {cursor})}, signal));
  const rows = list.pages.flatMap(page => page.runs);
  return <>
    <h3 ref={heading} tabIndex={-1}>Runs{machine && " · " + machine}{list.loaded && ' · ' + rows.length + (list.next ? '+' : '')}</h3>
    {rows.map(run => <RunRow key={run.runId} space={space} run={run} disabled={busy} openTask={openTask} openRound={openRound}>
      {update && definition.version === run.version && run.stage !== 'Removed' && <>
        {!!definition.includes.length && <p>Updating from a run saves included tasks as ordinary steps.</p>}
        <button disabled={busy} onClick={() => update(run)}>Preview update from run</button>
      </>}
    </RunRow>)}
    <Pager list={list} label="runs" />
  </>;
}

export function Workflows({ spaceId, repositories, subject, workflow, source, close, changed }: Props) {
  const [catalog, setCatalog] = useState<Catalog>();
  const [selected, setSelected] = useState<Definition>();
  const [page, setPage] = useState<Page | undefined>(subject && {type:'subject', subject});
  // Loaded once the current draft is known. Undefined keeps editing disabled.
  const [drafts, setDrafts] = useState<Proposal[]>();
  const [reviewed, setReviewed] = useState(0);
  const [pending, setPending] = useState<{change: Change; preview: Preview}>();
  const [draft, setDraft] = useState<Revision>();
  const [dirty, setDirty] = useState(false);
  const [editing, setEditing] = useState(!!source);
  const [required, setRequired] = useState<Field[]>([]);
  const [includes, setIncludes] = useState<string[]>([]);
  const [inputs, setInputs] = useState<Binding>({});
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const controller = useRef<AbortController | undefined>(undefined);
  const body = useRef<HTMLDivElement>(null);
  const setup = useRef<HTMLFormElement>(null);
  const runs = useRef<HTMLHeadingElement>(null);
  function jump(target: HTMLElement | null) {
    target?.focus({preventScroll:true});
    target?.scrollIntoView({block:'start'});
  }
  // Open the linked workflow once. All workflows and Reload then show the list.
  const linked = useRef(workflow);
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
  function discard() {
    if (dirty && !window.confirm('Discard workflow edits?')) return false;
    setDraft(undefined);
    setDirty(false);
    setPending(undefined);
    setError('');
    return true;
  }
  function begin(d:Definition, proposal?: Proposal) {
    setDraft({id:d.id, version:d.version, fields:proposal?.fields ?? d.fields, plan:proposal?.plan ?? d.plan,
      rationale:proposal?.rationale ?? '', evidence:proposal?.evidence, expected:proposal?.digest});
    setMessage('');
    body.current?.scrollTo(0,0);
  }
  function updateDraft(change: ({action:'propose'} & Revision) | {action:'dismiss';id:string;version:number;expected:string}) {
    void perform(async signal => {
      const {proposals} = await workflowRequest<{proposals:Proposal[]}>(spaceId, change, signal);
      if (signal.aborted) return;
      setDirty(false);
      setDraft(undefined);
      setDrafts(proposals);
      setReviewed(n => n + 1);
      setMessage(change.action === 'dismiss' ? 'Draft dismissed.' : 'Draft saved. Published workflow unchanged.');
    });
  }
  function load(fromTask = false) {
    if (!discard()) return;
    setSelected(undefined);
    setPage(undefined);
    setDrafts(undefined);
    setEditing(fromTask);
    setInputs({});
    void perform(async signal => {
      const data = await workflowRequest<Catalog>(spaceId, {action:'catalog'}, signal);
      if (signal.aborted) return;
      setCatalog(data);
      if (fromTask) choose(data.items.find(d => !d.retired && !d.reviewer && d.spaceId === spaceId && d.sourceId === source?.id));
      else if (linked.current) {
        const found = data.items.find(d => d.id === linked.current);
        linked.current = undefined;
        if (!found) throw Error('This workflow is unavailable in the linked space.');
        inspect(found);
      }
    });
  }
  useEffect(() => {
    if (!subject) load(!!source);
    return () => controller.current?.abort();
  }, [spaceId, source?.id]);

  function choose(d?: Definition) {
    setSelected(d);
    setRequired(d?.fields ?? []);
    setIncludes(d?.includes.map(ref => ref.id) ?? []);
  }
  function inspect(d: Definition) {
    choose(d);
    setInputs(d.reviewer ? {repo:d.reviewer.repo} : {});
    setEditing(false);
    setDrafts(undefined);
    // Runs, versions and patterns page separately. Editing needs only the draft.
    if (d.spaceId === spaceId && !d.retired) void perform(async signal => {
      const result = await workflowRequest<VersionPage>(spaceId, {action:'versions', id:d.id, limit:1}, signal);
      if (!signal.aborted) setDrafts(result.proposals ?? []);
    });
  }
  function visit(next: Page) {
    controller.current?.abort();
    setBusy(false);
    setError('');
    setMessage('');
    setPage(next);
    body.current?.scrollTo(0, 0);
    body.current?.focus({preventScroll:true});
  }
  function openRun(id: string) {
    void perform(async signal => {
      const {run} = await workflowRequest<{run:Run}>(spaceId, {action:'run', id}, signal);
      if (!signal.aborted) close(run.taskId);
    });
  }
  function preview(change: Change) {
    void perform(async signal => {
      const data = await workflowRequest<Preview>(spaceId, change, signal);
      if (!signal.aborted) setPending({change, preview:data});
    });
  }
  function submit() {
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
      setDraft(undefined);
      setDirty(false);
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
  const resume = pending?.preview.resume;
  const confirmText = resume ? (resume.machine ? 'Resume run' : 'Resume review') : pending && confirmLabel[pending.change.action];
  const open = {
    task: close,
    subject: (subject: SubjectRef) => visit({type:'subject', subject}),
    round: (repo: string, round: string) => visit({type:'rounds', repo, round}),
  };
  const proposal = drafts?.[0];
  const mayEdit = local && selected && !selected.retired && drafts;
  const groups = [
    {name:'This space', items:catalog?.items.filter(d => !d.retired && d.spaceId === spaceId)},
    {name:'Inherited', items:catalog?.items.filter(d => !d.retired && d.spaceId !== spaceId)},
    {name:'Retired', items:catalog?.items.filter(d => d.retired)},
  ];
  const others = catalog?.items.filter(d => !d.retired && !d.reviewer && d.id !== selected?.id) ?? [];
  return <div className="workflows workflow-body repeatable" ref={body} tabIndex={-1} data-workflow-dirty={dirty}>
    {message && <p role="status">{message}</p>}
    {error && <><p role="alert">{error}</p><button className="secondary" onClick={() => load(!!source)}>Reload</button></>}
    {busy && <p role="status">Loading…</p>}
    {(editing || selected || pending || page) && <nav className="workflow-nav" aria-label="Workflow navigation">
      <button className="secondary" disabled={busy} onClick={() => load()}>← All workflows</button>
      {page && (page.type === 'subject' || page.round) && repositories.length > 0 && <button onClick={() =>
        visit({type:'rounds', repo:page.type === 'subject' ? page.subject.repo : page.repo})}>On-call rounds</button>}
      {draft && !pending && <button disabled={busy} onClick={discard}>Cancel editing</button>}
      {!page && !draft && !editing && !pending && selected && <>
        {mayEdit && <button disabled={busy} onClick={() => begin(selected,proposal)}>{proposal ? 'Review draft' : 'Edit workflow'}</button>}
        {!selected.retired && <button onClick={() => jump(setup.current)}>Run setup</button>}
        <button onClick={() => jump(runs.current)}>History</button>
      </>}
    </nav>}
    {page ? page.type === 'subject' ?
      <SubjectHistory key={JSON.stringify(page.subject)} space={spaceId} subject={page.subject} open={open} /> :
      <Rounds space={spaceId} repositories={repositories} repo={page.repo} only={page.round} open={open}
        all={repo => visit({type:'rounds',repo})} />
    : pending ? <>
      <h3>Review · {confirmText}</h3>
      {resume && <p role="status"><strong>{resume.machine ? 'Run already open on ' + resume.machine + '.' : 'This review is already open.'}</strong> Resume run {resume.runId.slice(0,8)} on v{resume.version}. No tasks will be created.</p>}
      {pending.change.action === 'retire' && <p>Stop new runs. Existing runs and versions stay available.</p>}
      <p>{pending.preview.notice}</p>
      {pending.change.action === 'save' && pending.preview.previous?.improvement &&
        <p>Check for edits made directly to the saved workflow. This tree will replace those steps.</p>}
      {pending.change.action === 'revise' && pending.preview.previous &&
        <WorkflowDiff before={pending.preview.previous} after={{...pending.change, plan:pending.preview.definition.plan, fields:pending.preview.definition.fields}} />}
      {pending.preview.previous && <PreviousVersion definition={pending.preview.previous} />}
      {pending.change.action === 'start' && <>
        {Object.entries(pending.change.inputs).map(([key,value]) => <p key={key}>{fields[key as Field]} · {value}</p>)}
      </>}
      <DefinitionGraph definition={pending.preview.definition} />
      <footer>
        <button disabled={busy} onClick={() => { setPending(undefined); setError(''); }}>Cancel</button>
        <button className="primary" disabled={busy} onClick={submit}>{confirmText}</button>
      </footer>
    </> : draft && selected ? <>
      <WorkflowEditor draft={draft} definition={selected} fields={fields} busy={busy}
        change={d => {setDirty(true); setDraft(d);}} review={save => {
          const revision = {...draft, rationale:draft.rationale.trim(), evidence:draft.evidence?.map(e => e.trim()).filter(Boolean)};
          if (save) updateDraft({...revision,action:'propose'});
          else preview({...revision,action:'revise'});
        }}/>
      <WorkflowDiff before={selected} after={draft} />
    </> : editing && source && catalog ? <section>
      <h3>Make repeatable · {source.title}</h3>
      <p>Save the current task and its subtasks. The original stays on the board.</p>
      <label>Destination
        <select value={selected?.id ?? ''} onChange={e => choose(catalog.items.find(d => d.id === e.target.value))}>
          <option value="">New workflow</option>
          {groups[0].items?.filter(d => !d.reviewer).map(d => <option key={d.id} value={d.id}>Update {d.plan.title} · v{d.version}</option>)}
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
      {mayEdit && proposal && <section>
        <h3>Draft for v{selected.version + 1}</h3>
        <p>{proposal.rationale}</p>
        <small>Review the draft to compare changes before publishing.</small>
        <button disabled={busy} onClick={() => {
          if (window.confirm('Dismiss this draft and keep the published workflow?'))
            updateDraft({action:'dismiss',id:selected.id,version:selected.version,expected:proposal.digest});
        }}>Dismiss draft</button>
      </section>}
      {local && !selected.retired && <Patterns key={'patterns-' + selected.id + ':' + reviewed} space={spaceId} definition={selected} busy={busy} openRun={openRun} />}
      <DefinitionGraph definition={selected} />
      {local && selected.sourceId && <button disabled={busy} onClick={() => close(selected.sourceId!)}>Open source task</button>}
      {!selected.retired && <form ref={setup} tabIndex={-1} aria-label="Run setup" onSubmit={e => { e.preventDefault(); preview({action:'start', id:selected.id, inputs, resumeAware:true}); }}>
        {selected.fields.map(f => <label key={f}>{fields[f]}
          <input required placeholder={hints[f]} readOnly={f === 'repo' && !!selected.reviewer} value={inputs[f] ?? ''} onChange={e => setInputs({...inputs,[f]:e.target.value})} />
        </label>)}
        <button className="primary" disabled={busy}>Preview run</button>
      </form>}
      <RunHistory key={'runs-' + selected.id} heading={runs} space={spaceId} definition={selected} busy={busy}
        openTask={close} openRound={(repo,round) => visit({type:'rounds',repo,round})}
        update={mayEdit && !proposal ? run => preview({action:'save',id:selected.id,taskId:run.taskId,
          fields:selected.fields,includes:[]}) : undefined} />
      <VersionHistory key={'versions-' + selected.id} space={spaceId} id={selected.id} />
      {!selected.retired && <button className="secondary" disabled={busy} onClick={() => preview({
        action:local ? 'retire' : 'copy',id:selected.id})}>{local ? 'Preview retirement' : 'Preview local copy'}</button>}
    </> : catalog && <>
      {!!repositories.length && <button className="workflow-row rounds-entry" disabled={busy} onClick={() =>
        visit({type:'rounds', repo:repositories.includes('expo/expo') ? 'expo/expo' : repositories[0].toLowerCase()})}>
        <b>On-call rounds</b><span>Past rounds, decisions and reviews by PR or issue</span>
      </button>}
      <p>Use <b>Make repeatable</b> in a task’s ••• menu to save its tree. Each run creates fresh tasks.</p>
      {groups.map(({name,items}) => items?.length ? <div key={name} className="repeat-group">
        <h3>{name}</h3>
        {items.map(d => <button key={d.id} className="workflow-row" disabled={busy} onClick={() => inspect(d)}>
          <b>↻ {d.reviewer ? [d.reviewer.repo, d.reviewer.role, d.reviewer.context].join(' · ') : d.plan.title}</b><span>{d.spaceTitle} · v{d.version}</span>
        </button>)}
      </div> : null)}
    </>}
  </div>;
}
