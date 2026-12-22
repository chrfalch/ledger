import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { rules } from '../preferences/rules';
import { Guidance } from './Guidance';
import { operatorPreferencesRequest, workflowRequest } from './api';
import { Icon } from './icons';
import type { Catalog, Scope as WorkflowScope } from '../procedures/types.js';
import type { SubjectRef } from '../search/reference.js';
import { Workflows } from './Workflows';
import './learning.css';

type Snapshot = { version: number; values: Record<string, string> };
type History = { current: Snapshot; inherited: Snapshot; history: Snapshot[] };
type Preview = {
  ticket: string;
  current: Snapshot;
  proposed: Snapshot;
  changes: { key: string; before: string | null; after: string | null; inherited: string | null }[];
};
type Props = { spaceId: string; repositories: string[]; close: (task?: string, changed?:boolean) => void };
const labels: Record<string, string> = {
  questions: 'Questions',
  answers: 'Answers',
  widget: 'Native widget',
  text: 'Numbered text',
  brief: 'Brief',
  detailed: 'Detailed',
};

function Rule({
  name,
  editing,
  setEditing,
  history,
  preview,
}: {
  name: string;
  editing: string;
  setEditing: (key: string) => void;
  history: History;
  preview: (value: string) => void;
}) {
  const active = history.current.values[name] ?? '';
  const fallback = history.inherited.values[name];
  const [value, setValue] = useState(active);
  function choose(next: string) {
    setValue(next);
    setEditing(next === active ? '' : name);
  }
  const inherited = fallback ? 'Use global · ' + labels[fallback] : 'No preference';
  return (
    <section>
      <label>
        {labels[name]}
        <select
          value={value}
          disabled={!!editing && editing !== name}
          onChange={(e) => choose(e.target.value)}
        >
          <option value="">{inherited}</option>
          {Object.keys(rules[name]).map((id) => (
            <option key={id} value={id}>
              {labels[id]}
            </option>
          ))}
        </select>
      </label>
      {(value || fallback) && <p>{rules[name][value || fallback]}</p>}
      {value !== active && (
        <footer>
          <button className="secondary" onClick={() => choose(active)}>
            Reset
          </button>
          <button className="primary" onClick={() => preview(value)}>
            Preview {name}
          </button>
        </footer>
      )}
    </section>
  );
}

function Preferences({ spaceId, repositories, guidance }: Omit<Props, 'close'> & { guidance: boolean }) {
  const [editing, setEditing] = useState('');
  const [scope, setScope] = useState('');
  const [targets, setTargets] = useState<WorkflowScope[]>([]);
  const [targetError, setTargetError] = useState(false);
  useEffect(() => {
    if (!guidance || !repositories.length) return;
    const controller = new AbortController();
    workflowRequest<Catalog>(spaceId, { action: 'catalog' }, controller.signal)
      .then(({ items }) => {
        const targets = new Map<string, WorkflowScope>();
        for (const {reviewer,retired} of items) {
          if (reviewer && !retired && repositories.includes(reviewer.repo))
            targets.set(JSON.stringify([reviewer.repo,reviewer.role,reviewer.context]), reviewer);
        }
        if (!controller.signal.aborted) setTargets([...targets.values()]);
      })
      .catch(() => {
        if (!controller.signal.aborted) setTargetError(true);
      });
    return () => controller.abort();
  }, [guidance, spaceId, repositories.length]);
  const [repo, role, context] = scope.split(':');
  const label = scope ? scope.split(':').join(' · ') : 'Global';
  const fallback = guidance ? 'Inherited' : 'Global';
  const [history, setHistory] = useState<History>();
  const [preview, setPreview] = useState<Preview>();
  const [restore, setRestore] = useState<number>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(true);
  const request = useRef<AbortController | null>(null);
  const body = useRef<HTMLDivElement>(null);
  async function load(
    command?:
      | { action: 'rollback'; version: number }
      | { action: 'remove'; key: string }
      | { action: 'propose'; key: string; value: string }
      | { action: 'decide'; ticket: string; answer: 'OK' | 'Cancel' },
  ) {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    const { signal } = controller;
    const send = <T,>(params: Parameters<typeof operatorPreferencesRequest>[1]) =>
      operatorPreferencesRequest<T>(
        spaceId,
        {
          ...params,
          ...(repo ? { repo } : {}),
          ...(guidance ? { guidance: true as const } : {}),
          ...(role ? { role, context } : {}),
        },
        signal,
      );
    setEditing('');
    setBusy(true);
    setError('');
    setPreview(undefined);
    try {
      if (command && command.action !== 'decide') {
        const offer = await send<Preview>(command);
        if (signal.aborted) return;
        if (offer.current.version !== history?.current.version)
          throw Error('Preferences changed. Reload before editing.');
        setRestore(command.action === 'rollback' ? command.version : undefined);
        setPreview(offer);
      } else {
        if (command) await send(command);
        if (signal.aborted) return;
        const data = await send<History>({ action: 'history' });
        if (!signal.aborted) setHistory(data);
      }
    } catch (e) {
      if (!signal.aborted) setError(e instanceof Error ? e.message : 'Could not load preferences.');
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  }
  useEffect(() => {
    void load();
    return () => request.current?.abort();
  }, [scope, spaceId]);
  useEffect(() => {
    if (!busy && body.current) {
      body.current.scrollTop = 0;
      body.current.focus({ preventScroll: true });
    }
  }, [busy]);
  return (
    <div className="workflows workflow-body" ref={body} tabIndex={-1}>
      <label>
        Scope
        <select
          value={scope}
          disabled={busy || !!preview || !!editing}
          onChange={(e) => setScope(e.target.value)}
        >
          <option value="">Global</option>
          {repositories.map((id) => (
            <option key={id} value={id}>
              {id}
            </option>
          ))}
          {targets.map(({ repo, role, context }) => (
            <option key={repo + ':' + role + ':' + context} value={repo + ':' + role + ':' + context}>
              {repo} · {role} · {context}
            </option>
          ))}
        </select>
      </label>
      {targetError && <p role="alert">Could not list saved workflows. Reopen Guidance to retry.</p>}
      <p>
        {guidance
          ? 'Agents read these rules when using Ledger. A workflow can override a repository rule with the same name. Guidance grants no permissions.'
          : repo
            ? 'Repository preferences override global choices when an agent consults Ledger for this project.'
            : 'Saving updates Ledger only. Ask your agent to install global changes on your machines separately.'}
      </p>
      {busy ? (
        <p role="status">Loading…</p>
      ) : error ? (
        <>
          <p role="alert">{error}</p>
          <button className="secondary" onClick={() => load()}>
            Reload
          </button>
        </>
      ) : preview ? (
        <section>
          <h3>
            {restore === undefined ? 'Save changes' : 'Restore v' + restore} · {label}?
          </h3>
          <p>Creates v{preview.proposed.version}. Earlier versions stay available.</p>
          {preview.changes.map(({ key, before, after, inherited }) => (
            <div key={key} className="rule-change">
              <b>{guidance ? key : labels[key]}</b>
              <p>Before · {before || (inherited ? fallback + ' · ' + inherited : 'No preference')}</p>
              <div>After · {after || (inherited ? fallback + ' · ' + inherited : 'No preference')}</div>
            </div>
          ))}
          <footer>
            <button
              className="secondary"
              onClick={() => load({ action: 'decide', ticket: preview.ticket, answer: 'Cancel' })}
            >
              Cancel
            </button>
            <button
              className="primary"
              onClick={() => load({ action: 'decide', ticket: preview.ticket, answer: 'OK' })}
            >
              {restore === undefined ? 'Confirm save' : 'Confirm restore'}
            </button>
          </footer>
        </section>
      ) : (
        history && (
          <>
            <h3>Current · v{history.current.version}</h3>
            {guidance ? (
              <Guidance
                values={history.current.values}
                inherited={history.inherited.values}
                onEditing={setEditing}
                preview={(key, value) =>
                  load(value === undefined ? { action: 'remove', key } : { action: 'propose', key, value })
                }
              />
            ) : (
              Object.keys(rules).map((key) => (
                <Rule
                  key={key}
                  name={key}
                  editing={editing}
                  setEditing={setEditing}
                  history={history}
                  preview={(value) =>
                    load(value ? { action: 'propose', key, value } : { action: 'remove', key })
                  }
                />
              ))
            )}
            {!!history.current.version && (
              <details>
                <summary>Version history</summary>
                {[{ version: 0, values: {} as Snapshot['values'] }, ...history.history.slice(0, -1)]
                  .reverse()
                  .map(({ version, values }) => (
                    <section key={version}>
                      <h3>v{version}</h3>
                      {!Object.keys(values).length && <p>No saved preferences in this scope</p>}
                      {Object.entries(values).map(([key, id]) => (
                        <p key={key}>
                          {guidance ? key : labels[key]} · {guidance ? id : rules[key][id]}
                        </p>
                      ))}
                      {Object.keys({ ...values, ...history.current.values }).every(
                        (key) => values[key] === history.current.values[key],
                      ) ? (
                        <p>Matches current preferences</p>
                      ) : (
                        <footer>
                          <button
                            className="secondary"
                            disabled={!!editing}
                            onClick={() => load({ action: 'rollback', version })}
                          >
                            Restore v{version}
                          </button>
                        </footer>
                      )}
                    </section>
                  ))}
              </details>
            )}
          </>
        )
      )}
    </div>
  );
}

export function Learning({ spaceId, repositories, close, source, subject, workflow, workflows = !!source }: Props & { workflows?: boolean; subject?: SubjectRef; workflow?: string; source?: { id:string; title:string } }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const changed = useRef(false);
  const destination = useRef<string>(undefined);
  const [view, setView] = useState('Preferences');
  const mayClose = () => !dialog.current?.querySelector('[data-workflow-dirty=true]') || window.confirm('Discard workflow edits?');
  const title = workflows ? 'Workflows' : 'Preferences & guidance';
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  return createPortal(
    <dialog ref={dialog} className={workflows ? "learning workflow-library" : "learning"} aria-label={title} onCancel={event => { event.stopPropagation(); if (!mayClose()) event.preventDefault(); }} onClose={event => { event.stopPropagation(); close(destination.current, changed.current); }}>
      <header>
        <h2>{title}</h2>
        <button aria-label={workflows ? 'Close workflows' : 'Close preferences'} onClick={() => mayClose() && dialog.current?.close()}>
          <Icon name="close" />
        </button>
      </header>
      {!workflows && <div className="kinds" role="group" aria-label="Preference views">
        {['Preferences', 'Guidance'].map((name) => (
          <button key={name} aria-pressed={view === name} onClick={() => setView(name)}>
            {name}
          </button>
        ))}
      </div>}
      {workflows ? (
        <Workflows key={spaceId} spaceId={spaceId} repositories={repositories} source={source} subject={subject} workflow={workflow} changed={() => { changed.current = true; }} close={task => { destination.current = task; dialog.current?.close(); }} />
      ) : (
        <Preferences
          guidance={view === 'Guidance'}
          key={spaceId + ':' + view}
          spaceId={spaceId}
          repositories={repositories}
        />
      )}
    </dialog>,
    document.body,
  );
}
