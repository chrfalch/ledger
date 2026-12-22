import { useEffect, useRef, useState } from 'react';
import type { SpaceView } from '../core/planning.js';
import type { PrCondition } from '../core/pr-requirements.js';
import { parseReference } from '../follow/reference.js';
import type { FixtureCommand } from '../server/commands.js';
import { editGithub, type GithubEdit, loadPrLinks, requestPrRefresh, Rejected, resolvePr, sendPr, uuid, type PrEdit, type TaskPrLink, type TaskPrLinks } from './api';
import { CiStatus, PrReference } from './ChangeVisual';
import { PullLink } from './Changes';
import { ReviewStatus } from './PullRequests';
import { DescriptionEditor } from './Description';
import { Icon } from './icons';
import './task-pulls.css';

type Props = {
  entry: SpaceView['entries'][number];
  view: SpaceView;
  disabled: boolean;
  addRequest?: number;
  save: (commands: FixtureCommand[]) => Promise<boolean>;
  /** Reloads the space after a PR requirement changed. */
  refresh: () => Promise<void>;
};
type Choice = PrCondition | 'tracking';
type Draft =
  | { type: 'add'; text: string; choice: Choice; operation: string; host?: GithubEdit; local?: PrEdit; base?: string }
  | { type: 'edit' | 'remove'; key: string; revision: number; choice: Choice; operation: string };

const choices: [Choice, string][] = [
  ['merge', 'Require merge'], ['review', 'Require review'], ['approval', 'Require approval'],
  ['checks', 'Require passing checks'], ['tracking', 'Track only'],
];
const keyOf = (pr: { repoId: string; number: number }) => pr.repoId + '#' + pr.number;
const labelOf = (pr: { repo: string; number: number }) => pr.repo + '#' + pr.number;
function reference(value: string) {
  try { return parseReference(value.trim()); } catch { return undefined; }
}
const urlOf = (pr: { repo: string; number: number }) => {
  const url = 'https://github.com/' + pr.repo + '/pull/' + pr.number;
  return reference(url)?.url ?? url;
};
const describe = (cause: unknown) => cause instanceof Error && cause.message ? cause.message : 'Request failed';
const choiceOf = (link: TaskPrLink): Choice => link.kind === 'delivery' ? link.condition ?? 'merge' : 'tracking';

function Requirement({ value, label, change }: { value: Choice; label: string; change: (next: Choice) => void }) {
  return <select aria-label={label} value={value} onChange={event => change(event.target.value as Choice)}>
    {choices.map(([choice, text]) => <option key={choice} value={choice}>{text}</option>)}
  </select>;
}

function Pulls({ entry, view, disabled, save, refresh, addRequest }: Props) {
  const { item } = entry;
  const spaceId = view.space.id;
  const task = item.kind === 'task';
  const [data, setData] = useState<TaskPrLinks>();
  const [loadError, setLoadError] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  const [draft, setDraft] = useState<Draft>();
  const [busy, setBusy] = useState(false);
  const [requested, setRequested] = useState<{ key: string; at?: number; message?: string }>();
  async function requestCheck(link: TaskPrLink) {
    const key = keyOf(link.pr);
    const at = link.evidence?.observedAt;
    setRequested({ key, at });
    try {
      const result = await requestPrRefresh(spaceId, item.id, link.pr.repoId, link.pr.number);
      setRequested({ key, at, message: result.queued ? 'Refresh queued' : 'Recently checked or already queued' });
    } catch (error) {
      setRequested({ key, at, message: 'Refresh unavailable. ' + describe(error) });
    }
  }
  const [error, setError] = useState<string>();
  const handoffOperation = useRef(uuid());
  const trigger = useRef<HTMLButtonElement | null>(null);
  const add = useRef<HTMLButtonElement>(null);

  const nodes = (view.prNodes ?? []).filter(node => node.links.some(link => link.taskId === item.id));
  // The space view carries the same evidence. Reload when it moves.
  const signature = JSON.stringify([entry.delivery, nodes.map(node => [node.repoId, node.number, node.state,
    node.checks, node.approvals, node.changesRequested, node.fresh, node.title, node.observedAt, node.lastKnown, node.links.find(link => link.taskId === item.id)?.condition])]);
  useEffect(() => {
    if (!task) return;
    const controller = new AbortController();
    loadPrLinks(spaceId, item.id, controller.signal).then(next => {
      setData(next);
      setLoadError(undefined);
    }, cause => {
      if (!controller.signal.aborted) setLoadError(describe(cause));
    });
    return () => controller.abort();
  }, [task, spaceId, item.id, signature, attempt]);
  async function reload() {
    try {
      setData(await loadPrLinks(spaceId, item.id));
      setLoadError(undefined);
    } catch (cause) { setLoadError(describe(cause)); }
  }

  const active = data?.links.filter(link => !link.removed) ?? [];
  const linkedUrls = data ? active.map(link => urlOf(link.pr)) : nodes.map(urlOf);
  // Passive mentions stay with the description. A linked PR is shown once, as its requirement.
  const mentions = [...new Set([item.description?.pullRequest, ...item.description?.links ?? []]
    .flatMap(link => (link && reference(link)?.url) || []))];
  const own = item.link ? reference(item.link)?.url : undefined;
  const separate = own && !mentions.includes(own) && !linkedUrls.includes(own) ? own : undefined;
  const suggestions = [...mentions, ...separate ? [separate] : []].filter(url => !linkedUrls.includes(url));

  const handoff = data?.handoffs[0];
  const complete = handoff?.localWorkComplete === true;
  const editing = draft && draft.type !== 'add' ? data?.links.find(link => keyOf(link.pr) === draft.key) : undefined;
  const stale = !!draft && draft.type !== 'add' && (!editing || editing.removed || editing.revision !== draft.revision);
  const parsed = draft?.type === 'add' ? reference(draft.text) : undefined;
  const dirty = !!draft && (draft.type === 'add' ? !!draft.text.trim() || draft.choice !== 'merge'
    : draft.type === 'edit' && !!editing && draft.choice !== choiceOf(editing));

  // Do not consume an early request until the server has returned the link revisions.
  const consumed = useRef(0);
  useEffect(() => {
    if (!addRequest || consumed.current === addRequest || !data || disabled || busy) return;
    consumed.current = addRequest;
    if (!draft) begin(null, { type: 'add', text: '', choice: 'merge', operation: uuid() });
  }, [addRequest, data, disabled, busy, draft]);

  function begin(button: HTMLButtonElement | null, next: Draft) {
    trigger.current = button;
    setError(undefined);
    setDraft(next);
  }
  function close() {
    setDraft(undefined);
    setError(undefined);
    requestAnimationFrame(() => (trigger.current?.isConnected ? trigger.current : add.current ?? document.getElementById('add-relationship'))?.focus({ preventScroll: true }));
  }
  // A definite rejection ends the operation. Any other failure may have been
  // committed, so the next attempt replays the same operation ID.
  async function run(build: () => Promise<PrEdit | 'pending' | 'linked'>) {
    if (disabled || busy) return;
    setBusy(true);
    setError(undefined);
    try {
      const command = await build();
      if (command === 'pending') { setBusy(false); return; }
      if (command !== 'linked') await sendPr(spaceId, command);
    } catch (cause) {
      if (cause instanceof Rejected) {
        handoffOperation.current = uuid();
        setDraft(current => current && (current.type === 'add'
          ? { type: 'add', text: current.text, choice: current.choice, operation: uuid() }
          : { ...current, operation: uuid() }));
        if (cause.message === 'Stale revision') {
          await reload();
          setError('This changed elsewhere. Review the latest state before trying again.');
        } else setError(cause.message.replace(/\.?$/, '.'));
      } else setError('Not confirmed. ' + describe(cause).replace(/\.?$/, '.') + ' Try again to repeat the same change.');
      setBusy(false);
      return;
    }
    handoffOperation.current = uuid();
    await reload();
    try { await refresh(); } catch { /* The space reports its own refresh failure. */ }
    setBusy(false);
    close();
  }
  function submit(current: Draft) {
    const scope = { operation: current.operation, taskId: item.id };
    if (current.type === 'add') {
      if (!parsed) return;
      void run(async () => {
        // Once a write is attempted, replay the exact request, even if a
        // subsequent local resolve would now find the newly observed PR.
        if (current.local) return current.local;
        const mode = current.choice === 'tracking' ? { kind: 'tracking' as const }
          : { kind: 'delivery' as const, condition: current.choice };
        let host = current.host;
        if (!host) {
          const resolved = await resolvePr(spaceId, item.id, parsed.url).catch(error => {
            if (error instanceof Rejected && error.message.startsWith('Follow or refresh')) return undefined;
            throw error;
          });
          if (resolved) {
            const { base, ...pr } = resolved;
            const existing = data?.links.find(link => keyOf(link.pr) === keyOf(pr));
            if (existing && !existing.removed) throw new Rejected('This PR is already linked. Edit its row instead');
            const local: PrEdit = { ...scope, action: 'link-pr', revision: existing?.revision ?? 0, pr,
              ...(mode.kind === 'delivery' ? { ...mode, base } : mode) };
            setDraft({ ...current, local, base: mode.kind === 'delivery' ? base : undefined });
            return mode.kind === 'delivery' ? 'pending' : local;
          }
          const existing = data?.links.find(link => labelOf(link.pr) === labelOf(parsed));
          if (existing && !existing.removed) throw new Rejected('This PR is already linked. Edit its row instead');
          host = { action: 'link-pr', revision: existing?.revision ?? 0, operation: current.operation, ref: parsed.url, ...mode };
        }
        setDraft({ ...current, host });
        const result = await editGithub(spaceId, item.id, host);
        if (result.status === 'linked') return 'linked';
        const base = mode.kind === 'delivery' ? result.base : undefined;
        setDraft({ ...current, host: base ? { ...host, base } : host, base });
        return 'pending';
      });
    } else if (editing && !stale) {
      const { repo, repoId, number } = editing.pr;
      const { revision } = current;
      void run(async () => {
        if (current.type === 'remove') return { ...scope, action: 'unlink-pr', revision, pr: { repoId, number } };
        const link = { ...scope, action: 'link-pr' as const, revision, pr: { repo, repoId, number } };
        if (current.choice === 'tracking') return { ...link, kind: 'tracking' };
        const base = editing.base ?? (await resolvePr(spaceId, item.id, urlOf(editing.pr))).base;
        return { ...link, kind: 'delivery', condition: current.choice, base,
          ...(editing.stacked && current.choice === 'merge' && { stacked: true as const }) };
      });
    }
  }
  function revise(text: string, choice: Choice) {
    setError(undefined);
    setDraft({ type: 'add', text, choice, operation: uuid() });
  }
  const escape = (event: React.KeyboardEvent) => {
    if (event.key !== 'Escape' || event.nativeEvent.isComposing) return;
    event.preventDefault();
    event.stopPropagation();
    if (!busy) close();
  };
  const alert = error && <p role="alert">{error}</p>;

  function row(link: TaskPrLink) {
    const key = keyOf(link.pr);
    const label = labelOf(link.pr);
    const node = nodes.find(other => keyOf(other) === key);
    const evidence = link.evidence;
    const status = evidence?.fresh ? evidence : node?.lastKnown;
    const state = status?.state;
    const feedback = requested?.key === key && requested.at === evidence?.observedAt ? requested : undefined;
    const mark = <PrReference label={label} url={urlOf(link.pr)} openLabel="Ready for review"
      state={state === 'draft' ? 'open' : state === 'unknown' ? undefined : state} draft={state === 'draft'} />;
    if (draft && draft.type !== 'add' && draft.key === key) {
      const removing = draft.type === 'remove';
      return <form key={key} className="pull-edit" onKeyDown={escape} onSubmit={event => {
        event.preventDefault();
        submit(draft);
      }}>
        <div className="pull-main">{mark}</div>
        {removing ? <p>Stop {link.kind === 'delivery' ? 'requiring' : 'tracking'} {label} for this task in every space?</p> :
          <Requirement label={'Requirement for ' + label} value={draft.choice} change={choice => setDraft({ ...draft, choice })} />}
        {stale && <p role="alert">This PR link changed. Cancel and reopen it.</p>}
        {alert}
        <div className="pull-buttons">
          <button type="button" className="secondary" autoFocus={removing} onClick={close}>Cancel</button>
          {removing ? <button type="submit" className="danger" disabled={stale || busy}>Confirm removal</button> :
            <button type="submit" className="primary" disabled={!dirty || stale || busy}>Save</button>}
        </div>
      </form>;
    }
    const open = (type: 'edit' | 'remove') => (event: React.MouseEvent<HTMLButtonElement>) =>
      begin(event.currentTarget, { type, key, revision: link.revision, choice: choiceOf(link), operation: uuid() });
    return <div key={key} className="pull-row" data-outcome={evidence?.outcome}>
      <div className="pull-main">
        {mark}
        {!evidence?.fresh && <span className="pull-stale">{status ? 'Last known' : 'Status unavailable'}</span>}
        {(evidence?.title || node?.title) && <strong className="pull-title">{evidence?.title || node?.title}</strong>}
        {status && <div className="pull-results">
          <CiStatus value={status.checks} stale={!evidence?.fresh} />
          <ReviewStatus status={node?.fresh ? node : node?.lastKnown} />
        </div>}
        <small>{link.kind !== 'delivery' ? 'Tracking only' :
          link.condition === 'merge' && evidence?.outcome === 'waiting' ? evidence.reason :
          'Requires ' + (link.condition ?? 'merge') + (evidence?.reason ? ' · ' + evidence.reason : '')}</small>
        {evidence?.observedAt !== undefined && <small>Checked {new Date(evidence.observedAt).toLocaleString()}</small>}
        {feedback && <small role="status">{feedback.message ?? 'Requesting refresh…'}</small>}
      </div>
      <button type="button" title="Refresh pull request" aria-label={'Refresh ' + label}
        disabled={!!requested && !requested.message} onClick={() => void requestCheck(link)}><Icon name="refresh" /></button>
      <button type="button" title="Edit requirement" aria-label={'Edit requirement for ' + label} disabled={!!draft}
        onClick={open('edit')}><Icon name="edit" /></button>
      <button type="button" title="Remove pull request" aria-label={'Remove ' + label} disabled={!!draft}
        onClick={open('remove')}><Icon name="close" /></button>
    </div>;
  }

  const passive = <>
    <DescriptionEditor item={item} disabled={disabled} save={save} mode="pulls" excludePulls={linkedUrls} />
    {separate && <div className="pull-row">
      <div className="pull-main"><PullLink url={separate} /><small>Reference only</small></div>
    </div>}
  </>;
  if (!task) {
    if (!suggestions.length) return null;
    return <fieldset id="task-pulls" className="task-pulls" aria-label="Pull requests" disabled={disabled}>
      <div className="pull-line"><h3>Pull requests</h3></div>
      {passive}
    </fieldset>;
  }
  const empty = addRequest !== undefined && !active.length && !suggestions.length;
  const npmRequired = entry.npmLinks?.some(link => link.kind === 'delivery');
  const showHandoff = entry.completion?.needsLocalWork || complete || npmRequired || active.some(link => link.kind === 'delivery');
  if (empty && !showHandoff && !draft && !loadError && !error) return null;
  const heading = empty && !draft && showHandoff ? 'Delivery' : 'Pull requests';
  return <fieldset id="task-pulls" className="task-pulls" aria-label={heading} disabled={disabled || busy} data-unsaved-pr={dirty}>
    <div className="pull-line">
      <h3>{heading}{active.length ? ' · ' + active.length : ''}</h3>
      {!empty && <button type="button" ref={add} className="pull-add" aria-label="Add pull request" disabled={!data || !!draft}
        onClick={event => begin(event.currentTarget, { type: 'add', text: '', choice: 'merge', operation: uuid() })}>
        <Icon name="add" />Add</button>}
    </div>
    {loadError && <div className="pull-line" role="alert">
      <span>Could not load PR requirements. {loadError}</span>
      <button type="button" className="pull-add" onClick={() => setAttempt(attempt + 1)}>Retry</button>
    </div>}
    {/* A draft outlives its link, so a removal elsewhere is reported in place. */}
    {data?.links.filter(link => !link.removed || link === editing).map(row)}
    {passive}
    {draft?.type === 'add' && <form className="pull-edit" onKeyDown={escape} onSubmit={event => {
      event.preventDefault();
      submit(draft);
    }}>
      <input autoFocus aria-label="Pull request" placeholder="https://github.com/owner/repo/pull/123"
        value={draft.text} onChange={event => revise(event.target.value, draft.choice)} />
      {!!suggestions.length && <div className="pull-suggestions">
        <small>Referenced here</small>
        {suggestions.map(url => <button type="button" key={url} aria-label={'Use ' + labelOf(reference(url)!)}
          onClick={() => revise(url, draft.choice)}>{labelOf(reference(url)!)}</button>)}
      </div>}
      <Requirement label="Requirement" value={draft.choice} change={choice => revise(draft.text, choice)} />
      {draft.text.trim() && !parsed && <p role="alert">Enter a GitHub pull request URL or owner/repo#number.</p>}
      {alert}
      <small role="status">{busy ? 'Checking pull request…' : draft.base ? <>Confirm delivery to <strong>{draft.base}</strong> · {choices.find(([choice]) => choice === draft.choice)?.[1]}</>
        : draft.host ? 'Waiting for GitHub evidence. Retry to finish linking.'
        : 'Ledger may request a GitHub check. Tracking does not affect readiness.'}</small>
      <div className="pull-buttons">
        <button type="button" className="secondary" onClick={close}>Cancel</button>
        <button type="submit" className="primary" disabled={!parsed || busy}>{draft.base ? 'Confirm delivery' : draft.host ? 'Retry' : 'Link PR'}</button>
      </div>
    </form>}
    {data && showHandoff && <div className="pull-line pull-handoff">
      {complete ? <span>Local work marked complete</span> : !entry.completion?.needsLocalWork && <span>Local work not marked complete</span>}
      <button type="button" className="pull-add" disabled={busy || !!draft} onClick={event => {
        trigger.current = event.currentTarget;
        void run(async () => ({ action: 'set-pr-handoff', operation: handoffOperation.current, taskId: item.id,
          revision: handoff?.revision ?? 0, localWorkComplete: !complete }));
      }}>{complete ? 'Reopen local work' : 'Mark local work complete'}</button>
    </div>}
    {!draft && alert}
  </fieldset>;
}

export function TaskPulls(props: Props) {
  return <Pulls key={props.entry.item.id} {...props} />;
}
