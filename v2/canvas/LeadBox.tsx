import { useEffect, useRef, useState } from 'react';
import { ago } from '../core/evidence-age.js';
import type { SpaceView } from '../core/planning.js';
import { lead } from './leadText';
import './lead.css';

type Entry = SpaceView['entries'][number];

/** Ages grow while the panel is open. */
function useMinute() {
  const [, tick] = useState(0);
  useEffect(() => {
    const timer = window.setInterval(() => tick(n => n + 1), 30_000);
    return () => clearInterval(timer);
  }, []);
}

export function Ago({ at }: { at: number }) {
  useMinute();
  const date = new Date(at);
  return <time dateTime={date.toISOString()} title={date.toLocaleString()}>{ago(at)}</time>;
}

/** What the task waits for and who acts next, with at most one button. */
export function LeadBox({ view, entry, disabled, open }: { view: SpaceView; entry: Entry; disabled: boolean; open: (id: string) => void }) {
  useMinute();
  const { state, tone, title, text, action, told } = lead(view, entry);
  // Say a new state once. A new age or a refresh with the same state is silent.
  const first = useRef(title);
  const news = title === first.current ? '' : title;
  if (news) first.current = '';
  // A review has its own details below.
  const latest = entry.updates?.[0];
  const report = told || latest?.stage === 'Review' ? undefined : latest;
  function show(section: string) {
    const element = document.getElementById(section);
    if (!element) return;
    element.tabIndex = -1;
    element.focus({ preventScroll: true });
    element.scrollIntoView({ block: 'nearest' });
  }
  return <section className="lead" aria-labelledby="lead-title">
    <div className="lead-box" data-lead={state} data-tone={tone}>
      <div>
        <h3 id="lead-title">{title}</h3>
        <p>{text}</p>
      </div>
      {action && ('url' in action ? <a className="lead-action" href={action.url} target="_blank" rel="noopener noreferrer">{action.label}</a> :
        <button type="button" className="lead-action" disabled={disabled} onClick={() => 'task' in action ? open(action.task) : show(action.section)}>{action.label}</button>)}
    </div>
    {report && <p className="lead-note"><b>{report.agent}</b> · <Ago at={report.at} /> · {report.note}</p>}
    <span role="status" className="sr-only">{news}</span>
  </section>;
}
