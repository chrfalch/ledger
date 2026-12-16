import { useState } from 'react';
import { advise, capabilityName } from '../placement/advice.js';
import { useFleet } from './Machines';

function Preview({ id }: { id: string }) {
  const feed = useFleet();
  const key = 'ledger.placement.' + id;
  const [required, setRequired] = useState<string[]>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(key) ?? '[]');
      if (Array.isArray(saved) && saved.every(v => typeof v === 'string')) return saved;
    } catch { /* Browser storage may be unavailable. */ }
    return [];
  });
  const [temporary, setTemporary] = useState(false);
  function change(next: string[]) {
    setRequired(next);
    try { localStorage.setItem(key, JSON.stringify(next)); }
    catch { setTemporary(true); }
  }
  if (!feed || feed === 'error') return <p role="status">{feed ? 'Fleet unavailable. Retrying…' : 'Checking machines…'}</p>;
  const machines = feed.fleet.machines;
  const advice = advise(machines, feed.now, required);
  const labels = [...new Set([...required, ...machines.flatMap(m => m.capabilities)])].sort();
  return <fieldset className="placement-options">
    {['repo.', 'runtime.node'].map(prefix => {
      const options = labels.filter(c => c.startsWith(prefix));
      return <label key={prefix}>{prefix === 'repo.' ? 'Local checkout' : 'Node runtime'}
        <select value={required.find(c => c.startsWith(prefix)) ?? ''} onChange={e => {
          const rest = required.filter(c => !c.startsWith(prefix));
          change(e.target.value ? [...rest, e.target.value] : rest);
        }}>
          <option value="">No requirement</option>
          {options.map(c => <option value={c} key={c}>{capabilityName(c)}</option>)}
        </select>
      </label>;
    })}
    <label className="tool-option"><input type="checkbox" checked={required.includes('tool.xcode')}
      onChange={e => change(e.target.checked ? [...required, 'tool.xcode'] : required.filter(c => c !== 'tool.xcode'))} />
      Require Xcode</label>
    <div className="machine-advice" role="status">
      <strong>{advice.picks.join(' or ') || 'No suggestion yet'}</strong>
      <p>{advice.reason}</p>
      {advice.rows.map(row => <p key={row.id}><b>{row.id}</b> · {row.reason ??
        (row.load + ' active ' + (row.load === 1 ? 'run' : 'runs') + ' · ' + row.quota + '% Codex left')}</p>)}
    </div>
    <p>{temporary ? 'Temporary choices.' : 'Choices saved for this task in this browser.'} Preview only. No launch or push access check.</p>
  </fieldset>;
}

export function PlacementPreview({ id }: { id: string }) {
  const [open, setOpen] = useState(false);
  return <details className="task-placement" onToggle={e => setOpen(e.currentTarget.open)}>
    <summary>Where to run this task · Codex</summary>
    {open && <Preview id={id} />}
  </details>;
}
