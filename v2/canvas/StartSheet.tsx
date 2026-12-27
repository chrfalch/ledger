import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { Attempt, Sheet } from '../core/dispatch.js';
import { refusal } from '../core/dispatch-text.js';
import type { Dispatcher } from '../server/dispatch.js';
import { Ago } from './Ago';
import { startStep } from './api';
import { Icon } from './icons';
import './start-sheet.css';

type Targets = { repositories: string[]; machines: Dispatcher[]; suggested: Record<string, string>; now: number };
type Opened = Sheet & { targets: Targets };

const waitSaving = 'Wait until the note is saved.';
const notSaved = 'The note is not saved. Retry, or change it back.';

const id = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');

/**
 * The Start sheet of LLP 0023: the machine, what it will use, the base, the
 * prompt with the operator's note, and the warnings. Only its Start button
 * dispatches. Closing it without Start drops the request that opening made.
 * @ref LLP 0026#the-start-sheet
 */
export function StartSheet({ space, task, title, close, started }: {
  space: string; task: string; title: string;
  close: () => void;
  started: (attempt: Attempt) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [sheet] = useState(id);
  const [opened, setOpened] = useState<Opened>();
  const [problem, setProblem] = useState<string>();
  const [repository, setRepository] = useState<string>();
  const [machine, setMachine] = useState<string>();
  const [adapter, setAdapter] = useState<string>();
  const [provider, setProvider] = useState<string>();
  const [model, setModel] = useState<string>();
  const [mode, setMode] = useState<string>();
  const [base, setBase] = useState<string>();
  const [note, setNote] = useState('');
  const [saving, setSaving] = useState(false);
  // Why the last note save failed. Start is refused until a save gets through.
  const [unsaved, setUnsaved] = useState<string>();
  const [retries, setRetries] = useState(0);
  const [confirmed, setConfirmed] = useState<string[]>([]);
  const [pressing, setPressing] = useState(false);
  const [refused, setRefused] = useState<string>();
  const [ask, setAsk] = useState<string>();
  const action = useRef<string>(undefined);
  const done = useRef(false);
  // A start request is out. A second press must not send another.
  const busy = useRef(false);
  // One note save at a time. Typing during a save waits for its answer.
  const sending = useRef(false);
  // What the box shows now, and the sheet as last known, for a save's answer.
  const latest = useRef(note);
  latest.current = note;
  const known = useRef(opened);
  known.current = opened;
  // Bumped when a save gets through, so the box is checked against it again.
  const [round, setRound] = useState(0);
  const noteBox = useRef<HTMLTextAreaElement>(null);

  useLayoutEffect(() => {
    dialog.current!.showModal();
    return () => dialog.current?.close();
  }, []);

  useEffect(() => {
    void startStep<Opened>(space, task, { step: 'open', sheet }).then(reply => {
      if (!reply.ok) return setProblem(refusal(reply.check, reply.error));
      action.current = reply.data.action;
      setOpened(reply.data);
      setNote(reply.data.prompt.note);
      const repo = reply.data.targets.repositories[0];
      setRepository(repo);
      if (repo) setMachine(reply.data.targets.suggested[repo]);
    }, () => setProblem('Could not open the Start sheet. Try again.'));
  }, []);

  function cancel() {
    if (done.current) return;
    done.current = true;
    // Drops the request that opening made, unless a Start used it.
    if (action.current) void startStep(space, task, { step: 'close', sheet, action: action.current }, true).catch(() => undefined);
    close();
  }

  // The note is part 4 of the prompt. Each edit is a new prompt revision.
  useEffect(() => {
    if (!opened) return;
    if (sending.current) return;
    // Changed back before the save went out: nothing is left to save.
    if (note === opened.prompt.note) {
      setSaving(false);
      setUnsaved(undefined);
      return;
    }
    setSaving(true);
    setUnsaved(undefined);
    const timer = window.setTimeout(() => void save(), 500);
    return () => clearTimeout(timer);
  }, [note, !!opened, round, retries]);

  // A note message is about the note as it was. It goes when that changes.
  useEffect(() => setAsk(old => old === waitSaving || old === notSaved ? undefined : old), [note, saving, unsaved, opened?.prompt.note]);

  async function save() {
    const sheetNow = known.current;
    if (!sheetNow || sending.current) return;
    sending.current = true;
    const text = latest.current;
    const reply = await startStep<Sheet>(space, task, { step: 'note', sheet, action: sheetNow.action, revision: sheetNow.prompt.revision, note: text })
      .catch(() => ({ ok: false as const, error: 'Could not save the note.' }));
    if (reply.ok) {
      sending.current = false;
      setOpened(old => old && { ...old, ...reply.data });
      setRound(n => n + 1);
      return;
    }
    // The host may have saved it and only the answer was lost. Ask it what it
    // has now, so the next save and Start use its latest revision.
    const fresh = await startStep<Opened>(space, task, { step: 'open', sheet }).catch(() => undefined);
    let saved = sheetNow.prompt.note;
    if (fresh?.ok) {
      action.current = fresh.data.action;
      setOpened(old => old && { ...old, ...fresh.data });
      saved = fresh.data.prompt.note;
    }
    sending.current = false;
    setSaving(false);
    // The box may have been changed back meanwhile: then nothing is unsaved.
    setUnsaved(latest.current === saved ? undefined : 'Not saved. ' + reply.error.replace(/\.?$/, '.'));
    if (latest.current !== text && latest.current !== saved) setRound(n => n + 1);
  }

  const repos = opened?.targets.repositories ?? [];
  const machines = useMemo(() => {
    const list = (opened?.targets.machines ?? []).filter(d => d.repositories.some(r => r.repository === repository));
    const suggestion = repository && opened?.targets.suggested[repository];
    return [...list.filter(d => d.installation === suggestion), ...list.filter(d => d.installation !== suggestion)];
  }, [opened, repository]);
  const chosen = machines.find(d => d.installation === machine);
  const adapters = chosen?.adapters ?? [];
  const using = adapters.find(a => a.adapter === adapter) ?? adapters[0];
  const providing = using?.providers.find(p => p.provider === provider) ?? using?.providers[0];
  const modeled = providing?.models.includes(model ?? '') ? model : providing?.models[0];
  // The default mode is the narrowest, which the dispatcher lists first.
  const moded = using?.modes.find(m => m.mode === mode) ?? using?.modes[0];
  const branch = base ?? chosen?.repositories.find(r => r.repository === repository)?.defaultBranch ?? 'main';
  const warnings = opened?.warnings ?? [];

  async function press() {
    if (!opened || busy.current) return;
    setRefused(undefined);
    if (!repository) return setAsk('This space has no repository. Add one in the space settings first.');
    if (!chosen) return setAsk('Choose a machine first.');
    if (!using || !providing || !modeled || !moded) return setAsk('Choose what the machine will use.');
    if (!branch.trim()) return setAsk('Name the base branch.');
    if (warnings.some(w => !confirmed.includes(w.key))) return setAsk('Confirm each warning first.');
    if (saving) return setAsk(waitSaving);
    // The agent gets the saved prompt, so the box must show what was saved.
    if (note !== opened.prompt.note) return setAsk(notSaved);
    setAsk(undefined);
    busy.current = true;
    setPressing(true);
    const reply = await startStep<Attempt>(space, task, { step: 'start', sheet, action: opened.action, prompt: opened.prompt.revision, press: id(),
      choice: { installation: chosen.installation, repository, base: branch.trim(), adapter: using.adapter, provider: providing.provider,
        model: modeled, mode: moded.mode }, confirmations: confirmed })
      .catch(() => ({ ok: false as const, error: 'The canvas host did not answer. Nothing is known to have started; look at Run & details before trying again.' }));
    busy.current = false;
    setPressing(false);
    if (!reply.ok) return setRefused('check' in reply ? refusal(reply.check, reply.error) : reply.error);
    done.current = true;
    started(reply.data);
  }

  return <dialog ref={dialog} className="start-sheet" aria-labelledby="start-heading"
    onCancel={event => { event.preventDefault(); cancel(); }}
    onClick={event => { if (event.target === dialog.current) cancel(); }}>
    <form method="dialog" onSubmit={event => { event.preventDefault(); void press(); }}>
      <header>
        <h2 id="start-heading">Start an agent</h2>
        <p className="start-task">{title}</p>
        <button type="button" aria-label="Close" title="Close" onClick={cancel}><Icon name="close" /></button>
      </header>
      <div className="start-body">
        {problem && <p className="start-refused" role="alert">{problem}</p>}
        {!opened && !problem && <p role="status">Opening…</p>}
        {opened && <>
          <fieldset className="start-step">
            <legend>1 · Machine</legend>
            {repos.length > 1 && <label className="start-field">Repository
              <select value={repository} onChange={event => { setRepository(event.target.value); setMachine(opened.targets.suggested[event.target.value]); }}>
                {repos.map(r => <option key={r}>{r}</option>)}
              </select></label>}
            {!repos.length ? <p className="start-empty">This space has no repository, so no machine can start work for it.
              Add a repository in the space settings.</p> :
              !machines.length ? <p className="start-empty">No machine can start this now. Ledger lists a machine when its dispatcher
                reached the canvas host in the last 2 minutes and serves {repository}. None has.</p> :
              <ul className="start-machines">{machines.map(d => <li key={d.installation}>
                <label><input type="radio" name="machine" value={d.installation} checked={machine === d.installation}
                  onChange={() => { setMachine(d.installation); setAdapter(undefined); setProvider(undefined); setModel(undefined); setMode(undefined); setBase(undefined); }} />
                  <span>{d.name}{opened.targets.suggested[repository!] === d.installation && <span className="chip start-suggested">Suggested</span>}</span>
                  <small>Last contact <Ago at={d.reachedAt} /></small></label>
              </li>)}</ul>}
            {machines.length > 0 && !machine && <p className="start-hint">No machine is suggested. Choose one.</p>}
          </fieldset>
          <fieldset className="start-step" disabled={!chosen}>
            <legend>2 · What it will use</legend>
            {!chosen ? <p className="start-hint">Choose a machine to see what it offers.</p> : <>
              <div className="start-row">
                <label className="start-field">Adapter<select value={using?.adapter} onChange={event => { setAdapter(event.target.value); setMode(undefined); }}>
                  {adapters.map(a => <option key={a.adapter}>{a.adapter}</option>)}</select></label>
                <label className="start-field">Provider<select value={providing?.provider} onChange={event => setProvider(event.target.value)}>
                  {using?.providers.map(p => <option key={p.provider}>{p.provider}</option>)}</select></label>
                <label className="start-field">Model<select value={modeled} onChange={event => setModel(event.target.value)}>
                  {providing?.models.map(m => <option key={m}>{m}</option>)}</select></label>
              </div>
              <div className="start-modes" role="radiogroup" aria-label="Runtime mode">
                {using?.modes.map((m, i) => <label key={m.mode}><input type="radio" name="mode" checked={moded?.mode === m.mode} onChange={() => setMode(m.mode)} />
                  <span><b>{m.mode}</b>{i === 0 && ' · narrowest'}<small>{m.allows}</small></span></label>)}
              </div>
            </>}
          </fieldset>
          <fieldset className="start-step" disabled={!chosen}>
            <legend>3 · Base</legend>
            <label className="start-field">Branch for the new worktree<input value={branch} onChange={event => setBase(event.target.value)} maxLength={200} /></label>
          </fieldset>
          <fieldset className="start-step">
            <legend>4 · Prompt</legend>
            <label className="start-field">Your note<textarea ref={noteBox} rows={3} value={note} maxLength={4000} onChange={event => setNote(event.target.value)}
              placeholder="Optional. The agent reads it before the task." /></label>
            {unsaved && !saving && <div className="field-conflict start-note-problem" role="alert">
              <strong>{unsaved}</strong>
              <div><button type="button" className="secondary" onClick={() => { setAsk(undefined); setRetries(n => n + 1); noteBox.current?.focus(); }}>Retry</button></div>
            </div>}
            <details className="start-prompt">
              <summary>The whole prompt · revision {opened.prompt.revision}{saving ? ' · saving…' : ''}</summary>
              <pre>{opened.prompt.text}</pre>
            </details>
            {opened.prompt.tooLong && <p className="start-refused">The prompt is longer than 16 KiB. Shorten the note.</p>}
          </fieldset>
          {(warnings.length > 0 || opened.refusals.length > 0) && <fieldset className="start-step">
            <legend>5 · Warnings</legend>
            {opened.refusals.map(text => <p key={text} className="start-refused">{text}. Start will be refused.</p>)}
            {warnings.map(w => <label key={w.key} className="start-warning"><input type="checkbox" checked={confirmed.includes(w.key)}
              onChange={event => setConfirmed(old => event.target.checked ? [...old, w.key] : old.filter(k => k !== w.key))} />{w.text}</label>)}
          </fieldset>}
        </>}
      </div>
      <footer>
        {refused && <p role="alert" className="start-refused start-result">{refused}</p>}
        <p role="status" className="start-status">{ask ?? ''}</p>
        <button type="button" className="secondary" onClick={cancel}>Cancel</button>
        <button type="submit" className="primary" disabled={!opened || pressing}>{pressing ? 'Starting…' : 'Start'}</button>
      </footer>
    </form>
  </dialog>;
}
