import { PullLink } from './Changes';
import { useId, useLayoutEffect, useRef, useState } from 'react';
import { description } from '../core/description.js';
import { LlpLink, documentLabel } from './Llp';
import { linkedImage } from './TaskImages';
import { parseLlp, type LlpReference } from '../core/llp.js';
import type { Item, SpaceView } from '../core/planning.js';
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
  links: ['Link', 'https://… or t3-thread://…'],
  pullRequest: ['PR reference', 'https://github.com/owner/repo/pull/123'],
} as const;
type Field = keyof typeof fields;
type Draft = { field: Field; original: string; text: string };
function prUrl(value: string) {
  try { return parseReference(value).url; } catch { return undefined; }
}
const identity = (url: string) => prUrl(url) ?? url;

export function DescriptionEditor({ item, llps, entries, visit, disabled, save, mode = 'links', excludePulls = [] }: {
  item: Item;
  llps?: LlpReference[];
  entries?: SpaceView['entries'];
  visit?: (id: string) => void;
  disabled: boolean;
  save: (commands: FixtureCommand[]) => Promise<boolean>;
  mode?: 'links' | 'pulls';
  excludePulls?: string[];
}) {
  const id = useId();
  const [draft, setDraft] = useState<Draft>();
  const container = useRef<HTMLFieldSetElement>(null);
  const current = item.description ?? { goal: '', context: '', acceptanceCriteria: '', links: [] };
  const { links, pullRequest } = current;
  const mentions = [...new Set([pullRequest, ...links].map(link => link && prUrl(link)).filter((url): url is string => !!url))];
  const visible = mentions.filter(url => !excludePulls.some(other => identity(other) === url));
  const ordinary = [...new Set(links.filter(link => !prUrl(link)))];
  const direct = mode === 'links' ? ordinary.flatMap(url => parseLlp(url, item.id) ?? []) : [];
  const inherited = llps?.filter(ref => ref.sourceId !== item.id) ?? [];
  const dirty = !!draft && draft.original !== draft.text;
  const hasOriginal = draft && (!draft.original || [...ordinary, ...visible].includes(draft.original));
  const stale = !!draft && !hasOriginal;

  function start(button: HTMLElement, field: Field, original: string) {
    const active = button.closest('dialog')?.querySelector<HTMLElement>('[data-description-editing]');
    if (active) {
      active.closest('details')?.setAttribute('open', '');
      active.querySelector('input')?.focus();
      return;
    }
    setDraft({field, original, text: original});
  }
  const restore = useRef<Draft | undefined>(undefined);
  function end() {
    restore.current = draft;
    setDraft(undefined);
  }
  // Restore focus in the same render. A delayed callback can steal it from a new editor.
  useLayoutEffect(() => {
    const closed = restore.current;
    if (!closed || draft) return;
    restore.current = undefined;
    const buttons = Array.from(container.current?.querySelectorAll<HTMLButtonElement>('button[data-field]') ?? []);
    const matching = buttons.filter(b => b.dataset.field === closed.field);
    const previous = matching.find(b => b.dataset.url === closed.original || b.dataset.url === closed.text);
    (previous ?? matching[0] ?? buttons[0] ?? document.getElementById('add-anything'))?.focus({preventScroll:true});
  }, [draft]);

  // Apply just this field to the latest snapshot. A link's identity is its
  // original URL, never an array index that can move during a refresh.
  function edited({ field, original, text }: Draft) {
    const value = text.trim();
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
    const [label, placeholder] = fields[active.field];
    return <div className="description-edit" data-description-editing="" onKeyDown={event => {
      if (event.nativeEvent.isComposing) return;
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); end(); }
      if (event.key === 'Enter' && event.target instanceof HTMLInputElement) { event.preventDefault(); void submit(); }
    }}>
      <label htmlFor={id}>{label}</label>
      <input id={id} placeholder={placeholder} autoFocus value={active.text}
        onChange={event => setDraft({ ...active, text: event.target.value })} />
      {error && <p role="alert">{error}</p>}
      {stale && <div role="alert">This link changed or was removed. Copy your draft before cancelling.</div>}
      <div className="description-actions">
        {active.original && active.text && <button type="button" className="danger"
          onClick={() => setDraft({...active,text:''})}>Remove</button>}
        <button type="button" className="secondary" onClick={end}>Cancel</button>
        <button type="button" className="primary" disabled={!next} onClick={submit}>
          {active.original && !active.text.trim() ? 'Save removal' : 'Save'}
        </button>
      </div>
    </div>;
  }
  function row(field: Field, value: string, ref?: LlpReference) {
    const label = fields[field][0];
    const editing = draft?.field === field && draft.original === value;
    const key = field + value;
    if (editing) return <div key={key}>{editor(draft)}</div>;
    return <div className="description-line" key={key}>
      <div>
        {field === 'pullRequest' ? <><PullLink url={value}/><small>Reference only</small></> :
          ref ? <LlpLink reference={ref} /> :
          <a href={value} target="_blank" rel="noreferrer" title={value}>{linkedImage(value)?.split('/').at(-1) ?? value}</a>}
      </div>
      <button type="button" data-field={field} data-url={value} aria-label={ref ? 'Edit ' + documentLabel(ref) : 'Edit ' + label.toLowerCase() + ' ' + value}
        onClick={event => start(event.currentTarget,field,value)}><Icon name="edit"/></button>
    </div>;
  }
  if (mode === 'pulls' && !visible.length && !draft) return null;
  if (mode === 'links' && !ordinary.length && !inherited.length && !draft) return null;
  return <fieldset className={'description-editor description-' + mode} ref={container} data-unsaved-description={dirty}
    aria-label={mode === 'links' ? 'Links' : 'PR references'} disabled={disabled}>
    {mode === 'links' && <>
      {ordinary.filter(url => !direct.some(ref => ref.url === url)).map(link => row('links',link))}
      {(direct.length > 0 || inherited.length > 0) && <div className="llp-references">
        <span className="description-label">Plans and decisions</span>
        {direct.map(ref => row('links', ref.url, ref))}
        {inherited.map(ref => <div className="description-line" key={ref.url}>
          <div><LlpLink reference={ref} />
            <button type="button" className="llp-source" onClick={() => visit?.(ref.sourceId)}>
              Inherited from {entries?.find(e => e.item.id === ref.sourceId)?.item.title ?? ref.sourceId}
            </button>
          </div>
        </div>)}
      </div>}
    </>}
    {mode === 'pulls' && visible.map(url => row('pullRequest',url))}
    {draft && ((draft.field === 'pullRequest' && !visible.includes(draft.original)) ||
      (draft.field === 'links' && draft.original && !ordinary.includes(draft.original))) && editor(draft)}
  </fieldset>;
}
