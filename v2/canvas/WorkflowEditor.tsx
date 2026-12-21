import { useLayoutEffect, useRef, useState } from 'react';
import type { Blueprint, Definition, Field, Revision } from '../procedures/types.js';
import type { StepRule } from '../core/step.js';
import { WorkflowGraph } from './WorkflowGraph';
import { ruleLabel } from './Step';
import { uuid } from './api';

type Entry = { step: Blueprint; parent?: Blueprint; path: string };
export function outline(plan: Blueprint) {
  const entries = new Map<string, Entry>();
  function visit(step: Blueprint, path: string, parent?: Blueprint) {
    entries.set(step.key, {step, parent, path});
    step.children?.forEach((child,i) => visit(child, parent ? path + '.' + (i+1) : String(i+1), step));
  }
  visit(plan, 'Root');
  return entries;
}

function properties({step:s, parent, path}: Entry, entries: Map<string, Entry>) {
  const ref = (key:string) => {
    const e = entries.get(key);
    return e ? e.path + ' · ' + e.step.title : key;
  };
  return {
    Position: path, Parent: parent && ref(parent.key), Title:s.title, Goal:s.description?.goal,
    Context:s.description?.context, 'Done when':s.description?.acceptanceCriteria,
    Repository:s.description?.repository, Branch:s.description?.branch, PR:s.description?.pullRequest,
    Links:s.description?.links.join('\n'), Requirements:s.requirements?.join(', '),
    Container:s.containerOnly ? 'Yes' : '', Rule:s.step && ruleLabel(s.step),
    'Waits for':s.dependsOn?.map(ref).join('\n'),
    Checklist:s.rows?.map(row => [row.title,row.link].filter(Boolean).join(' · ')).join('\n'),
  };
}

export function WorkflowDiff({before, after}: {before: Definition; after: Revision}) {
  const old = outline(before.plan);
  const next = outline(after.plan);
  const changes: React.ReactNode[] = [];
  function compare(label: string, left = '', right = '') {
    if (left !== right) changes.push(<div key={changes.length}><b>{label}</b>
      {left && <del>− {left}</del>}{right && <ins>+ {right}</ins>}
    </div>);
  }
  compare('Inputs', before.fields.join(', '), (after.fields ?? before.fields).join(', '));
  for (const key of new Set([...old.keys(), ...next.keys()])) {
    const a = old.get(key);
    const b = next.get(key);
    const entry = (b ?? a)!;
    const left = a && properties(a,old);
    const right = b && properties(b,next);
    for (const field of Object.keys((left ?? right)!) as (keyof ReturnType<typeof properties>)[]) {
      compare(entry.path + ' · ' + entry.step.title + ' · ' + field, left?.[field], right?.[field]);
    }
  }
  return <section className="workflow-diff">
    <h3>Changes · v{before.version} → v{before.version + 1}</h3>
    <p>{after.rationale}</p>
    {!!after.evidence?.length && <ul>{after.evidence.map((text,i) => <li key={i}>{text}</li>)}</ul>}
    {changes.length ? changes : <p>No changes</p>}
  </section>;
}

const signals = { 'pr-approved':'PR approved', 'pr-merged':'PR merged', 'npm-published':'npm published' };
type Props = {
  draft: Revision;
  definition: Definition;
  change: (draft:Revision) => void;
  fields: Record<Field,string>;
  busy: boolean;
  review: (save:boolean) => void;
};

export function WorkflowEditor({draft, definition, fields, busy, change, review}: Props) {
  const [key, select] = useState(draft.plan.key);
  const field = useRef<HTMLInputElement>(null);
  const entries = outline(draft.plan);
  const {step, parent, path} = entries.get(key)!;
  const pinned = definition.includes.some((_,i) => key.startsWith('nested-' + i + '-'));
  const siblings = parent?.children ?? [];
  const index = siblings.indexOf(step);
  const inputs = draft.fields ?? definition.fields;
  const rule = step.step;
  const rows = step.rows ?? [];
  function edit(mutate:(node:Blueprint, parent?:Blueprint) => void) {
    const plan = structuredClone(draft.plan);
    const entry = outline(plan).get(key)!;
    mutate(entry.step, entry.parent);
    change({...draft, plan});
  }
  // Focus the new step in the same paint. A delayed frame can steal
  // focus from the condition field when editing quickly on a phone.
  const focusTitle = useRef(false);
  useLayoutEffect(() => {
    if (!focusTitle.current) return;
    focusTitle.current = false;
    field.current?.scrollIntoView({block:'center'});
    field.current?.select();
  }, [key]);
  function pick(next:string) {
    focusTitle.current = next !== key;
    select(next);
  }
  function move(delta:number) {
    edit((_,group) => {
      const list = group!.children!;
      list.splice(index + delta, 0, ...list.splice(index,1));
    });
  }
  function remove() {
    if (!window.confirm('Remove this step, its descendants and all references to them from this draft?')) return;
    const removed = outline(step);
    const plan = structuredClone(draft.plan);
    const group = outline(plan).get(parent!.key)!.step;
    group.children!.splice(index,1);
    if (!group.children!.length) delete group.children;
    for (const {step:s} of outline(plan).values()) {
      if (!s.dependsOn) continue;
      s.dependsOn = s.dependsOn.filter(dep => !removed.has(dep));
      if (!s.dependsOn.length) delete s.dependsOn;
    }
    change({...draft, plan});
    pick(group.key);
  }
  function setRule(next: StepRule) {
    edit(s => {
      if (next.decider || next.approvalRequired) s.step = next;
      else delete s.step;
    });
  }
  const invalid = [...entries.values()].find(({step:s}) =>
    !s.title.trim() || (s.step?.decider && !s.step.when?.trim()) || s.rows?.some(row => !row.title.trim()));
  const valid = !invalid && !!draft.rationale.trim() && (draft.evidence?.length ?? 0) <= 10 &&
    draft.evidence?.every(text => text.length <= 240) !== false;
  return <fieldset className="workflow-editor" disabled={busy}>
    <legend>Edit workflow · v{definition.version}</legend>
    <label>Step to edit
      <select value={key} onChange={e => select(e.target.value)}>
        {[...entries.values()].map(e => <option key={e.step.key} value={e.step.key}>{e.path} · {e.step.title}</option>)}
      </select>
    </label>
    {pinned && <p>Included workflow · pinned to its saved version</p>}
    <fieldset className="draft-step" disabled={pinned}>
    <div className="draft-actions">
      <button onClick={() => {
        const id = uuid();
        edit(s => (s.children ??= []).push({key:id,title:'New step'}));
        pick(id);
      }}>Add substep</button>
      {parent && <>
        <button disabled={index <= 0} onClick={() => move(-1)}>Move up</button>
        <button disabled={index === siblings.length-1} onClick={() => move(1)}>Move down</button>
        <button onClick={remove}>Remove step</button>
      </>}
    </div>
    <label>Step title<input ref={field} value={step.title} onChange={e => edit(s => s.title = e.target.value)} /></label>
    {(['goal','context','acceptanceCriteria'] as const).map(k => <label key={k}>
      {{goal:'Goal',context:'Context',acceptanceCriteria:'Done when'}[k]}
      <textarea rows={2} value={step.description?.[k] ?? ''} onChange={e => edit(s => {
        (s.description ??= {context:'', goal:'', acceptanceCriteria:'', links:[]})[k] = e.target.value;
      })}/>
    </label>)}
    {parent && <details key={'deps-'+key}><summary>Waits for · {step.dependsOn?.length ?? 0}</summary>
      <p>Prerequisites determine execution order. Moving steps only changes the outline.</p>
      {[...entries.values()].filter(e => e.parent && e.step !== step &&
        !e.path.startsWith(path + '.') && !path.startsWith(e.path + '.')).map(({step:other,path}) =>
        <label className="repeat-choice" key={other.key}>
          <input type="checkbox" checked={step.dependsOn?.includes(other.key) ?? false} onChange={e => edit(s => {
            if (e.target.checked) (s.dependsOn ??= []).push(other.key);
            else s.dependsOn = s.dependsOn?.filter(k => k !== other.key);
          })}/>{path} · {other.title}
        </label>)}
    </details>}
    <label>Who decides
      <select value={rule?.decider ?? ''} onChange={e => {
        const decider = e.target.value as StepRule['decider'];
        setRule({...rule?.approvalRequired && {approvalRequired:true}, ...decider && {decider,
          ...decider === 'ledger' ? {signal:'pr-approved',when:signals['pr-approved']} : {when:rule?.when ?? ''}}});
      }}>
        <option value="">Always applies</option><option value="operator">Operator</option>
        <option value="agent">Agent</option><option value="ledger">Ledger</option>
      </select>
    </label>
    {rule?.decider && <label>Applies when
      {rule.decider === 'ledger' ? <select value={rule.signal} onChange={e => {
        const signal = e.target.value as keyof typeof signals;
        setRule({...rule,signal,when:signals[signal]});
      }}>
        {Object.entries(signals).map(([k,v]) => <option key={k} value={k}>{v}</option>)}
      </select> : <input maxLength={240} value={rule.when} onChange={e => setRule({...rule,when:e.target.value})}/>}
    </label>}
    <label className="repeat-choice"><input type="checkbox" checked={!!rule?.approvalRequired}
      onChange={e => setRule({...rule,approvalRequired:e.target.checked})}/> Require operator approval</label>
    <details key={'rows-'+key}><summary>Checklist · {rows.length}</summary>
      {rows.map((row,i) => <div className="draft-actions" key={i}>
        <input aria-label={'Checklist item ' + (i+1)} value={row.title} onChange={e => edit(s => s.rows![i].title=e.target.value)} />
        <button onClick={() => edit(s => s.rows!.splice(i,1))}>Remove item</button>
      </div>)}
      <button onClick={() => edit(s => (s.rows ??= []).push({title:''}))}>Add item</button>
    </details>
    <details key={'details-'+key}><summary>Repository, links and requirements</summary>
      <label>Repository<input placeholder="owner/repository" value={step.description?.repository ?? ''}
        onChange={e => edit(s => {
          const d = s.description ??= {context:'', goal:'', acceptanceCriteria:'', links:[]};
          if (e.target.value) d.repository = e.target.value;
          else delete d.repository;
        })}/></label>
      <label>Links (one per line)<textarea value={step.description?.links.join('\n') ?? ''}
        onChange={e => edit(s => {
          (s.description ??= {context:'', goal:'', acceptanceCriteria:'', links:[]}).links =
            e.target.value ? e.target.value.split('\n') : [];
        })}/></label>
      <label>Requirements (one per line)<textarea value={step.requirements?.join('\n') ?? ''}
        placeholder={'runtime.node24\ntool.xcode'}
        onChange={e => edit(s => {
          if (e.target.value) s.requirements = e.target.value.split('\n');
          else delete s.requirements;
        })}/></label>
    </details>
    </fieldset>
    <details><summary>Workflow inputs · {inputs.length}</summary>
      {definition.reviewer && <p>Reviewer inputs are fixed.</p>}
      {(Object.keys(fields) as Field[]).map(f => <label key={f} className="repeat-choice">
        <input type="checkbox" disabled={!!definition.reviewer} checked={inputs.includes(f)}
          onChange={e => change({...draft,fields:e.target.checked ? [...inputs,f] : inputs.filter(i => i !== f)})}/>
        {fields[f]} <code>{'{{'+f+'}}'}</code>
      </label>)}
    </details>
    <label>Rationale<textarea rows={2} maxLength={500} value={draft.rationale} placeholder="Why change this workflow?"
      onChange={e => change({...draft,rationale:e.target.value})}/></label>
    <label>Evidence (one per line)<textarea rows={2} value={draft.evidence?.join('\n') ?? ''}
      onChange={e => change({...draft,evidence:e.target.value.split('\n')})}/></label>
    {invalid && <p role="alert">Complete the title, checklist or condition on step {invalid.path}.</p>}
    {!invalid && draft.rationale.trim() && !valid && <p role="alert">Use up to 10 evidence lines of 240 characters each.</p>}
    <footer><button disabled={!valid} onClick={() => review(true)}>Save draft</button>
      <button disabled={!valid} className="primary" onClick={() => review(false)}>Preview changes</button></footer>
    {!invalid && <details><summary>Draft graph · select a step to edit</summary>
      <WorkflowGraph plan={draft.plan} edit={pick}/>
    </details>}
  </fieldset>;
}
