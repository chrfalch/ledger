import { useEffect, useRef, useState } from 'react';
import { workflowRequest, type WorkflowScope } from './api';
import { steps, maxSteps } from '../procedures/steps.js';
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

function StepEditor({
  plan,
  preview,
  cancel,
}: {
  plan: Plan;
  preview: (next: string[]) => void;
  cancel: () => void;
}) {
  const [draft, setDraft] = useState(plan.steps);
  return (
    <section>
      <h3>
        Steps in order · {draft.length}/{maxSteps}
      </h3>
      <ol>
        {draft.map((step, index) => (
          <li key={step}>
            <div className="step-row">
              <span>{labels[step]}</span>
              <button
                className="secondary"
                disabled={!index}
                aria-label={'Move step ' + (index + 1) + ' up'}
                onClick={() => {
                  const next = draft.slice();
                  next.splice(index, 1);
                  next.splice(index - 1, 0, step);
                  setDraft(next);
                }}
              >
                ↑
              </button>
              <button
                className="secondary"
                aria-label={'Remove step ' + (index + 1)}
                onClick={() => setDraft(draft.filter((id) => id !== step))}
              >
                ×
              </button>
            </div>
          </li>
        ))}
      </ol>
      <label>
        Step to add
        <select
          value=""
          disabled={draft.length >= maxSteps}
          onChange={(e) => setDraft([...draft, e.target.value])}
        >
          <option value="" disabled>
            Choose a step…
          </option>
          {Object.entries(labels)
            .filter(([id]) => !draft.includes(id))
            .map(([id, text]) => (
              <option key={id} value={id}>
                {text}
              </option>
            ))}
        </select>
      </label>
      <footer>
        <button className="secondary" onClick={cancel}>
          Cancel
        </button>
        <button
          className="primary"
          disabled={!draft.length || draft.join() === plan.steps.join()}
          onClick={() => preview(draft)}
        >
          Preview
        </button>
      </footer>
    </section>
  );
}

export function Workflows({ spaceId, repositories }: { spaceId: string; repositories: string[] }) {
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState(false);
  const body = useRef<HTMLDivElement>(null);
  const request = useRef<AbortController | null>(null);
  const [items, setItems] = useState<(WorkflowScope & Plan)[]>([]);
  const [scope, setScope] = useState<WorkflowScope>();
  const [details, setDetails] = useState<History>();
  const [preview, setPreview] = useState<Preview>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function load(target?: WorkflowScope, change?: number | string[], answer?: 'OK' | 'Cancel') {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    const { signal } = controller;
    setBusy(true);
    setCreating(false);
    setEditing(false);
    setError('');
    setScope(target);
    setPreview(undefined);
    try {
      if (!target) {
        const data = await workflowRequest<{ items: (WorkflowScope & Plan)[] }>(
          spaceId,
          { action: 'list' },
          signal,
        );
        if (!signal.aborted) setItems(data.items);
      } else if (change !== undefined) {
        const data = await workflowRequest<Preview>(
          spaceId,
          typeof change === 'number'
            ? { ...target, action: 'rollback', version: change }
            : { ...target, action: 'propose', steps: change },
          signal,
        );
        if (data.offer.base !== details?.current.version)
          throw Error('This workflow changed. Reload its history.');
        if (!signal.aborted) setPreview(data);
      } else {
        if (answer && preview) {
          await workflowRequest(
            spaceId,
            { ...target, action: 'decide', ticket: preview.ticket, answer },
            signal,
          );
        }
        const data = await workflowRequest<History>(spaceId, { ...target, action: 'history' }, signal);
        if (!signal.aborted) {
          setDetails(data);
          setEditing(!data.current.version);
        }
      }
    } catch (e) {
      if (!signal.aborted) setError(e instanceof Error ? e.message : 'Could not load workflows.');
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  }

  useEffect(() => {
    void load();
    return () => request.current?.abort();
  }, []);
  useEffect(() => {
    if (!busy && body.current) {
      body.current.scrollTop = 0;
      body.current.focus({ preventScroll: true });
    }
  }, [busy, editing, creating]);

  return (
    <div className="workflows workflow-body" ref={body} tabIndex={-1}>
      {scope ? (
        <div>
          {!preview && (
            <button disabled={busy} aria-label="All workflows" onClick={() => load()}>
              ← All workflows
            </button>
          )}
          <h3>{scope.repo}</h3>
          <p>
            {scope.role} · {scope.context}
          </p>
        </div>
      ) : (
        <p>Private to you · Repositories in this space</p>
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
      ) : creating ? (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            const fields = new FormData(event.currentTarget);
            void load({
              repo: String(fields.get('repo')),
              role: String(fields.get('role')),
              context: String(fields.get('context')),
            });
          }}
        >
          <label>
            Repository
            <select name="repo">
              {repositories.map((repo) => (
                <option key={repo}>{repo}</option>
              ))}
            </select>
          </label>
          <label>
            Role
            <input name="role" placeholder="reviewer" required maxLength={64} pattern="[a-zA-Z0-9_\-]+" />
          </label>
          <label>
            Context
            <input name="context" placeholder="sdk-duty" required maxLength={64} pattern="[a-zA-Z0-9_\-]+" />
          </label>
          <p>Use letters, numbers, underscores and hyphens. Existing workflows open for review.</p>
          <footer>
            <button type="button" className="secondary" onClick={() => setCreating(false)}>
              Cancel
            </button>
            <button className="primary">Continue</button>
          </footer>
        </form>
      ) : !scope ? (
        <>
          {repositories.length ? (
            <button className="secondary" onClick={() => setCreating(true)}>
              New workflow
            </button>
          ) : (
            <p>Add a repository to this space to save workflows.</p>
          )}
          {!items.length && !!repositories.length && <p>No saved workflows here yet.</p>}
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
            {preview.offer.plan.restoredFrom === undefined
              ? 'Save workflow?'
              : preview.offer.plan.steps.length
                ? 'Restore v' + preview.offer.plan.restoredFrom + '?'
                : 'Disable suggestions?'}
          </h3>
          <p>
            This creates v{preview.offer.plan.version} for future suggestions. Earlier versions stay
            available.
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
              {preview.offer.plan.restoredFrom === undefined
                ? 'Confirm save'
                : preview.offer.plan.steps.length
                  ? 'Confirm restore'
                  : 'Confirm disable'}
            </button>
          </footer>
        </section>
      ) : details && editing ? (
        <StepEditor
          plan={details.current}
          preview={(next) => load(scope, next)}
          cancel={() => (details.current.version ? setEditing(false) : void load())}
        />
      ) : (
        details && (
          <>
            <button className="secondary" onClick={() => setEditing(true)}>
              Edit steps
            </button>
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
  );
}
