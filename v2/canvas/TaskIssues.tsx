import { useEffect, useRef, useState } from 'react';
import type { SpaceView } from '../core/planning.js';
import type { IssueLink } from '../follow/issues.js';
import { parseReference } from '../follow/reference.js';
import { editGithub, loadIssues, Rejected, uuid, type GithubEdit } from './api';
import { Icon } from './icons';
import { IssueReference, issueState } from './IssueReference';

function reference(text: string) {
  const input = text.trim();
  const url = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/issues\/([1-9]\d*)$/.exec(input);
  if (!url && input.startsWith('https://')) return;
  try {
    const { repo, number } = parseReference(url ? url[1] + '#' + url[2] : input);
    return repo + '#' + number;
  } catch {
    return;
  }
}
const label = (link: IssueLink) => link.repo + '#' + link.number;
const describe = (cause: unknown) => (cause instanceof Error ? cause.message : 'Request failed');

type Props = {
  view: SpaceView;
  task: string;
  disabled: boolean;
  addRequest: number;
  refresh: () => Promise<void>;
};

export function TaskIssues({ view, task, disabled, addRequest, refresh }: Props) {
  const space = view.space.id;
  const [links, setLinks] = useState<IssueLink[]>([]);
  const [draft, setDraft] = useState<{ text: string; command?: GithubEdit; pending?: boolean }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  const consumed = useRef(0);
  const signature = JSON.stringify(view.issueNodes?.filter((issue) => issue.taskIds.includes(task)) ?? []);
  const needed = signature !== '[]' || !!addRequest || !!attempt || !!links.length;
  useEffect(() => {
    if (!needed) return;
    setLoaded(false);
    const controller = new AbortController();
    loadIssues(space, task, controller.signal).then(
      (next) => {
        if (controller.signal.aborted) return;
        setLoaded(true);
        setLinks(next);
        setLoadError(undefined);
      },
      (cause) => {
        if (!controller.signal.aborted) setLoadError(describe(cause));
      },
    );
    return () => controller.abort();
  }, [space, task, attempt, signature, needed]);

  useEffect(() => {
    if (!addRequest || addRequest === consumed.current) return;
    consumed.current = addRequest;
    setDraft((previous) => previous ?? { text: '' });
  }, [addRequest]);

  function close() {
    setDraft(undefined);
    setError(undefined);
    requestAnimationFrame(() => document.getElementById('add-relationship')?.focus({ preventScroll: true }));
  }

  async function submit(command: GithubEdit) {
    if (busy || disabled) return;
    setBusy(true);
    setError(undefined);
    const text = draft?.text || command.ref;
    setDraft({ text, command });
    try {
      const result = await editGithub(space, task, command);
      if (result.status === 'pending') {
        setDraft({ text, command, pending: true });
        return;
      }
      close();
      setAttempt((n) => n + 1);
      try {
        await refresh();
      } catch {
        /* The space reports refresh failures. */
      }
    } catch (cause) {
      setError(describe(cause));
      if (cause instanceof Rejected) {
        setAttempt((n) => n + 1);
        if (command.action === 'link-issue') setDraft({ text });
        else setDraft(undefined);
      }
    } finally {
      setBusy(false);
    }
  }

  const active = links.filter((link) => !link.removed);
  const ref = draft && reference(draft.text);
  const existing = links.find((link) => label(link) === ref);
  const adding = !draft?.command || draft.command.action === 'link-issue';
  if (!active.length && !draft && !error && !loadError) return null;
  return (
    <fieldset
      id="task-issues"
      className="task-pulls"
      aria-label="Issues"
      disabled={disabled || busy}
      data-unsaved-pr={!!draft?.text}
    >
      <div className="pull-line">
        <h3>Issues{active.length ? ' · ' + active.length : ''}</h3>
        <button
          type="button"
          className="pull-add"
          aria-label="Add issue"
          disabled={!!draft}
          onClick={() => {
            setError(undefined);
            setDraft({ text: '' });
          }}
        >
          <Icon name="add" />
          Add
        </button>
      </div>
      {loadError && (
        <div className="pull-line" role="alert">
          Could not load issues. {loadError}
          <button type="button" onClick={() => setAttempt((n) => n + 1)}>
            Retry
          </button>
        </div>
      )}
      {active.map((link) => {
        const ref = label(link);
        const scope = { ref, revision: link.revision };
        return (
          <div key={ref} className="pull-row">
            <div className="pull-main">
              <IssueReference issue={link} />
              <strong className="pull-title">{link.title || 'Title unavailable'}</strong>
              <small>{issueState(link)} · Tracking only</small>
              {!!link.labels?.length && <small>Labels · {link.labels.join(', ')}</small>}
              {!!link.assignees?.length && <small>Assigned to {link.assignees.join(', ')}</small>}
              <small>
                {link.observedAt == null
                  ? 'Not checked'
                  : (link.fresh ? 'Checked ' : 'Stale · ') + new Date(link.observedAt).toLocaleString()}
              </small>
            </div>
            <button
              type="button"
              aria-label={'Refresh issue ' + ref}
              disabled={!!draft}
              onClick={() => void submit({ ...scope, action: 'refresh-issue', operation: uuid() })}
            >
              <Icon name="refresh" />
            </button>
            <button
              type="button"
              aria-label={'Remove issue ' + ref}
              disabled={!!draft}
              onClick={() =>
                setDraft({ text: ref, command: { ...scope, action: 'unlink-issue', operation: uuid() } })
              }
            >
              <Icon name="close" />
            </button>
          </div>
        );
      })}
      {draft && (
        <form
          className="pull-edit"
          onKeyDown={(event) => {
            if (event.key !== 'Escape' || event.nativeEvent.isComposing) return;
            event.preventDefault();
            event.stopPropagation();
            if (!busy) close();
          }}
          onSubmit={(event) => {
            event.preventDefault();
            if (draft.command) void submit(draft.command);
            else if (ref)
              void submit({ action: 'link-issue', ref, revision: existing?.revision ?? 0, operation: uuid() });
          }}
        >
          {adding ? (
            <>
              <input
                autoFocus
                aria-label="GitHub issue"
                placeholder="https://github.com/owner/repo/issues/123"
                value={draft.text}
                onChange={(event) => {
                  setError(undefined);
                  setDraft({ text: event.target.value });
                }}
              />
              <small>Tracking only. Closing an issue never completes this task.</small>
              {draft.text.trim() && !ref && <p role="alert">Enter a GitHub issue URL or owner/repo#number.</p>}
              {existing && !existing.removed && !draft.command && <p role="alert">Issue already linked.</p>}
            </>
          ) : draft.command?.action === 'unlink-issue' ? (
            <p>Stop tracking {draft.text} for this task in every space?</p>
          ) : (
            <p>Refresh {draft.text}</p>
          )}
          {draft.pending && <small role="status">Waiting for GitHub evidence. Retry to finish.</small>}
          <div className="pull-buttons">
            <button type="button" autoFocus={!adding} className="secondary" onClick={close}>
              Cancel
            </button>
            <button
              type="submit"
              className={adding ? 'primary' : 'secondary'}
              disabled={!draft.command && (!loaded || !ref || !!loadError || (!!existing && !existing.removed))}
            >
              {draft.pending || (error && draft.command)
                ? 'Retry'
                : adding
                  ? 'Link issue'
                  : draft.command?.action === 'unlink-issue'
                    ? 'Confirm removal'
                    : 'Refresh'}
            </button>
          </div>
        </form>
      )}
      {error && <p role="alert">{error}</p>}
    </fieldset>
  );
}
