import { useState } from 'react';
import type { DeliveryStep, Fulfilment, OrderCommand, Source, Target } from '../core/delivery-order.js';
import type { SpaceView } from '../core/planning.js';
import { visibleTaskIds } from '../core/visibility.js';
import { Rejected, sendOrder, uuid } from './api';
import { Icon } from './icons';
import './delivery-order.css';

const owners: Record<Fulfilment, string> = {
  automatic: 'Automatic', agent: 'Agent', 'agent-with-approval': 'Agent with approval', operator: 'Operator',
};
export function nodeId(t: Target) {
  if (t.type === 'task') return t.taskId;
  return t.type === 'npm' ? 'npm:' + t.name + '@' + t.version : 'pr:' + t.repoId + ':' + t.number;
}
const key = (t: Target) => JSON.stringify([t.taskId, t.type, nodeId(t)]);

function options(view: SpaceView) {
  const visible = visibleTaskIds(view.entries);
  const choices: {target:Target; label:string}[] = [];
  for (const {item: {id: taskId, title}, npmLinks} of view.entries) {
    if (!visible.has(taskId)) continue;
    choices.push({target:{type:'task', taskId}, label:title});
    for (const {name, version, removed, kind} of npmLinks ?? []) {
      if (!removed && kind === 'delivery') choices.push({target:{type:'npm', taskId, name, version}, label:name + '@' + version});
    }
  }
  for (const {repo, repoId, number, links} of view.prNodes ?? []) {
    for (const {taskId, condition} of links) if (condition && visible.has(taskId)) {
      choices.push({target:{type:'pr', taskId, repoId, number}, label:repo + '#' + number + ' · ' + condition});
    }
  }
  return choices;
}

type Props = { view: SpaceView; entry: SpaceView['entries'][number]; disabled:boolean; refresh:()=>Promise<void> };
export function DeliveryOrder({view, entry, disabled, refresh}:Props) {
  const [draft, edit] = useState<OrderCommand>();
  const [busy, setBusy] = useState(false);
  const [retry, setRetry] = useState(false);
  const [error, setError] = useState('');
  const choices = options(view);
  const sources = choices.filter(({target}) => target.type !== 'task' && target.taskId === entry.item.id);
  const steps = entry.deliverySteps ?? [];
  const find = (source: Source) => steps.find(step => key(step.source) === key(source));
  const active = draft && find(draft.source);
  const changed = draft && ((active?.revision ?? 0) !== draft.revision ||
    active?.hiddenPrerequisites || !sources.some(s => key(s.target) === key(draft.source)));
  const assigned = (step:DeliveryStep) => step.fulfilment || step.prerequisites.length || step.hiddenPrerequisites || step.missingPrerequisites;
  const labels = new Map(choices.map(c => [key(c.target), c.label]));
  function label(t:Target) {
    const name = labels.get(key(t));
    if (!name) return 'Unavailable prerequisite';
    if (t.type === 'task' || t.taskId === entry.item.id) return name;
    return name + ' · ' + labels.get(key({type:'task',taskId:t.taskId}));
  }
  function start(source:Source) {
    const step = find(source);
    setError('');
    edit({ action:'set-delivery-order', spaceId:view.space.id, operation:uuid(), source,
      revision:step?.revision ?? 0, prerequisites:step?.prerequisites ?? [], fulfilment:step?.fulfilment });
  }
  function cancel() { edit(undefined); setRetry(false); setError(''); }
  async function save(command:OrderCommand) {
    setBusy(true);
    setError('');
    try {
      await sendOrder(command);
      cancel();
      try { await refresh(); } catch { setError('Saved. Refresh the board to see the new order.'); }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Unable to save delivery order.');
      setRetry(!(e instanceof Rejected));
      if (e instanceof Rejected) {
        edit({...command, operation:uuid()});
        await refresh().catch(() => {});
      }
    } finally { setBusy(false); }
  }
  if (!sources.length && !draft && !error) return null;
  const visibleSteps = steps.filter(assigned);
  const available = sources.filter(s => !visibleSteps.some(step => key(step.source) === key(s.target)));
  return <fieldset className="delivery-order task-pulls" disabled={disabled || busy} data-unsaved-order={!!draft}>
    <legend>Delivery order</legend>
    {visibleSteps.map(step => <div key={key(step.source)} className="order-rule">
      <div><b>{label(step.source)}</b>
        <small>{step.fulfilment ? owners[step.fulfilment] : 'Owner unspecified'} · {step.state}</small>
        {step.prerequisites.map(t => <small key={key(t)}>Requires {label(t)}</small>)}
        {!!step.hiddenPrerequisites && <small>Expand folded tasks to edit hidden prerequisites.</small>}
        {!!step.missingPrerequisites && <small>Missing prerequisite. Saving replaces missing links.</small>}
        <span>{step.nextAction}</span>
      </div>
      <button type="button" aria-label={'Edit order for ' + label(step.source)} disabled={!!draft || !!step.hiddenPrerequisites}
        onClick={() => start(step.source)}><Icon name="edit" /></button>
    </div>)}
    {!draft && !!available.length && <button className="pull-add" type="button"
      onClick={() => start(available[0].target as Source)}>+ Set prerequisites or owner</button>}
    {draft && <form className="pull-edit" onKeyDown={e => {
      if (e.key === 'Escape') { e.preventDefault(); if (!busy) cancel(); }
    }} onSubmit={e => {e.preventDefault(); void save(draft);}}>
      <fieldset disabled={!!changed || retry}>
        {active && assigned(active) ? <b>{label(draft.source)}</b> :
          <label>Delivery<select value={key(draft.source)} onChange={e => start(available.find(s => key(s.target) === e.target.value)!.target as Source)}>
            {available.map(s => <option key={key(s.target)} value={key(s.target)}>{s.label}</option>)}
          </select></label>}
        <label>Owner<select value={draft.fulfilment ?? ''} onChange={e => edit({...draft, fulfilment:(e.target.value || undefined) as Fulfilment | undefined})}>
          <option value="">Unspecified</option>
          {Object.entries(owners).map(([id,name]) => <option key={id} value={id}>{name}</option>)}
        </select></label>
        {draft.prerequisites.map(t => <div key={key(t)} className="order-rule">{label(t)}
          <button type="button" aria-label={'Remove prerequisite ' + label(t)}
            onClick={() => edit({...draft, prerequisites:draft.prerequisites.filter(p => key(p) !== key(t))})}><Icon name="close" /></button>
        </div>)}
        <label>Waits for<select value="" onChange={e => {
          const match = choices.find(c => key(c.target) === e.target.value);
          if (match) edit({...draft, prerequisites:[...draft.prerequisites,match.target]});
        }}>
          <option value="">Add a prerequisite…</option>
          {choices.filter(({target}) => nodeId(target) !== nodeId(draft.source) &&
            !(target.type === 'task' && target.taskId === entry.item.id) &&
            !draft.prerequisites.some(t => key(t) === key(target))).map(({target}) =>
            <option key={key(target)} value={key(target)}>{label(target)}</option>)}
        </select></label>
        <small>For this space only. Assigning an owner grants no permission to merge or publish.</small>
        {active && assigned(active) && !draft.fulfilment && !draft.prerequisites.length &&
          <small>Saving clears this order and owner.</small>}
      </fieldset>
      {!!changed && !retry && <p role="alert">Delivery order changed. Cancel and reopen to edit.</p>}
      <div className="pull-buttons">
        <button type="button" onClick={cancel}>Cancel</button>
        <button type="submit" className="primary" disabled={!!changed && !retry}>{retry ? 'Retry save' : 'Save delivery order'}</button>
      </div>
    </form>}
    {error && <p role="alert">{error}</p>}
  </fieldset>;
}
