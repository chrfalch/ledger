import { useState } from 'react';
import type { SpaceView } from '../core/planning.js';
import { capabilityName } from '../placement/advice.js';
import { Icon } from './icons';

/** What a start would look like. It launches nothing. */
export function PlacementPreview({ entry, edit }: { entry: SpaceView['entries'][number]; edit?: () => void }) {
  const { item, rows = [], dependencyIds = [] } = entry;
  const [preview, setPreview] = useState(false);
  const required = item.requirements ?? [];
  const needs = required.map(capabilityName).join(' · ') || 'None selected';
  const open = rows.filter(r => !r.promoted && !r.completed);
  const prompt = [item.title, ...open.map(row => '- ' + row.title)].join('\n');
  return <section className="task-placement" aria-label="Where to run this task">
    <div className="requirements-line">
      <h4>Requirements</h4>
      <span className="requirements-value">{needs}</span>
      {edit && <button type="button" className="inline-edit" aria-label="Edit requirements" title="Edit requirements" onClick={edit}><Icon name="edit" /></button>}
    </div>
    <details className="start-preview-toggle" open={preview} onToggle={e => setPreview(e.currentTarget.open)}>
      <summary>Start preview · Codex · Revision {item.revision}</summary>
      {preview && <section className="start-preview" aria-label="Start preview">
        <p>Proposed defaults · New T3 thread · Codex · Astra 6.3 · High · Approval required</p>
        <div className="machine-advice" role="status">
          <strong>Choose the machine yourself</strong>
          <p>Ledger does not check which machine meets these requirements. Machines in the toolbar shows what each account has left.</p>
        </div>
        <p>Requirements · {needs}</p>
        <h4>Proposed first message</h4>
        <pre>{prompt}</pre>
        <div className="start-notes">
          {dependencyIds.length > 0 && <p>Visible prerequisites to verify: {dependencyIds.join(', ')}.</p>}
          {!required.some(c => c.startsWith('repo.')) && <p>No target repository selected.</p>}
          <p>Launch disabled. All prerequisites, target account, runtime permissions and capacity still need verification. No work is reserved.</p>
        </div>
      </section>}
    </details>
  </section>;
}
