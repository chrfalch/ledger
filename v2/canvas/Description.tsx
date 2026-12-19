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
  ['repository', 'Repository', 1, 'Optional GitHub repository in owner/name format. Suggestions come from this space.'],
  ['branch', 'Branch', 1, 'Optional Git branch name, such as feature/login.'],
  ['pullRequest', 'Pull request', 1, 'Optional GitHub URL such as https://github.com/owner/name/pull/123.'],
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
  const { context = '', goal = '', acceptanceCriteria = '', links = [], repository = '', branch = '', pullRequest = '' } = item.description ?? {};
  return { context, goal, acceptanceCriteria, links: links.join('\n'), repository, branch, pullRequest };
}

export function DescriptionEditor({ item, repositories, disabled, save }: {
  item: Item;
  repositories?: string[];
  disabled: boolean;
  save: (commands: FixtureCommand[]) => void;
}) {
  const fieldId = useId();
  const [draft, setDraft] = useState<{ revision: number; fields: ReturnType<typeof values> }>();
  const current = values(item);
  const input = draft?.fields ?? current;
  function change(key: keyof typeof input, value: string) {
    setDraft({ revision: draft?.revision ?? item.revision, fields: { ...input, [key]: value } });
  }
  let next: ReturnType<typeof description> | undefined;
  let error;
  try {
    next = description({ ...input,
      repository: input.repository.trim() || undefined,
      branch: input.branch.trim() || undefined,
      pullRequest: input.pullRequest.trim() || undefined,
      links: input.links.split('\n').map(link => link.trim()).filter(Boolean) });
  } catch (cause) {
    error = cause instanceof Error ? cause.message : 'Check the description.';
  }
  const dirty = !next || fields.some(([key]) =>
    (key === 'links' ? next.links.join('\n') : next[key] ?? '') !== current[key]);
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
      {rows === 1 ? <input id={fieldId + key} value={input[key]}
        list={key === 'repository' ? fieldId + 'repos' : undefined}
        onChange={event => change(key, event.target.value)} /> :
        <textarea id={fieldId + key} rows={rows} value={input[key]} onChange={event => change(key, event.target.value)} />}
    </div>)}
    <datalist id={fieldId + 'repos'}>{repositories?.map(repo => <option key={repo} value={repo} />)}</datalist>
    {current.repository && <a href={'https://github.com/' + current.repository} target="_blank" rel="noreferrer">{current.repository}</a>}
    {current.pullRequest && <PullLink url={current.pullRequest} />}
    {item.description?.links.map((url,i) => url !== current.pullRequest && <PullLink key={i} url={url} />)}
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
