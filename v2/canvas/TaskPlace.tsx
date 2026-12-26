import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import type { Space, SpaceView } from '../core/planning.js';
import { whoCanRun } from '../placement/advice.js';
import { useClock } from './Ago';
import { loadPlacements, Rejected, send, shareItem, uuid, type SpacePlacement } from './api';
import { usePicker } from './ChoicePicker';
import type { Menu } from './choices';
import { stateLabel } from './delivery';
import { Icon } from './icons';
import { useFleet } from './Machines';
import { localNeeds, saveOnTask } from './Rules';
import { branchWrite, needOptions, plain, reads, rebase, repositoryMenu, reverse, rules, wordOf, type Change, type Word } from './ruleText';
import { SavingProblem, SavingStatus, useSaving } from './Saving';
import { AddValue, Chip, Row, Unsaved, Value } from './Settings';
import { spaceChoices } from './spaceTree';

type Shown = { type: 'shown'; space: string; to: boolean };
type Setting = Change | Shown;

/** Reads where the task is and shows it in one space more or less. */
async function saveShown(space: string, item: string, { space: target, to }: Shown): Promise<'saved'> {
  const rows = await loadPlacements(space, item, AbortSignal.timeout(15_000));
  const row = rows.find(other => other.spaceId === target);
  if (!row) throw new Rejected('That space is no longer there.');
  if (row.placed === to) return 'saved';
  if (!to && rows.filter(other => other.placed).length < 2) throw new Rejected('It would not be in any space.');
  await send(to ? shareItem(item, row) : { action: 'remove-placement', operation: uuid(), spaceId: target, itemId: item, revision: row.revision });
  return 'saved';
}

// The reports are read again now and then, so that an old one is not shown as new.
// An unchanged read keeps the same object, so the clock renders it again as a report ages.
function CanRun({ needs }: { needs: string[] }) {
  useClock();
  const feed = useFleet(30_000);
  if (!feed) return null;
  return <>{feed === 'error' ? 'The machine reports are not available now.' : whoCanRun(feed.machines, Date.now(), needs)}</>;
}

/** Repository, branch, needs and spaces of a task. Every change is saved at once. */
export function TaskPlace({ view, entry, spaces, visible, disabled, reload }: {
  view: SpaceView; entry: SpaceView['entries'][number]; spaces: Space[];
  /** False inside a folded task. Only the spaces can change there. */
  visible: boolean;
  disabled: boolean; reload: () => Promise<unknown>;
}) {
  const { item } = entry;
  const { space } = view;
  const context = { view, entry, state: stateLabel };
  const root = useRef<HTMLElement>(null);
  const heading = useId();
  const [placements, setPlacements] = useState<SpacePlacement[] | 'error'>();
  async function readPlacements(signal = AbortSignal.timeout(15_000)) {
    const rows = await loadPlacements(space.id, item.id, signal).catch(() => 'error' as const);
    if (!signal.aborted) setPlacements(rows);
  }
  useEffect(() => {
    const controller = new AbortController();
    void readPlacements(controller.signal);
    return () => controller.abort();
  }, [space.id, item.id, spaces]);

  const saver = useSaving<Setting>({
    attempt: change => change.type === 'shown' ? saveShown(space.id, item.id, change) : saveOnTask(space.id, item.id, change),
    reload: () => Promise.all([reload(), readPlacements()]),
    reverse: change => change.type === 'shown' ? { ...change, to: !change.to } : reverse(change),
  });
  const { save } = saver;
  const locked = disabled || saver.saving;
  const { at, start, choose, picker, word, unsaved } = usePicker<Setting>({ root, locked, run: saver.run, status: save?.status, kept: { name: 'place', scope: item.id } });
  const home = (change: Setting) => change.type === 'shown' ? 'shown' : change.type === 'needs' ? 'needs' : wordOf(change);
  useEffect(() => {
    if (save?.status === 'saved' && document.activeElement === document.body) word(home(save.change))?.focus();
  }, [save]);

  const choices = useMemo(() => spaceChoices(spaces), [spaces]);
  const label = (id: string) => choices.find(row => row.space.id === id)?.label ?? 'A space that is gone';
  const others = Array.isArray(placements) ? placements.filter(row => row.spaceId !== space.id) : [];
  const shown = choices.filter(row => others.some(other => other.spaceId === row.space.id && other.placed));
  const shareMenu: Menu<Setting> = { title: 'Also show it in', empty: 'It is in every space already.', options: () =>
    choices.filter(row => others.some(other => other.spaceId === row.space.id && !other.placed)).map(row => ({ key: row.space.id, label: row.label, icon: 'space', change: { type: 'shown', space: row.space.id, to: true } })) };

  const task = item.kind === 'task';
  const { repository, branch } = item.description ?? {};
  const known = !repository || space.repositories?.some(other => other.toLowerCase() === repository.toLowerCase());
  const needs = task ? rules(context, localNeeds(item)).filter(rule => rule.key.startsWith('needs-') || rule.local) : [];
  const more = needOptions(context);
  const needMenu: Menu<Setting> = { title: 'Add what it needs', options: () => more };
  const row = { at, locked };
  return <section className="settings-card" ref={root} aria-labelledby={heading} data-in-place="" data-unsaved-rules={saver.open}>
    <div className="settings-head"><h3 id={heading}>{!visible ? 'Where it is shown' : task ? 'Where this task runs' : 'Where this idea belongs'}</h3><SavingStatus saver={saver} what="setting" locked={locked} /></div>
    <SavingProblem saver={saver} what="setting" rebase={change => change.type === 'shown' ? change : rebase(entry, change)}
      reads={(change, changed) => change.type !== 'shown' ? reads(context, change, changed) : (change.to === changed ? 'Shown in ' : 'Not shown in ') + label(change.space)}
      drop={() => { const back = save && home(save.change); flushSync(saver.drop); word(back)?.focus(); }} />
    {visible && <>
      <Row name="repository" label="Repository" hint={!known && 'Not a repository of this space, so its pull requests cannot be followed here.'}>
        <Value id="repository" {...row} label="Change the repository" icon={repository ? 'repository' : undefined} empty={!repository} open={() => start('repository', 'repository', repositoryMenu(context))}>{repository ?? 'None'}</Value>
        {repository && <a href={'https://github.com/' + repository} target="_blank" rel="noreferrer">Open on GitHub</a>}
        <Unsaved text={unsaved('repository')} open={() => start('repository', 'repository', repositoryMenu(context))} />
      </Row>{picker('repository', 'Repository')}
      <Row name="branch" label="Branch">
        <Value id="branch" {...row} label="Change the branch" menu={false} icon={branch ? 'branch' : undefined} empty={!branch} open={() => start('branch', 'branch', branchWrite(context))}>{branch ?? 'None'}</Value>
        <Unsaved text={unsaved('branch')} open={() => start('branch', 'branch', branchWrite(context))} />
      </Row>{picker('branch', 'Branch')}
      {task && <Row name="needs" label="Needs" hint={!!item.requirements?.length && <CanRun needs={item.requirements} />}>
        {needs.map(rule => {
          const part = rule.sentence.find((other): other is Word => typeof other !== 'string');
          if (!part) return <span key={rule.key} className="setting-local">{plain(rule)} {rule.note} <button type="button" className="link" aria-disabled={locked} onClick={() => choose(rule.repair!.change)}>{rule.repair!.label}</button></span>;
          return <span key={rule.key} className="setting-chip"><Value id={part.id} {...row} label={part.label!} icon="machines" open={() => start(part.id, 'needs', part.open!)}>{part.text}</Value>
            <button type="button" title="Remove" aria-label={'Does not need ' + part.text} aria-disabled={locked} onClick={() => choose(rule.remove!)}><Icon name="close" /></button></span>;
        })}
        {!!more.length && <AddValue id="needs" {...row} open={() => start('needs', 'needs', needMenu)}>{needs.length ? 'Add' : 'Add what it needs'}</AddValue>}
      </Row>}{picker('needs', 'Needs')}
    </>}
    <Row name="shown" label="Also shown in" hint={choices.length < 2 ? 'Create another space to show it there too.' : shown.length ? 'Edits show in every space. Each space keeps its own layout.' : undefined}>
      {placements === 'error' ? <span role="alert">Could not read the spaces. <button type="button" className="link" onClick={() => void readPlacements()}>Try again</button></span> : <>
        {placements && !shown.length && <span className="setting-none">Only in {space.title}</span>}
        {shown.map(other => <Chip key={other.space.id} icon="space" text={other.label} removeLabel="Stop showing it in" locked={locked} remove={() => choose({ type: 'shown', space: other.space.id, to: false })} />)}
        {placements && choices.length > shown.length + 1 && <AddValue id="shown" {...row} open={() => start('shown', 'shown', shareMenu)}>Add a space</AddValue>}
      </>}
    </Row>{picker('shown', 'Also shown in')}
  </section>;
}
