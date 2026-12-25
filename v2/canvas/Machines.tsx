import { useEffect, useState } from 'react';
import type { Limit } from '../everywhere/subscriptions.mjs';
import type { AccountAdvice, AccountRow, MachineRow, MachinesView as Reports } from '../server/machines.js';
import type { Dispatcher } from '../server/dispatch.js';
import { Ago } from './Ago';
import { loadFleet, loadMachines } from './api';
import { Icon } from './icons';

function useFeed<T>(load: (signal: AbortSignal) => Promise<T>, every: number) {
  const [feed, setFeed] = useState<T | 'error'>();
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number;
    async function poll() {
      try {
        if (document.hidden) return;
        const data = await load(AbortSignal.any([signal, AbortSignal.timeout(8000)]));
        if (!signal.aborted) setFeed(data);
      } catch {
        if (!signal.aborted) setFeed('error');
      } finally {
        if (!signal.aborted) timer = window.setTimeout(poll, every);
      }
    }
    void poll();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [load, every]);
  return feed;
}
export const useFleet = (every = 2000) => useFeed(loadFleet, every);

type MachinesView = Reports & { dispatchers?: Dispatcher[] };
const day = 86_400_000;
const fresh = 2 * 60_000;
function when(iso: string, now: number) {
  const date = new Date(iso);
  const time = date.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  return date.toDateString() === new Date(now).toDateString() ? 'today ' + time :
    date.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' }).replace(',', '') + ' ' + time;
}
const ends = (iso: string) => new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
const readable = (text: string, now: number) => text.replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, iso => when(iso, now));

const providers: Record<string, string> = { claude: 'Claude', codex: 'Codex', antigravity: 'Antigravity' };
const title = ({ provider, name }: { provider: string; name: string | null }) => (providers[provider] ?? provider) + (name ? ' · ' + name : '');
const states: Record<string, string> = { ok: 'Signed in', 'signed-out': 'Signed out', 'no-subscription': 'No subscription', unknown: 'Unknown' };
const windows: Record<string, string> = { session: '5 hours', weekly_all: 'Week', weekly_scoped: 'Week' };
const left = (limit: Limit) => limit.usedPercent === null ? null : Math.round((100 - limit.usedPercent) * 10) / 10;
const percent = (limit: Limit) => { const value = left(limit); return value === null ? 'Unknown' : value + '% left'; };
// The same thresholds as the suggestion.
const low = (limit: Limit) => { const value = left(limit); return value !== null && value < (limit.kind === 'session' ? 20 : 5); };

export function Machines({ close }: { close: () => void }) {
  const feed = useFeed(loadMachines, 10_000);
  const view = feed && feed !== 'error' ? feed : undefined;
  return <aside className="drawer machines" aria-labelledby="machines-heading"
    onKeyDown={event => { if (event.key === 'Escape') close(); }}>
    <header>
      <div>
        <h2 id="machines-heading">Machines</h2>
        {!!view?.machines.length && <p>{view.machines.filter(machine => machine.online).length} of {view.machines.length} reporting</p>}
      </div>
      <button autoFocus title="Close machines" onClick={close}><Icon name="close" /></button>
    </header>
    <div className="drawer-body">
      {!feed ? <p role="status">Loading machines…</p> :
        !view ? <p role="status">Machine reports unavailable. Retrying…</p> :
        !view.machines.length && !view.dispatchers?.length ? <p role="status">No machine is set up to report yet.</p> :
        <Overview view={view} />}
    </div>
  </aside>;
}

function Overview({ view }: { view: MachinesView }) {
  const { now, machines, accounts, suggestions, newest, dispatchers = [] } = view;
  const byName = new Map(dispatchers.map(d => [d.name, d]));
  const alone = dispatchers.filter(d => !machines.some(machine => machine.name === d.name));
  return <>
    <Suggested suggestions={suggestions} now={now} />
    <h3>Machines</h3>
    {machines.map(machine => <Machine key={machine.id} machine={machine} newest={newest} dispatcher={byName.get(machine.name)} now={now} />)}
    {alone.map(d => <details key={d.installation}><summary><div className="machine-line"><strong>{d.name}</strong>
      <span>No machine report</span></div></summary><dl><DispatcherFacts dispatcher={d} now={now} /></dl></details>)}
    <h3>Accounts</h3>
    <p>What is left. Percentages do not compare plan sizes.</p>
    {!accounts.length && <p>No account readings yet.</p>}
    {accounts.map(account => <Account key={account.id} account={account} now={now} total={machines.length} />)}
  </>;
}

function Suggested({ suggestions, now }: { suggestions: AccountAdvice[]; now: number }) {
  const [provider, setProvider] = useState('claude');
  const advice = suggestions.find(item => item.provider === provider);
  return <section className="machine-advice" aria-label="Suggested account">
    <div className="machine-pick">
      <h3>Suggested for a new session</h3>
      <div>{suggestions.map(item => <button type="button" key={item.provider} aria-pressed={item.provider === provider}
        onClick={() => setProvider(item.provider)}>{providers[item.provider]}</button>)}</div>
    </div>
    {advice && <>
      <strong>{advice.name ?? 'No suggestion'}</strong>
      <p className="reason">{advice.reason}.</p>
      {advice.notes.map(note => <p className="low" key={note}>{readable(note, now)}.</p>)}
      {advice.checkedAt && <p>Signed in on {advice.machines.join(', ')} · Read <Ago at={advice.checkedAt} /></p>}
      <p>A suggestion only. It starts and reserves nothing.</p>
    </>}
  </section>;
}

/** What a machine's dispatcher reported. Like the account suggestion, it starts and reserves nothing. @ref LLP 0026#machines-and-run--details */
function DispatcherFacts({ dispatcher: d, now }: { dispatcher?: Dispatcher; now: number }) {
  if (!d) return <div data-dispatcher="none"><dt>Dispatcher</dt><dd>No dispatcher is installed, so Start cannot use this machine</dd></div>;
  const qualified = d.adapters.filter(a => a.qualified);
  return <>
    <div data-dispatcher="installed"><dt>Dispatcher</dt><dd>Installed · reached Ledger <Ago at={d.reachedAt} />
      {now - d.reachedAt > fresh ? '. Start lists it again when it is back' : ''}</dd></div>
    <div><dt>Serves</dt><dd>{d.repositories.length ? d.repositories.map(r => r.repository).join(', ') : 'No repository'}</dd></div>
    <div><dt>Qualified adapters</dt><dd>{qualified.length ? qualified.map(a => a.adapter).join(', ') : 'None has passed qualification here'}</dd></div>
  </>;
}

function Machine({ machine, newest, dispatcher, now }: { machine: MachineRow; newest: string | null; dispatcher?: Dispatcher; now: number }) {
  const { name, lastSeen, online, version, runs, logins } = machine;
  const running = runs === null ? 'T3 runs unknown' : runs === 0 ? 'No T3 runs' : runs + (runs === 1 ? ' T3 run' : ' T3 runs');
  return <details>
    <summary>
      <div className="machine-line">
        <strong>{name}</strong>
        <span><i className={'machine-dot' + (online ? ' on' : '')} />{lastSeen === null ? 'No report yet' :
          <>{online ? 'Reporting · ' : 'Last seen '}<Ago at={lastSeen} /></>}</span>
      </div>
      {version && <p>{version !== newest ? <span className="low">{version}, newest is {newest}</span> : version}
        {online ? '' : ' when last seen'} · {running}</p>}
    </summary>
    <dl>
      {logins.map((login, index) => <div key={index}><dt>{title(login)}</dt>
        <dd>{login.reason ?? states[login.status]}{online ? '' : ', when last seen'}</dd></div>)}
      <div><dt>Running</dt><dd>{running}. Terminal sessions are not counted</dd></div>
      <DispatcherFacts dispatcher={dispatcher} now={now} />
    </dl>
  </details>;
}

function Bar({ limit, now }: { limit: Limit; now: number }) {
  const value = left(limit);
  const passed = !!limit.resetsAt && Date.parse(limit.resetsAt) <= now;
  return <div className={'machine-limit' + (low(limit) ? ' low' : '')}>
    <span>{windows[limit.kind] ?? 'Other'}</span>
    <i aria-hidden="true"><span style={{ width: (value ?? 0) + '%' }} /></i>
    <b>{percent(limit)}</b>
    <small>{limit.model && limit.model + ' · '}{!limit.resetsAt ? value === 100 ? 'Not started' : 'Reset time unknown' :
      passed ? 'Reset ' + when(limit.resetsAt, now) + ', not read since' : 'Resets ' + when(limit.resetsAt, now)}</small>
  </div>;
}

function Account({ account, now, total }: { account: AccountRow; now: number; total: number }) {
  const { plan, limits, checkedAt, lastKnown, machines, reason, readOn } = account;
  const general = limits?.filter(limit => !limit.model) ?? [];
  const shown = general.length ? general : limits ?? [];
  const models = general.length ? limits!.filter(limit => limit.model) : [];
  const spent = models.filter(limit => limit.usedPercent === 100).map(limit => limit.model);
  const old = lastKnown?.limits.filter(limit => limit.usedPercent !== null && (!limit.model || !lastKnown.limits.some(item => !item.model)));
  const read = checkedAt ?? lastKnown?.checkedAt;
  return <details>
    <summary>
      <div className="machine-line">
        <strong>{title(account)}</strong>
        <span className={checkedAt ? undefined : 'low'}>{!read ? 'Not read' : <>{checkedAt ? 'Read ' : 'Old · Read '}<Ago at={read} /></>}</span>
      </div>
      <p>{plan && plan[0].toUpperCase() + plan.slice(1) + ' · '}
        {total > 1 && machines.length === total ? 'All ' + total + ' machines' : machines.map(machine => machine.name).join(', ')}</p>
      {shown.map((limit, index) => <Bar key={index} limit={limit} now={now} />)}
      {spent.length > 0 && <p className="low">Nothing left for {spent.join(', ')}</p>}
      {!limits && <p>What is left now is unknown.{old && old.length > 0 && ' When last read: ' +
        old.map(limit => (limit.model ? limit.model + ' ' : '') + (windows[limit.kind] ?? 'Other').toLowerCase() + ' ' + percent(limit)).join(', ') + '.'}</p>}
    </summary>
    <dl>
      {reason && <div><dt>Status</dt><dd>{reason}</dd></div>}
      {models.map((limit, index) => <div key={index}><dt>{limit.model}, {(windows[limit.kind] ?? 'Other').toLowerCase()}</dt>
        <dd className={low(limit) ? 'low' : undefined}>{percent(limit)}</dd></div>)}
      {readOn && checkedAt && <div><dt>Read on</dt><dd>{readOn}</dd></div>}
      {account.provider === 'antigravity' && <div><dt>Account</dt><dd>Not named by Antigravity. Machines may share one allowance</dd></div>}
      {machines.map(machine => {
        const soon = !!machine.loginExpiresAt && Date.parse(machine.loginExpiresAt) - now < 7 * day;
        const parts = [machine.reason ?? states[machine.status], machine.loginExpiresAt && 'login ends ' + ends(machine.loginExpiresAt),
          machine.t3.length > 0 && 'T3: ' + machine.t3.join(', '), !machine.online && 'when last seen'];
        return <div key={machine.name}><dt>{machine.name}</dt><dd className={soon ? 'low' : undefined}>{parts.filter(Boolean).join(' · ')}</dd></div>;
      })}
    </dl>
  </details>;
}
