import { ConditionalBranch } from './ConditionalBranch';
import { useEffect, useRef, useState } from 'react';
import type { SpaceView } from '../core/planning.js';
import type { StepRule, StepState } from '../core/step.js';
import type { FixtureCommand } from '../server/commands.js';
import { uuid, workflowRequest } from './api';
import { Icon } from './icons';
import './step.css';

type Entry = SpaceView['entries'][number];
type Props = {
  entry: Entry; space: string; disabled: boolean; refresh: () => Promise<void>;
  save: (commands: FixtureCommand[]) => Promise<boolean>;
  approval?: string; blocked: boolean; editing: boolean; edit: (open: boolean) => void;
};

const signals = { 'pr-approved': 'PR approved', 'pr-merged': 'PR merged', 'npm-published': 'npm published' };
const owners = { agent: 'Agent', operator: 'Operator', ledger: 'Ledger' };
const decisions = {apply: 'Applies', skip: 'Skip step', approve: 'Approve step', decline: 'Decline and wait'};
type Decision = keyof typeof decisions;

export function ruleLabel(rule: StepRule) {
  const condition = rule.decider && rule.when;
  return [condition && 'Applies when ' + condition, rule.signal && rule.when !== signals[rule.signal] && signals[rule.signal],
    rule.decider && owners[rule.decider] + ' decides',
    rule.approvalRequired && 'Approval required'].filter(Boolean).join(' · ');
}

export function stepLabel(state: StepState) {
  if (state.status === 'pending') return 'Decision pending';
  if (state.status === 'skipped') return 'Skipped';
  if (state.status === 'ready') return state.approval === 'approved' ? 'Approved' : 'Applies';
  return state.approval === 'declined' ? 'Approval declined · Waiting' : 'Waiting';
}

function RuleEditor({entry: {item}, save, disabled, edit}: Props) {
  const rule = item.step;
  const [decider, choose] = useState<StepRule['decider']>(rule?.decider ?? (rule ? undefined : 'operator'));
  const [when, write] = useState(rule?.when ?? '');
  const [signal, observe] = useState<NonNullable<StepRule['signal']>>(rule?.signal ?? 'pr-approved');
  const [approval, requireApproval] = useState(rule?.approvalRequired ?? false);
  const [removing, remove] = useState(false);
  const [revision] = useState(item.revision);
  const stale = revision !== item.revision;
  const valid = decider === 'ledger' || (decider ? !!when.trim() : approval);
  async function submit() {
    const step: StepRule | null = removing ? null : {
      ...(decider === 'ledger' ? {decider,signal,when:rule?.signal === signal ? rule.when : signals[signal]} : decider ? {decider,when:when.trim()} : {}),
      ...(approval && {approvalRequired:true}),
    };
    if (await save([{action:'set-step', id:item.id, revision, operation:uuid(), step}])) edit(false);
  }
  return <form onSubmit={e => {e.preventDefault(); if (!stale && (valid || removing)) void submit();}}
    onKeyDown={e => {if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); edit(false); }}}>
    <fieldset disabled={disabled} data-unsaved-step="true">
      <legend>Workflow step</legend>
      {removing ? <p>Remove the condition and approval settings from this task?</p> : <>
        <label>Who decides if this step applies?
          <select autoFocus value={decider ?? ''} onChange={e => choose(e.target.value as StepRule['decider'] || undefined)}>
            <option value="">Always applies</option>
            {Object.entries(owners).map(([id,title]) => <option key={id} value={id}>{title}</option>)}
          </select>
        </label>
        {decider === 'ledger' ? <label>Applies when
          <select value={signal} onChange={e => observe(e.target.value as typeof signal)}>
            {Object.entries(signals).map(([id,title]) => <option key={id} value={id}>{title}</option>)}
          </select>
          <small>Link one matching PR or release on this run step. Missing evidence leaves it pending.</small>
        </label> : decider && <label>Applies when
          <textarea rows={2} value={when} required maxLength={240} placeholder="There are unused worktrees"
            onChange={e => write(e.target.value.replace(/[\r\n]+/g,' '))} />
        </label>}
        <label className="step-approval"><input type="checkbox" checked={approval}
          onChange={e => requireApproval(e.target.checked)} /> Require operator approval before work</label>
        <small>Save or update the workflow for future runs. Existing runs keep their rules.</small>
      </>}
      {stale && <p role="alert">Task changed. Cancel and reopen the editor.</p>}
      <div>
        <button type="submit" className="primary" disabled={stale || (!valid && !removing)}>{removing ? 'Confirm removal' : 'Save step'}</button>
        <button type="button" onClick={() => edit(false)}>Cancel</button>
        {rule && !removing && <button type="button" className="danger" onClick={() => remove(true)}>Remove rule</button>}
      </div>
    </fieldset>
  </form>;
}

function Decide({state, task, space, refresh, disabled}: Pick<Props,'space'|'refresh'|'disabled'> & {state:StepState; task:string}) {
  const [decision, select] = useState<Decision>();
  const [reason, write] = useState('');
  const [preview, show] = useState<{digest:string;notice:string}>();
  const [error, fail] = useState('');
  const [busy, wait] = useState(false);
  const controller = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => controller.current?.abort(), []);
  const available = state.available ?? [];
  if (!available.length) return null;
  function cancel() {
    select(undefined); write(''); show(undefined); fail('');
  }
  async function submit(choice = decision, note = reason) {
    if (!choice || busy || !note.trim()) return;
    const {signal} = controller.current = new AbortController();
    const command = {action:'decide' as const, taskId:task, revision:state.revision, decision:choice, reason:note.trim(),
      ...(state.request && {requestId:state.request.id})};
    wait(true); fail('');
    try {
      if (!preview) {
        show(await workflowRequest<{digest:string;notice:string}>(space, command, signal));
      } else {
        await workflowRequest(space, {...command,confirm:preview.digest},signal);
        cancel();
        await refresh();
      }
    } catch(e) {
      if (!signal.aborted) fail(e instanceof Error ? e.message : 'Could not record the decision.');
    } finally { wait(false); }
  }
  return <form onSubmit={e => {e.preventDefault(); void submit();}} onKeyDown={e => {
    if (e.key === 'Escape' && decision) { e.preventDefault(); e.stopPropagation(); if (!busy) cancel(); }
  }}>
    <fieldset disabled={disabled || busy} data-unsaved-step={!!decision}>
      {decision ? <>
        <b>{decisions[decision]}</b>
        {preview ? <p>{preview.notice}</p> :
          <label>Reason<textarea rows={2} required autoFocus={!state.request || decision !== 'approve'} maxLength={240} value={reason} onChange={e => write(e.target.value.replace(/[\r\n]+/g,' '))} /></label>}
        <div>
          <button type="submit" className="primary" disabled={!reason.trim()}>{preview ? 'Confirm decision' : 'Preview decision'}</button>
          <button type="button" onClick={cancel}>Cancel</button>
        </div>
        {error && <p role="alert">{error}</p>}
      </> : <div>{available.map(action => <button key={action} type="button" onClick={() => {
        select(action);
        if (state.request && action === 'approve') {
          const note = 'Approved the listed targets for this step.';
          write(note);
          void submit(action, note);
        }
      }}>{decisions[action]}</button>)}</div>}
    </fieldset>
  </form>;
}

export function Step(props: Props) {
  const {entry:{item,stepState:state}, editing, edit, disabled} = props;
  const panel = useRef<HTMLElement>(null);
  useEffect(() => {if (editing) panel.current?.scrollIntoView({block:'nearest'});}, [editing]);
  const request = state?.request;
  const stale = props.approval && props.approval !== request?.id;
  useEffect(() => {
    if (!props.approval) return;
    const frame = requestAnimationFrame(() => {
      panel.current?.focus({preventScroll:true});
      panel.current?.scrollIntoView({block:'start'});
    });
    return () => cancelAnimationFrame(frame);
  }, [props.approval]);
  if (stale) return <section ref={panel} tabIndex={-1} className="workflow-step">
    <p role="alert">This approval request has changed or expired. Ask for the latest link before deciding.</p>
  </section>;
  if (!editing && !item.step && !state) return null;
  return <section ref={panel} tabIndex={-1} className="workflow-step" aria-label="Workflow step" data-status={state?.status}>
    {editing ? <RuleEditor {...props}/> : <>
      <div className="step-heading"><b>{state ? stepLabel(state) : 'Workflow step'}</b>
        {!props.entry.workflowRun && <button aria-label="Edit workflow step" disabled={disabled} onClick={() => edit(true)}><Icon name="edit"/></button>}
      </div>
      {request && <section className="step-request" aria-label="Approval request">
        {request.machine && <b>Machine · <bdi>{request.machine}</bdi></b>}
        <p>{request.summary}</p>
        <strong>{request.targets.length === 1 ? '1 target' : request.targets.length + ' targets'}</strong>
        <ol>{request.targets.map((target, i) => <li key={i}><code>{target}</code></li>)}</ol>
        <small>Run {request.runId.slice(0, 8)} · Records a planning decision only. No actions run here.</small>
      </section>}
      {item.step && <p>{ruleLabel(item.step)}</p>}
      {state && <>
        <small>{state.reason}{state.actor && ' · ' + state.actor}</small>
        {item.step && <details className="conditional-path" key={state.status + state.revision}
          open={!request && !props.blocked && (state.status === 'pending' || state.status === 'waiting')}>
          <summary>Decision path</summary>
          <ConditionalBranch step={item.step} title={item.title} state={state}
            completed={props.entry.completion?.stage === 'Verified'} />
        </details>}
        {props.blocked && state.available?.length ? <small>Finish prerequisites before deciding.</small> :
          <Decide key={state.revision + ':' + (request?.id ?? '')} task={item.id} state={state} {...props}/>}
      </>}
    </>}
  </section>;
}
