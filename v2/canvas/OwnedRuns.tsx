import { useAgentSelection } from './AgentSelection';
import { useChanges } from './Changes';
import { Icon } from './icons';
import { runDate, tallRow, type RunList, type RunRow } from './runRows';
import './run-rows.css';

const needed = { Report: 'Answer', Decision: 'Decision', Approval: 'Approval', Merge: 'Merge', Publish: 'Publication' };

type Props = {
  runs: RunList; disabled: boolean; open: (id: string) => void; toggle: () => void;
  board?: boolean; active?: ReadonlySet<string>;
};

function Row({ run, disabled, open, board, active }: Omit<Props, 'runs' | 'toggle'> & { run: RunRow }) {
  const { agentSelected, multiple, toggle } = useAgentSelection(run.id);
  const unread = !!useChanges().marked.get(run.id)?.length;
  const running = run.tasks.some(id => active?.has(id));
  const details = [runDate(run.startedAt), run.needs && needed[run.needs] + ' needed', running && 'Active now',
    run.superseded && 'older head', run.progress].filter(Boolean).join(' · ');
  const name = [run.name, run.head?.slice(0, 8)].filter(Boolean).join(' · ');
  return <button type="button" id={board ? 'card-' + run.id : undefined} className="owned-run" data-run={run.id} disabled={disabled}
    data-needs={run.needs} data-tall={tallRow(run) || undefined} data-running={running || undefined} data-agent-selected={agentSelected || undefined}
    aria-label={['Open run', name, run.needs ? 'Needs you' : run.state, details, unread && 'Unread changes',
      agentSelected && 'Selected for agent'].filter(Boolean).join(' · ')}
    title={[name, run.state, details].join(' · ')}
    onClick={event => board && (multiple || event.shiftKey) ? toggle() : open(run.id)}>
    <Icon name="workflow" />
    {unread && <i className="run-unread" />}
    <b>{run.name}{run.head && <> · <code>{run.head.slice(0, 8)}</code></>}</b>
    {run.needs ? <span className="chip run-needs">Needs you</span> :
      <span className={run.stage === 'Planned' ? 'chip' : 'chip report ' + run.stage}><span className="chip-text">{run.state}</span></span>}
    <small>{details}</small>
  </button>;
}

export function RunRows({ runs: { current, older, open: expanded }, toggle, ...props }: Props) {
  const rows = (list: RunRow[]) => list.map(run => <Row key={run.id} run={run} {...props} />);
  return <section className="run-rows nodrag" aria-label="Runs">
    <p>Runs · {current.length + older.length}</p>
    {rows(current)}
    {!!older.length && <button type="button" className="older-runs" aria-expanded={expanded} onClick={toggle}>
      <Icon name={expanded ? 'fold' : 'unfold'} />{older.length + (older.length === 1 ? ' older run' : ' older runs')}</button>}
    {expanded && !!older.length && <div className="older-list nowheel">{rows(older)}</div>}
  </section>;
}
