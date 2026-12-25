import { useEffect, useState } from 'react';
import type { Action, Attempt } from '../core/dispatch.js';
import { eventSaid, failReason, findingsText, flagSaid, notStarted, notStartedRefusal, notStartedStep, type NeedsReason } from '../core/dispatch-text.js';
import { Ago } from './Ago';
import { loadActions, startStep } from './api';

/** Opens Run & details and moves focus to the attempt there. @ref LLP 0026#where-start-appears */
export function showAttempt({ action, number }: { action: string; number: number }) {
  const details = document.querySelector<HTMLDetailsElement>('details[data-details="run"]');
  if (!details) return;
  details.open = true;
  const id = `attempt-${action}-${number}`;
  const started = Date.now();
  (function focus() {
    const element = document.getElementById(id);
    if (element) {
      element.focus({ preventScroll: true });
      element.scrollIntoView({ block: 'nearest' });
    } else if (Date.now() - started < 5000) requestAnimationFrame(focus);
  })();
}

type Named = Action & { attempts: (Attempt & { machine?: string })[] };
const states: Record<Attempt['state'], string> = { dispatched: 'Sent to the machine', claimed: 'Picked up', delivered: 'Started',
  failed: 'Failed', unknown: 'Not known if it started' };

/** Each attempt of a dispatched start, with its receipt and events. @ref LLP 0026#machines-and-run--details */
export function Attempts({ space, task, changed }: { space: string; task: string; changed: () => void }) {
  const [actions, setActions] = useState<Named[]>();
  const [failed, setFailed] = useState(false);
  const [epoch, setEpoch] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    let timer: number;
    async function poll() {
      try {
        const next = await loadActions(space, task, controller.signal);
        setActions(prev => JSON.stringify(prev) === JSON.stringify(next) ? prev : next);
        setFailed(false);
      } catch { if (!controller.signal.aborted) setFailed(true); }
      finally { if (!controller.signal.aborted) timer = window.setTimeout(poll, 5000); }
    }
    void poll();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [space, task, epoch]);
  const attempts = (actions ?? []).flatMap(action => action.attempts.map(attempt => ({ action, attempt }))).reverse();
  if (failed && !actions) return <p className="attempts-note" role="status">Could not load the starts of this task.</p>;
  if (!actions || !attempts.length) return null;
  return <section className="attempts" aria-labelledby="attempts-heading">
    <h4 id="attempts-heading">Starts</h4>
    <ol>{attempts.map(({ action, attempt }) => <AttemptItem key={action.id + attempt.number} action={action} attempt={attempt}
      space={space} task={task} latest={action.attempts.at(-1) === attempt} changed={() => { setEpoch(n => n + 1); changed(); }} />)}</ol>
  </section>;
}

function AttemptItem({ action, attempt: a, space, task, latest, changed }: {
  action: Action; attempt: Attempt & { machine?: string }; space: string; task: string; latest: boolean; changed: () => void;
}) {
  const machine = a.machine ?? a.claimedBy ?? a.installation;
  const on = (name: NeedsReason) => name === 'unknown' ? a.state === 'unknown' : a.flags.some(f => f.name === name && f.ended === undefined);
  const view = { machine, adapter: a.adapter, mode: a.mode, repository: a.repository };
  const lines = a.events.flatMap(e => {
    const said = e.kind === 'kept result' && typeof e.result === 'number'
      ? eventSaid({ ...e, keptAt: a.events.find(x => x.sequence === e.result)?.at }, view, on) : eventSaid(e, view, on);
    return said ? [{ key: (e.sequence ?? e.kind) + ':' + e.at, at: e.at, ...said }] : [];
  });
  for (const flag of a.flags) {
    if (flag.name === 'mode not confirmed') lines.push({ key: 'mode:' + flag.began, at: flag.began, ...flagSaid.mode(a.mode, a.receipt?.mode, on(flag.name)) });
    if (flag.name === 'conflicting results') lines.push({ key: 'conflict:' + flag.began, at: flag.began, ...flagSaid.conflict(machine, on(flag.name)) });
  }
  if (a.candidate) lines.push({ key: 'candidate', at: a.candidate.at, ...flagSaid.candidate(a.candidate.agent, a.state === 'unknown') });
  if (a.arrival) lines.push({ key: 'arrival', at: a.arrival.at, ...flagSaid.arrival(a.arrival.agent) });
  lines.sort((x, y) => x.at - y.at);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  async function send<T>(body: Record<string, unknown>, words = (message: string) => message) {
    setBusy(true);
    const reply = await startStep<T>(space, task, { action: action.id, attempt: a.number, ...body })
      .catch(e => ({ ok: false as const, error: e instanceof Error ? e.message : 'Request failed' }));
    setBusy(false);
    if (!reply.ok) { setError(words(reply.error)); return undefined; }
    setError(undefined);
    changed();
    return reply.data;
  }
  const answer = async (body: Record<string, unknown>) => {
    await send({ step: 'answer', answer: body }, body.kind === 'answered not started' ? message => notStartedRefusal(message, machine) : undefined);
  };
  // "Not started" first asks the machine. @ref LLP 0026#machines-and-run--details
  const ask = async () => (await send<Attempt>({ step: 'lookup' }))?.lookup;
  const done = [...a.events].reverse().find(e => e.kind === 'no arrival done' || e.kind === 'no arrival undone');
  const receipt = a.receipt;
  return <li className="attempt" id={`attempt-${action.id}-${a.number}`} tabIndex={-1} aria-labelledby={`attempt-${action.id}-${a.number}-title`}>
    <h5 id={`attempt-${action.id}-${a.number}-title`}>Attempt {a.number} · {states[a.state]}{a.closed ? ' · closed by a later report' : ''}</h5>
    <dl>
      <dt>Dispatched</dt><dd>By you, <Ago at={a.at} /></dd>
      <dt>Machine</dt><dd>{machine}{a.claimedBy ? ' · picked it up' : ''}</dd>
      <dt>Repository</dt><dd>{a.repository} from <code>{a.base}</code></dd>
      <dt>Adapter</dt><dd>{a.adapter} · {a.provider} · {a.model}</dd>
      <dt>Mode</dt><dd>Asked for {a.mode}{receipt ? receipt.mode ? `, runs in ${receipt.mode}` : ', could not be read' : ''}</dd>
      {a.reason && <><dt>Why it failed</dt><dd>{failReason(a.reason, machine, a.repository)}</dd></>}
      {receipt && <><dt>Receipt</dt><dd>
        {receipt.thread && <>Thread <code>{receipt.thread}</code> </>}{receipt.session && <>Session <code>{receipt.session}</code> </>}
        {receipt.account && <>· {receipt.account} </>}{receipt.log && <>· log <code>{receipt.log}</code> </>}
        {receipt.link && <a href={receipt.link} target="_blank" rel="noreferrer">Open thread</a>}
      </dd></>}
      <dt>Marker</dt><dd><code>#dispatch:{action.id}.{a.number}</code></dd>
    </dl>
    <ul className="attempt-events" aria-label={`Events of attempt ${a.number}`}>
      {lines.map(line => <li key={line.key} data-mark={line.mark}><span>{line.by && <b>{line.by} </b>}{line.text}{line.detail && <small>{line.detail}</small>}</span><Ago at={line.at} /></li>)}
    </ul>
    {a.state === 'unknown' && <Unknown attempt={a} machine={machine} busy={busy} answer={answer} ask={ask} />}
    {on('conflicting results') && <Conflict attempt={a} latest={latest} busy={busy} answer={answer} />}
    {on('mode not confirmed') && <div className="attempt-answer"><p>Asked for {a.mode}. {a.receipt?.mode ? `The agent runs in ${a.receipt.mode}.` : 'The mode could not be read.'}</p>
      <button type="button" disabled={busy} onClick={() => void answer({ kind: 'accepted mode' })}>Accept the mode</button></div>}
    {on('no arrival') && <div className="attempt-answer"><p>No first report from the agent, 10 minutes after the start.</p>
      <button type="button" disabled={busy} onClick={() => void answer({ kind: 'no arrival done' })}>Mark as done</button></div>}
    {!on('no arrival') && a.open && done?.kind === 'no arrival done' && <div className="attempt-answer">
      <button type="button" className="secondary" disabled={busy} onClick={() => void answer({ kind: 'no arrival undone' })}>Undo done</button></div>}
    {error && <p className="attempt-error" role="alert">{error}</p>}
  </li>;
}

type Lookup = Attempt['lookup'];

function Unknown({ attempt: a, machine, busy, answer, ask }: {
  attempt: Attempt; machine: string; busy: boolean; answer: (body: Record<string, unknown>) => Promise<void>; ask: () => Promise<Lookup>;
}) {
  // A report with the marker fills in Started. A question already sent to the machine fills in Not started.
  const [choice, setChoice] = useState<'started' | 'not' | undefined>(a.candidate ? 'started' : a.lookup ? 'not' : undefined);
  const [thread, setThread] = useState('');
  return <form className="attempt-answer" aria-label="Did the agent start?" onSubmit={event => {
    event.preventDefault();
    if (choice === 'started') void answer({ kind: 'answered started', thread: thread.trim() });
  }}>
    <p>{a.candidate ? `${a.candidate.agent} reported with this start's marker. Confirm that it started.` : 'Ledger could not tell whether the agent started.'}</p>
    <label><input type="radio" name={'answer-' + a.number} checked={choice === 'started'} onChange={() => setChoice('started')} /> Started</label>
    {choice === 'started' && <label className="attempt-thread">Thread or session<input value={thread} required maxLength={200}
      onChange={event => setThread(event.target.value)} /></label>}
    <label><input type="radio" name={'answer-' + a.number} checked={choice === 'not'} onChange={() => setChoice('not')} /> {notStarted.label}</label>
    {choice === 'not' && <NotStarted attempt={a} machine={machine} busy={busy} answer={answer} ask={ask} />}
    {choice !== 'not' && <button type="submit" disabled={busy || choice !== 'started' || !thread.trim()}>Record the answer</button>}
  </form>;
}

function NotStarted({ attempt: a, machine, busy, answer, ask }: {
  attempt: Attempt; machine: string; busy: boolean; answer: (body: Record<string, unknown>) => Promise<void>; ask: () => Promise<Lookup>;
}) {
  // The reply to a question this view sent shows until the next load has it.
  const [sent, setSent] = useState<Lookup>();
  const lookup = sent && (!a.lookup || a.lookup.request < sent.request) ? sent : a.lookup;
  const [now, setNow] = useState(() => Date.now());
  const step = notStartedStep(lookup, now);
  useEffect(() => {
    if (step.step !== 'waiting') return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [step.step]);
  // The questions this view sent, and the answer the operator last saw. A
  // newer question from elsewhere makes that answer stale.
  const [mine, setMine] = useState<number[]>([]);
  const [shown, setShown] = useState<number>();
  const [confirmed, setConfirmed] = useState<number>();
  const request = step.step === 'ask' ? undefined : step.request;
  useEffect(() => { if (step.step === 'confirm' || step.step === 'in flight') setShown(step.request); }, [step.step, request]);
  const stale = shown !== undefined && request !== shown && !mine.includes(request!);
  async function send() {
    const next = await ask();
    if (!next) return;
    setSent(next);
    setMine(list => [...list, next.request]);
    setNow(Date.now());
  }
  const again = <button type="button" className="secondary" disabled={busy} onClick={() => void send()}>{busy ? notStarted.asking : notStarted.askAgain}</button>;
  return <div className="attempt-not-started" data-step={step.step} role="group" aria-label={notStarted.label}>
    {stale && <p className="attempt-error" role="alert">{notStarted.stale}</p>}
    {step.step === 'ask' && <>
      <p>{notStarted.ask(machine)}</p>
      <button type="button" disabled={busy} onClick={() => void send()}>{busy ? notStarted.asking : notStarted.askButton(machine)}</button>
    </>}
    {step.step === 'waiting' && <p role="status">{notStarted.waiting(machine)} <Ago at={step.since} /></p>}
    {step.step === 'silent' && <><p role="status">{notStarted.silent(machine)}</p>{again}</>}
    {step.step === 'in flight' && <><p role="alert">{notStarted.inFlight(machine)}</p>{again}</>}
    {step.step === 'confirm' && <>
      <p role="status">{notStarted.answered(machine)} <Ago at={step.at} />. {notStarted.nothing} {notStarted.found}</p>
      <ul className="attempt-findings">{findingsText(step.findings).map(line => <li key={line}>{line}</li>)}</ul>
      <p className="attempt-warning">{notStarted.warning}</p>
      <label><input type="checkbox" checked={confirmed === step.request} onChange={event => setConfirmed(event.target.checked ? step.request : undefined)} /> {notStarted.confirm}</label>
      <button type="button" disabled={busy || confirmed !== step.request}
        onClick={() => void answer({ kind: 'answered not started', confirmed: true, request: step.request })}>{notStarted.record}</button>
    </>}
  </div>;
}

function Conflict({ attempt: a, latest, busy, answer }: { attempt: Attempt; latest: boolean; busy: boolean; answer: (body: Record<string, unknown>) => Promise<void> }) {
  const results = a.events.filter(e => (e.kind === 'result' && e.state !== 'unknown') || e.kind === 'answered started' || e.kind === 'answered not started');
  const [kept, setKept] = useState<number | 'candidate'>();
  const marked = a.candidate;
  return <form className="attempt-answer" aria-label="Keep one result" onSubmit={event => {
    event.preventDefault();
    if (kept !== undefined) void answer({ kind: 'kept result', result: kept });
  }}>
    <p>{latest ? 'Keep the result that is true. The others stay as evidence.' : 'A later attempt exists, so the results stay as evidence. Dismiss this.'}</p>
    {latest && results.map(e => <label key={e.sequence}><input type="radio" name={'kept-' + a.number} checked={kept === e.sequence}
      onChange={() => setKept(e.sequence!)} /> {e.kind === 'result' ? (e.state === 'delivered' ? 'Started' : 'Failed') : e.kind === 'answered started' ? 'You said it started' : 'You said it did not start'}, <Ago at={e.at} /></label>)}
    {latest && marked && <label><input type="radio" name={'kept-' + a.number} checked={kept === 'candidate'} onChange={() => setKept('candidate')} /> {marked.agent}'s report with the marker</label>}
    {latest && <button type="submit" disabled={busy || kept === undefined}>Keep this result</button>}
    <button type="button" className="secondary" disabled={busy} onClick={() => void answer({ kind: 'kept result', dismiss: true })}>Dismiss</button>
  </form>;
}
