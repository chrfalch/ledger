import { useEffect, useRef, useState } from 'react';
import { Rejected, workflowRequest } from './api';
import { keep, recover } from './drafts';
import { WorkflowDiff, WorkflowEditor } from './WorkflowEditor';
import { draftOf, draftStanding, onTop, outline, tidy, unchanged } from './workflowText';
import type { Revision, Proposal, Binding, Catalog, Change, Definition, Field, Preview, Run, RunSummary } from '../procedures/types.js';
import type { SubjectRef } from '../search/reference.js';
import { Icon } from './icons';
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
// What the server says about a plan, for someone who did not write the server.
const plain: Record<string, string> = {
  'Invalid workflow plan': 'Ledger cannot use this plan. Look for steps that wait for each other, or text that is very long.',
  'No workflow changes': 'Nothing is different from the published version yet.',
};
const isStale = (error: unknown) => error instanceof Rejected && /^Workflow (draft )?changed/.test(error.message);
/** Edits that are not in Ledger yet, by workflow. */
type Edits = Record<string, Revision>;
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

const nameOf = (d: Definition) => d.reviewer ? [d.reviewer.repo, d.reviewer.role, d.reviewer.context].join(' · ') : d.plan.title;
/** Enough to know which workflow this is, without opening it. */
function WorkflowRow({ definition: d, unsaved, disabled, open }: { definition: Definition; unsaved: boolean; disabled: boolean; open: () => void }) {
  const steps = outline(d.plan).size - 1;
  const goal = d.plan.description?.goal.split('\n')[0] || (d.reviewer ? d.plan.title : '');
  return <button className="workflow-row" disabled={disabled} onClick={open}>
    <b>↻ {nameOf(d)}</b>{goal && <span className="workflow-goal-line">{goal}</span>}
    <span>{[!steps ? 'one task' : steps === 1 ? '1 step' : steps + ' steps', d.fields.length && 'asks for ' + d.fields.map(f => fields[f]).join(', '), d.spaceTitle, 'v' + d.version].filter(Boolean).join(' · ')}</span>
    {unsaved && <span className="workflow-unsaved">Edits not saved yet</span>}
  </button>;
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
  const [edits, setEdits] = useState<Edits>({});
  const latestEdits = useRef<Edits>({});
  // This browser refused to keep them, so closing this page would lose them.
  const [atRisk, setAtRisk] = useState(false);
  // Someone else saved a draft or a version meanwhile.
  const [clash, setClash] = useState<{ definition: Definition; proposal?: Proposal }>();
  const [query, setQuery] = useState('');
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

  async function perform(fn: (signal: AbortSignal) => Promise<void>, /** The same request can be sent again. */ repeatable = false) {
    controller.current?.abort();
    const {signal} = controller.current = new AbortController();
    setBusy(true);
    setError('');
    setMessage('');
    try { await fn(signal); }
    catch (e) {
      const reason = e instanceof Error ? e.message : 'Could not load workflows.';
      if (!signal.aborted) setError(plain[reason] ?? (!(e instanceof Rejected) && repeatable ? `Not confirmed. ${reason.replace(/\.?$/, '.')} Try again. It will not be done twice.` : reason));
    }
    finally {
      if (!signal.aborted) {
        setBusy(false);
        body.current?.scrollTo(0, 0);
      }
    }
  }
  function setKept(next: Edits) {
    latestEdits.current = next;
    setEdits(next);
    setAtRisk(!keep('workflow-edits', Object.keys(next).length ? next : undefined));
  }
  const forget = (id: string) => { const { [id]: _, ...rest } = latestEdits.current; setKept(rest); };
  useEffect(() => {
    // Also what a closed tab left behind.
    void recover<Edits>('workflow-edits', found => {
      const { current } = latestEdits;
      if (Object.keys(found).some(id => id in current)) return false;
      setKept({ ...found, ...current });
      return true;
    });
  }, []);
  function leave() {
    if (atRisk && !window.confirm('Leave? This browser cannot keep your edits.')) return false;
    setDraft(undefined);
    setClash(undefined);
    setPending(undefined);
    setError('');
    return true;
  }
  /** Opens the edits of this browser, or the draft or version that Ledger has. */
  function begin(definition: Definition, proposal?: Proposal) {
    const mine = latestEdits.current[definition.id];
    const state = mine && draftStanding(mine, definition, proposal);
    setMessage(state === 'saved' ? 'Your edits are already in the saved draft.' : state === 'published' ? 'Your edits are already published.' : '');
    if (state === 'conflict') setClash({ definition, proposal });
    else if (state && state !== 'ready') forget(definition.id);
    setDraft(state === 'ready' || state === 'conflict' ? mine : draftOf(definition, proposal));
    body.current?.scrollTo(0, 0);
    requestAnimationFrame(() => body.current?.querySelector<HTMLElement>('.workflow-editor h3, .field-conflict')?.focus({ preventScroll: true }));
  }
  function write(next: Revision) {
    setDraft(next);
    // Back at the published version there is nothing to keep.
    if (selected && !next.expected && !next.rationale && !next.evidence && unchanged(next, selected)) forget(next.id);
    else setKept({ ...latestEdits.current, [next.id]: next });
  }
  async function latest(id: string, signal: AbortSignal) {
    const { versions, proposals } = await workflowRequest<VersionPage>(spaceId, { action: 'versions', id, limit: 1 }, signal);
    return { definition: versions[0], proposal: proposals?.[0] };
  }
  /** Reads first, so that a repeat never saves twice and newer work is never replaced. */
  function saveDraft(revision: Revision) {
    void perform(async signal => {
      for (let left = 2; ; left--) {
        const { definition, proposal } = await latest(revision.id, signal);
        if (signal.aborted) return;
        const state = draftStanding(revision, definition, proposal);
        if (state === 'conflict') { setSelected(definition); return setClash({ definition, proposal }); }
        let proposals = proposal ? [proposal] : [];
        try { if (state === 'ready') ({ proposals } = await workflowRequest<{ proposals: Proposal[] }>(spaceId, { action: 'propose', ...revision }, signal)); }
        catch (e) { if (isStale(e) && left) continue; throw e; }
        if (signal.aborted) return;
        forget(revision.id);
        setSelected(definition);
        setDraft(undefined);
        setDrafts(proposals);
        setReviewed(n => n + 1);
        return setMessage(state === 'published' ? 'Already published.' : 'Draft saved. Runs still use the published version.');
      }
    }, true);
  }
  function dismiss({ id, version }: Definition, { digest }: Proposal) {
    void perform(async signal => {
      const { proposals } = await workflowRequest<{ proposals: Proposal[] }>(spaceId, { action: 'dismiss', id, version, expected: digest }, signal);
      if (signal.aborted) return;
      setDrafts(proposals);
      setReviewed(n => n + 1);
      setMessage('Draft dismissed. The published version is the same.');
    });
  }
  function load(fromTask = false) {
    if (!leave()) return;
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
      try {
        const data = await workflowRequest<Preview>(spaceId, change, signal);
        if (!signal.aborted) setPending({change, preview:data});
      } catch (e) { if (change.action !== 'revise' || !isStale(e)) throw e; await clashed(change, signal); }
    });
  }
  /** Back to the edits, next to what someone else did. */
  async function clashed(revision: Revision, signal: AbortSignal) {
    const now = await latest(revision.id, signal);
    if (signal.aborted) return;
    setPending(undefined);
    setSelected(now.definition);
    setDrafts(now.proposal ? [now.proposal] : []);
    setClash(now);
  }
  function submit() {
    if (!pending) return;
    void perform(async signal => {
      const { change, preview: { digest } } = pending;
      let done: { definition: Definition; run?: Run };
      // The receipt of this digest makes a second try after a lost reply harmless.
      try { done = await workflowRequest(spaceId, { ...change, confirm: digest }, signal); }
      catch (e) { if (change.action !== 'revise' || !isStale(e)) throw e; return clashed(change, signal); }
      if (signal.aborted) return;
      const { definition, run } = done;
      if (change.action === 'revise') forget(change.id);
      setPending(undefined);
      if (run) {
        close(run.taskId);
        return;
      }
      setDraft(undefined);
      changed();
      setEditing(false);
      setSelected(undefined);
      setCatalog(undefined);
      // It is saved by now, whatever happens to the list.
      const data = await workflowRequest<Catalog>(spaceId, {action:'catalog'}, signal).catch(() => { throw new Rejected(definition.plan.title + ' is saved, but the list could not be read now.'); });
      if (signal.aborted) return;
      setCatalog(data);
      setMessage(definition.plan.title + (definition.retired ? ' retired.' : ' saved · v' + definition.version));
    }, true);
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
  const words = query.trim().toLowerCase();
  const found = catalog?.items.filter(d => (nameOf(d) + ' ' + d.plan.title + ' ' + (d.plan.description?.goal ?? '') + ' ' + d.spaceTitle).toLowerCase().includes(words)) ?? [];
  const groups = [
    {name:'This space', about:'You can edit these here.', items:found.filter(d => !d.retired && d.spaceId === spaceId)},
    {name:'From spaces above', about:'You can run these here. To change one, make a local copy or open its space.', items:found.filter(d => !d.retired && d.spaceId !== spaceId)},
    {name:'Retired', about:'Nobody can start these. Their runs stay.', items:found.filter(d => d.retired)},
  ];
  const others = catalog?.items.filter(d => !d.retired && !d.reviewer && d.id !== selected?.id) ?? [];
  return <div className="workflows workflow-body repeatable" ref={body} tabIndex={-1} data-workflow-dirty={atRisk}>
    {message && <p role="status">{message}</p>}
    {error && <><p role="alert">{error}</p>{draft || pending ? <p>Your edits are still here.</p> : <button className="secondary" onClick={() => load(!!source)}>Reload</button>}</>}
    {busy && <p role="status">Loading…</p>}
    {(editing || selected || pending || page) && <nav className="workflow-nav" aria-label="Workflow navigation">
      <button className="secondary" disabled={busy} onClick={() => load()}>← All workflows</button>
      {page && (page.type === 'subject' || page.round) && repositories.length > 0 && <button onClick={() =>
        visit({type:'rounds', repo:page.type === 'subject' ? page.subject.repo : page.repo})}>On-call rounds</button>}
      {draft && !pending && <>
        <button disabled={busy} onClick={leave}>Stop editing</button>
        {selected && edits[selected.id] && <button className="danger" disabled={busy} onClick={() => {
          if (!window.confirm('Discard your edits? The saved draft and the published version stay.')) return;
          forget(selected.id);
          leave();
        }}>Discard edits</button>}
      </>}
      {!page && !draft && !editing && !pending && selected && <>
        {mayEdit && <button disabled={busy} onClick={() => begin(selected,proposal)}>{edits[selected.id] ? 'Continue editing' : proposal ? 'Review draft' : 'Edit workflow'}</button>}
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
    </> : draft && selected ? clash ? <div className="field-conflict workflow-clash" role="group" aria-label="This workflow was changed somewhere else" tabIndex={-1}>
      <strong>This workflow was changed somewhere else</strong>
      <p>{clash.proposal ? 'Another draft was saved.' : clash.definition.version > draft.version ? `Version ${clash.definition.version} was published.` : 'The saved draft is gone.'} Nothing of yours is lost. Choose which one to go on with.</p>
      <WorkflowDiff title="Theirs (−) and yours (+)" before={{ ...clash.definition, ...draftOf(clash.definition, clash.proposal), fields: clash.proposal?.fields ?? clash.definition.fields }} after={draft} />
      <div><button className="secondary" disabled={busy} onClick={() => { forget(draft.id); setClash(undefined); setDrafts(clash.proposal ? [clash.proposal] : []); setDraft(draftOf(clash.definition, clash.proposal)); }}>Use theirs</button>
        <button className="secondary" disabled={busy} onClick={() => { setClash(undefined); setDrafts(clash.proposal ? [clash.proposal] : []); write(onTop(draft, clash.definition, clash.proposal)); }}>Keep mine</button></div>
    </div> : <WorkflowEditor key={draft.id} draft={draft} definition={selected} repositories={repositories} fields={fields} busy={busy} change={next => { if (!busy) write(next); }}
      keeping={atRisk ? <b>This browser cannot keep your edits. Save the draft before you leave.</b> : edits[draft.id] ? 'Your edits are kept in this browser. Save the draft to keep them in Ledger.' : proposal ? 'This is the draft that is saved in Ledger.' : 'Nothing is changed yet.'}
      review={save => { const revision = tidy(draft); if (save) saveDraft(revision); else preview({ ...revision, action: 'revise' }); }} />
     : editing && source && catalog ? <section>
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
        <small>Runs still use version {selected.version}. Review the draft to change or publish it.</small>
        <button disabled={busy} onClick={() => {
          if (window.confirm('Dismiss this draft and keep the published workflow?')) dismiss(selected, proposal);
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
        <Icon name="clock" /><span><b>On-call rounds</b>Past rounds, decisions and reviews by PR or issue</span><Icon name="unfold" />
      </button>}
      <p>A workflow is a saved plan with steps. Each run makes fresh tasks from it. To save a plan, use <b>Make repeatable</b> in a task’s ••• menu.</p>
      {(catalog.items.length > 5 || query) && <input type="search" aria-label="Find a workflow" placeholder="Find a workflow…" value={query} onChange={e => setQuery(e.target.value)} />}
      {!found.length && <p role="status">{words ? 'No workflow matches.' : 'There are no workflows here yet.'}</p>}
      {groups.map(({name,about,items}) => items.length ? <div key={name} className="repeat-group">
        <h3>{name}</h3><small>{about}</small>
        {items.map(d => <WorkflowRow key={d.id} definition={d} unsaved={d.id in edits} disabled={busy} open={() => inspect(d)} />)}
      </div> : null)}
    </>}
  </div>;
}
