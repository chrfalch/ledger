import { CanvasNumber } from './AgentSelection';
import { useEffect, useId, useLayoutEffect, useRef, useState, type ComponentProps, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type ReactNode, type RefObject } from 'react';
import { nextChoice, type ThemeChoice } from '../../web/src/theme.ts';
import { useTheme } from '../../web/src/theme.tsx';
import type { Item, Space, SpaceView } from '../core/planning.js';
import { defaultStates } from '../core/preferences.js';
import { cardState, cardStates } from './Canvas';
import { isDefault, quickFilter, quickFilters, type StateFilter } from './filters';
import { Icon } from './icons';
import { recentSpaces } from './recent';
import { spaceChoices, spaceMarks, type SpaceMark } from './spaceTree';
import { flushSync } from 'react-dom';
import { AgentPreferences } from './AgentPreferences';
import { Learning } from './Learning';
import { Search, SearchButton, type SearchAction } from './Search';
import type { SubjectRef } from '../search/reference.js';
import { InboxButton } from './Inbox';
import { SpaceUpdates, useChanges } from './Changes';
import './topbar.css';

type Menu = 'spaces' | 'manage' | 'bookmarks' | 'state' | 'states' | 'overflow' | 'add';

type TopBarProps = {
  spaces: Space[];
  space?: Space;
  entries: SpaceView['entries'];
  bookmarks: SpaceView['entries'];
  ideas: number;
  viewTag?: string | null;
  /** The server runs on a fixture or a copy, not on the live board. */
  trial: boolean;
  filter: StateFilter;
  /** Only what needs the operator shows. The states are kept for later. */
  needsMe: boolean;
  busy: boolean;
  disabled: boolean;
  gesturing: boolean;
  /** The narrow layout, with a bar at the bottom. */
  phone: boolean;
  modalOpen: boolean;
  drawerOpen: boolean;
  machinesOpen: boolean;
  activityOpen: boolean;
  inbox: { needs?: { space: string }[]; open: boolean; toggle: () => void; trigger: RefObject<HTMLButtonElement | null> };
  machinesButton: RefObject<HTMLButtonElement | null>;
  activityButton: RefObject<HTMLButtonElement | null>;
  overflowButton: RefObject<HTMLButtonElement | null>;
  onSelectSpace: (id: string) => void;
  onCreateSpace: (parentSpaceId?: string) => void;
  onRemovedSpaces: () => void;
  onSpaceSettings: () => void;
  view?: SpaceView;
  onVisit: (id: string) => void;
  onVisitAnywhere: (space: string, id: string) => void;
  onFilterChange: (next: StateFilter | 'needs-me') => void;
  workflow?: string;
  onWorkflowClose: () => void;
  onWorkflow: (id?: string) => void;
  onRefresh: () => void;
  onToggleMachines: () => void;
  onToggleActivity: () => void;
  onAddItem: (kind: Item['kind'], start?: string) => void;
  onBoard: () => void;
  /** The page between the two bars. */
  children: ReactNode;
};

const stateTitle = (state: string) => state[0].toUpperCase() + state.slice(1);

const THEME_NAMES: Record<ThemeChoice, string> = { system: 'System', light: 'Light', dark: 'Dark' };

const THEME_ICONS: Record<ThemeChoice, ReactNode> = {
  system: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 3.5a8.5 8.5 0 0 1 0 17z" fill="currentColor" />
    </>
  ),
  light: (
    <>
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2v2M12 20v2M2 12h2M20 12h2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" />
    </>
  ),
  dark: <path d="M20 14.5A8.5 8.5 0 1 1 9.5 4a7.5 7.5 0 0 0 10.5 10.5z" />,
};

function CaretIcon({ className }: { className?: string }) {
  return (
    <svg className={className} aria-hidden="true" width="14" height="14" viewBox="0 0 24 24"
      fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="m6 9 6 6 6-6" />
    </svg>
  );
}

function CheckIcon({ className }: { className?: string }) {
  return (
    <svg className={className} aria-hidden="true" width="15" height="15" viewBox="0 0 24 24"
      fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
      <path d="m5 12 5 5L20 7" />
    </svg>
  );
}

function FilterIcon() {
  return (
    <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24"
      fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
      <path d="M3 6h18M7 12h10M10 18h4" />
    </svg>
  );
}

function MoreIcon() {
  return (
    <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
      <circle cx="5" cy="12" r="1.8" />
      <circle cx="12" cy="12" r="1.8" />
      <circle cx="19" cy="12" r="1.8" />
    </svg>
  );
}

function ThemeIcon({ choice }: { choice: ThemeChoice }) {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {THEME_ICONS[choice]}
    </svg>
  );
}

function ThemeButton({ choice, onCycle }: { choice: ThemeChoice; onCycle: () => void }) {
  const label = `Theme: ${THEME_NAMES[choice]} (click for ${THEME_NAMES[nextChoice(choice)]})`;
  return <MenuItem className="theme-switch" aria-label={label} title={label} onClick={onCycle}
    icon={<ThemeIcon choice={choice} />} label="Theme" meta={THEME_NAMES[choice]} />;
}

function MenuItem({ icon, label, meta, className = '', children, ...rest }: Omit<ComponentProps<'button'>, 'type'> & {
  icon: ReactNode; label: string; meta?: ReactNode;
}) {
  return <button type="button" className={'overlay-item ' + className} {...rest}>
    {icon}<span className="overlay-item-label">{label}</span>
    {meta !== undefined && <span className="overlay-item-meta">{meta}</span>}
    {children}
  </button>;
}

export function useMediaQuery(query: string) {
  const [matches, setMatches] = useState(() =>
    typeof window !== 'undefined' ? window.matchMedia(query).matches : false,
  );
  useEffect(() => {
    const media = window.matchMedia(query);
    const update = () => setMatches(media.matches);
    update();
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, [query]);
  return matches;
}

const FOCUSABLE = 'button:not(:disabled), input:not(:disabled), [href], select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';

function focusFirst(body: HTMLElement | null, fallback: HTMLElement | null) {
  const option = body?.querySelector<HTMLElement>(':is(.space-option, .quick-filter)[aria-current="true"]')
    ?? body?.querySelector<HTMLElement>('.space-option');
  const first = option ?? body?.querySelector<HTMLElement>(FOCUSABLE) ?? fallback;
  first?.focus({ preventScroll: true });
  if (option) option.scrollIntoView({ block: 'nearest' });
}

function handleArrowNavigation(event: ReactKeyboardEvent, container: HTMLElement | null) {
  if (!container) return;
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
  if (event.target instanceof HTMLInputElement && event.target.type === 'search' &&
      (event.key === 'Home' || event.key === 'End')) return;
  const items = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE))
    .filter(el => !el.matches('.space-toggle') && (event.key !== 'Home' || !el.matches('.space-search')));
  if (!items.length) return;
  const focused = document.activeElement;
  const current = items.indexOf((focused?.matches('.space-toggle') ? focused.nextElementSibling : focused) as HTMLElement);
  event.preventDefault();
  if (event.key === 'Home') {
    items[0].focus();
  } else if (event.key === 'End') {
    items[items.length - 1].focus();
  } else if (event.key === 'ArrowDown') {
    items[(current + 1 + items.length) % items.length].focus();
  } else if (event.key === 'ArrowUp') {
    items[(current <= 0 ? items.length : current) - 1].focus();
  }
}

function TopBarOverlay({
  title,
  subtitle,
  className,
  align = 'start',
  phone,
  triggerRef,
  onClose,
  children,
}: {
  title: string;
  subtitle?: string;
  className?: string;
  align?: 'start' | 'end';
  phone: boolean;
  triggerRef: RefObject<HTMLButtonElement | null>;
  onClose: (restoreFocus: boolean) => void;
  children: ReactNode;
}) {
  const headingId = useId();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const [style, setStyle] = useState<CSSProperties>();

  useEffect(() => {
    if (!phone) return;
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (!dialog.open) dialog.showModal();
    focusFirst(bodyRef.current, closeRef.current);
    return () => {
      if (dialog.open) dialog.close();
    };
  }, [phone]);

  useLayoutEffect(() => {
    if (phone) return;
    function place() {
      const trigger = triggerRef.current;
      const popover = popoverRef.current;
      if (!trigger || !popover) return;
      const rect = trigger.getBoundingClientRect();
      const width = popover.offsetWidth || 240;
      const margin = 8;
      const rawLeft = align === 'end' ? rect.right - width : rect.left;
      const left = Math.max(margin, Math.min(rawLeft, window.innerWidth - width - margin));
      const top = Math.min(rect.bottom + 6, Math.max(margin, window.innerHeight - 80));
      setStyle({ top: `${Math.round(top)}px`, left: `${Math.round(left)}px` });
    }
    place();
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [phone, align, triggerRef]);

  useEffect(() => {
    if (phone) return;
    focusFirst(bodyRef.current, popoverRef.current);

    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (popoverRef.current?.contains(target) || triggerRef.current?.contains(target)) return;
      onCloseRef.current(false);
    };
    const onFocusIn = (event: FocusEvent) => {
      const target = event.target as Node;
      if (popoverRef.current?.contains(target) || triggerRef.current?.contains(target)) return;
      onCloseRef.current(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('focusin', onFocusIn);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('focusin', onFocusIn);
    };
  }, [phone, triggerRef]);

  if (phone) {
    return (
      <dialog
        ref={dialogRef}
        className={`topbar-sheet${className ? ' ' + className : ''}`}
        aria-labelledby={headingId}
        onCancel={event => {
          event.preventDefault();
          onClose(true);
        }}
        onClick={event => {
          if (event.target === dialogRef.current) onClose(true);
        }}
        onKeyDown={event => handleArrowNavigation(event, bodyRef.current)}
      >
        <div className="topbar-sheet-inner">
          <div className="topbar-sheet-handle" aria-hidden="true" />
          <div className="topbar-sheet-header">
            <div className="topbar-sheet-titles">
              <h2 id={headingId}>{title}</h2>
              {subtitle && <p className="overlay-subtitle">{subtitle}</p>}
            </div>
            <button
              ref={closeRef}
              type="button"
              className="topbar-sheet-close"
              aria-label={`Close ${title}`}
              onClick={() => onClose(true)}
            >
              <Icon name="close" />
            </button>
          </div>
          <div ref={bodyRef} className="overlay-body">{children}</div>
        </div>
      </dialog>
    );
  }

  return (
    <div
      ref={popoverRef}
      role="dialog"
      aria-labelledby={headingId}
      tabIndex={-1}
      style={style}
      className={`topbar-popover${className ? ' ' + className : ''}`}
      onKeyDown={event => {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          onClose(true);
          return;
        }
        handleArrowNavigation(event, bodyRef.current);
      }}
    >
      <div className="topbar-popover-header">
        <h2 id={headingId}>{title}</h2>
        {subtitle && <p className="overlay-subtitle">{subtitle}</p>}
      </div>
      <div ref={bodyRef} className="overlay-body">{children}</div>
    </div>
  );
}

const needYou = (count: number) => count + (count === 1 ? ' needs you' : ' need you');

function SpaceChooser({ spaces, space, needs, unseen, disabled, choose }: {
  spaces: Space[];
  space?: Space;
  /** The inbox rows that need the operator. Absent until they are known. */
  needs?: { space: string }[];
  /** How many tasks have unseen changes, by space. */
  unseen: Map<string, number>;
  disabled: boolean;
  choose: (id: string) => void;
}) {
  const rows = spaceChoices(spaces);
  const marks = spaceMarks(rows, needs ?? [], unseen);
  const current = rows.find(row => row.space.id === space?.id);
  const nested = rows.some(row => row.hasChildren);
  // A short plain list needs neither a search nor a second list.
  const long = nested || spaces.length >= 8;
  const [recent] = useState(() => recentSpaces());
  const [expanded, setExpanded] = useState(() => new Set(current ? [...current.ancestors, current.space.id] : []));
  const [query, setQuery] = useState('');
  const filter = query.trim().toLowerCase();
  const terms = filter.split(/\s+/);
  const visible = rows.filter(row => filter
    ? terms.every(term => row.label.toLowerCase().includes(term) || row.space.id.toLowerCase().includes(term))
    : row.ancestors.every(id => expanded.has(id)));
  const last = long && !filter ? recent.flatMap(id => rows.find(row => row.space.id === id) ?? []).slice(0, 4) : [];
  function toggle(id: string) {
    setExpanded(previous => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }
  function option({ space: { id, title }, path, label, depth }: typeof rows[number], full: boolean, icon: boolean) {
    const { needs, unseen } = marks.get(id)!;
    return <button type="button" className="overlay-item space-option" disabled={disabled}
      aria-current={space?.id === id ? 'true' : undefined}
      aria-description={[depth && !full ? label : '', needs ? needYou(needs) : '',
        unseen ? unseen + (unseen === 1 ? ' task' : ' tasks') + ' with unseen changes' : ''].filter(Boolean).join(' · ') || undefined}
      title={label} onClick={() => choose(id)}>
      {icon && <Icon name="space" />}
      <span className="overlay-item-label">{full ? label : label === path ? title : title + ' (' + id + ')'}</span>
      <CheckIcon className="overlay-check" />
      <SpaceDot needs={needs} unseen={unseen} />
    </button>;
  }

  if (!spaces.length) return <p className="overlay-empty">No spaces yet.</p>;
  return <>
    {long && (
      <input type="search" className="space-search" value={query} placeholder="Go to space"
        aria-label="Go to space" onChange={event => setQuery(event.target.value)}
        onKeyDown={event => { if (event.key === 'Enter' && filter && visible.length) choose(visible[0].space.id); }} />
    )}
    {last.length > 1 && <div className="overlay-list" role="group" aria-label="Recent">
      <h3 className="overlay-group" aria-hidden="true">Recent</h3>
      {last.map(row => <div className="space-row" key={row.space.id}>
        {option(row, last.some(other => other !== row && other.space.title === row.space.title), false)}
      </div>)}
    </div>}
    <div className={nested ? 'overlay-list space-branches' : 'overlay-list'} role="group" aria-label={filter ? 'Matching spaces' : 'All spaces'}>
      {last.length > 1 && <h3 className="overlay-group" aria-hidden="true">All spaces</h3>}
      {!visible.length && <p className="overlay-empty" role="status">No matching spaces.</p>}
      {visible.map((row, index) => {
        const { space: { id, title }, depth, hasChildren, ancestors } = row;
        const open = expanded.has(id);
        const { below } = marks.get(id)!;
        const hint = open ? undefined : below.needs ? needYou(below.needs) + ' in subspaces' : below.unseen ? 'Unseen changes in subspaces' : undefined;
        const parent = ancestors.at(-1);
        return (
          <div className="space-row" key={id} style={{paddingInlineStart: filter ? 0 : Math.min(depth, 5) * 14}}
            onKeyDown={event => {
              if (filter || (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight')) return;
              event.preventDefault();
              const right = event.key === 'ArrowRight';
              if (hasChildren && right !== open) toggle(id);
              else {
                const target = right ? (hasChildren ? index + 1 : -1) : visible.findIndex(row => row.space.id === parent);
                event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('.space-option')[target]?.focus();
              }
            }}>
            {nested && !filter && (hasChildren ? (
              <button type="button" className="space-toggle" aria-expanded={open} disabled={disabled}
                aria-label={(open ? 'Collapse ' : 'Expand ') + title} aria-description={hint} onClick={() => toggle(id)}>
                <Icon name={open ? 'fold' : 'unfold'} />
                {hint && <SpaceDot needs={below.needs} unseen={below.unseen} small />}
              </button>
            ) : <span className="space-indent" />)}
            {option(row, !!filter, !nested || !!filter)}
          </div>
        );
      })}
    </div>
  </>;
}

/** Red counts what needs the operator. The quiet dot is for other unseen changes. The control around it says both. */
function SpaceDot({ needs, unseen, small }: Pick<SpaceMark, 'needs' | 'unseen'> & { small?: boolean }) {
  if (needs) return <span className="change-dot" aria-hidden="true">{!small && needs}</span>;
  return unseen ? <span className="unseen-dot" aria-hidden="true" /> : null;
}

export function TopBar({
  spaces,
  space,
  entries,
  bookmarks,
  ideas,
  viewTag,
  trial,
  filter,
  needsMe,
  busy,
  disabled,
  gesturing,
  phone,
  modalOpen,
  drawerOpen,
  machinesOpen,
  activityOpen,
  inbox,
  machinesButton,
  activityButton,
  overflowButton,
  onSelectSpace,
  onCreateSpace,
  onRemovedSpaces,
  onSpaceSettings,
  view,
  onVisit,
  onVisitAnywhere,
  onFilterChange,
  workflow,
  onWorkflowClose,
  onWorkflow,
  onRefresh,
  onToggleMachines,
  onToggleActivity,
  onAddItem,
  onBoard,
  children,
}: TopBarProps) {
  const theme = useTheme();
  const activePath = space?.parentSpaceId ? spaceChoices(spaces).find(row => row.space.id === space.id)?.label : undefined;
  const [learning, setLearning] = useState<{ space: string; subject?: SubjectRef; workflow?: string }>();
  const [agents, setAgents] = useState(false);
  const [searching, setSearching] = useState(false);
  const [openMenu, setOpenMenu] = useState<Menu | null>(null);
  const changes = useChanges();
  const unseen = new Map(changes.spaces.filter(g => g.items.length).map(g => [g.space, g.items.length]));
  // The red dot shows exactly when the menu has a red number.
  const needSpaces = new Set(inbox.needs?.map(row => row.space)).size;
  const addTrigger = useRef<HTMLButtonElement>(null);
  const spaceTrigger = useRef<HTMLButtonElement>(null);
  const stateTrigger = useRef<HTMLButtonElement>(null);

  const present = new Set(entries.map(cardState));
  const hidden = cardStates.filter(state => !filter.includes(state) &&
    (state !== 'archived' && state !== 'abandoned' || present.has(state)));
  const filtered = needsMe || hidden.length > 0;
  const quick = needsMe ? 'Needs me' : quickFilter(filter);
  const summary = quick ?? (!filtered
    ? 'All states'
    : hidden.length === 1
      ? 'Except ' + stateTitle(hidden[0])
      : filter.length === 1
        ? stateTitle(filter[0])
        : filter.length + ' of ' + cardStates.length);
  const stateDisabled = disabled || gesturing || drawerOpen;
  const tasks = entries.length - ideas;

  useEffect(() => {
    setOpenMenu(null);
    setLearning(undefined);
    setAgents(false);
    setSearching(false);
  }, [space?.id]);

  // Follow the address in both directions, so Back closes a linked workflow.
  useEffect(() => {
    setLearning(current => workflow && space ? { space: space.id, workflow } :
      current?.workflow ? undefined : current);
  }, [workflow, space?.id]);

  useEffect(() => {
    if (modalOpen) setOpenMenu(null);
  }, [modalOpen]);

  useEffect(() => {
    setOpenMenu(current => {
      if ((current === 'state' || current === 'states') && (stateDisabled || !entries.length)) return null;
      if ((current === 'spaces' || current === 'manage' || current === 'bookmarks') && disabled) return null;
      if (current === 'bookmarks' && !space) return null;
      return current;
    });
  }, [disabled, stateDisabled, entries.length, space]);

  function triggerFor(menu: Menu) {
    switch (menu) {
      case 'add': return addTrigger;
      case 'spaces': case 'manage': return spaceTrigger;
      // A phone shows this button only while a filter is on.
      case 'state': case 'states': return stateTrigger.current ? stateTrigger : overflowButton;
      case 'bookmarks': case 'overflow': return overflowButton;
    }
  }

  function closeMenu(menu: Menu, restoreFocus: boolean) {
    setOpenMenu(current => (current === menu ? null : current));
    if (restoreFocus) {
      requestAnimationFrame(() => triggerFor(menu).current?.focus({ preventScroll: true }));
    }
  }

  function toggle(menu: Menu) {
    setOpenMenu(current => (current === menu ? null : menu));
  }

  // A tab shows its view and stays there. A button in the top bar also closes it.
  const viewButton = (open: boolean, toggle: () => void) => phone
    ? { 'aria-current': open ? 'page' as const : undefined, onClick: () => { if (!open) toggle(); } }
    : { 'aria-expanded': open, onClick: toggle };
  const inboxTab = <InboxButton count={inbox.needs?.length ?? 0} trigger={inbox.trigger} phone={phone} disabled={disabled} {...viewButton(inbox.open, inbox.toggle)} />;
  const activityTab = (space || phone) && <button ref={activityButton} type="button" className={phone ? undefined : 'topbar-btn drawer-toggle'}
    title="Activity" aria-label="Activity" disabled={disabled || !viewTag} {...viewButton(activityOpen, onToggleActivity)}>
    <Icon name="activity" /><span>Activity</span>
  </button>;
  const searchDisabled = disabled || gesturing || modalOpen || !view;
  const searchButton = (space || phone) && <SearchButton phone={phone} disabled={searchDisabled} onClick={() => setSearching(true)} />;
  const addButton = (space || phone) && <button type="button" ref={addTrigger} className="primary topbar-add" aria-label="Add item" title="Add item"
    disabled={disabled || !space} aria-haspopup="dialog" aria-expanded={openMenu === 'add'} onClick={() => toggle('add')}>
    <Icon name="add" />{!phone && <span>Add</span>}
  </button>;
  // What is out of sight and needs a look.
  const hint = changes.failed ? 'Changes temporarily unavailable' : phone && machinesOpen ? 'Machines is open' : undefined;

  const nextTheme = nextChoice(theme.choice);
  const searchActions: SearchAction[] = [
    ...inbox.open ? [] : [{ key: 'inbox', label: 'Open Inbox', icon: <Icon name="inbox" />, run: inbox.toggle }],
    ...machinesOpen ? [] : [{ key: 'machines', label: 'Open Machines', icon: <Icon name="machines" />, run: onToggleMachines }],
    ...activityOpen || !viewTag ? [] : [{ key: 'activity', label: 'Open Activity', icon: <Icon name="activity" />, run: onToggleActivity }],
    ...space ? [
      { key: 'workflows', label: 'Open Workflows', icon: <Icon name="workflow" />, run: () => setLearning({ space: space.id }) },
      { key: 'agents', label: 'How agents work with me', icon: <Icon name="agent" />, run: () => setAgents(true) },
      { key: 'settings', label: 'Space settings', icon: <Icon name="edit" />, run: onSpaceSettings },
    ] as const : [],
    { key: 'theme', label: 'Switch theme to ' + THEME_NAMES[nextTheme], icon: <ThemeIcon choice={nextTheme} />, run: theme.cycle },
  ];

  return <>
    <header className="topbar">
      <div className="topbar-start">
        <h1 className="space-heading">
          <button
            ref={spaceTrigger}
            type="button"
            className="topbar-btn space-trigger"
            disabled={disabled}
            aria-haspopup="dialog"
            aria-expanded={openMenu === 'spaces' || openMenu === 'manage'}
            aria-label={space ? `Space: ${space.title}` : 'Space: None'}
            aria-description={needSpaces ? 'Something needs you in ' + needSpaces + (needSpaces === 1 ? ' space' : ' spaces') : undefined}
            title={activePath ?? space?.title ?? 'Planning canvas'}
            onClick={() => toggle(openMenu === 'manage' ? 'manage' : 'spaces')}
          >
            <span className="space-title">{space?.title ?? 'Planning canvas'}</span>
            {needSpaces > 0 && <span className="change-dot" aria-hidden="true" />}
            <CaretIcon className="space-caret" />
          </button>
        </h1>
        {!phone && <CanvasNumber />}

        {entries.length > 0 && (!phone || filtered) && (
          <button
            ref={stateTrigger}
            type="button"
            className="topbar-btn state-trigger"
            disabled={stateDisabled}
            aria-haspopup="dialog"
            aria-expanded={openMenu === 'state' || openMenu === 'states'}
            aria-label={'Task state: ' + summary}
            title={'Task state: ' + summary}
            data-filtered={filtered ? 'true' : undefined}
            onClick={() => toggle(openMenu === 'states' ? 'states' : 'state')}
          >
            <FilterIcon />
            <span className="state-summary">{summary}</span>
            {filtered && <span className="filter-dot" aria-hidden="true" />}
          </button>
        )}
      </div>

      {!phone && searchButton}

      <div className="topbar-end">
        {!phone && <>
          {inboxTab}
          {activityTab}
          <button ref={machinesButton} type="button" className="topbar-btn drawer-toggle" title="Machines" aria-label="Machines"
            aria-expanded={machinesOpen} disabled={disabled} onClick={onToggleMachines}>
            <Icon name="machines" /><span>Machines</span>
          </button>
          {addButton}
        </>}
        <button
          ref={overflowButton}
          type="button"
          className="topbar-btn overflow-trigger"
          aria-haspopup="dialog"
          aria-expanded={openMenu === 'overflow' || openMenu === 'bookmarks'}
          aria-label="More options"
          aria-description={hint}
          title={hint ? 'More options · ' + hint : 'More options'}
          onClick={() => toggle('overflow')}
        >
          <MoreIcon />
          {hint && <span className="filter-dot" data-problem={changes.failed || undefined} aria-hidden="true" />}
        </button>
      </div>

      {openMenu === 'spaces' && (
        <TopBarOverlay
          title="Spaces"
          subtitle={space ? `${activePath ? activePath + ' · ' : ''}${ideas} ${ideas === 1 ? 'idea' : 'ideas'} · ${tasks} ${tasks === 1 ? 'task' : 'tasks'}` : undefined}
          className="spaces-overlay"
          align="start"
          phone={phone}
          triggerRef={spaceTrigger}
          onClose={restore => closeMenu('spaces', restore)}
        >
          <SpaceChooser spaces={spaces} space={space} needs={inbox.needs} unseen={unseen} disabled={disabled}
            choose={id => {
              closeMenu('spaces', id === space?.id);
              if (id !== space?.id) onSelectSpace(id);
            }} />
          <div className="spaces-footer">
            <button type="button" disabled={disabled} onClick={() => { closeMenu('spaces', false); onCreateSpace(); }}>
              <Icon name="add" />New space
            </button>
            <button type="button" disabled={disabled} aria-haspopup="dialog" onClick={() => setOpenMenu('manage')}>Manage</button>
            {spaces.length > 0 && <p>{inbox.needs ? 'Numbers count what needs you, not every update.' : 'Checking what needs you…'}
              {unseen.size > 0 && ' A small dot means other unseen changes.'}</p>}
          </div>
        </TopBarOverlay>
      )}

      {openMenu === 'manage' && (
        <TopBarOverlay title="Manage spaces" subtitle={activePath ?? space?.title} align="start" phone={phone}
          triggerRef={spaceTrigger} onClose={restore => closeMenu('manage', restore)}>
          <div className="overlay-actions">
            {space && <>
              <MenuItem icon={<Icon name="edit" />} label="Space settings" disabled={disabled}
                onClick={() => { closeMenu('manage', false); onSpaceSettings(); }} />
              <MenuItem icon={<Icon name="branch" />} label="New subspace" disabled={disabled}
                onClick={() => { closeMenu('manage', false); onCreateSpace(space.id); }} />
            </>}
            <MenuItem icon={<Icon name="refresh" />} label="Removed spaces" disabled={disabled}
              onClick={() => { closeMenu('manage', false); onRemovedSpaces(); }} />
          </div>
        </TopBarOverlay>
      )}

      {openMenu === 'bookmarks' && space && (
        <TopBarOverlay
          title="Bookmarks"
          className="bookmarks-overlay"
          align="end"
          phone={phone}
          triggerRef={overflowButton}
          onClose={restore => closeMenu('bookmarks', restore)}
        >
          {bookmarks.length > 0 ? (
            <div className="overlay-list bookmarks-list">
              {bookmarks.map(({ item }) => (
                <button
                  key={item.id}
                  type="button"
                  className={`overlay-item bookmark-option ${item.kind}`}
                  disabled={disabled}
                  title={item.title}
                  onClick={() => {
                    closeMenu('bookmarks', false);
                    onVisit(item.id);
                  }}
                >
                  <Icon name="bookmark" />
                  <span className="overlay-item-label">{item.title}</span>
                </button>
              ))}
            </div>
          ) : (
            <p className="overlay-empty">Bookmark a card to find it here.</p>
          )}
        </TopBarOverlay>
      )}

      {openMenu === 'state' && entries.length > 0 && (
        <TopBarOverlay title="Show" align="start" phone={phone} triggerRef={stateTrigger} onClose={restore => closeMenu('state', restore)}>
          <div className="overlay-list">
            {[...quickFilters.slice(0, 1), { name: 'Needs me', states: 'needs-me' as const }, ...quickFilters.slice(1)].map(({ name, states }) => (
              <MenuItem key={name} icon={null} label={name} className="quick-filter" aria-current={name === quick || undefined}
                onClick={() => { onFilterChange(states); closeMenu('state', true); }}>
                {name === quick && <CheckIcon className="overlay-check" />}
              </MenuItem>
            ))}
            <div className="overlay-divider" role="separator" />
            <MenuItem icon={null} label="Choose states…" className="choose-states" aria-haspopup="dialog"
              meta={quick ? undefined : summary} aria-label="Choose states…" aria-description={quick ? undefined : 'Now ' + summary}
              onClick={() => setOpenMenu('states')} />
          </div>
        </TopBarOverlay>
      )}

      {openMenu === 'states' && entries.length > 0 && (
        <TopBarOverlay
          title="Task state"
          className="state-overlay"
          align="start"
          phone={phone}
          triggerRef={stateTrigger}
          onClose={restore => closeMenu('states', restore)}
        >
          <fieldset className="state-fieldset" disabled={stateDisabled}>
            <legend className="sr-only">Visible states</legend>
            <div className="state-bulk">
              <button type="button" onClick={() => onFilterChange(cardStates)}>Select all</button>
              <button type="button" onClick={() => onFilterChange([])}>Select none</button>
              <button
                type="button"
                disabled={!needsMe && isDefault(filter) || stateDisabled}
                aria-label="Clear task state filter"
                onClick={() => {
                  onFilterChange(defaultStates);
                  closeMenu('states', true);
                }}
              >
                Reset
              </button>
            </div>
            <div className="state-options">
              {cardStates.map(state => (
                <label key={state} className="state-option">
                  <input
                    type="checkbox"
                    value={state}
                    checked={filter.includes(state)}
                    onChange={event =>
                      onFilterChange(cardStates.filter(s => (s === state ? event.target.checked : filter.includes(s))))
                    }
                  />
                  <span>{stateTitle(state)}</span>
                </label>
              ))}
            </div>
          </fieldset>
        </TopBarOverlay>
      )}

      {openMenu === 'add' && (
        <TopBarOverlay title="Add item" align="end" phone={phone}
          triggerRef={addTrigger} onClose={restore => closeMenu('add', restore)}>
          <div className="overlay-list">
            {(['task', 'idea'] as const).map(kind => (
              <button key={kind} type="button" className="overlay-item" disabled={disabled}
                onClick={() => { closeMenu('add', false); onAddItem(kind); }}>
                <Icon name={kind} /><span className="overlay-item-label">Create {kind}</span>
              </button>
            ))}
          </div>
        </TopBarOverlay>
      )}

      {openMenu === 'overflow' && (
        <TopBarOverlay
          title="More options"
          className="overflow-overlay"
          align="end"
          phone={phone}
          triggerRef={overflowButton}
          onClose={restore => closeMenu('overflow', restore)}
        >
          <div className="overlay-list">
            {phone && <>
              <div className="canvas-row"><span>Canvas number</span><CanvasNumber /></div>
              {entries.length > 0 && <MenuItem icon={<FilterIcon />} label="Task state" meta={summary} aria-label={'Task state: ' + summary}
                className="state-item" data-filtered={filtered || undefined} aria-haspopup="dialog" disabled={stateDisabled} onClick={() => setOpenMenu('state')} />}
              <MenuItem icon={<Icon name="machines" />} label="Machines" disabled={disabled} aria-current={machinesOpen || undefined}
                onClick={() => { closeMenu('overflow', machinesOpen); onToggleMachines(); }}>
                {machinesOpen && <CheckIcon className="overlay-check" />}
              </MenuItem>
            </>}
            {space && <>
              <MenuItem icon={<Icon name="workflow" />} label="Workflows" aria-haspopup="dialog" disabled={disabled}
                onClick={() => { closeMenu('overflow', false); setLearning({ space: space.id }); }} />
              <MenuItem icon={<Icon name="bookmark" />} label="Bookmarks" meta={bookmarks.length} aria-label={`Bookmarks (${bookmarks.length})`}
                className="bookmarks-item" data-empty={!bookmarks.length || undefined} aria-haspopup="dialog" disabled={disabled} onClick={() => setOpenMenu('bookmarks')} />
              <SpaceUpdates key={space.id} space={space} done={() => closeMenu('overflow', true)} />
              <div className="overlay-divider" role="separator" />
              <MenuItem icon={<Icon name="agent" />} label="How agents work with me" aria-haspopup="dialog" disabled={disabled}
                onClick={() => { closeMenu('overflow', false); setAgents(true); }} />
            </>}
            <MenuItem icon={<Icon name="refresh" />} label="Refresh" disabled={busy}
              onClick={() => { closeMenu('overflow', true); onRefresh(); }} />
            <ThemeButton choice={theme.choice} onCycle={theme.cycle} />
          </div>
          {trial && <div className="fixture-notice" role="note">
            <span className="fixture-badge">v2</span>
            <span>Test board, not the live one</span>
          </div>}
        </TopBarOverlay>
      )}
      {space && view && <Search
        key={space.id}
        view={view}
        spaces={spaces}
        actions={searchActions}
        onTask={onVisitAnywhere}
        onSpace={id => { if (id !== space.id) onSelectSpace(id); }}
        onAdd={text => onAddItem('task', text)}
        onSubject={subject => setLearning({ space: space.id, subject })}
        disabled={searchDisabled} open={searching} show={setSearching}
      />}
      {space && learning?.space === space.id && <Learning key={learning.workflow ?? ''} workflow={learning.workflow} subject={learning.subject} spaceId={space.id} repositories={space.repositories ?? []} close={(id, changed) => {
        setLearning(undefined);
        onWorkflowClose();
        if (id || changed) onWorkflow(id);
        overflowButton.current?.focus({ preventScroll: true });
      }} />}
      {space && agents && <AgentPreferences spaceId={space.id} repositories={space.repositories ?? []} close={() => { flushSync(() => setAgents(false)); overflowButton.current?.focus({ preventScroll: true }); }} />}
    </header>
    {children}
    {phone && <nav className="phone-bar" aria-label="Views" data-empty={!space || undefined}>
      <button type="button" aria-current={drawerOpen ? undefined : 'page'} onClick={() => { if (drawerOpen) onBoard(); }}>
        <Icon name="board" /><span>Board</span>
      </button>
      {inboxTab}
      {addButton}
      {searchButton}
      {activityTab}
    </nav>}
  </>;
}
