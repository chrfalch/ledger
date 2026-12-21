import { useEffect, useId, useState } from 'react';
import type { StepRule, StepState } from '../core/step.js';
import { conditionalLayout, conditionalSize, type ConditionalId, type ConditionalLayout } from './conditionalLayout';
import './conditional-branch.css';

type Props = {
  step: StepRule;
  title: string;
  onInspect?: () => void;
  state?: StepState;
  completed?: boolean;
  skipFrom?: 'ask' | 'approval';
};

const owners = { ledger: 'Ledger', agent: 'Agent', operator: 'Operator' };
type Tone = 'normal' | 'active' | 'done' | 'muted';

// A skip does not tell us whether the operator skipped before or after
// evaluating a condition. Show the outcome without inventing a decision.
function tones(state?: StepState, completed?: boolean, skipFrom?: Props['skipFrom']): Record<ConditionalId, Tone> {
  if (!state) return {ask:'normal', approval:'normal', work:'normal', skip:'normal', join:'normal'};
  const skipped = state.status === 'skipped';
  const ready = state.status === 'ready';
  const waiting = state.status === 'waiting' && (!!state.available?.length || state.approval === 'declined');
  return {
    ask: state.status === 'pending' ? 'active' : state.decision === 'apply' || skipFrom ? 'done' : 'muted',
    approval: waiting ? 'active' : state.approval === 'approved' || skipFrom === 'approval' ? 'done' : 'muted',
    work: ready ? (completed ? 'done' : 'active') : 'muted',
    skip: skipped ? 'done' : 'muted',
    join: skipped || (ready && completed) ? 'done' : 'muted',
  };
}

export function ConditionalBranch({step, title, state, onInspect, completed, skipFrom}: Props) {
  const [result, setResult] = useState<{rule:StepRule; layout:ConditionalLayout | null}>();
  const marker = useId();
  const size = conditionalSize(step);
  const layout = result?.rule === step ? result.layout : undefined;
  useEffect(() => {
    let cancelled = false;
    conditionalLayout(step).then(
      layout => { if (!cancelled) setResult({rule:step, layout}); },
      () => { if (!cancelled) setResult({rule:step, layout:null}); },
    );
    return () => { cancelled = true; };
  }, [step]);

  const skippedAt = state?.status === 'skipped' && state.decision === 'skip'
    ? skipFrom ?? (state.actor === 'agent' || state.actor === 'Ledger' ? 'ask' : undefined)
    : undefined;
  const tone = tones(state, completed, skippedAt);
  const owner = step.decider && owners[step.decider];
  const declined = state?.approval === 'declined';
  const labels: Record<ConditionalId, [string,string]> = {
    ask: [owner + (skippedAt === 'ask' ? ' · No' : tone.ask === 'done' ? ' · Yes' : tone.ask === 'active' ? ' · Pending' : ' decides'), step.when ?? ''],
    approval: [skippedAt === 'approval' ? 'Operator' : tone.approval === 'done' ? '✓ Approved' : 'Operator approval',
      skippedAt === 'approval' ? 'Chose to skip' : declined ? 'Declined · Paused' : tone.approval === 'done' ? 'May proceed' : 'Decline pauses'],
    work: [tone.work === 'done' ? '✓ Verified' : tone.work === 'active' ? 'Step applies' : 'Do the work', title],
    skip: [tone.skip === 'done' ? 'Skipped' : 'Skip step', 'Continue without work'],
    join: ['', ''],
  };
  const description = [title, step.when && owner + ' decides whether this applies. ' + step.when,
    step.approvalRequired && 'Operator approval required. Declining pauses the step.',
    'Skipping bypasses the work.', state?.reason].filter(Boolean).join(' ');
  const Root = onInspect ? 'button' : 'div';
  return <Root className="conditional-branch" data-status={state?.status ?? 'definition'} data-ready={!!layout}
    style={{height:size.height, maxWidth:size.width}} aria-label={description}
    {...(onInspect ? { type:'button' as const, onClick:onInspect, 'aria-haspopup':'dialog' as const } : {role:'group'})}>
    {!layout ? <span className="branch-placeholder">
      <b>{title}</b>
      <span>{step.when}</span>
      {step.approvalRequired && <span>Operator approval required</span>}
      {layout === null && <span>Branch preview unavailable</span>}
    </span> : <>
      <svg aria-hidden="true" viewBox={'0 0 ' + size.width + ' ' + size.height} preserveAspectRatio="none">
        <defs>{(['normal','muted','done'] as const).map(color => <marker key={color} id={marker + color}
          markerUnits="userSpaceOnUse" markerWidth="10" markerHeight="8" refX="5" refY="8">
          <path d="M0 0H10L5 8Z" className="branch-arrow" data-tone={color} />
        </marker>)}</defs>
        {layout.edges.map(({id,path,source,target,label}) => {
          const taken = target === 'skip' ? source === skippedAt : tone[source] === 'done' && tone[target] !== 'muted';
          const color = !state ? 'normal' : taken ? 'done' : 'muted';
          return <g key={id} data-tone={color}>
            <path d={path} data-branch-edge={id} fill="none" stroke="currentColor" strokeWidth="1.8"
              markerEnd={target === 'join' ? undefined : 'url(#' + marker + color + ')'} />
            {label && <text x={label.x} y={label.y} fill="currentColor" textAnchor="middle" dominantBaseline="central">
              {label.text}
            </text>}
          </g>;
        })}
      </svg>
      {layout.nodes.map(({id,x,y,width,height}) =>
        <span key={id} className="branch-part" data-part={id} data-tone={tone[id]} aria-hidden="true"
          style={{left:x / size.width * 100 + '%', top:y, width:width / size.width * 100 + '%', height}}>
          {id !== 'join' && <>
            <span>{labels[id][0]}</span>
            <span title={labels[id][1]}>{labels[id][1]}</span>
          </>}
        </span>)}
    </>}
  </Root>;
}
