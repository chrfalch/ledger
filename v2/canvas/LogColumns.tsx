import type { LogLine } from '../server/changes.js';
import { Icon as ChangeIcon, PrIcon } from './ChangeVisual';
import { Icon } from './icons';

const pad = (n: number) => String(n).padStart(2, '0');

// Local time in a fixed 19 characters, whatever the locale.
export function logTime(at: number) {
  const d = new Date(at);
  return [d.getFullYear(), pad(d.getMonth() + 1), pad(d.getDate())].join('-') + ' ' +
    [d.getHours(), d.getMinutes(), d.getSeconds()].map(pad).join(':');
}

export function LogTime({ at, sequence }: { at?: number; sequence?: number }) {
  if (at !== undefined) return <time className="log-time" dateTime={new Date(at).toISOString()}
    title={new Date(at).toLocaleString(undefined, { dateStyle: 'full', timeStyle: 'long' })}>{logTime(at)}</time>;
  const reason = 'Time was not recorded' + (sequence === undefined ? '' : ' · journal sequence #' + sequence);
  return <span className="log-time" data-unknown role="img" aria-label={reason} title={reason}>---------- --------</span>;
}

const subjects = {
  task: ['task', 'Task'], idea: ['idea', 'Idea'], row: ['checklist', 'Subtask'],
  dependency: ['link', 'Dependency'], step: ['workflow', 'Workflow step'],
} as const;

function mark({ source, subject }: LogLine) {
  if (source === 'Agent') return ['agent', 'Reported by'] as const;
  if (source === 'Issue') return ['issue', 'Issue'] as const;
  if (source === 'Release') return ['package', 'npm release'] as const;
  if (source === 'Space') return ['space', 'Space'] as const;
  if (source === 'Work') return ['bell', 'Notice'] as const;
  if (source === 'Start') return ['agent', 'Dispatched start'] as const;
  return subject && subject !== 'pr' ? subjects[subject] : ['edit', 'Plan edit'] as const;
}

// One icon per line, for what the line is about.
export function LogIcon({ row }: { row: LogLine }) {
  if (row.source === 'PR' || row.subject === 'pr')
    return <span className="log-icon"><PrIcon state={row.pull?.state} draft={row.pull?.draft} /></span>;
  const [name, label] = mark(row);
  return <span className="log-icon" data-tone={row.source.toLowerCase()} role="img" aria-label={label} title={label}>
    {name === 'checklist' || name === 'bell' ? <ChangeIcon name={name} /> : <Icon name={name} />}
  </span>;
}
