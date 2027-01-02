import { useEffect, useState, type ReactNode } from 'react';
import { findSubjects, subjectName, subjectUrl, type SubjectRef } from '../search/reference.js';
import type { Run, RunSummary } from '../procedures/types.js';
import { Ago, AgoText } from './Ago';
import { workflowRequest } from './api';
import { usePages, type Round, type RoundEvent, type RoundPage, type RunPage } from './history';
import './rounds.css';

type Open = { task: (id: string) => void; subject: (subject: SubjectRef) => void; round: (repo: string, id: string) => void };
const plural = (count: number, one: string) => count + ' ' + one + (count === 1 ? '' : 's');

export function Pager({ list, label }: {
  list: { busy: boolean; error?: string; next?: string; more: () => void; restart: () => void }; label: string;
}) {
  if (list.error) return <div className="history-pager">
    <p role="alert">{list.error}</p>
    <button className="secondary" onClick={list.restart}>Reload {label}</button>
  </div>;
  if (list.busy) return <p role="status">Loading {label}…</p>;
  return list.next ? <button className="secondary" onClick={list.more}>Show older {label}</button> : null;
}

function RunDetails({ space, run }: { space: string; run: RunSummary }) {
  const [report, setReport] = useState<string>();
  const [inputs, setInputs] = useState<Run['inputs']>();
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    workflowRequest<{ run: Run; report?: { note:string } }>(space, { action: 'run', id: run.runId }, controller.signal)
      .then(data => { setInputs(data.run.inputs); setReport(data.report?.note); }, e => {
        if (!controller.signal.aborted) setError(e instanceof Error ? e.message : 'Could not load this run.');
      });
    return () => controller.abort();
  }, [space, run.runId]);
  return <>
    {run.head && <p>Head <code>{run.head}</code></p>}
    {error ? <p role="alert">{error}</p> : !inputs ? <p role="status">Loading run…</p> :
      Object.entries(inputs).filter(([key]) => key !== 'head' || !run.head).map(([key, value]) => <p key={key}>{key} · {value}</p>)}
    <p>Started <Ago at={run.startedAt} /> · last activity <Ago at={run.updatedAt} /></p>
    {report && <p>Latest report · {report}</p>}
    <p>Run <code>{run.runId}</code></p>
  </>;
}

export function RunRow({ space, run, openTask, openRound, disabled, children }: {
  space: string; run: RunSummary; openTask: (id: string) => void;
  openRound?: (repo: string, id: string) => void; disabled?: boolean; children?: ReactNode;
}) {
  const [details, setDetails] = useState(false);
  const { repo, number, roundId } = run;
  const removed = run.stage === 'Removed';
  return <section className="run-row" data-run={run.runId} data-terminal={run.terminal}>
    <button className="workflow-row" disabled={disabled || removed} onClick={() => openTask(run.taskId)}>
      <b>{run.title}</b>
      <span>{[run.machine, run.stage + (run.superseded ? ' · Superseded' : ''), run.head?.slice(0, 8), 'v' + run.version]
        .filter(Boolean).join(' · ')} · last activity <AgoText at={Date.parse(run.updatedAt)} /></span>
    </button>
    {run.unverified && <p>Older run. Its repository identity is not verified.</p>}
    {removed && <p>The task is no longer in this space.</p>}
    <div className="run-actions">
      <details onToggle={e => { if (e.currentTarget.open) setDetails(true); }}>
        <summary>Run details</summary>
        {details && <RunDetails space={space} run={run} />}
      </details>
      {roundId && repo && openRound && <button onClick={() => openRound(repo, roundId)}>Open round</button>}
      {!roundId && number !== undefined && <small>Started outside a round</small>}
      {children}
    </div>
  </section>;
}

const eventNames: Record<string, string> = {
  import: 'Round imported', open: 'Round opened', discover: 'Found', offer: 'Offered', add: 'Added to the board', link: 'Linked',
  skip: 'Later', setup: 'Review set up', adopt: 'Existing review adopted', workflow: 'Review started', start: 'Review started', resume: 'Review resumed',
  done: 'Decided', handoff: 'Handed over', park: 'Parked', carry: 'Carried forward',
  cancel: 'Round cancelled', finish: 'Round finished',
};
const answers: Record<string, string> = { post: 'Yes to posting the review', bot: 'Review bot first', close: 'Yes to closing' };
function eventName({ kind, outcome }: Pick<RoundEvent, 'kind' | 'outcome'>) {
  if (kind === 'done' && outcome === 'handoff') return eventNames.handoff;
  if (kind === 'setup' && outcome && Object.hasOwn(answers, outcome)) return answers[outcome];
  const plain = kind.replace(/[-_]+/g, ' ');
  const name = Object.hasOwn(eventNames, kind) ? eventNames[kind] : plain[0]?.toUpperCase() + plain.slice(1);
  return outcome ? name + ' · ' + outcome.replace(/[-_]+/g, ' ') : name;
}

function Decisions({ space, repo, round, subject, open }: {
  space: string; repo: string; round: string; subject?: SubjectRef; open: Open;
}) {
  const list = usePages<RoundPage>((cursor, signal) => workflowRequest(space, { action: 'round-history', repo, roundId: round,
    ...(subject?.kind && { [subject.kind]: subject.number }), limit: 20, ...(cursor && { cursor }) }, signal));
  const events = list.pages.flatMap(page => page.events ?? []);
  return <>
    {list.loaded && !events.length && <p>No decisions recorded.</p>}
    <ol className="round-events">{events.map((event, i) => {
      const { number, taskId, head } = event;
      return <li key={i}>
        <span><b>{eventName(event)}</b><small><Ago at={event.at} />{head && <> · <code title={head}>{head.slice(0, 8)}</code></>}</small></span>
        {!!number && !subject && <button aria-label={'History of ' + repo + '#' + number}
          onClick={() => open.subject({ repo, number, ...((event.subjectKind === 'pr' || event.subjectKind === 'issue') && { kind: event.subjectKind }) })}>#{number}</button>}
        {taskId && <button onClick={() => open.task(taskId)}>Open task</button>}
      </li>;
    })}</ol>
    <Pager list={list} label="decisions" />
  </>;
}

const statuses: Record<string, string> = { active: 'In progress', finished: 'Round finished', cancelled: 'Round cancelled' };
function RoundRow({ round, expanded = false, ...props }: {
  space: string; repo: string; round: Round; subject?: SubjectRef; open: Open; expanded?: boolean;
}) {
  const [open, setOpen] = useState(expanded);
  return <details className="round-row" data-round={round.id} open={open} onToggle={e => setOpen(e.currentTarget.open)}>
    <summary><b>{round.importedAt && 'Window ended '}<Ago at={round.startedAt ?? round.until} /></b>
      {round.importedAt && <span>Imported <Ago at={round.importedAt} /></span>}
      <span>{statuses[round.status] ?? round.status} · {plural(round.prs, 'PR')} · {plural(round.issues, 'issue')}
        {!!round.handoffs && <strong> · {plural(round.handoffs, 'review handoff')}</strong>}
        {!!round.issueHandoffs && <strong> · {plural(round.issueHandoffs, 'issue handoff')}</strong>}
        {round.decision && <strong> · {eventName(round.decision)}</strong>}</span>
    </summary>
    {open && <>
      {!!round.handoffs && <p>A finished round is not a verified review. Handed-over reviews keep their own status.</p>}
      <Decisions {...props} round={round.id} />
    </>}
  </details>;
}

function RoundList({ space, repo, subject, only, open }: {
  space: string; repo: string; subject?: SubjectRef; only?: string; open: Open;
}) {
  const list = usePages<RoundPage>((cursor, signal) => workflowRequest(space, { action: 'round-history', repo,
    // One round is a header read. Its decisions page separately below.
    ...(only ? { roundId: only, limit: 1 } : { limit: 20 }),
    ...(subject?.kind && { [subject.kind]: subject.number }), ...(cursor && { cursor }) }, signal));
  const rounds = list.pages.flatMap(page => page.rounds);
  return <>
    {list.loaded && !rounds.length && <p>{only ? 'This round is not available in this space.' :
      subject ? 'No round recorded a decision about it.' : 'No rounds recorded yet. Ask your agent to start an on-call round.'}</p>}
    {rounds.map(round => <RoundRow key={round.id} space={space} repo={repo} round={round} subject={subject} open={open} expanded={!!only} />)}
    {(!only || list.busy || list.error) && <Pager list={list} label="rounds" />}
  </>;
}

function Lookup({ repositories, find }: { repositories: string[]; find: (subject: SubjectRef) => void }) {
  const [text, setText] = useState('');
  const { subjects, unregistered } = findSubjects(text, repositories);
  return <form className="history-lookup" onSubmit={e => { e.preventDefault(); if (subjects.length === 1) find(subjects[0]); }}>
    <label>Find a PR or issue
      <input value={text} autoComplete="off" autoCapitalize="none" spellCheck={false} placeholder="URL, owner/repo#number or #number"
        onChange={e => setText(e.target.value)} />
    </label>
    {subjects.length > 1 ? subjects.map(subject => <button key={subject.repo} type="button" className="secondary"
      onClick={() => find(subject)}>{subjectName(subject)}</button>) :
      <button className="secondary" disabled={!subjects.length}>Show history</button>}
    {unregistered && <p role="status">{unregistered} is not registered in this space.</p>}
  </form>;
}

export function Rounds({ space, repositories, repo, only, open, all }: {
  space: string; repositories: string[]; repo: string; only?: string; open: Open; all: (repo: string) => void;
}) {
  return <>
    <h3>{only ? 'Round' : 'On-call rounds'} · {repo}</h3>
    {!only && <>
      <Lookup repositories={repositories} find={open.subject} />
      {repositories.length > 1 && <label>Repository
        <select value={repo} onChange={e => all(e.target.value)}>
          {repositories.map(name => <option key={name} value={name.toLowerCase()}>{name}</option>)}
        </select>
      </label>}
    </>}
    <RoundList key={repo + ':' + (only ?? '')} space={space} repo={repo} only={only} open={open} />
  </>;
}

function Attempts({ space, subject, open }: { space: string; subject: SubjectRef; open: Open }) {
  const filter = { action: 'history' as const, [subject.kind!]: subjectUrl(subject), limit: 20 };
  // Unfinished work can be older than the first page of attempts.
  const unfinished = usePages<RunPage>((cursor, signal) => workflowRequest(space, { ...filter, open: true, ...(cursor && { cursor }) }, signal));
  const all = usePages<RunPage>((cursor, signal) => workflowRequest(space, { ...filter, ...(cursor && { cursor }) }, signal));
  const runs = new Map([...unfinished.pages, ...all.pages].flatMap(page => page.runs).map(run => [run.runId, run]));
  const newest = [...runs.values()].sort((a, b) =>
    Date.parse(b.startedAt) - Date.parse(a.startedAt) || (a.runId < b.runId ? 1 : -1));
  const active = newest.filter(run => !run.terminal);
  const heads = new Map<string, RunSummary[]>();
  for (const run of newest) if (run.terminal) heads.set(run.head ?? '', [...heads.get(run.head ?? '') ?? [], run]);
  const row = (run: RunSummary) => <RunRow key={run.runId} space={space} run={run} openTask={open.task} openRound={open.round} />;
  return <>
    <h3>Unfinished reviews</h3>
    {unfinished.loaded && all.loaded && !active.length && <p>No unfinished review.</p>}
    {active.map(row)}
    <Pager list={unfinished} label="unfinished reviews" />
    <h3>Earlier attempts</h3>
    {all.loaded && !heads.size && <p>No finished attempts{all.next ? ' in the newest results' : ''}.</p>}
    {[...heads].map(([head, group]) => <div key={head} className="repeat-group">
      <h4>{head ? <>Head <code title={head}>{head.slice(0, 8)}</code></> : 'Head not recorded'}</h4>
      {group.map(row)}
    </div>)}
    <Pager list={all} label="attempts" />
  </>;
}

// A bare number can be a PR or an issue. Ask for both rather than guess.
async function resolveKind(space: string, { repo, number }: SubjectRef, signal: AbortSignal) {
  const found = await Promise.all((['pr', 'issue'] as const).map(async kind => {
    const [{ runs }, { rounds }] = await Promise.all([
      workflowRequest<RunPage>(space, { action: 'history', [kind]: subjectUrl({ repo, number, kind }), limit: 1 }, signal),
      workflowRequest<RoundPage>(space, { action: 'round-history', repo, [kind]: number, limit: 1 }, signal),
    ]);
    return runs.length || rounds.length ? kind : undefined;
  }));
  return found.find(kind => kind);
}

export function SubjectHistory({ space, subject, open }: { space: string; subject: SubjectRef; open: Open }) {
  const [kind, setKind] = useState<SubjectRef['kind'] | null>(subject.kind ?? null);
  const [error, setError] = useState('');
  const [attempt, retry] = useState(0);
  useEffect(() => {
    if (subject.kind) return;
    const controller = new AbortController();
    setError('');
    resolveKind(space, subject, controller.signal).then(setKind, e => {
      if (!controller.signal.aborted) setError(e instanceof Error ? e.message : 'Could not load history.');
    });
    return () => controller.abort();
  }, [attempt]);
  const known = kind ? { ...subject, kind } : undefined;
  return <>
    <h3>{kind === 'pr' ? 'PR ' : kind === 'issue' ? 'Issue ' : ''}{subjectName(subject)}</h3>
    <a href={subjectUrl(known ?? subject)} target="_blank" rel="noopener noreferrer">Open on GitHub</a>
    {error ? <><p role="alert">{error}</p><button className="secondary" onClick={() => retry(attempt + 1)}>Reload history</button></> :
      kind === null ? <p role="status">Loading history…</p> :
      known ? <>
        <Attempts space={space} subject={known} open={open} />
        <h3>Rounds</h3>
        <RoundList space={space} repo={subject.repo} subject={known} open={open} />
      </> : <p>No recorded reviews or round decisions in this space.</p>}
  </>;
}
