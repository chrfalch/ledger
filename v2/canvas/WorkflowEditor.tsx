import { useRef, useState, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import type { Blueprint, Definition, Field, Revision } from '../procedures/types.js';
import { uuid } from './api';
import { usePicker } from './ChoicePicker';
import { Icon } from './icons';
import { Criteria, GrowingText } from './InPlace';
import { RuleCard } from './Rules';
import { addMenu, plain, repositoryMenu, rules, type Change } from './ruleText';
import { Value } from './Settings';
import { applyRule, edited, includedIn, keptBy, moved, outline, problem, removed, stepContext, unchanged, type Problem, type Step } from './workflowText';
import { WorkflowGraph } from './WorkflowGraph';

function properties({ step: s, parent, path }: Step, name: (key: string) => string, plan: Blueprint) {
  return {
    Position: path, Parent: parent && name(parent.key), Title: s.title, Goal: s.description?.goal,
    Context: s.description?.context, 'Done when': s.description?.acceptanceCriteria,
    Repository: s.description?.repository, Branch: s.description?.branch, PR: s.description?.pullRequest,
    Links: s.description?.links.join('\n'), Requirements: s.requirements?.join(', '),
    Container: s.containerOnly ? 'Yes' : '',
    Rule: s.step && rules(stepContext(plan, s.key)).filter(rule => rule.key === 'approval' || rule.key === 'condition').map(plain).join(' '),
    'Waits for': s.dependsOn?.map(name).join('\n'),
    Checklist: s.rows?.map(row => [row.title, row.link].filter(Boolean).join(' · ')).join('\n'),
  };
}

export function WorkflowDiff({before, after, title}: {before: Definition; after: Revision; title?: string}) {
  const old = outline(before.plan);
  const next = outline(after.plan);
  // One name for both sides, so that a new title is one difference and not one for every step that names it.
  const name = (key: string) => (next.get(key) ?? old.get(key))?.step.title ?? key;
  const changes: ReactNode[] = [];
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
    const left = a && properties(a, name, before.plan);
    const right = b && properties(b, name, after.plan);
    for (const field of Object.keys((left ?? right)!) as (keyof ReturnType<typeof properties>)[]) {
      compare(entry.path + ' · ' + entry.step.title + ' · ' + field, left?.[field], right?.[field]);
    }
  }
  return <section className="workflow-diff">
    <h3>{title ?? `Changes · v${before.version} → v${before.version + 1}`}</h3>
    <p>{after.rationale}</p>
    {!!after.evidence?.length && <ul>{after.evidence.map((text,i) => <li key={i}>{text}</li>)}</ul>}
    {changes.length ? changes : <p>No changes</p>}
  </section>;
}

type Edit = (plan: Blueprint, /** Typing in one field is undone as a whole. */ typing?: string) => void;
const parts = { goal: 'Goal', context: 'Context', acceptanceCriteria: 'Done when' } as const;
type Part = keyof typeof parts;

function StepCard({ entry: { step, parent, path }, plan, definition, repositories, wrong, stuck, busy, edit, add, remove }: {
  entry: Step; plan: Blueprint; definition: Definition; repositories: string[]; wrong?: Problem; /** Why it cannot be removed. */ stuck?: string; busy: boolean;
  edit: Edit; add: (parent: string) => void; remove: (key: string) => void;
}) {
  const { key } = step;
  const root = useRef<HTMLLIElement>(null);
  const [opened, setOpened] = useState<string[]>([]);
  const context = stepContext(plan, key, repositories);
  const run = (change: Change) => edit(applyRule(plan, key, change));
  const { at, start, choose, picker, word } = usePicker<Change>({ root, locked: busy, run: change => {
    flushSync(() => run(change));
    // The changed word can be another element now.
    if (document.activeElement === document.body) word('add')?.focus();
  } });
  const included = includedIn(definition, key);
  const sentences = rules(context);
  const first = parent && !step.dependsOn?.length;
  const heading = <span className="step-path" aria-hidden="true">{parent ? path : 'All'}</span>;
  const { rows = [], description } = step;
  if (included) return <li className="draft-step" data-step={key} data-depth={Math.min(path.split('.').length, 4)}>
    <div className="step-head">{heading}<b>{step.title}</b></div>
    {description?.goal && <p>{description.goal}</p>}
    {sentences.map(rule => <p key={rule.key}>{plain(rule)}</p>)}
    <small>From the workflow “{included.title}”, version {included.version}. Change it there.</small>
  </li>;

  const type = (field: string, mutate: (step: Blueprint) => void) => edit(edited(plan, key, mutate), key + ' ' + field);
  const write = (part: Part | 'links', text: string) => type(part, target => {
    const about = target.description ??= { context: '', goal: '', acceptanceCriteria: '', links: [] };
    if (part === 'links') about.links = text ? text.split('\n') : []; else about[part] = text;
  });
  function open(part: string) {
    flushSync(() => part === 'rows' ? edit(edited(plan, key, target => { (target.rows ??= []).push({ title: '' }); })) : setOpened([...opened, part]));
    const fields = root.current!.querySelectorAll<HTMLElement>(`[data-part="${part}"] :is(textarea, input)`);
    fields[fields.length - 1]?.focus();
  }
  const closed = (Object.keys(parts) as Part[]).filter(part => !description?.[part] && !opened.includes(part));
  const index = parent?.children!.indexOf(step) ?? 0;
  const name = step.title || 'this step';
  const told = (field: string) => wrong?.at === field ? { 'aria-invalid': true, 'aria-describedby': 'workflow-problem' } : {};
  return <li className="draft-step" data-step={key} data-depth={Math.min(parent ? path.split('.').length : 0, 4)} ref={root}>
    <div className="step-head">{heading}
      <GrowingText className="step-title" aria-label={parent ? `Name of step ${path}` : 'Name of the workflow'} value={step.title} readOnly={busy} enterKeyHint="done" {...told('title')}
        onKeyDown={event => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) event.preventDefault(); }} onChange={event => type('title', target => { target.title = event.target.value.replace(/\n/g, ' '); })} /></div>
    {(Object.keys(parts) as Part[]).filter(part => !closed.includes(part)).map(part => <div key={part} className="step-part" data-part={part}>
      <span aria-hidden="true">{parts[part]}</span>
      {part === 'acceptanceCriteria' ? <Criteria value={description?.[part] ?? ''} onChange={text => write(part, text)} /> :
        <GrowingText aria-label={parts[part]} value={description?.[part] ?? ''} readOnly={busy} onChange={event => write(part, event.target.value)} />}
    </div>)}
    {(first || !!sentences.length) && <ul className="rule-list">
      {first && <li className="step-first">No other step has to be done first.</li>}
      {sentences.map(rule => <RuleCard key={rule.key} rule={rule} locked={busy} at={at} start={start} change={choose}>{picker(rule.key, plain(rule))}</RuleCard>)}
    </ul>}
    {!!rows.length && <div className="step-part" data-part="rows" role="group" aria-label="Checklist"><span aria-hidden="true">Checklist</span><ul>
      {rows.map((row, at) => <li key={at}><GrowingText aria-label={'Check ' + (at + 1)} value={row.title} readOnly={busy} enterKeyHint="next"
        onKeyDown={event => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); if (row.title.trim()) open('rows'); } }} onChange={event => type('row' + at, target => { target.rows![at].title = event.target.value.replace(/\n/g, ' '); })} />
        <button type="button" title="Remove check" aria-label={'Remove check · ' + row.title} disabled={busy} onClick={() => {
          flushSync(() => edit(edited(plan, key, target => { target.rows!.splice(at, 1); if (!target.rows!.length) delete target.rows; })));
          (root.current!.querySelector<HTMLElement>('[data-part=rows] textarea') ?? word('add'))?.focus();
        }}><Icon name="close" /></button></li>)}
    </ul></div>}
    <div className="step-add">
      <button type="button" className="link" data-word="add" aria-haspopup="listbox" aria-expanded={at === 'add'} disabled={busy} onClick={() => start('add', 'add', addMenu(context))}><Icon name="add" />Rule</button>
      {closed.map(part => <button key={part} type="button" className="link" disabled={busy} onClick={() => open(part)}><Icon name="add" />{parts[part]}</button>)}
      <button type="button" className="link" disabled={busy} onClick={() => open('rows')}><Icon name="add" />Check</button>
    </div>
    {picker('add', 'Add a rule')}
    <details className="step-more" open={wrong?.at === 'links' || undefined}><summary>Repository, links{parent && ', move and remove'}<span className="sr-only"> · {name}</span></summary>
      <div className="step-part"><span aria-hidden="true">Repository</span><Value id="repository" at={at} locked={busy} icon={description?.repository ? 'repository' : undefined} empty={!description?.repository} label="Change the repository"
        open={() => start('repository', 'repository', repositoryMenu(context))}>{description?.repository ?? 'Choose a repository'}</Value></div>
      {picker('repository', 'Repository')}
      <div className="step-part" data-part="links"><span aria-hidden="true">Links</span>
        <GrowingText aria-label="Links, one on each line" placeholder="https://…" value={description?.links.join('\n') ?? ''} readOnly={busy} {...told('links')} onChange={event => write('links', event.target.value)} /></div>
      <div className="step-actions">
        <button type="button" className="secondary" disabled={busy} onClick={() => add(key)}>Add a step inside</button>
        {parent && <><button type="button" className="secondary" disabled={busy || index <= 0} onClick={() => edit(moved(plan, key, -1))}>Move up</button>
          <button type="button" className="secondary" disabled={busy || index === parent.children!.length - 1} onClick={() => edit(moved(plan, key, 1))}>Move down</button>
          <button type="button" className="danger" disabled={busy || !!stuck} onClick={() => remove(key)}>Remove step</button></>}
      </div>
      {parent && <small>{stuck ?? 'Moving a step changes the list. The rules decide what comes first.'}</small>}
    </details>
  </li>;
}

type Props = {
  draft: Revision; definition: Definition; repositories: string[]; fields: Record<Field, string>; busy: boolean;
  /** What happens to the edits when this page closes. */
  keeping: ReactNode;
  change: (draft: Revision) => void; review: (save: boolean) => void;
};

/** A draft of the next version. Every step is on the page, and nothing changes a run before it is published. */
export function WorkflowEditor({ draft, definition, repositories, fields, busy, keeping, change, review }: Props) {
  const root = useRef<HTMLDivElement>(null);
  const [past, setPast] = useState<{ typing?: string; draft: Revision }[]>([]);
  const [tried, setTried] = useState(false);
  const [note, setNote] = useState('');
  const { plan } = draft;
  const inputs = draft.fields ?? definition.fields;
  const nothing = unchanged(draft, definition);
  const wrong = tried ? problem(draft, fields) ?? (nothing ? { at: 'title', text: 'Nothing is different from the published version yet.' } : undefined) : undefined;
  function update(next: Revision, typing?: string) {
    if (!typing || past.at(-1)?.typing !== typing) setPast([...past.slice(-99), { typing, draft }]);
    setNote('');
    change(next);
  }
  const edit: Edit = (next, typing) => update({ ...draft, plan: next }, typing);
  function show(key: string | undefined, at: string) {
    const card = key === undefined ? root.current : root.current?.querySelector<HTMLElement>(`[data-step="${CSS.escape(key)}"]`);
    const field = card?.querySelector<HTMLElement>({ title: '.step-title', links: '[data-part=links] textarea', rationale: '#workflow-why', evidence: '#workflow-evidence', inputs: '#workflow-inputs summary' }[at] ?? '.step-title');
    field?.focus({ preventScroll: true });
    (field ?? card)?.scrollIntoView({ block: 'center' });
    return field;
  }
  function add(parent: string) {
    const key = uuid();
    // A phone only opens its keyboard inside the tap itself.
    flushSync(() => edit(edited(plan, parent, step => { (step.children ??= []).push({ key, title: '' }); })));
    show(key, 'title');
  }
  function remove(key: string) {
    const { step, parent } = outline(plan).get(key)!;
    const inside = outline(step).size - 1;
    flushSync(() => { edit(removed(plan, key)); setNote(`“${step.title}”${inside ? ` and the ${inside === 1 ? 'step' : inside + ' steps'} in it` : ''} removed.`); });
    show(parent!.key, 'title');
  }
  function undo() {
    const last = past.at(-1)!;
    // What it is based on can be newer than this step back.
    flushSync(() => { setPast(past.slice(0, -1)); setNote('The last edit is undone.'); change({ ...last.draft, version: draft.version, expected: draft.expected }); });
    (root.current?.querySelector<HTMLElement>('.draft-about button') ?? root.current?.querySelector<HTMLElement>('h3'))?.focus({ preventScroll: true });
  }
  function submit(save: boolean) {
    const found = problem(draft, fields);
    flushSync(() => setTried(true));
    if (found) return void show(found.key, found.at);
    if (!nothing) review(save);
  }
  return <div className="workflow-editor rules" ref={root}>
    <div className="draft-about"><h3 tabIndex={-1}>Draft of version {definition.version + 1}</h3>
      {!!past.length && <button type="button" className="link" aria-label="Undo the last edit" disabled={busy} onClick={undo}>Undo</button>}
      <p>Runs use version {definition.version} until you publish this. {keeping}</p><p role="status">{note}</p></div>
    <ol className="draft-steps">{[...outline(plan).values()].map(entry => <StepCard key={entry.step.key} entry={entry} plan={plan} definition={definition} repositories={repositories} busy={busy}
      wrong={wrong && wrong.key === entry.step.key ? wrong : undefined} stuck={entry.parent && keptBy(draft, definition, entry.step.key)} edit={edit} add={add} remove={remove} />)}</ol>
    <button type="button" className="draft-add" disabled={busy} onClick={() => add(plan.key)}><Icon name="add" />Add step</button>
    <details id="workflow-inputs"><summary>What a run asks for · {inputs.length ? inputs.map(field => fields[field]).join(', ') : 'nothing'}</summary>
      <p>{definition.reviewer ? 'A review always asks for the same things.' : 'Write the token in a name or text. Each run fills it in.'}</p>
      {(Object.keys(fields) as Field[]).map(field => <label key={field} className="repeat-choice">
        <input type="checkbox" disabled={busy || !!definition.reviewer} checked={inputs.includes(field)}
          onChange={event => update({ ...draft, fields: event.target.checked ? [...inputs, field] : inputs.filter(other => other !== field) })} />
        {fields[field]} <code>{'{{' + field + '}}'}</code>
      </label>)}
    </details>
    <details><summary>Draw the steps</summary><WorkflowGraph plan={plan} edit={key => show(key, 'title')} /></details>
    <details><summary>What is different from version {definition.version}</summary><WorkflowDiff before={definition} after={draft} /></details>
    <section className="draft-why"><h3>Before you save</h3>
      <label>Why change it?<textarea id="workflow-why" rows={2} maxLength={500} value={draft.rationale} readOnly={busy} aria-invalid={wrong?.at === 'rationale' || undefined} placeholder="The old step did not say which machine."
        onChange={event => update({ ...draft, rationale: event.target.value }, 'why')} /></label>
      <label>What showed it? One thing on each line, if you want.<textarea id="workflow-evidence" rows={2} value={draft.evidence?.join('\n') ?? ''} readOnly={busy} aria-invalid={wrong?.at === 'evidence' || undefined}
        onChange={event => update({ ...draft, evidence: event.target.value ? event.target.value.split('\n') : undefined }, 'evidence')} /></label>
    </section>
    <footer className="draft-end">
      {wrong && <p id="workflow-problem" role="alert">{wrong.text}</p>}
      <button type="button" className="secondary" disabled={busy} onClick={() => submit(true)}>Save draft</button>
      <button type="button" className="primary" disabled={busy} onClick={() => submit(false)}>Preview changes</button></footer>
  </div>;
}
