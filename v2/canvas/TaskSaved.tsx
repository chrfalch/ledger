import { useEffect, useState } from 'react';
import type { SavedDraft, SavedSummary, SavedTexts } from '../core/saved.js';
import { Ago } from './Ago';
import { loadSaved } from './api';
import { Icon } from './icons';
import { Markdown, showInvisible } from './Markdown';
import './task-saved.css';

const shownDecisions = 5;

/** The draft that waits and the operator's decisions. Nothing when the task has neither. */
export function TaskSaved({ space, task, saved }: { space: string; task: string; saved?: SavedSummary }) {
  const [loaded, setLoaded] = useState<{ texts: SavedTexts; draft?: string }>();
  const [error, setError] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  const signature = saved && JSON.stringify(saved);
  useEffect(() => {
    if (!saved) return;
    const controller = new AbortController();
    loadSaved(space, task, controller.signal).then(
      next => { if (!controller.signal.aborted) { setLoaded({ texts: next, draft: saved.draft }); setError(undefined); } },
      cause => { if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : 'Request failed'); },
    );
    return () => controller.abort();
  }, [space, task, signature, attempt]);
  if (!saved) return null;
  // The summary on the card is newer than the loaded texts when its date differs.
  // The old draft must then not be approved or copied as the current one.
  const current = !!loaded && !!saved.draft && loaded.draft === saved.draft;
  const draft = current && loaded.texts.draft?.state === 'waiting' ? loaded.texts.draft : undefined;
  const decisions = loaded?.texts.decisions ?? [];
  return <>
    {error ? <p role="alert" className="saved-error">Could not load the {draft ? 'latest decisions' : 'draft and decisions'}. {error}{' '}
      <button type="button" className="secondary" onClick={() => setAttempt(attempt + 1)}>Retry</button></p>
      : (saved.draft ? !current : !loaded) && <p role="status">Loading {saved.draft ? 'the draft' : 'decisions'}…</p>}
    {draft && <Draft key={draft.id} draft={draft} />}
    {decisions.length > 0 && <section className="saved-decisions" aria-label="Decisions">
      <h3>Decisions</h3>
      <Decisions list={decisions.slice(0, shownDecisions)} />
      {decisions.length > shownDecisions && <details>
        <summary>{decisions.length - shownDecisions} older</summary>
        <Decisions list={decisions.slice(shownDecisions)} />
      </details>}
    </section>}
  </>;
}

function Decisions({ list }: { list: SavedTexts['decisions'] }) {
  return <ul>{list.map((decision, index) => <li key={index}>
    <p>{showInvisible(decision.text)}</p>
    <small>Reported by {decision.agent} · <Ago at={decision.at} /></small>
  </li>)}</ul>;
}

function Draft({ draft }: { draft: SavedDraft }) {
  const [status, setStatus] = useState<'copied' | 'manual'>();
  useEffect(() => {
    if (status !== 'copied') return;
    const timer = window.setTimeout(() => setStatus(undefined), 4000);
    return () => window.clearTimeout(timer);
  }, [status]);
  return <section className="saved-draft" aria-label="Draft">
    <div className="saved-heading">
      <div>
        <h3>Draft, not posted</h3>
        <small>{draft.agent} · <Ago at={draft.at} />{draft.head && <> · for commit <code title={draft.head}>{draft.head.slice(0, 8)}</code></>}</small>
      </div>
      <button type="button" aria-label="Copy draft" onClick={async () => {
        try {
          await navigator.clipboard.writeText(draft.text);
          setStatus('copied');
        } catch { setStatus('manual'); }
      }}><Icon name="copy" />{status === 'copied' ? 'Copied' : 'Copy'}</button>
    </div>
    <span role="status" className="sr-only">{status === 'copied' ? 'Draft copied' : ''}</span>
    {status === 'manual' && <label>Clipboard unavailable. Copy the text here.
      <textarea readOnly rows={5} value={draft.text} autoFocus onFocus={event => event.target.select()} /></label>}
    <div className="saved-text"><Markdown text={draft.text} /></div>
  </section>;
}
