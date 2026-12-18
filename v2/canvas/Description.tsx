import { PullLink } from './Changes';
import { useId, useState } from 'react';
import { description } from '../core/description.js';
import type { Item } from '../core/planning.js';
import type { FixtureCommand } from '../server/commands.js';
import { uuid } from './api';
import './description.css';

const fields = [
  ['context', 'Context', 4, 'Explain why this work matters and include the background someone needs to pick it up.'],
  ['goal', 'Goal', 2, 'Describe the outcome this task should achieve.'],
  ['acceptanceCriteria', 'Acceptance criteria', 3, 'List the observable checks that show the work is complete.'],
  ['links', 'Links (one per line)', 2, 'Add relevant issues, pull requests, documents, or T3 threads. Put one URL on each line.'],
] as const;

export function FieldHelp({ label, text }: { label: string; text: string }) {
  const id = useId();
  return <span className="field-help">
    <button type="button" aria-label={'About ' + label} aria-describedby={id}>
      <span aria-hidden="true">i</span>
    </button>
    <span id={id} role="tooltip">{text}</span>
  </span>;
}

function values(item: Item) {
  const { context = '', goal = '', acceptanceCriteria = '', links = [] } = item.description ?? {};
  return { context, goal, acceptanceCriteria, links: links.join('\n') };
}

export function DescriptionEditor({ item, disabled, save }: {
  item: Item;
  disabled: boolean;
  save: (commands: FixtureCommand[]) => void;
}) {
  const fieldId = useId();
  const [draft, setDraft] = useState<{ revision: number; fields: ReturnType<typeof values> }>();
  const current = values(item);
  const input = draft?.fields ?? current;
  let next: ReturnType<typeof description> | undefined;
  let error;
  try {
    next = description({ ...input, links: input.links.split('\n').map(link => link.trim()).filter(Boolean) });
  } catch (cause) {
    error = cause instanceof Error && cause.message === 'Invalid link'
      ? 'Use one http://, https:// or t3-thread:// link per line.' : 'Check the description text and keep it within 15 KiB.';
  }
  const dirty = !next || next.context !== current.context || next.goal !== current.goal ||
    next.acceptanceCriteria !== current.acceptanceCriteria || next.links.join('\n') !== current.links;
  if (draft && draft.revision !== item.revision && !dirty) setDraft(undefined);
  const stale = dirty && draft && draft.revision !== item.revision;
  return <fieldset className="description-editor" data-unsaved-description={dirty} disabled={disabled}>
    <legend>Description</legend>
    <p>Shared across spaces · revision {item.revision}</p>
    {fields.map(([key, label, rows, help]) => <div className="description-field" key={key}>
      <div className="field-caption">
        <label htmlFor={fieldId + key}>{label}</label>
        <FieldHelp label={label} text={help} />
      </div>
      <textarea id={fieldId + key} rows={rows} value={input[key]} onChange={event => setDraft({
        revision: draft?.revision ?? item.revision, fields: { ...input, [key]: event.target.value },
      })} />
    </div>)}
    {item.description?.links.map((url,i) => <PullLink key={i} url={url} />)}
    {error && <p role="alert">{error}</p>}
    {stale && <div role="alert">
      <p>This item changed. Compare your draft with the saved description before editing again.</p>
      <pre>{fields.map(([key, label]) => label + '\n' + current[key]).join('\n\n')}</pre>
      <button type="button" className="secondary" onClick={() => setDraft({ revision: item.revision, fields: input })}>
        Keep draft for revision {item.revision}
      </button>
    </div>}
    <div className="description-actions">
      <button type="button" className="secondary" disabled={!dirty} onClick={() => setDraft(undefined)}>Cancel</button>
      <button type="button" className="primary" aria-label="Save description" disabled={!dirty || !!stale || !next}
        onClick={() => next && save([{ action: 'set-description', operation: uuid(), id: item.id,
          revision: item.revision, description: next }])}>Save</button>
    </div>
  </fieldset>;
}
