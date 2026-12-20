import { useEffect, useId, useMemo, useState } from 'react';
import type { SpaceView } from '../core/planning.js';
import { requirements, validXcodeVersion } from '../core/requirements.js';
import { advise, capabilityName } from '../placement/advice.js';
import type { FixtureCommand } from '../server/commands.js';
import { uuid } from './api';
import { Icon } from './icons';
import { useFleet } from './Machines';

type Entry = SpaceView['entries'][number];
type Fields = { caps: string[]; version: string; exact: boolean };
// `base` is the shared requirements the draft started from.
type Draft = Fields & { id: string; base: string };
type Feed = ReturnType<typeof useFleet>;

function fields(caps: string[]): Fields {
  const xcode = caps.find(c => c.startsWith('tool.xcode'));
  return { caps, version: xcode?.split('=')[1] ?? '', exact: !!xcode?.startsWith('tool.xcode=') };
}

function resolve({ caps, version, exact }: Fields) {
  return caps.map(c => c.startsWith('tool.xcode') ? 'tool.xcode' + (version ? (exact ? '=' : '>=') + version : '') : c);
}

// The draft lives above the Run disclosure, so collapsing it or a new item revision keeps unsaved edits.
export function useRequirementsDraft(item: Entry['item']) {
  const [draft, setDraft] = useState<Draft>();
  const [editing, setEditing] = useState(false);
  const shared = JSON.stringify(item.requirements ?? []);
  // Legacy preferences are drafts until the operator explicitly shares them.
  const seed = useMemo(() => {
    if (item.requirements) return fields(item.requirements);
    try { return fields(requirements(JSON.parse(localStorage.getItem('ledger.placement.' + item.id) ?? '[]'))); }
    catch { return fields([]); }
  }, [item.id, shared]);
  const drafted = draft?.id === item.id ? JSON.stringify(resolve(draft)) : undefined;
  // A draft that matched its base, or that now matches the shared value, follows the shared value again.
  const live = draft && drafted !== undefined &&
    !(draft.base !== shared && (drafted === draft.base || drafted === shared)) ? draft : undefined;
  const current = live ?? seed;
  const required = resolve(current);
  const dirty = JSON.stringify(required) !== shared;
  return {
    ...current, required, dirty, editing, setEditing,
    // Unsaved means edited here. Legacy preferences alone never block leaving the task.
    unsaved: !!live && dirty,
    edit: (patch: Partial<Fields>) => setDraft({ id: item.id, base: live?.base ?? shared, ...current, ...patch }),
    reset: () => { setDraft(undefined); setEditing(false); },
  };
}

export type RequirementsDraft = ReturnType<typeof useRequirementsDraft>;

// The fleet is polled only while the editor or the start preview is showing.
function FleetPoller({ report }: { report: (feed: Feed) => void }) {
  const feed = useFleet();
  useEffect(() => report(feed), [feed, report]);
  useEffect(() => () => report(undefined), [report]);
  return null;
}

export function PlacementPreview({ entry, disabled, save, draft }: {
  entry: Entry;
  disabled: boolean;
  save: (commands: FixtureCommand[]) => Promise<boolean>;
  draft: RequirementsDraft;
}) {
  const { item, rows = [], dependencyIds = [] } = entry;
  const { caps, version, exact, required, dirty, editing, setEditing, edit, reset } = draft;
  const [preview, setPreview] = useState(false);
  const [feed, setFeed] = useState<Feed>();
  const fieldId = useId();
  const xcode = caps.find(c => c.startsWith('tool.xcode'));
  const invalid = !!xcode && (!!version || exact) && !validXcodeVersion(version);
  const canSave = dirty || item.requirements === undefined;
  const machines = feed && feed !== 'error' ? feed.fleet.machines : [];
  const advice = !invalid && feed && feed !== 'error' ? advise(machines, feed.now, required) : undefined;
  const labels = [...new Set([...required, ...machines.flatMap(m => m.capabilities)])].sort();
  const open = rows.filter(r => !r.promoted && !r.completed);
  const prompt = [item.title, ...open.map(row => '- ' + row.title)].join('\n');
  return <section className="task-placement" aria-label="Where to run this task">
    {(editing || preview) && <FleetPoller report={setFeed} />}
    <div className="requirements-line">
      <h4>Requirements</h4>
      <span className="requirements-value">{required.map(capabilityName).join(' · ') || 'None selected'}</span>
      {dirty && <span className="requirements-draft">Unsaved draft</span>}
      <button type="button" className="inline-edit" aria-label="Edit requirements" title="Edit requirements"
        aria-expanded={editing} disabled={disabled} onClick={() => {
          // Edits show their machine suggestion straight away.
          if (!editing) setPreview(true);
          setEditing(!editing);
        }}><Icon name="edit" /></button>
    </div>
    {editing && <fieldset className="placement-options" disabled={disabled}>
      <div className="placement-fields">
        {(['repo.', 'runtime.node'] as const).map(prefix => {
          const options = labels.filter(c => c.startsWith(prefix));
          const [label, help] = prefix === 'repo.'
            ? ['Local checkout', 'Suggests only machines that report this checkout.']
            : ['Node runtime', 'Suggests only machines that report this Node version.'];
          return <div className="placement-field" key={prefix}>
            <label>{label}
              <select aria-describedby={fieldId + prefix} value={required.find(c => c.startsWith(prefix)) ?? ''} onChange={e => {
                const rest = caps.filter(c => !c.startsWith(prefix));
                edit({ caps: requirements(e.target.value ? [...rest, e.target.value] : rest) });
              }}>
                <option value="">No requirement</option>
                {options.map(c => <option value={c} key={c}>{capabilityName(c)}</option>)}
              </select>
            </label>
            <small id={fieldId + prefix}>{help}</small>
          </div>;
        })}
      </div>
      <label className="tool-option"><input type="checkbox" checked={!!xcode}
        onChange={e => edit({ caps: requirements(e.target.checked ? [...caps, 'tool.xcode'] : caps.filter(c => c !== xcode)) })} />
        Require Xcode</label>
      {xcode && <div className="placement-field">
        <label>Xcode version
          <input value={version} placeholder={exact ? "Required" : "Any version"} aria-invalid={invalid} aria-describedby={fieldId + 'xcode'}
            onChange={e => edit({ version: e.target.value })} />
        </label>
        <small id={fieldId + 'xcode'}>{exact ? 'Enter a version like 27.3.' : 'Minimum version, e.g. 27.3. Leave blank for any Xcode.'}</small>
        <label className="tool-option"><input type="checkbox" checked={exact}
          onChange={e => edit({ exact: e.target.checked })} />Match exactly</label>
      </div>}
      <div className="placement-actions">
        <p className={dirty ? 'draft' : undefined}>{dirty ? 'Unsaved draft. Saving changes this task in every space.' :
          item.requirements ? 'Shared across spaces · revision ' + item.revision : 'No shared requirements yet.'}</p>
        <button type="button" onClick={reset}>{draft.unsaved ? 'Discard draft' : 'Close requirements editor'}</button>
        <button type="button" className="secondary" disabled={invalid || !canSave} onClick={async () => {
          if (await save([{
            action: 'set-requirements', operation: uuid(), id: item.id, revision: item.revision, requirements: required,
          }])) reset();
        }}>Save requirements</button>
      </div>
    </fieldset>}
    <details className="start-preview-toggle" open={preview} onToggle={e => setPreview(e.currentTarget.open)}>
      <summary>Start preview · Codex · {dirty ? 'Draft' : 'Revision ' + item.revision}</summary>
      {preview && <section className="start-preview" aria-label="Start preview">
        <p>Proposed defaults · New T3 thread · Codex · Astra 6.3 · High · Approval required</p>
        <div className="machine-advice" role="status">
          <strong>{advice?.picks.join(' or ') || 'No suggestion yet'}</strong>
          <p>{invalid ? 'Check the Xcode version.' : advice?.reason ?? (feed === 'error' ? 'Fleet unavailable. Retrying…' : 'Checking machines…')}</p>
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
      </section>}
    </details>
  </section>;
}
