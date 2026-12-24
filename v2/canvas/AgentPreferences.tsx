import { useEffect, useRef, useState } from 'react';
import { createPortal, flushSync } from 'react-dom';
import type { Catalog, Scope } from '../procedures/types.js';
import { choiceLabel, choices, clean, differences, instruction, nameFor, originOf, placeKey, plainError, reads, rebase, reverse, scopeOf, standing, wrongName, wrongText,
  type AgentChange, type History, type Kind, type Place } from './agentText';
import { operatorPreferencesRequest, Rejected, workflowRequest } from './api';
import { usePicker, useTexts } from './ChoicePicker';
import type { Menu } from './choices';
import { Icon } from './icons';
import { SavingProblem, SavingStatus, useSaving } from './Saving';
import { Row, useSheet, Value } from './Settings';
import './agent-preferences.css';

type Command = Omit<Parameters<typeof operatorPreferencesRequest>[1], 'repo' | 'guidance' | 'role' | 'context'>;
type Ask = <T>(kind: Kind, command: Command) => Promise<T>;
type Offer = { ticket: string; current: { version: number }; proposed: { version: number }; changes: { key: string; before: string | null; after: string | null; inherited: string | null }[] };
type Shown = Record<Kind, History> & { /** The rules of the repository, for a workflow. */ parent?: History };

/** Text that is being written, with what was there when it was started. */
type Draft = { text: string; name?: string; from?: string; above?: string };
const fresh = '';

function Editor({ draft, taken, locked, write, save, cancel }: {
  draft: Draft; /** For a new rule: the names that are in use. */ taken?: Record<string, string>; locked: boolean;
  write: (draft: Draft) => void; save: (text: string, name?: string) => void; cancel: () => void;
}) {
  const [tried, setTried] = useState(false);
  const box = useRef<HTMLTextAreaElement>(null);
  const { text } = draft;
  const name = taken && (draft.name ?? nameFor(text, taken));
  const badText = wrongText(text);
  const badName = name === undefined ? undefined : wrongName(name, taken!);
  const changed = text !== (draft.from ?? draft.above ?? '');
  // Long text is told at once, the rest when it is saved.
  const problem = (tried || text.length > 400 ? badText : undefined) ?? (tried || draft.name !== undefined ? badName : undefined);
  return <form className="agent-editor" onSubmit={event => {
    event.preventDefault();
    if (locked) return;
    setTried(true);
    if (badText) box.current!.focus(); else if (!badName) save(clean(text), name);
  }} onKeyDown={event => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) { event.preventDefault(); event.currentTarget.requestSubmit(); }
    // Text that was typed stays open. Cancel is the way to give it up.
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); if (!changed) cancel(); }
  }}>
    <textarea ref={box} data-word="writing" aria-label={taken ? 'New rule' : 'Rule'} rows={3} value={text} readOnly={locked} aria-invalid={!!problem && !!badText}
      placeholder="Include the full PR URL in each review question." onChange={event => write({ ...draft, text: event.target.value })} />
    {taken && <label>Name<input type="text" value={name} maxLength={48} readOnly={locked} aria-invalid={!!problem && !badText} autoCapitalize="none" autoCorrect="off" spellCheck={false}
      onChange={event => write({ ...draft, name: event.target.value })} /></label>}
    <p role="status">{problem}</p>
    <div><button type="submit" className="primary" aria-disabled={locked}>Save rule</button><button type="button" className="secondary" disabled={locked} onClick={cancel}>Cancel</button></div>
  </form>;
}

/** Older versions, and the way back to one. That can change several values, so it is shown first. */
function Versions({ kind, title, history: { current, history }, ask, locked, restored }: {
  kind: Kind; title: string; history: History; ask: Ask; locked: boolean; restored: () => Promise<unknown>;
}) {
  const [offer, setOffer] = useState<Offer & { version: number }>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const box = useRef<HTMLDivElement>(null);
  const label = (key: string) => choices.find(choice => choice.key === key)?.label ?? key;
  const text = (key: string, value: string) => kind === 'words' ? value : choiceLabel(key, value) ?? value;
  /** `run` returns what takes the focus, because its button is gone by then. */
  async function attempt(run: () => Promise<string>) {
    if (busy || locked) return;
    let next: string | undefined;
    setBusy(true);
    setMessage('');
    try { next = await run(); } catch (error) {
      const reason = (error as Error).message.replace(/\.?$/, '.');
      if (error instanceof Rejected) {
        setOffer(undefined);
        await restored();
        setMessage(/^Preferences changed/.test(reason) ? 'Not restored. Something was changed meanwhile. Look at the versions again.' : 'Not restored. ' + plainError(reason));
      } else setMessage(`Not confirmed. ${reason} Trying again will not restore it twice.`);
    }
    flushSync(() => setBusy(false));
    if (next) box.current?.querySelector<HTMLElement>(next)?.focus();
  }
  const look = (version: number) => attempt(async () => {
    const found = await ask<Offer>(kind, { action: 'rollback', version });
    setOffer({ ...found, version });
    return 'button.primary';
  });
  const restore = ({ ticket, version }: Offer & { version: number }) => attempt(async () => {
    await ask(kind, { action: 'decide', ticket, answer: 'OK' });
    await restored();
    setOffer(undefined);
    setMessage(version ? `Version ${version} is back.` : 'All of these are cleared.');
    return 'h4';
  });
  return <div className="agent-versions" ref={box} role="group" aria-label={'Earlier versions · ' + title}>
    <h4 tabIndex={-1}>{title}</h4>
    <p role="status">{message}</p>
    {[...history.filter(({ version }) => version !== current.version), { version: 0, values: {} }].sort((a, b) => b.version - a.version).map(({ version, values }) => <section key={version}>
      <strong>{version ? 'Version ' + version : 'Before the first version'}</strong>
      {offer?.version === version ? <>
        <p>This changes:</p>
        <dl>{offer.changes.map(({ key, before, after, inherited }) => {
          const above = inherited ? 'From above: ' + inherited : 'Nothing';
          return <div key={key}><dt>{label(key)}</dt><dd><del>{before ?? above}</del></dd><dd><ins>{after ?? above}</ins></dd></div>;
        })}</dl>
        <p>It becomes version {offer.proposed.version}. All earlier versions stay.</p>
        <div><button type="button" className="primary" disabled={busy || locked} onClick={() => restore(offer)}>Restore</button>
          <button type="button" className="secondary" disabled={busy} onClick={() => { flushSync(() => { setOffer(undefined); setMessage(''); }); box.current?.querySelector<HTMLElement>(`[data-version="${version}"]`)?.focus(); }}>Cancel</button></div>
      </> : <>
        {!Object.keys(values).length && <p>Nothing was set here.</p>}
        {Object.entries(values).map(([key, value]) => <p key={key}><b>{label(key)}</b> {text(key, value)}</p>)}
        {differences(current.values, values).length ? <button type="button" className="link" data-version={version} aria-label={version ? `Restore version ${version}…` : 'Clear all of these…'} disabled={busy || locked || !!offer} onClick={() => look(version)}>{version ? 'Restore…' : 'Clear all…'}</button> : <small>Same as now</small>}
      </>}
    </section>)}
  </div>;
}

function Preferences({ spaceId, place }: { spaceId: string; place: Place }) {
  const root = useRef<HTMLDivElement>(null);
  const [shown, setShown] = useState<Shown>();
  const [failed, setFailed] = useState(false);
  const [texts, write] = useTexts({ name: 'agent-rules', scope: placeKey(place) });
  const drafts = Object.fromEntries(Object.entries(texts).map(([key, text]) => [key, JSON.parse(text) as Draft]));
  const setDraft = (key: string, draft?: Draft) => write(key, draft && JSON.stringify(draft));
  const askAt = (at: Place): Ask => (kind, command) => operatorPreferencesRequest(spaceId, { ...command, ...scopeOf(at, kind) });
  const ask = askAt(place);
  async function load() {
    const [choice, words, parent] = await Promise.all([ask<History>('choice', { action: 'history' }), ask<History>('words', { action: 'history' }),
      place.role ? askAt({ repo: place.repo })<History>('words', { action: 'history' }) : undefined]);
    setShown({ choice, words, parent });
  }
  // An editor that was opened and left as it was is not worth keeping.
  useEffect(() => { for (const [key, { text, from, above }] of Object.entries(drafts)) if (text === (from ?? above)) setDraft(key); }, [!shown]);
  const first = () => { setFailed(false); load().catch(() => setFailed(true)); };
  useEffect(first, []);

  const saver = useSaving<AgentChange>({ reload: load, reverse, attempt: async change => {
    const { kind, key, to, above } = change;
    const now = await ask<History>(kind, { action: 'history' });
    const state = standing(now, change);
    if (state !== 'ready') return state === 'done' ? 'saved' : state;
    try {
      const { ticket, current, changes } = await ask<Offer>(kind, to === undefined ? { action: 'remove', key } : { action: 'propose', key, value: to });
      // The ticket guards what it was made from. This guards the moment before.
      if (current.version !== now.current.version || (above !== undefined && (changes[0]?.inherited ?? '') !== above)) throw new Rejected('Stale revision');
      await ask(kind, { action: 'decide', ticket, answer: 'OK' });
    } catch (error) {
      if (!(error instanceof Rejected)) throw error;
      throw new Rejected(/^(Preferences changed|No preference change)/.test(error.message) ? 'Stale revision' : plainError(error.message));
    }
    return 'saved';
  } });
  const { save, saving, run } = saver;
  const what = save?.change.kind === 'choice' ? 'choice' : 'rule';
  const focus = (word: string) => (root.current?.querySelector<HTMLElement>(`[data-word="${CSS.escape(word)}"]`) ?? root.current?.querySelector<HTMLElement>('h3'))?.focus();
  /** Closes the editor that a change came from. */
  function finish({ kind, key, to }: AgentChange, given = false) {
    if (kind !== 'words') return;
    for (const [at, draft] of Object.entries(drafts)) {
      const sent = at === key || (at === fresh && (draft.name ?? nameFor(draft.text, {})) === key);
      if (!sent || (!given && clean(draft.text) !== to)) continue;
      if (document.activeElement === document.body || document.activeElement?.closest('[data-rule]')?.getAttribute('data-rule') === at) home.current = 'rule ' + key;
      setDraft(at);
    }
  }
  // The question can be far from the rule it is about.
  useEffect(() => { if (save?.status === 'failed' || save?.status === 'conflict') root.current?.querySelector('.field-conflict')?.scrollIntoView({ block: 'nearest' }); }, [save]);
  // An editor that closes takes the focus with it.
  const home = useRef<string>(undefined);
  useEffect(() => { if (home.current && document.activeElement === document.body) { focus(home.current); home.current = undefined; } });
  useEffect(() => { if (save?.status === 'saved') finish(save.change); }, [save]);

  if (!shown) return failed ? <div className="agent-wait"><p role="alert">These could not be read now.</p><button type="button" className="secondary" onClick={first}>Try again</button></div>
    : <p className="agent-wait" role="status">Loading…</p>;
  const { choice, words, parent } = shown;
  const from = (origin: ReturnType<typeof originOf>) => origin === 'everywhere' ? 'everywhere' : place.repo;
  const effective = { ...words.inherited.values, ...words.current.values };
  function edit(key: string) {
    const own = words.current.values[key];
    flushSync(() => setDraft(key, key === fresh ? { text: '', above: '' } : { text: effective[key], from: own, above: own === undefined ? effective[key] : undefined }));
    root.current?.querySelector<HTMLElement>(`[data-rule="${CSS.escape(key)}"] textarea`)?.focus();
  }
  const cancel = (key: string) => { flushSync(() => setDraft(key)); focus('rule ' + key); };
  const editor = (key: string) => <Editor draft={drafts[key]} taken={key === fresh ? effective : undefined} locked={saving} write={draft => setDraft(key, draft)} cancel={() => cancel(key)}
    save={(to, name = key) => {
      const { from, above } = drafts[key];
      if (to === (from ?? above)) return cancel(key);
      // The name stays as it was sent, also when the same name is taken meanwhile.
      if (key === fresh) setDraft(key, { ...drafts[key], name });
      run({ kind: 'words', key: name, from, above, to });
    }} />;

  const status = (kind: Kind) => (save?.change.kind ?? 'choice') === kind && <SavingStatus saver={saver} what={what} locked={saving} />;
  const problem = (kind: Kind) => save?.change.kind === kind && <SavingProblem saver={saver} what={what} reads={(change, changed) => reads(shown[change.kind], change, changed)} rebase={change => rebase(shown[change.kind], change)}
      drop={() => { const { change } = save!; home.current = change.kind === 'words' ? 'rule ' + change.key : undefined; finish(change, true); saver.drop(); }} />;

  return <div className="agent-place" ref={root} data-unsaved-rules={saver.open}>
    <section className="settings-card" aria-labelledby="agent-choices">
      <div className="settings-head"><h3 id="agent-choices" tabIndex={-1}>How they ask and answer</h3>{status('choice')}</div>
      {problem('choice')}
      {choices.map(({ key, label, options }) => {
        const own = choice.current.values[key];
        const value = own ?? choice.inherited.values[key];
        const origin = originOf(key, { repo: place.repo }, choice);
        const inherited = own === undefined && value !== undefined;
        return <Row key={key} name={key} label={label} hint={instruction(key, value) ?? 'Nothing is set, so agents decide this themselves.'}>
          {place.role ? <span>{choiceLabel(key, value) ?? 'No preference'}{value && <small> · from {from(origin)}</small>}</span> : <>
            <div className="kinds">{[...options, [undefined, place.repo ? 'Same as everywhere' : 'No preference'] as const].map(([id, text]) =>
              <button key={text} type="button" aria-pressed={own === id} aria-disabled={saving} onClick={() => { if (!saving && own !== id) run({ kind: 'choice', key, from: own, to: id }); }}>{text}</button>)}</div>
            {inherited && <small>{choiceLabel(key, value)}, from everywhere</small>}
          </>}
        </Row>;
      })}
      <p className="agent-note">{place.role ? `A workflow uses the choices of ${place.repo}. You can change them there.` : place.repo ? 'Agents use these when they look in Ledger for this repository.' :
        'Saved in Ledger at once. A machine uses them after you ask an agent to install them there.'}</p>
    </section>
    <section className="settings-card" aria-labelledby="agent-rules">
      <div className="settings-head"><h3 id="agent-rules" tabIndex={-1}>In your own words</h3>{status('words')}</div>
      {problem('words')}
      {[...new Set([...Object.keys(effective), ...Object.keys(drafts).filter(key => key !== fresh)])].map(key => {
        // Without text the rule was removed somewhere else while this was written.
        const text = effective[key];
        const origin = originOf(key, place, words, parent);
        const above = words.inherited.values[key];
        const mine = origin === 'here';
        return <div key={key} className="agent-rule" data-rule={key} role="group" aria-label={'Rule ' + key}>
          {drafts[key] ? editor(key) : <button type="button" className="agent-text" data-word={'rule ' + key} aria-disabled={saving} onClick={() => { if (!saving) edit(key); }}>
            <span>{text}</span><span className="sr-only">. {mine ? 'Change this rule' : 'Change this rule only here'}</span></button>}
          <div className="agent-about"><small>{key}{!origin ? ' · removed somewhere else' : !mine ? ` · from ${from(origin)}` : above !== undefined ? ' · changed here' : ''}</small>
            {mine && !drafts[key] && <button type="button" className="link" aria-label={(above === undefined ? 'Remove rule ' : 'Go back to the rule from above · ') + key} aria-disabled={saving}
              onClick={() => { if (saving) return; focus('rule ' + (above === undefined ? fresh : key)); run({ kind: 'words', key, from: text, to: undefined }); }}>{above === undefined ? 'Remove' : 'Go back'}</button>}</div>
          {mine && above !== undefined && <small className="agent-above">Instead of: {above}</small>}
        </div>;
      })}
      <div className="agent-rule" data-rule={fresh}>{drafts[fresh] ? editor(fresh) :
        <button type="button" className="agent-add" data-word="rule " aria-disabled={saving} onClick={() => { if (!saving) edit(fresh); }}><Icon name="add" />Write another rule</button>}</div>
      <p className="agent-note">Agents read these when they use Ledger. A rule gives no permission. Do not write passwords or private data here.</p>
    </section>
    {(!!words.current.version || (!place.role && !!choice.current.version)) && <details className="settings-card">
      <summary>Earlier versions</summary>
      {!place.role && !!choice.current.version && <Versions kind="choice" title="How they ask and answer" history={choice} ask={ask} locked={saving} restored={load} />}
      {!!words.current.version && <Versions kind="words" title="In your own words" history={words} ask={ask} locked={saving} restored={load} />}
    </details>}
  </div>;
}

type For = 'everywhere' | 'repository' | 'workflow';
const same = (a: Scope, b: Scope) => placeKey(a) === placeKey(b);

/** What agents know about how the operator likes to work. */
export function AgentPreferences({ spaceId, repositories, close }: { spaceId: string; repositories: string[]; close: () => void }) {
  const dialog = useSheet('h2');
  const top = useRef<HTMLDivElement>(null);
  const [mode, setMode] = useState<For>('everywhere');
  const [repo, setRepo] = useState(repositories[0]);
  const [workflow, setWorkflow] = useState<Scope>();
  const [workflows, setWorkflows] = useState<Scope[] | 'error'>();
  const find = () => {
    setWorkflows(undefined);
    workflowRequest<Catalog>(spaceId, { action: 'catalog' }).then(({ items }) => {
      const found: Scope[] = [];
      for (const { reviewer, retired } of items) if (reviewer && !retired && repositories.includes(reviewer.repo) && !found.some(other => same(other, reviewer))) found.push(reviewer);
      setWorkflows(found);
      setWorkflow(found[0]);
    }).catch(() => setWorkflows('error'));
  };
  useEffect(find, []);
  const leave = (then: () => void) => { if (!dialog.current?.querySelector('[data-unsaved-rules=true]') || window.confirm('Leave? The last change is not saved yet.')) then(); };
  const { at, start, picker } = usePicker<() => void>({ root: top, locked: false, run: choose => leave(choose) });
  const repositoryMenu: Menu<() => void> = { title: 'Repository', options: () => repositories.map(name => ({ key: name, label: name, icon: 'repository', selected: name === repo, change: () => setRepo(name) })) };
  const workflowMenu: Menu<() => void> = { title: 'Workflow', options: () => Array.isArray(workflows) ? workflows.map(scope => ({ key: placeKey(scope), label: scope.context, hint: `${scope.role} · ${scope.repo}`,
    selected: !!workflow && same(scope, workflow), change: () => setWorkflow(scope) })) : [] };
  const place: Place | undefined = mode === 'everywhere' ? {} : mode === 'repository' ? repo ? { repo } : undefined : workflow && { repo: workflow.repo, role: workflow.role, context: workflow.context };
  return createPortal(<dialog ref={dialog} className="item-sheet space-settings agent-preferences" aria-labelledby="agent-preferences-heading" data-in-place=""
    onCancel={event => { event.preventDefault(); event.stopPropagation(); leave(close); }} onClick={event => { if (event.target === dialog.current) leave(close); }}>
    <div className="sheet">
      <header><h2 id="agent-preferences-heading" tabIndex={-1}>How agents work with me</h2>
        <button type="button" aria-label="Close" title="Close" onClick={() => leave(close)}><Icon name="close" /></button></header>
      <div className="sheet-body">
        <div className="settings-card" ref={top}>
          <Row name="for" label="For"><div className="kinds">{([['everywhere', 'Everywhere'], ['repository', 'This space'], ['workflow', 'One workflow']] as const).map(([id, text]) =>
            <button key={id} type="button" aria-pressed={mode === id} onClick={() => { if (mode !== id) leave(() => setMode(id)); }}>{text}</button>)}</div></Row>
          {mode === 'repository' && <Row name="repository" label="Repository" hint={repo ? 'These go over the ones for everywhere, in every space with this repository.' : undefined}>
            {repositories.length > 1 ? <Value id="repository" at={at} locked={false} label="Choose another repository" icon="repository" open={() => start('repository', 'repository', repositoryMenu)}>{repo}</Value> :
              <span>{repo ?? 'This space has no repository. Add one in Space settings first.'}</span>}
          </Row>}
          {mode === 'workflow' && <Row name="workflow" label="Workflow" hint={workflow ? `${workflow.role} · ${workflow.repo}. These rules go over the ones for the repository.` : undefined}>
            {workflows === 'error' ? <><span role="alert">The workflows could not be read now.</span><button type="button" className="link" onClick={find}>Try again</button></> : !workflows ? <span role="status">Loading…</span> :
              workflows.length > 1 ? <Value id="workflow" at={at} locked={false} label="Choose another workflow" open={() => start('workflow', 'workflow', workflowMenu)}>{workflow!.context}</Value> :
                <span>{workflow?.context ?? 'No review workflow is saved for a repository of this space. Only those can have their own rules.'}</span>}
          </Row>}
          {picker(mode, 'Agents')}
        </div>
        {place && <Preferences key={placeKey(place)} spaceId={spaceId} place={place} />}
      </div>
    </div>
  </dialog>, document.body);
}
