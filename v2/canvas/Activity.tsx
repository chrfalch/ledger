import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { ago } from '../core/evidence-age.js';
import type { Space } from '../core/planning.js';
import type { FeedEvent, FeedPage } from '../server/activity.js';
import { groupActivity, type Entry } from './activityGroups';
import { loadFeed } from './api';
import { PrIcon } from './ChangeVisual';
import { Diagnostics } from './Diagnostics';
import { Icon } from './icons';
import type { InboxTarget } from './Inbox';
import { left, useKeepPlace } from './keepPlace';
import './activity.css';

type Shown = { scope: 'all' | 'space'; view: 'summary' | 'log' };
const storage = 'ledger.v2.activity';

function remembered(): Shown {
  try {
    const { scope, view } = JSON.parse(localStorage.getItem(storage) ?? '{}');
    return { scope: scope === 'space' ? 'space' : 'all', view: view === 'log' ? 'log' : 'summary' };
  } catch { return { scope: 'all', view: 'summary' }; }
}

function Switch<T extends string>({ label, value, options, choose }: {
  label: string; value: T; options: [T, string][]; choose: (value: T) => void;
}) {
  return <div className="activity-switch" role="group" aria-label={label}>
    {options.map(([key, text]) => <button key={key} type="button" aria-pressed={key === value} onClick={() => choose(key)}>{text}</button>)}
  </div>;
}

export function Activity({ spaces, space, returning, open, history, close }: {
  spaces: Space[]; space: Space;
  /** Back from a task that was opened from here. */
  returning: boolean;
  open: (target: InboxTarget) => void; history: () => void; close: () => void;
}) {
  const [shown, setShown] = useState(remembered);
  const panel = useRef<HTMLElement>(null);
  function show(change: Partial<Shown>) {
    const next = { ...shown, ...change };
    setShown(next);
    try { localStorage.setItem(storage, JSON.stringify(next)); } catch { /* Not remembered. */ }
  }
  useEffect(() => {
    const from = returning && left.current?.from;
    const row = from && panel.current!.querySelector<HTMLElement>(`[data-open="${CSS.escape(from)}"]`);
    (row || panel.current)?.focus({ preventScroll: true });
    left.current = undefined;
  }, []);
  const only = shown.scope === 'space' ? space.id : undefined;
  const parts: Part = { only, names: new Map(spaces.map(s => [s.id, s.title])), returning, open };
  return <aside className="drawer activity" data-view={shown.view} ref={panel} tabIndex={-1} aria-labelledby="activity-heading"
    onKeyDown={event => { if (event.key === 'Escape') close(); }}>
    <header>
      <h2 id="activity-heading">Activity</h2>
      <Switch label="Spaces" value={shown.scope} options={[['all', 'All spaces'], ['space', 'This space']]} choose={scope => show({ scope })} />
      <Switch label="View" value={shown.view} options={[['summary', 'Summary'], ['log', 'Raw log']]} choose={view => show({ view })} />
      <button type="button" className="activity-close" title="Close activity" aria-label="Close activity" onClick={close}><Icon name="close" /></button>
    </header>
    {shown.view === 'log' ? <Diagnostics key={only} {...parts} history={history} /> : <Summary key={only} {...parts} />}
  </aside>;
}

export type Part = {
  /** One space, or all of them. */
  only?: string; names: Map<string, string>; returning: boolean; open: (target: InboxTarget) => void;
};

function Summary({ only, names, returning, open }: Part) {
  const [kept] = useState(() => returning && left.current?.only === only ? left.current : undefined);
  const [feed, setFeed] = useState(kept?.shown as FeedPage | undefined);
  // A newer first page. It waits for the reader, so nothing moves by itself.
  const [news, setNews] = useState<FeedPage>();
  const [failed, setFailed] = useState(false);
  const [older, setOlder] = useState<'loading' | 'failed'>();
  const [now, setNow] = useState(Date.now);
  const box = useRef<HTMLDivElement>(null);
  const status = useRef<HTMLParagraphElement>(null);
  const shown = useRef(feed);
  shown.current = feed;
  const remember = useKeepPlace(box);
  // How many tasks were listed before older ones were asked for.
  const before = useRef<number>(undefined);

  useLayoutEffect(() => {
    if (!kept) return;
    box.current!.scrollTop = kept.top;
    remember();
  }, []);
  useLayoutEffect(() => {
    if (older || before.current === undefined) return;
    if (document.activeElement === status.current)
      box.current!.querySelectorAll<HTMLElement>('[data-open]')[before.current]?.focus({ preventScroll: true });
    before.current = undefined;
  }, [older]);

  useEffect(() => {
    const controller = new AbortController();
    let timer: number;
    async function poll() {
      try {
        if (document.hidden) return;
        const page = await loadFeed(only, controller.signal);
        setNow(old => Date.now() - old < 30_000 ? old : Date.now());
        setFailed(false);
        const old = shown.current;
        if (!old?.events.length) return setFeed(page);
        const known = new Set(old.events.map(event => event.key));
        setNews(page.events.some(event => event.at >= (old.nextBefore ?? 0) && !known.has(event.key)) ? page : undefined);
        // A shown request may be answered by now. Its entry says so, in its own place.
        const recent = new Map(page.events.map(event => [event.key, event]));
        const events = old.events.map(event => recent.get(event.key) ?? event);
        if (JSON.stringify(events) !== JSON.stringify(old.events)) setFeed({ ...old, events });
      } catch { if (!controller.signal.aborted) setFailed(true); }
      finally { if (!controller.signal.aborted) timer = window.setTimeout(poll, 4000); }
    }
    void poll();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [only]);

  function showNews() {
    // First the new list, then its top. The kept place is of the old one.
    flushSync(() => {
      setFeed(news);
      setNow(Date.now());
      setNews(undefined);
      setOlder(undefined);
    });
    box.current!.scrollTop = 0;
    remember();
    box.current!.focus({ preventScroll: true });
  }
  async function loadOlder() {
    const from = feed!;
    before.current = box.current!.querySelectorAll('[data-open]').length;
    setOlder('loading');
    status.current!.focus({ preventScroll: true });
    try {
      const page = await loadFeed(only, AbortSignal.timeout(15_000), from.nextBefore);
      // The reader may have moved on to a newer first page.
      if (shown.current?.nextBefore !== from.nextBefore) return;
      setFeed({ ...page, events: [...shown.current!.events, ...page.events], unavailable: [...new Set([...from.unavailable, ...page.unavailable])] });
      setOlder(undefined);
    } catch { if (shown.current?.nextBefore === from.nextBefore) setOlder('failed'); }
  }

  const days = useMemo(() => groupActivity(feed?.events ?? [], now), [feed, now]);
  return <>
    <div className="activity-news" role="status">
      {news && <button type="button" className="primary" onClick={showNews}>Show new activity</button>}
    </div>
    <div className="drawer-body" ref={box} tabIndex={-1} onScroll={remember}>
      {failed && <p className="activity-note" role="alert">{feed ? 'Could not refresh. This is the last result.' : 'Activity is unavailable. Retrying…'}</p>}
      {!!feed?.unavailable.length && <p className="activity-note" role="alert">Not included now: {feed.unavailable.join(', ').toLowerCase()}.</p>}
      {!feed && !failed && <p className="activity-note" role="status">Loading…</p>}
      {feed && !days.length && !feed.nextBefore && <div className="inbox-empty"><Icon name="activity" /><h3>Nothing has happened yet</h3>
        <p>Reports from agents and changes of pull requests show up here. Edits of the plan are in the raw log.</p></div>}
      {days.map(day => <section key={day.key} aria-label={day.label}>
        <h3>{day.label}</h3>
        {day.groups.map(group => <article key={group.key} data-key={group.key}>
          <div className="activity-task">
            <h4><button type="button" data-open={group.key} onClick={() => {
              left.current = { only, from: group.key, top: box.current!.scrollTop, shown: feed };
              open(group);
            }}>{group.title}</button></h4>
            <small>{names.get(group.space) ?? group.space}</small>
          </div>
          <ul>{group.entries.map(entry => <Line key={entry.key} entry={entry} now={now} />)}</ul>
        </article>)}
      </section>)}
      {feed && <div className="activity-older">
        <p ref={status} role="status" tabIndex={-1}>{older === 'loading' ? 'Loading older activity…' : older === 'failed' ? 'Could not load older activity.' :
          !feed.nextBefore && days.length ? 'This is everything with a recorded time.' : ''}</p>
        {feed.nextBefore !== undefined && older !== 'loading' && <button type="button" className="secondary" onClick={() => void loadOlder()}>
          {older === 'failed' ? 'Retry' : 'Load older'}</button>}
      </div>}
    </div>
  </>;
}

/** Text with a link for each number that Ledger can tell the address of. */
function Linked({ text, links = {} }: { text: string; links?: Record<string, string> }) {
  return <>{text.split(/((?<![\w/])#\d+\b)/).map((part, i): ReactNode => i % 2 && links[part]
    ? <a key={i} href={links[part]} target="_blank" rel="noopener noreferrer">{part}</a> : part)}</>;
}

function When({ event, now }: { event: FeedEvent; now: number }) {
  const date = new Date(event.at);
  // GitHub is read now and then, so this is when Ledger saw it.
  const exact = (event.pull ? 'Seen ' : '') + date.toLocaleString(undefined, { dateStyle: 'long', timeStyle: 'short' });
  return <time dateTime={date.toISOString()} title={exact}><span aria-hidden="true">{now - event.at < 60_000 ? 'just now' : ago(event.at, now)}</span><span className="sr-only">{exact}</span></time>;
}

function Line({ entry, now }: { entry: Entry; now: number }) {
  const { mark, pull, by, text, detail, links, earlier } = entry;
  return <li data-mark={mark}>
    <span className="activity-mark" aria-hidden="true">{pull && !pull.issue ? <PrIcon {...pull} /> : <Icon name={pull ? 'issue' : 'task'} />}</span>
    <div className="activity-text">
      <p>{by && <b>{by} </b>}<Linked text={text} links={links} /></p>
      {detail && <p className="activity-more"><Linked text={detail} links={links} /></p>}
      {!!earlier.length && <details>
        <summary>{earlier.length} earlier</summary>
        <ul>{earlier.map(event => <li key={event.key}><span><Linked text={event.detail ?? event.text} links={event.links} /></span><When event={event} now={now} /></li>)}</ul>
      </details>}
    </div>
    <When event={entry} now={now} />
  </li>;
}
