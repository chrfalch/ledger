import { useState } from 'react';
import type { StepRule, StepState } from '../core/step.js';
import { ConditionalBranch } from './ConditionalBranch';

type Scenario = {
  label: string;
  state: Omit<StepState, 'revision'>;
  completed?: boolean;
  skipFrom?: 'ask' | 'approval';
};

export function BranchSimulation({ step, title }: { step: StepRule; title: string }) {
  const [open, toggle] = useState(false);
  const [index, choose] = useState(0);
  const scenarios: Scenario[] = [];
  const decision = step.when ? 'apply' : undefined;
  const next = 'Other prerequisites still apply.';
  if (step.when) scenarios.push(
    { label:'Unknown', state:{status:'pending', reason:'Wait for a decision or evidence.'} },
    { label:'No', skipFrom:'ask', state:{status:'skipped', decision:'skip', reason:'Bypass this step. ' + next} },
  );
  if (step.approvalRequired) scenarios.push(
    { label:step.when ? 'Yes · awaiting approval' : 'Awaiting approval',
      state:{status:'waiting', decision, available:['approve','decline','skip'], reason:'Wait for the operator.'} },
    { label:'Declined', state:{status:'waiting', decision, approval:'declined', reason:'Stay here until approved or explicitly skipped.'} },
    { label:'Explicit skip', skipFrom:'approval', state:{status:'skipped', decision:'skip', reason:'Continue without doing the work. ' + next} },
  );
  const ready = { status:'ready', decision, approval:step.approvalRequired ? 'approved' : undefined } as const;
  scenarios.push(
    { label:step.approvalRequired ? 'Approved' : 'Yes', state:{...ready, reason:'Do the work. Verification is still required.'} },
    { label:'Work verified', completed:true, state:{...ready, reason:'This step is complete. ' + next} },
  );
  const example = scenarios[index];
  return <details className="branch-simulation" onToggle={e => toggle(e.currentTarget.open)}>
    <summary>Try a decision</summary>
    {open && <>
      <p>Simulation only. No decisions are recorded.</p>
      <label>Simulate outcome<select value={index} onChange={e => choose(Number(e.target.value))}>
        {scenarios.map(({label}, i) => <option key={label} value={i}>{label}</option>)}
      </select></label>
      <p role="status">{example.state.reason}</p>
      <ConditionalBranch title={title} step={step} completed={example.completed} skipFrom={example.skipFrom}
        state={{revision:0, ...example.state}} />
    </>}
  </details>;
}
