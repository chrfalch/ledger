import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import type { Space } from '../core/planning.js';
import type { FixtureCommand } from '../server/commands.js';
import { loadSpaces, Rejected, send, uuid } from './api';
import { usePicker } from './ChoicePicker';
import { keep, kept, recover } from './drafts';
import { Icon } from './icons';
import { useKeyboardInset } from './InPlace';
import { SavingProblem, SavingStatus, useSaving, type Save } from './Saving';
import { AddValue, Chip, Row, Unsaved, Value } from './Settings';
import { applied, command, nameMenu, obstacle, parentMenu, pathOf, reads, rebase, reverse, standing, titleWrite, type SpaceChange, type SpaceDraft } from './spaceText';

function Rows({ spaces, space, name, locked, run, status }: {
  spaces: Space[]; space: SpaceDraft & { id?: string };
  /** Text that is only half-written is kept for the space with this ID. */
  name?: string;
  locked: boolean; run: (change: SpaceChange) => void; status?: Save<SpaceChange>['status'];
}) {
  const root = useRef<HTMLDivElement>(null);
  const { at, start, choose, picker, word, unsaved } = usePicker({ root, locked, run, status, kept: name ? { name: 'space', scope: name } : undefined });
  const home = useRef<string>(undefined);
  // A removed chip takes the focus with it.
  useEffect(() => { if (home.current && document.activeElement === document.body) { word(home.current)?.focus(); home.current = undefined; } });
  const change = (next: SpaceChange) => { home.current = next.type; choose(next); };
  const row = { at, locked };
  const { repositories = [], logins } = space;
  const names = (type: 'repository' | 'member', list: string[], removeLabel: string) => list.map((other, index) =>
    <Chip key={other} icon={type === 'repository' ? type : undefined} text={other} removeLabel={removeLabel} locked={locked} remove={() => change({ type, name: other, to: false, at: index })} />);
  return <div className="settings-card" ref={root}>
    {name && <><Row name="title" label="Name">
      <Value id="title" {...row} label="Change the name" menu={false} open={() => start('title', 'title', titleWrite(space))}>{space.title}</Value>
      <Unsaved text={unsaved('title')} open={() => start('title', 'title', titleWrite(space))} />
    </Row>{picker('title', 'Name')}</>}
    <Row name="parent" label="Inside" hint={name && spaces.some(other => other.parentSpaceId === space.id) ? 'Spaces inside this one move with it. Links and tasks stay the same.' : undefined}>
      <Value id="parent" {...row} label="Change the space it is inside" icon={space.parentSpaceId ? 'space' : undefined} open={() => start('parent', 'parent', parentMenu(spaces, space))}>{pathOf(spaces, space.parentSpaceId)}</Value>
    </Row>{picker('parent', 'Inside')}
    <Row name="repository" label="Repositories" hint={!repositories.length ? 'Pull requests and issues can only be linked from the repositories of a space.' :
      'If you remove one, what is linked stays and is still followed. New pull requests and issues from it cannot be linked, and its rules for agents wait until you add it again.'}>
      {names('repository', repositories, 'Remove')}
      <AddValue id="repository" {...row} open={() => start('repository', 'repository', nameMenu(spaces, space, 'repository'))}>Add</AddValue>
      <Unsaved text={unsaved('repository')} open={() => start('repository', 'repository', nameMenu(spaces, space, 'repository'))} />
    </Row>{picker('repository', 'Repositories')}
    <Row name="member" label="Team" hint={'On-call rounds count pull requests from the team as internal. An approval gets the green check when the person is in the team of any space.' +
      (logins?.internal?.length ? ' Removing someone changes only this, not what they can access.' : '')}>
      {logins?.own?.map(login => <Chip key={login} text={login} note="you" />)}
      {names('member', logins?.internal ?? [], 'Remove from the team')}
      <AddValue id="member" {...row} open={() => start('member', 'member', nameMenu(spaces, space, 'member'))}>Add</AddValue>
      <Unsaved text={unsaved('member')} open={() => start('member', 'member', nameMenu(spaces, space, 'member'))} />
    </Row>{picker('member', 'Team')}
  </div>;
}

function useSheet(focus: string) {
  const dialog = useRef<HTMLDialogElement>(null);
  useKeyboardInset(dialog);
  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    element.querySelector<HTMLElement>(focus)?.focus();
    return () => element.close();
  }, []);
  return dialog;
}

/** The settings of a space. Every change is saved at once. */
export function SpaceSettings({ spaces, space, disabled, reload, remove, close }: {
  spaces: Space[]; space: Space; disabled: boolean; reload: () => Promise<unknown>;
  /** Opens the confirmation. */
  remove?: () => void; close: () => void;
}) {
  const dialog = useSheet('h2');
  const saver = useSaving<SpaceChange>({ reload, reverse, attempt: async change => {
    const now = await loadSpaces();
    const latest = now.find(other => other.id === space.id);
    if (!latest) throw new Rejected('This space is gone.');
    const state = standing(latest, change);
    if (state !== 'ready') return state === 'done' ? 'saved' : state;
    const blocked = obstacle(now, latest, change);
    if (blocked) throw new Rejected(blocked);
    await send(command(latest, change, uuid()));
    return 'saved';
  } });
  const locked = disabled || saver.saving;
  const leave = (then: () => void) => { if (!saver.open || window.confirm('Leave? The last change is not saved yet.')) then(); };
  return <dialog ref={dialog} className="item-sheet space-settings" aria-labelledby="space-settings-heading" data-in-place="" data-unsaved-rules={saver.open}
    onCancel={event => { event.preventDefault(); leave(close); }} onClick={event => { if (event.target === dialog.current) leave(close); }}>
    <div className="sheet">
      <header><h2 id="space-settings-heading" tabIndex={-1}>Space settings</h2><SavingStatus saver={saver} what="setting" locked={locked} />
        <button type="button" aria-label="Close" title="Close" onClick={() => leave(close)}><Icon name="close" /></button></header>
      <div className="sheet-body">
        <SavingProblem saver={saver} what="setting" reads={(change, changed) => reads(spaces, space, change, changed)} rebase={change => rebase(space, change)}
          drop={() => { flushSync(saver.drop); dialog.current?.querySelector('h2')?.focus(); }} />
        <Rows spaces={spaces} space={space} name={space.id} locked={locked} run={saver.run} status={saver.save?.status} />
        <footer className="settings-end"><button type="button" className="danger" disabled={locked || !remove} onClick={() => leave(remove!)}>Remove space…</button></footer>
      </div>
    </div>
  </dialog>;
}

type Draft = SpaceDraft & { spaceId: string;
  /** Sent without a clear answer. It is repeated as it was, so it cannot make a second space. */
  sent?: FixtureCommand };
const blank = (parentSpaceId?: string): Draft => ({ spaceId: uuid(), title: '', parentSpaceId });
const started = ({ title, repositories, logins, sent }: Draft) => !!(title.trim() || repositories?.length || logins?.internal?.length || sent);

/** A new space with the same settings. Nothing is saved until it is created. */
export function NewSpace({ spaces, parent, created, close }: { spaces: Space[]; parent?: string; created: (id: string) => Promise<void>; close: () => void }) {
  const dialog = useSheet('input');
  const [draft, setDraft] = useState<Draft>(() => {
    const found = kept<Draft>('new-space');
    return found ? { ...found, ...(parent && !found.sent && { parentSpaceId: parent }) } : blank(parent);
  });
  const [restored, setRestored] = useState(() => started(draft));
  const latest = useRef(draft);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();
  function update(next: Draft) {
    latest.current = next;
    setDraft(next);
    keep('new-space', started(next) ? next : undefined);
  }
  useEffect(() => {
    // What a closed tab left behind.
    if (!started(latest.current)) void recover<Draft>('new-space', found => {
      if (started(latest.current)) return false;
      update(found);
      setRestored(true);
      return true;
    });
  }, []);
  const locked = busy || !!draft.sent;
  async function submit() {
    if (busy) return;
    const { spaceId, title, parentSpaceId, repositories, logins } = draft;
    if (!title.trim()) {
      setProblem('A space needs a name.');
      return dialog.current!.querySelector('input')!.focus();
    }
    setBusy(true);
    setProblem(undefined);
    const sent = draft.sent ?? { action: 'create-space', operation: uuid(), spaceId, title: title.trim(), parentSpaceId: parentSpaceId ?? null, repositories: repositories ?? [], logins: { internal: logins?.internal ?? [] } };
    update({ ...draft, sent });
    try { await send(sent); } catch (error) {
      const reason = (error as Error).message.replace(/\.?$/, '.');
      if (error instanceof Rejected) update({ ...latest.current, sent: undefined });
      setProblem(error instanceof Rejected ? 'Not created. ' + reason : `Ledger did not confirm it. ${reason} Try again. It will not be made twice.`);
      return setBusy(false);
    }
    keep('new-space', undefined);
    await created(spaceId);
  }
  const leave = () => { if (!busy) close(); };
  return <dialog ref={dialog} className="item-sheet space-settings" aria-labelledby="new-space-heading" data-in-place=""
    onCancel={event => { event.preventDefault(); leave(); }} onClick={event => { if (event.target === dialog.current) leave(); }}>
    <form className="sheet" onSubmit={event => { event.preventDefault(); void submit(); }}>
      <header><h2 id="new-space-heading">{draft.parentSpaceId ? 'New subspace' : 'New space'}</h2>
        <button type="button" aria-label="Close" title="Close" disabled={busy} onClick={leave}><Icon name="close" /></button></header>
      <div className="sheet-body">
        <label className="new-space-name">Space name<input type="text" value={draft.title} maxLength={200} disabled={locked} placeholder="Spring garden" enterKeyHint="done"
          onChange={event => { setProblem(undefined); update({ ...draft, title: event.target.value }); }} /></label>
        <Rows spaces={spaces} space={draft} locked={locked} run={change => { setProblem(undefined); update(applied(draft, change)); }} />
        <p className="new-space-status" role="status" data-problem={!!problem || undefined}>{problem ?? (busy ? 'Creating…' :
          draft.sent ? 'Ledger did not confirm this space last time. Create it again. It will not be made twice.' : restored ? 'This is the space you started earlier.' : '')}</p>
        <footer className="settings-end"><button className="primary" disabled={busy}>Create space</button>
          {started(draft) && !busy && <button type="button" className="link" onClick={() => {
            if (!window.confirm('Discard this half-made space?')) return;
            flushSync(() => { update(blank(parent)); setRestored(false); setProblem(undefined); });
            dialog.current!.querySelector('input')!.focus();
          }}>Start over</button>}</footer>
      </div>
    </form>
  </dialog>;
}
