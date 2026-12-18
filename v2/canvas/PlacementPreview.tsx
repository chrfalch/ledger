import { useId, useState } from 'react';
import type { SpaceView } from '../core/planning.js';
import { requirements } from '../core/requirements.js';
import { advise, capabilityName } from '../placement/advice.js';
import type { FixtureCommand } from '../server/commands.js';
import { uuid } from './api';
import { useFleet } from './Machines';

type Props = {
  entry: SpaceView['entries'][number];
  disabled: boolean;
  save: (commands: FixtureCommand[]) => void;
};

function Preview({ entry, disabled, save }: Props) {
  const { item, rows = [], dependencyIds = [] } = entry;
  const feed = useFleet();
  const fieldId = useId();
  const key = 'ledger.placement.' + item.id;
  // Legacy preferences are drafts until the operator explicitly shares them.
  const [required, setRequired] = useState(() => {
    if (item.requirements) return item.requirements;
    try { return requirements(JSON.parse(localStorage.getItem(key) ?? '[]')); }
    catch { return []; }
  });
  const dirty = JSON.stringify(required) !== JSON.stringify(item.requirements ?? []);
  const canSave = dirty || item.requirements === undefined;
  const machines = feed && feed !== 'error' ? feed.fleet.machines : [];
  const advice = feed && feed !== 'error' ? advise(machines, feed.now, required) : undefined;
  const labels = [...new Set([...required, ...machines.flatMap(m => m.capabilities)])].sort();
  const open = rows.filter(r => !r.promoted && !r.completed);
  const prompt = [item.title, ...open.map(row => '- ' + row.title)].join('\n');
  return <fieldset className="placement-options" disabled={disabled}>
    <div className="placement-fields">
      {(['repo.', 'runtime.node'] as const).map(prefix => {
        const options = labels.filter(c => c.startsWith(prefix));
        const [label, help] = prefix === 'repo.'
          ? ['Local checkout', 'Suggests only machines that report this checkout.']
          : ['Node runtime', 'Suggests only machines that report this Node version.'];
        return <div className="placement-field" key={prefix}>
          <label>{label}
            <select aria-describedby={fieldId + prefix} value={required.find(c => c.startsWith(prefix)) ?? ''} onChange={e => {
              const rest = required.filter(c => !c.startsWith(prefix));
              setRequired(requirements(e.target.value ? [...rest, e.target.value] : rest));
            }}>
              <option value="">No requirement</option>
              {options.map(c => <option value={c} key={c}>{capabilityName(c)}</option>)}
            </select>
          </label>
          <small id={fieldId + prefix}>{help}</small>
        </div>;
      })}
    </div>
    <label className="tool-option"><input type="checkbox" checked={required.includes('tool.xcode')}
      onChange={e => setRequired(requirements(e.target.checked ? [...required, 'tool.xcode'] : required.filter(c => c !== 'tool.xcode')))} />
      Require Xcode</label>
    <div className="placement-actions">
      <p className={dirty ? 'draft' : undefined}>{dirty ? 'Unsaved draft. Saving changes this task in every space.' :
        item.requirements ? 'Shared across spaces · revision ' + item.revision : 'No shared requirements yet.'}</p>
      <button className="secondary" disabled={!canSave} onClick={() => save([{
        action: 'set-requirements', operation: uuid(), id: item.id, revision: item.revision, requirements: required,
      }])}>Save requirements</button>
    </div>
    <section className="start-preview" aria-label="Start preview">
      <h4>Start preview · {dirty ? 'Draft' : 'Revision ' + item.revision}</h4>
      <p>Proposed defaults · New T3 thread · Codex · Astra 6.3 · High · Approval required</p>
      <div className="machine-advice" role="status">
        <strong>{advice?.picks.join(' or ') || 'No suggestion yet'}</strong>
        <p>{advice?.reason ?? (feed === 'error' ? 'Fleet unavailable. Retrying…' : 'Checking machines…')}</p>
        {advice?.rows.map(row => <p key={row.id}><b>{row.id}</b> · {row.reason ??
          (row.load + ' active ' + (row.load === 1 ? 'run' : 'runs') + ' · ' + row.quota + '% Codex left')}</p>)}
      </div>
      <p>Requirements · {required.map(capabilityName).join(' · ') || 'None selected'}</p>
      <h4>Proposed first message</h4>
      <pre>{prompt}</pre>
      <div className="start-notes">
        {dependencyIds.length > 0 && <p>Visible prerequisites to verify: {dependencyIds.join(', ')}.</p>}
        {!required.some(c => c.startsWith('repo.')) && <p>No target repository selected.</p>}
        {advice && advice.picks.length > 1 && <p>Target machine undecided.</p>}
        <p>Launch disabled. All prerequisites, target account, runtime permissions and capacity still need verification. No work is reserved.</p>
      </div>
    </section>
  </fieldset>;
}

export function PlacementPreview(props: Props) {
  const [open, setOpen] = useState(false);
  return <details className="task-placement" onToggle={e => setOpen(e.currentTarget.open)}>
    <summary>Where to run this task · Codex</summary>
    {open && <Preview key={props.entry.item.revision} {...props} />}
  </details>;
}
