import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { Space } from '../core/planning.js';
import { workflowRequest, type WorkflowScope } from './api';
import { steps } from '../procedures/steps.js';
import { Icon } from './icons';
import './workflows.css';

type Plan = { version: number; steps: string[]; restoredFrom?: number };
type History = { current: Plan; history: Plan[] };
type Preview = { ticket: string; offer: { base: number; plan: Plan }; preview: string[]; notice: string };

const labels: Record<string, string> = steps;

function reason(plan: Plan) {
  if (plan.restoredFrom === 0) return 'Suggestions disabled';
  if (plan.restoredFrom) return 'Restored from v' + plan.restoredFrom;
  return plan.version === 1 ? 'First saved version' : 'Updated steps';
}

function Steps({ plan, previous }: { plan: Plan; previous?: Plan }) {
  const removed = previous?.steps.filter((id) => !plan.steps.includes(id));
  return (
    <>
      <ol>
        {plan.steps.map((id, index) => {
          const before = previous?.steps.indexOf(id);
          return (
            <li key={id}>
              {labels[id] ?? id}
              {before === -1 && <strong> · Added</strong>}
              {before !== undefined && before >= 0 && before !== index && (
                <strong> · Was step {before + 1}</strong>
              )}
            </li>
          );
        })}
      </ol>
      {removed?.map((id) => (
        <p key={id}>Removed · {labels[id] ?? id}</p>
      ))}
    </>
  );
}

export function Workflows({ space, close }: { space: Space; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const request = useRef<AbortController | null>(null);
  const [items, setItems] = useState<(WorkflowScope & Plan)[]>([]);
  const [scope, setScope] = useState<WorkflowScope>();
  const [details, setDetails] = useState<History>();
  const [preview, setPreview] = useState<Preview>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function load(target?: WorkflowScope, restore?: number, answer?: 'OK' | 'Cancel') {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    const { signal } = controller;
    setBusy(true);
    setError('');
    setScope(target);
    setPreview(undefined);
    try {
      if (!target) {
        const data = await workflowRequest<{ items: (WorkflowScope & Plan)[] }>(
          space.id,
          { action: 'list' },
          signal,
        );
        if (!signal.aborted) setItems(data.items);
      } else if (restore !== undefined) {
        const data = await workflowRequest<Preview>(
          space.id,
          { ...target, action: 'rollback', version: restore },
          signal,
        );
        if (data.offer.base !== details?.current.version)
          throw Error('This workflow changed. Reload its history.');
        if (!signal.aborted) setPreview(data);
      } else {
        if (answer && preview) {
          await workflowRequest(space.id, { ...target, action: 'decide', ticket: preview.ticket, answer }, signal);
        }
        const data = await workflowRequest<History>(space.id, { ...target, action: 'history' }, signal);
        if (!signal.aborted) setDetails(data);
      }
    } catch (e) {
      if (!signal.aborted) setError(e instanceof Error ? e.message : 'Could not load workflows.');
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  }

  useEffect(() => {
    dialog.current?.showModal();
    void load();
    return () => request.current?.abort();
  }, []);
  useEffect(() => {
    if (!busy && body.current) {
      body.current.scrollTop = 0;
      body.current.focus({ preventScroll: true });
    }
  }, [busy]);

  return createPortal(
    <dialog className="workflows" ref={dialog} aria-label="Workflows" onClose={close}>
      <header>
        {scope && !preview && (
          <button aria-label="All workflows" disabled={busy} onClick={() => load()}>
            ←
          </button>
        )}
        <h2>Workflows</h2>
        <button aria-label="Close workflows" onClick={() => dialog.current?.close()}>
          <Icon name="close" />
        </button>
      </header>
      <div className="workflow-body" ref={body} tabIndex={-1}>
        {scope ? (
          <div>
            <h3>{scope.repo}</h3>
            <p>
              {scope.role} · {scope.context}
            </p>
          </div>
        ) : (
          <p>Private to you · Repositories in {space.title}</p>
        )}
        {busy ? (
          <p role="status">Loading…</p>
        ) : error ? (
          <>
            <p role="alert">{error}</p>
            <button className="secondary" onClick={() => load(scope)}>
              Reload
            </button>
          </>
        ) : !scope ? (
          <>
            {!items.length && <p>No saved workflows here yet. Teach your agent a procedure in conversation.</p>}
            {items.map(({ repo, role, context, version, steps }) => (
              <button
                className="workflow-row"
                key={JSON.stringify([repo, role, context])}
                onClick={() => load({ repo, role, context })}
              >
                <span>
                  <b>{repo}</b>
                  <br />
                  {role} · {context}
                </span>
                <span>
                  {steps.length ? '' : 'Disabled · '}v{version}
                </span>
                <Icon name="unfold" />
              </button>
            ))}
          </>
        ) : preview ? (
          <section>
            <h3>
              {preview.offer.plan.steps.length
                ? 'Restore v' + preview.offer.plan.restoredFrom + '?'
                : 'Disable suggestions?'}
            </h3>
            <p>
              This creates v{preview.offer.plan.version} for future suggestions. Earlier versions stay available.
            </p>
            <ol>
              {preview.preview.map((step) => (
                <li key={step}>{step}</li>
              ))}
            </ol>
            <p>{preview.notice}</p>
            <footer>
              <button className="secondary" onClick={() => load(scope, undefined, 'Cancel')}>
                Cancel
              </button>
              <button className="primary" onClick={() => load(scope, undefined, 'OK')}>
                {preview.offer.plan.steps.length ? 'Confirm restore' : 'Confirm disable'}
              </button>
            </footer>
          </section>
        ) : (
          details && (
            <>
              {details.history
                .slice()
                .reverse()
                .map((plan, i, plans) => (
                  <section key={plan.version}>
                    <h3>
                      {i ? '' : 'Current · '}v{plan.version} · {reason(plan)}
                    </h3>
                    <Steps plan={plan} previous={plans[i + 1]} />
                    {!!plan.steps.length && (
                      <footer>
                        <button
                          className={i ? 'secondary' : 'danger'}
                          onClick={() => load(scope, i ? plan.version : 0)}
                        >
                          {i ? 'Restore v' + plan.version : 'Disable suggestions'}
                        </button>
                      </footer>
                    )}
                  </section>
                ))}
            </>
          )
        )}
      </div>
    </dialog>,
    document.body,
  );
}
