import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { validateLink } from '../core/description';
import type { Item, Space, SpaceView } from '../core/planning.js';
import { visibleTaskIds } from '../core/visibility';
import { parseReference } from '../follow/reference';
import { addAll } from './addQueue';
import { createTask, load, Rejected, uuid, type TreeCommand } from './api';
import { useChanges } from './Changes';
import { PrIcon } from './ChangeVisual';
import { keep, kept, recover } from './drafts';
import { Icon } from './icons';
import { discard, releaseImages, useUploads } from './imageUploads';
import { Criteria, EditBar, GrowingText, useKeyboardInset } from './InPlace';
import { Picker } from './Relations';
import { storedText, type Field } from './saveQueue';
import { spaceChoices } from './spaceTree';
import { TaskImages } from './TaskImages';
import { textEdits } from './textEdits';
import { useMediaQuery } from './TopBar';
import { shortPull } from './Unsaved';
import './new-task.css';

type Kind = Item['kind'];
type Task = { id: string; title: string };
type Link = { url: string; pull?: true; pasted?: true; choice?: 'delivery' | 'tracking' };
type Draft = Record<Field, string> & {
  id: string; space: string; parent?: Task; after: Task[]; links: Link[]; images: number;
  /** Sent without a clear answer. It is repeated as it was, so it cannot make a second task. */
  sent?: { command: TreeCommand; kind: Kind };
};
export type Created = { id: string; space: string; another: boolean; details: boolean };

const blank = (space: string, parent?: Task): Draft => ({ id: uuid(), space, parent, after: [], links: [], images: 0,
  title: '', goal: '', acceptanceCriteria: '', context: '' });
const texts = ['title', 'goal', 'acceptanceCriteria', 'context'] as const;
const started = (draft: Draft) => texts.some(field => draft[field].trim()) || !!draft.links.length || !!draft.after.length || !!draft.images || !!draft.sent;

const pullIn = /https:\/\/github\.com\/[^\s/]+\/[^\s/]+\/pull\/\d+/g;
/** Exact pull request addresses, also with a tab such as /files behind them. */
function pulls(text: string) {
  return (text.match(pullIn) ?? []).flatMap(url => { try { return parseReference(url).url; } catch { return []; } });
}
function isLink(text: string) {
  try { validateLink(text); return true; } catch { return false; }
}

function command(draft: Draft, kind: Kind): TreeCommand {
  const text = Object.fromEntries(texts.map(field => [field, storedText(field, draft[field])])) as Record<Field, string>;
  const { title, ...rest } = text;
  const links = draft.links.map(link => link.url);
  const node = { id: draft.id, title,
    ...((links.length || Object.values(rest).some(Boolean)) && { description: { ...rest, links } }),
    ...(kind === 'task' && draft.after.length && { dependsOn: draft.after.map(task => task.id) }) };
  const base = { action: 'create-tree' as const, operation: uuid(), spaceId: draft.space };
  return kind === 'task' && draft.parent ? { ...base, parentId: draft.parent.id, children: [node] } : { ...base, root: { ...node, kind } };
}

export function NewTask({ spaces, view, parent, start = '', kind, created, close }: {
  spaces: Space[]; view: SpaceView; kind: Kind;
  /** The open task, when Add was used from it. */
  parent?: Task;
  /** A title or a link to begin with. A half-written task is never replaced by it. */
  start?: string;
  created: (task: Created) => Promise<void>;
  close: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useRef<HTMLTextAreaElement>(null);
  const goal = useRef<HTMLTextAreaElement>(null);
  const pickImages = useRef<() => void>(null);
  const fresh = (): Draft => {
    const draft = blank(view.space.id, parent);
    const [pull] = pulls(start);
    return !isLink(start) ? { ...draft, title: start } : { ...draft, links: [pull ? { url: pull, pull: true, pasted: true } : { url: start }] };
  };
  const [earlier] = useState(() => kept<Draft>('new-task'));
  const [draft, setDraft] = useState(() => earlier ?? fresh());
  const [restored, setRestored] = useState(!!earlier);
  const latest = useRef(draft);
  // Nothing is kept until something is typed here.
  const [untouched] = useState(earlier ? undefined : draft);
  const finished = useRef(false);
  const [stored, setStored] = useState(true);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();
  const [added, setAdded] = useState<string>();
  const [picking, pick] = useState<'parent' | 'after'>();
  const [linkText, setLinkText] = useState<string>();
  const [shown, show] = useState<ReadonlySet<string>>(new Set());
  const [asking, ask] = useState(false);
  const phone = useMediaQuery('(max-width: 680px)');
  const { references } = useChanges();
  const held = useUploads().filter(upload => upload.item === draft.id).length;
  const lost = restored ? draft.images - held : 0;
  useKeyboardInset(dialog);

  // Storage follows every keystroke. Nothing here waits for the network.
  function update(change: Partial<Draft>) {
    if (finished.current) return;
    const next = { ...latest.current, ...change };
    latest.current = next;
    setDraft(next);
    setStored(keep('new-task', started(next) ? next : undefined));
  }
  function edit(change: Partial<Draft>) {
    setProblem(undefined);
    setAdded(undefined);
    ask(false);
    update(change);
  }
  useEffect(() => {
    if (held !== draft.images && lost <= 0) update({ images: held });
  }, [held]);
  useEffect(() => {
    // Text that a closed tab left behind.
    if (!started(latest.current)) void recover<Draft>('new-task', found => {
      if (started(latest.current)) return false;
      update(found);
      setRestored(true);
      return true;
    });
  }, []);
  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    title.current!.focus();
    title.current!.setSelectionRange(draft.title.length, draft.title.length);
    return () => element.close();
  }, []);

  // Another space brings its own tasks. Typing goes on meanwhile.
  const space = spaces.find(other => other.id === draft.space) ?? view.space;
  const [loaded, setLoaded] = useState<{ view?: SpaceView; error?: string }>({});
  const current = space.id === view.space.id ? view : loaded.view?.space.id === space.id ? loaded.view : undefined;
  useEffect(() => {
    if (space.id === view.space.id) return;
    const controller = new AbortController();
    setLoaded({});
    load(space.id, controller.signal).then(({ view }) => setLoaded({ view }), error => {
      if (!controller.signal.aborted) setLoaded({ error: (error as Error).message });
    });
    return () => controller.abort();
  }, [space.id]);
  const visible = current && visibleTaskIds(current.entries);
  const tasks = current?.entries.filter(entry => visible!.has(entry.item.id)) ?? [];
  const locked = busy || !!draft.sent;

  function addLinks(found: Link[]) {
    const fresh = found.filter((link, index) => ![...draft.links, ...found.slice(0, index)].some(other => other.url === link.url));
    if (fresh.length) edit({ links: [...draft.links, ...fresh] });
  }
  function paste(event: React.ClipboardEvent) {
    const field = event.target;
    if (locked || !(field instanceof HTMLTextAreaElement)) return;
    const text = event.clipboardData.getData('text/plain').trim();
    const found = pulls(text).map((url): Link => ({ url, pull: true, pasted: true }));
    // A lone address in an empty field is a link, not prose.
    if (!field.value && /^\S+$/.test(text) && isLink(text)) {
      event.preventDefault();
      addLinks(found.length ? found : [{ url: text }]);
    } else addLinks(found);
  }
  function submitLink() {
    const text = linkText!.trim();
    const [pull] = pulls(text);
    if (!pull && !isLink(text)) return setProblem('Enter an address that starts with https:// or t3-thread://.');
    addLinks([pull ? { url: pull, pull: true } : { url: text }]);
    setLinkText(undefined);
    title.current!.focus();
  }

  function reset(next: Draft) {
    discard(upload => upload.item === latest.current.id && (upload.status === 'held' || !!upload.final));
    latest.current = next;
    setDraft(next);
    keep('new-task', undefined);
    setStored(true);
    setRestored(false);
    setProblem(undefined);
    show(new Set());
    title.current?.focus();
  }

  async function submit(wanted: Kind, another = false) {
    if (busy) return;
    if (!draft.title.trim() && !draft.sent) {
      setProblem('A title is needed.');
      return title.current!.focus();
    }
    if (wanted === 'idea' && !draft.sent && !asking && (draft.parent || draft.after.length || draft.links.some(link => link.choice))) return ask(true);
    setBusy(true);
    setProblem(undefined);
    ask(false);
    const sent = draft.sent ?? { command: command(draft, wanted), kind: wanted };
    update({ sent });
    try { await createTask(sent.command); } catch (error) {
      setBusy(false);
      const reason = (error as Error).message.replace(/\.?$/, '.');
      if (error instanceof Rejected) {
        update({ sent: undefined });
        setProblem(`Nothing was added. ${reason}`);
      } else setProblem(`Ledger did not confirm it. ${reason} Try again. It will not be added twice.`);
      return;
    }
    const { id, title: name, space: spaceId, links } = latest.current;
    // Words typed after an attempt that did get through follow as ordinary edits.
    const written = 'root' in sent.command ? sent.command.root : sent.command.children[0];
    textEdits.restore(texts.flatMap(field => {
      const base = field === 'title' ? written.title : written.description?.[field] ?? '';
      const text = storedText(field, latest.current[field]);
      return text === base || (field === 'title' && !text) ? [] :
        [{ space: spaceId, item: id, name, field, text, base, before: base, sent: [], session: uuid(), saves: 0, open: false, status: 'waiting' as const }];
    }));
    const images = releaseImages(id, spaceId);
    const chosen = sent.kind === 'task' ? links.flatMap(({ url, choice }) => choice ? [{ type: 'pull' as const, url, kind: choice }] : []) : [];
    if (chosen.length) addAll({ space: spaceId, for: id, to: name }, chosen);
    const next = blank(spaceId, draft.parent);
    if (another) {
      reset(next);
      setAdded(name.trim());
    } else {
      finished.current = true;
      keep('new-task', undefined);
    }
    await created({ id, space: spaceId, another, details: images || !!chosen.length });
    setBusy(false);
  }

  const noun = kind === 'idea' ? 'idea' : 'task';
  const has = (section: string, value: unknown) => !phone || shown.has(section) || !!value;
  const reveal = (section: string, focus?: RefObject<HTMLTextAreaElement | null>) => {
    show(current => new Set(current).add(section));
    if (focus) requestAnimationFrame(() => focus.current?.focus());
  };
  const bodyShown = has('body', draft.goal || draft.context);
  const token = (task: Task, remove: () => void, name: string) => <span className="token" key={task.id}>
    <Icon name="task" /><span>{task.title}</span>
    <button type="button" aria-label={`${name} ${task.title}`} disabled={locked} onClick={remove}><Icon name="close" /></button></span>;
  const picker = picking && <div className="task-relations">
    {current ? <Picker key={picking} label={picking === 'parent' ? 'parent' : 'prerequisite'} disabled={locked}
      choices={tasks.filter(({ item }) => item.id !== draft.parent?.id && !draft.after.some(task => task.id === item.id))} close={() => pick(undefined)}
      choose={id => {
        const task = { id, title: tasks.find(entry => entry.item.id === id)!.item.title };
        edit(picking === 'parent' ? { parent: task } : { after: [...draft.after, task] });
        pick(undefined);
      }} /> : <p role="status">{loaded.error ? 'Could not load the tasks of this space. ' + loaded.error : 'Loading tasks…'}</p>}
  </div>;

  const place = <div className="new-place">
    <span>in</span>
    <label className="token"><Icon name="space" /><span className="sr-only">Space</span>
      <select value={space.id} disabled={locked} onChange={event => { pick(undefined); edit({ space: event.target.value, parent: undefined, after: [] }); }}>
        {spaceChoices(spaces).map(choice => <option key={choice.space.id} value={choice.space.id}>{choice.label}</option>)}
      </select></label>
    {draft.parent ? <span className="new-under"><span>under</span>{token(draft.parent, () => edit({ parent: undefined }), 'Not under')}</span> :
      kind === 'task' && <button type="button" className="link" disabled={locked} onClick={() => pick('parent')}>Under a task…</button>}
  </div>;

  return <dialog ref={dialog} className="item-sheet new-task" aria-labelledby="new-task-heading"
    onCancel={event => { event.preventDefault(); if (!busy) close(); }}
    onClick={event => { if (event.target === dialog.current && !busy) close(); }}
    onKeyDown={event => {
      if (event.nativeEvent.isComposing || event.defaultPrevented) return;
      if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) { event.preventDefault(); void submit(kind); }
    }}>
    <div className="sheet">
      {phone ? <header>
        <button type="button" className="link" disabled={busy} onClick={close}>Cancel</button>
        <h2 id="new-task-heading">New {noun}</h2>
        <button type="button" className="primary" disabled={busy} onClick={() => void submit(kind)}>Add</button>
      </header> : <header>
        <h2 id="new-task-heading">New {noun}</h2>
        {place}
        <button type="button" aria-label="Close" title="Close" disabled={busy} onClick={close}><Icon name="close" /></button>
      </header>}
      <div className="sheet-body" onPaste={paste}>
        {phone && place}
        {picking === 'parent' && picker}
        <GrowingText input={title} className="plain new-title" aria-label="Title" placeholder="What needs doing?" value={draft.title} enterKeyHint="next"
          onChange={event => edit({ title: event.target.value.replace(/\n/g, ' ') })}
          onKeyDown={event => {
            if (event.key !== 'Enter' || event.metaKey || event.ctrlKey || event.nativeEvent.isComposing) return;
            event.preventDefault();
            if (bodyShown) goal.current?.focus();
            else reveal('body', goal);
          }} />
        {bodyShown ? <label className="new-field">Goal
          <GrowingText input={goal} className="plain" placeholder="What is true when it is done?" value={draft.goal} onChange={event => edit({ goal: event.target.value })} /></label> :
          <button type="button" className="new-more" onClick={() => reveal('body', goal)}>Goal, context, links or images…</button>}
        {has('done', draft.acceptanceCriteria) && <div className="new-field" role="group" aria-label="Done when"><span className="field-label">Done when</span>
          <Criteria value={draft.acceptanceCriteria} onChange={acceptanceCriteria => edit({ acceptanceCriteria })} caret={phone && !draft.acceptanceCriteria ? 0 : undefined} /></div>}
        {bodyShown && <label className="new-field">Context
          <GrowingText className="plain" placeholder="Anything worth knowing. Paste text, links or images." value={draft.context} onChange={event => edit({ context: event.target.value })} /></label>}
        <TaskImages key={draft.id} space={space.id} item={draft.id} draft pick={pickImages} />
        {lost > 0 && <p className="new-lost" role="status"><span>{lost === 1 ? '1 image was not kept. Add it again.' : `${lost} images were not kept. Add them again.`}</span>
          <button type="button" className="link" onClick={() => update({ images: held })}>OK</button></p>}
        {!!draft.links.length && <ul className="new-links">{draft.links.map(link => {
          const remove = <button type="button" aria-label={'Remove ' + (link.pull ? shortPull(link.url) : link.url)} disabled={locked}
            onClick={() => edit({ links: draft.links.filter(other => other !== link) })}><Icon name="close" /></button>;
          if (!link.pull) return <li key={link.url}><Icon name="link" /><a href={link.url} target="_blank" rel="noreferrer">{link.url}</a>{remove}</li>;
          const { repo, number } = parseReference(link.url);
          const known = references.find(other => other.label.toLowerCase() === repo + '#' + number);
          const registered = space.repositories?.some(name => name.toLowerCase() === repo);
          const choose = (choice: Link['choice'], text: string) => <button type="button" aria-pressed={link.choice === choice} disabled={locked}
            onClick={() => edit({ links: draft.links.map(other => other === link ? { ...link, choice: link.choice === choice ? undefined : choice } : other) })}>{text}</button>;
          return <li key={link.url} className="new-pull">
            <div><PrIcon {...known} /><a href={link.url} target="_blank" rel="noreferrer">{shortPull(link.url)}</a>
              {known?.state && <small>{known.draft ? 'Draft' : known.state}</small>}{remove}</div>
            {kind === 'idea' ? <p>It stays a plain link. An idea cannot follow a pull request.</p> : registered ? <p>
              {link.pasted && !link.choice && <span>Found in what you pasted.</span>}
              {choose('delivery', 'Merging it finishes this task')}{choose('tracking', 'Just follow it')}</p> :
              <p>It stays a plain link. {repo} is not a repository of this space.</p>}
          </li>;
        })}</ul>}
        {linkText !== undefined && <form className="new-link" onSubmit={event => { event.preventDefault(); submitLink(); }}>
          <input autoFocus type="text" inputMode="url" aria-label="Link" placeholder="https:// or t3-thread://" value={linkText}
            onChange={event => { setProblem(undefined); setLinkText(event.target.value); }}
            onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); setLinkText(undefined); title.current!.focus(); } }} />
          <button className="secondary" disabled={!linkText.trim()}>Add link</button>
        </form>}
        {kind === 'task' && has('after', draft.after.length) && <div className="new-after"><span>Starts after</span>
          {draft.after.map(task => token(task, () => edit({ after: draft.after.filter(other => other !== task) }), 'Not after'))}
          {picking !== 'after' && <button type="button" className="link" disabled={locked} onClick={() => pick('after')}><Icon name="add" />Add</button>}
        </div>}
        {picking === 'after' && picker}
      </div>
        <div className="new-status" role="status">
          {problem ? <p data-problem="">{problem}</p> : busy ? <p>Adding…</p> :
            draft.sent ? <p>Ledger did not confirm this task last time. Add it again. It will not be added twice.</p> :
              added ? <p>Added “{added}”. Write the next one.</p> : restored && <p>This is the {noun} you started earlier.{start && ` Start over to use “${start}” instead.`}</p>}
          {!stored && <p data-problem="">This browser cannot keep a half-written task. Add it before you leave.</p>}
        </div>
      {asking && <div className="new-ask" role="alertdialog" aria-label="Save as idea">
        <span>An idea has no parent, no start order and no pull request rule. Save it without them?</span>
        <button type="button" className="secondary" autoFocus onClick={() => void submit('idea')}>Save without them</button>
        <button type="button" className="link" onClick={() => ask(false)}>Keep writing</button>
      </div>}
      {!phone && <footer>
        <button type="button" className="secondary" onClick={() => pickImages.current!()}><Icon name="image" />Image</button>
        <button type="button" className="secondary" disabled={locked} onClick={() => setLinkText(linkText ?? '')}><Icon name="link" />Link</button>
        <button type="button" className="link" disabled={locked} onClick={() => void submit(kind === 'task' ? 'idea' : 'task')}>{kind === 'task' ? 'Save as idea' : 'Add as task'}</button>
        <kbd aria-hidden="true">{navigator.platform.startsWith('Mac') ? '⌘' : 'Ctrl '}↵</kbd>
        <button type="button" className="secondary" disabled={busy} onClick={() => void submit(kind, true)}>Add and write another</button>
        <button type="button" className="primary" disabled={busy} onClick={() => void submit(kind)}>{kind === 'idea' ? 'Save as idea' : 'Add task'}</button>
      </footer>}
      <p className="new-hint">{started(draft) && draft !== untouched && !busy ? <><span>{phone ? 'Kept if you close this.' : `A half-written ${noun} is kept if you close this.`}</span>
        <button type="button" className="link" onClick={() => { if (window.confirm(`Discard this half-written ${noun}?`)) reset(fresh()); }}>Start over</button></> :
        <span>Only the title is needed.{!phone && !start && ` A half-written ${noun} is kept if you close this.`}</span>}
        {phone && <button type="button" className="link" disabled={locked} onClick={() => void submit(kind === 'task' ? 'idea' : 'task')}>{kind === 'task' ? 'Save as idea' : 'Add as task'}</button>}</p>
      {phone && <EditBar done={() => (document.activeElement as HTMLElement | null)?.blur()}>
        <button type="button" aria-label="Image" onClick={() => pickImages.current!()}><Icon name="image" /></button>
        <button type="button" aria-label="Link" disabled={locked} onClick={() => setLinkText(linkText ?? '')}><Icon name="link" /></button>
        <button type="button" aria-label="Done when" onClick={() => reveal('done')}><Icon name="task" /></button>
        {kind === 'task' && <button type="button" aria-label="Starts after" disabled={locked} onClick={() => { reveal('after'); pick('after'); }}><Icon name="clock" /></button>}
      </EditBar>}
    </div>
  </dialog>;
}
