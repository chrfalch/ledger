import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { rules } from '../preferences/rules';
import { operatorPreferencesRequest } from './api';
import { Icon } from './icons';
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
type Props = { spaceId: string; repositories: string[]; close: () => void };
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

function Preferences({ spaceId, repositories }: Omit<Props, 'close'>) {
  const [editing, setEditing] = useState('');
  const [repo, setRepo] = useState('');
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
      operatorPreferencesRequest<T>(spaceId, repo ? { repo, ...params } : params, signal);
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
  }, [repo, spaceId]);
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
          value={repo}
          disabled={busy || !!preview || !!editing}
          onChange={(e) => setRepo(e.target.value)}
        >
          <option value="">Global</option>
          {repositories.map((id) => (
            <option key={id} value={id}>
              {id}
            </option>
          ))}
        </select>
      </label>
      <p>
        {repo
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
            {restore === undefined ? 'Save changes' : 'Restore v' + restore} · {repo || 'Global'}?
          </h3>
          <p>Creates v{preview.proposed.version}. Earlier versions stay available.</p>
          {preview.changes.map(({ key, before, after, inherited }) => (
            <div key={key} className="rule-change">
              <b>{labels[key]}</b>
              <p>Before · {before || (inherited ? 'Global · ' + inherited : 'No preference')}</p>
              <div>After · {after || (inherited ? 'Use global · ' + inherited : 'No preference')}</div>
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
            {Object.keys(rules).map((key) => (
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
            ))}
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
                          {labels[key]} · {rules[key][id]}
                        </p>
                      ))}
                      {Object.keys(rules).every(key => values[key] === history.current.values[key])
                        ? <p>Matches current preferences</p>
                        : <footer>
                        <button
                          className="secondary"
                          disabled={!!editing}
                          onClick={() => load({ action: 'rollback', version })}
                        >
                          Restore v{version}
                        </button>
                      </footer>}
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

export function Learning({ spaceId, repositories, close }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [workflows, setWorkflows] = useState(false);
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  return createPortal(
    <dialog ref={dialog} className="learning" aria-label="Preferences & workflows" onClose={close}>
      <header>
        <h2>Preferences &amp; workflows</h2>
        <button aria-label="Close learning" onClick={() => dialog.current?.close()}>
          <Icon name="close" />
        </button>
      </header>
      <div className="kinds" role="group" aria-label="Learning views">
        <button aria-pressed={!workflows} onClick={() => setWorkflows(false)}>
          Preferences
        </button>
        <button aria-pressed={workflows} onClick={() => setWorkflows(true)}>
          Workflows
        </button>
      </div>
      {workflows ? (
        <Workflows key={spaceId} spaceId={spaceId} repositories={repositories} />
      ) : (
        <Preferences key={spaceId} spaceId={spaceId} repositories={repositories} />
      )}
    </dialog>,
    document.body,
  );
}
