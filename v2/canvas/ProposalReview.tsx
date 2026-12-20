import { useState } from 'react';
import type { SpaceView } from '../core/planning.js';
import { validateProposal, type Proposal } from '../core/proposal.js';
import { useAgentSelection } from './AgentSelection';

export function ProposalReview({ entry, space, save, disabled }: {
  entry: SpaceView['entries'][number]; space: SpaceView['space'];
  save: (commands: Proposal[]) => Promise<boolean>; disabled: boolean;
}) {
  const { agentSelected, selectionRevision, canvasNumber, canvasIdentity } = useAgentSelection(entry.item.id);
  const [draft, setDraft] = useState('');
  const [done, setDone] = useState(false);
  if (!agentSelected) return null;
  let proposal: Proposal | undefined;
  let issue = '';
  if (draft.trim()) {
    try {
      const p = validateProposal(JSON.parse(draft));
      if (p.canvasNumber !== canvasNumber || p.canvasIdentity !== canvasIdentity) throw Error('This proposal belongs to another canvas.');
      if (p.spaceId !== space.id || p.taskId !== entry.item.id) throw Error('This proposal belongs to another task or space.');
      if (p.spaceRevision !== space.revision || p.selectionRevision !== selectionRevision ||
          p.itemRevision !== entry.item.revision || p.placementRevision !== entry.placement.revision)
        throw Error('The selection or task changed. Request a new proposal.');
      proposal = p;
    } catch (error) {
      issue = error instanceof SyntaxError ? 'Paste the complete proposal JSON.' : (error as Error).message;
    }
  }
  return <details className="proposal-review" data-unsaved-proposal={!!draft}>
    <summary>Review agent proposal</summary>
    <label>Paste proposal JSON
      <textarea rows={3} spellCheck={false} value={draft} disabled={disabled}
        onChange={e => { setDone(false); setDraft(e.target.value); }} />
    </label>
    {issue && <p role="alert">{issue}</p>}
    {proposal && <div style={{ overflowWrap: 'anywhere' }}>
      <p>{space.title} · {entry.item.title}</p>
      <strong>{{ rename: 'Rename task to', child: 'Add child task', row: 'Add checklist item' }[proposal.kind]}</strong>
      <p style={{ whiteSpace: 'pre-wrap' }}><bdi>{proposal.title}</bdi></p>
      <p>This changes the shared task in every space. The proposal author is unverified.</p>
      <button className="primary" disabled={disabled} onClick={async () => {
        if (await save([proposal])) { setDraft(''); setDone(true); }
      }}>Apply proposal</button>
    </div>}
    {draft && <button disabled={disabled} onClick={() => setDraft('')}>Cancel proposal</button>}
    {done && <p role="status">Proposal applied.</p>}
  </details>;
}
