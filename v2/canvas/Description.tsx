import { PullLink } from './Changes';
import { useId, useRef, useState } from 'react';
import { description } from '../core/description.js';
import type { Item } from '../core/planning.js';
import type { FixtureCommand } from '../server/commands.js';
import { uuid } from './api';
import { Icon } from './icons';
import { parseReference } from '../follow/reference.js';
import './description.css';

export function FieldHelp({ label, text }: { label: string; text: string }) {
  const id = useId();
  return <span className="field-help">
    <button type="button" aria-label={'About ' + label} aria-describedby={id}>
      <span aria-hidden="true">i</span>
    </button>
    <span id={id} role="tooltip">{text}</span>
  </span>;
}

const fields = {
  goal: ['Goal', 'Describe the intended outcome', 2],
  context: ['Context', 'Why does this matter?', 4],
  acceptanceCriteria: ['Acceptance criteria', 'How will we know it’s done?', 3],
  repository: ['Repository', 'owner/repository', 1],
  branch: ['Branch', 'feature/login', 1],
  links: ['Link', 'https://… or t3-thread://…', 1],
  pullRequest: ['PR reference', 'https://github.com/owner/repo/pull/123', 1],
} as const;
type Field = keyof typeof fields;
type Draft = { field: Field; original: string; text: string };
function prUrl(value: string) {
  try { return parseReference(value).url; } catch { return undefined; }
}
const identity = (url: string) => prUrl(url) ?? url;

export function DescriptionEditor({ item, repositories, disabled, save, mode = 'definition', excludePulls = [] }: {
  item: Item;
  repositories?: string[];
  disabled: boolean;
  save: (commands: FixtureCommand[]) => Promise<boolean>;
  mode?: 'definition' | 'technical' | 'pulls';
  excludePulls?: string[];
}) {
  const id = useId();
  const [draft, setDraft] = useState<Draft>();
  const container = useRef<HTMLFieldSetElement>(null);
  const current = item.description ?? { goal: '', context: '', acceptanceCriteria: '', links: [] };
  const { links, pullRequest } = current;
  const single = (field: Field) => field === 'links' ? '' : current[field] ?? '';
  const mentions = [...new Set([pullRequest, ...links].map(link => link && prUrl(link)).filter((url): url is string => !!url))];
  const visible = mentions.filter(url => !excludePulls.some(other => identity(other) === url));
  const ordinary = [...new Set(links.filter(link => !prUrl(link)))];
  const dirty = !!draft && draft.original !== draft.text;
  const hasOriginal = draft && (!draft.original || [...ordinary, ...visible].includes(draft.original));
  const stale = !!draft && (draft.field === 'links' || draft.field === 'pullRequest'
    ? !hasOriginal : single(draft.field) !== draft.original);

  function start(button: HTMLButtonElement, field: Field, original = single(field)) {
    const active = button.closest('dialog')?.querySelector<HTMLElement>('[data-description-editing]');
    if (active) {
      active.closest('details')?.setAttribute('open', '');
      active.querySelector<HTMLElement>('input,textarea')?.focus();
      return;
    }
    setDraft({field, original, text: original});
  }
  function end() {
    setDraft(undefined);
    requestAnimationFrame(() => {
      const buttons = Array.from(container.current?.querySelectorAll<HTMLButtonElement>('button[data-field]') ?? []);
      const matching = buttons.filter(b => b.dataset.field === draft?.field);
      const previous = matching.find(b => b.dataset.url === draft?.original || b.dataset.url === draft?.text);
      (previous ?? matching[0] ?? buttons[0])?.focus({preventScroll:true});
    });
  }

  // Apply just this field to the latest snapshot. A link's identity is its
  // original URL, never an array index that can move during a refresh.
  function edited({ field, original, text }: Draft) {
    const value = text.trim();
    if (field === 'links' || field === 'pullRequest') {
      if (field === 'pullRequest' && value && (!value.startsWith('https://github.com/') || !prUrl(value))) throw Error('Enter a GitHub pull request URL.');
      if (value && excludePulls.some(url => identity(url) === identity(value))) throw Error('This pull request is already linked.');
      const primary = pullRequest && identity(pullRequest) === original;
      if (value && identity(value) !== original && [...ordinary, ...mentions].includes(identity(value)))
        throw Error('This link already exists.');
      const nextLinks = links.filter(link => identity(link) !== original);
      if (!primary && value) {
        const index = links.findIndex(link => identity(link) === original);
        nextLinks.splice(index < 0 ? nextLinks.length : index, 0, value);
      }
      return description({ ...current, links: nextLinks, pullRequest: primary ? value || undefined : pullRequest });
    }
    return description({ ...current, [field]: field === 'branch' || field === 'repository' ? value || undefined : text });
  }
  let next: ReturnType<typeof description> | undefined;
  let error: string | undefined;
  try { if (draft && dirty && !stale) next = edited(draft); }
  catch (cause) { error = cause instanceof Error ? cause.message : 'Check this value.'; }
  async function submit() {
    if (!next || disabled) return;
    const saved = await save([{ action: 'set-description', operation: uuid(), id: item.id,
      revision: item.revision, description: next }]);
    if (saved) end();
  }
  function editor(active: Draft) {
    const [label, placeholder, rows] = fields[active.field];
    const props = { id, placeholder, autoFocus:true, value:active.text,
      onChange: (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
        setDraft({ ...active, text:event.target.value }) };
    const link = active.field === 'links' || active.field === 'pullRequest';
    return <div className="description-edit" data-description-editing="" onKeyDown={event => {
      if (event.nativeEvent.isComposing) return;
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); end(); }
      if (event.key === 'Enter' && (rows === 1 || event.metaKey || event.ctrlKey) && event.target instanceof HTMLElement &&
          event.target.matches('input,textarea')) { event.preventDefault(); void submit(); }
    }}>
      <label htmlFor={id}>{label}</label>
      {rows === 1 ? <input {...props} list={active.field === 'repository' ? id + '-repos' : undefined} /> :
        <textarea {...props} rows={rows}/>}
      {error && <p role="alert">{error}</p>}
      {stale && <div role="alert">
        {link ? 'This link changed or was removed. Copy your draft before cancelling.' : <>
          <p>This field changed. Saved value</p>
          <pre>{single(active.field) || '(empty)'}</pre>
          <button type="button" className="secondary" onClick={() => setDraft({...active,original:single(active.field)})}>Keep draft</button>
        </>}
      </div>}
      <div className="description-actions">
        {link && active.original && active.text && <button type="button" className="danger"
          onClick={() => setDraft({...active,text:''})}>Remove</button>}
        <button type="button" className="secondary" onClick={end}>Cancel</button>
        <button type="button" className="primary" disabled={!next} onClick={submit}>
          {link && active.original && !active.text.trim() ? 'Save removal' : 'Save'}
        </button>
      </div>
    </div>;
  }
  function row(field: Field, value = single(field)) {
    const label = fields[field][0];
    const link = field === 'links' || field === 'pullRequest';
    const editing = draft?.field === field && (!link || draft.original === value);
    const key = field + (link ? value : '');
    if (editing) return <div key={key}>{editor(draft)}</div>;
    if (!value) return <button type="button" className="description-add" data-field={field} key={key}
      onClick={event => start(event.currentTarget, field)}><Icon name="add"/>Add {label.toLowerCase()}</button>;
    return <div className="description-line" key={key}>
      <div>
        {!link && <span className="description-label">{label}</span>}
        {field === 'repository' ? <a href={'https://github.com/' + value} target="_blank" rel="noreferrer">{value}</a> :
          field === 'pullRequest' ? <><PullLink url={value}/><small>Reference only</small></> :
          field === 'links' ? <a href={value} target="_blank" rel="noreferrer">{value}</a> : <p>{value}</p>}
      </div>
      <button type="button" data-field={field} data-url={link ? value : undefined} aria-label={'Edit ' + label.toLowerCase() + (link ? ' ' + value : '')}
        onClick={event => start(event.currentTarget,field,value)}><Icon name="edit"/></button>
    </div>;
  }
  if (mode === 'pulls' && !visible.length && !draft) return null;
  return <fieldset className={'description-editor description-' + mode} ref={container} data-unsaved-description={dirty}
    aria-label={mode === 'definition' ? 'Description' : mode === 'technical' ? 'Repository details' : 'PR references'} disabled={disabled}>
    {mode === 'definition' && <>
      {row('goal')}{row('context')}{row('acceptanceCriteria')}
      {ordinary.map(link => row('links',link))}
      {row('links')}
    </>}
    {mode === 'technical' && <>
      {row('repository')}{row('branch')}
      <datalist id={id + '-repos'}>{repositories?.map(repo => <option key={repo} value={repo} />)}</datalist>
    </>}
    {mode === 'pulls' && visible.map(url => row('pullRequest',url))}
    {draft && ((draft.field === 'pullRequest' && !visible.includes(draft.original)) ||
      (draft.field === 'links' && draft.original && !ordinary.includes(draft.original))) && editor(draft)}
  </fieldset>;
}
