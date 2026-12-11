import { useEffect, useState, type FormEvent } from 'react';
import type { BoardTask } from '../../tools/ledger/board.ts';
import { machineNames } from './activity.ts';
import type { Machine } from './machines.ts';
import { copyText, fetchPick, goCommand, machineChoices, parkRequest, pickPath, runControls, showsRun, unparkRequest, type PickResult, type RunExpected } from './runcontrol.ts';
import { postWrite, type WriteRequest } from './treewrite.ts';
import type { Status } from './writestate.ts';
import { useWrites, WriteNotice } from './writestate.tsx';

export interface RunControl {
  /** Ledger's key of the repo of the task shown. */
  repo: string;
  /** Whether the controls are held: a write runs, or the board does not show the task's last park or unpark yet. */
  held: boolean;
  status: Status<'run'>;
  /** Runs one park or unpark, unless one runs already; false when it did not go through. */
  send: (request: WriteRequest, expected: RunExpected) => Promise<boolean>;
  dismiss: () => void;
}

/** The park and unpark of the panel of the task `slug` on a board with `tasks`, held and shown as the tree edits are. */
export function useRunControl(repo: string, tasks: readonly BoardTask[], slug: string | undefined): RunControl {
  const writes = useWrites<BoardTask, 'run', RunExpected>(tasks, slug, showsRun);
  return {
    repo,
    held: writes.held('run'),
    status: writes.status('run'),
    send: (request, expected) => writes.run('run', () => postWrite(request), expected),
    dismiss: writes.dismiss,
  };
}

const asSentence = (text: string) => (/[.!?]$/.test(text) ? text : `${text}.`);

interface StartProps {
  repo: string;
  task: BoardTask;
  machines: readonly Machine[] | undefined;
  onClose: () => void;
}

/** Asks Ledger where to start `task`, lets the operator pick a machine, and copies the `/ledger:go` that starts it there. */
function StartBox({ repo, task, machines = [], onClose }: StartProps) {
  const [answer, setAnswer] = useState<PickResult>();
  const [picked, setPicked] = useState<string>();
  const [copied, setCopied] = useState<boolean>();
  useEffect(() => {
    let shown = true;
    void fetchPick(pickPath(repo, task.slug)).then((result) => {
      if (shown) setAnswer(result);
    });
    return () => {
      shown = false;
    };
  }, [repo, task.slug]);

  if (answer === undefined) {
    return (
      <p className="write-busy" role="status">
        Asking Ledger for a machine…
      </p>
    );
  }
  if (!answer.ok) return <WriteNotice status={{ failure: answer }} onDismiss={onClose} />;

  const nameOf = machineNames(machines);
  const label = (host: string) => (nameOf(host) === host ? host : `${nameOf(host)} (${host})`);
  const choices = machineChoices(answer, task.machine, machines.map((m) => m.host));
  const chosen = choices.some((c) => c.host === picked) ? picked : choices[0]?.host;
  const command = goCommand(repo, task.slug, chosen);
  const copy = async () => setCopied(await copyText(command));

  return (
    <div className="run-start">
      <p className="small">
        {answer.host ? (
          <>
            Ledger picks <strong>{label(answer.host)}</strong>.{answer.reason && <span className="muted"> {asSentence(answer.reason)}</span>}
          </>
        ) : (
          <>Ledger picks no machine{answer.reason ? `: ${asSentence(answer.reason)}` : '.'}</>
        )}
      </p>
      <div className="tree-edit">
        {choices.length > 0 ? (
          <select
            aria-label="Machine to start the task on"
            value={chosen}
            onChange={(e) => {
              setPicked(e.target.value);
              setCopied(undefined);
            }}
          >
            {choices.map(({ host, note }) => (
              <option key={host} value={host}>
                {label(host)}
                {note ? ` · ${note}` : ''}
              </option>
            ))}
          </select>
        ) : (
          <span className="muted small">No machine is known, so Ledger picks one when the command runs.</span>
        )}
      </div>
      <div className="tree-edit">
        <input className="run-command" readOnly aria-label="Command that starts the task" value={command} onFocus={(e) => e.currentTarget.select()} />
        <button className="tree-edit-button" onClick={copy}>
          {copied ? 'Copied' : 'Copy'}
        </button>
        <button className="tree-edit-button quiet" onClick={onClose}>
          Close
        </button>
      </div>
      {copied === false && <p className="write-busy">The browser did not copy it. Select the command and copy it.</p>}
      <p className="muted small">Nothing starts until you paste this command into a T3 thread.</p>
    </div>
  );
}

/** The park form: `ledger task park` needs a reason, so Park stays disabled without one. */
function ParkForm({ run, task, onDone }: { run: RunControl; task: BoardTask; onDone: () => void }) {
  const [reason, setReason] = useState('');
  const request = parkRequest(run.repo, task.slug, reason);
  const park = async (event: FormEvent) => {
    event.preventDefault();
    if (request && (await run.send(request, 'parked'))) onDone();
  };
  return (
    <form className="tree-edit new-child" onSubmit={park}>
      <input aria-label="Why the task is parked" placeholder="Reason" value={reason} disabled={run.held} onChange={(e) => setReason(e.target.value)} autoFocus />
      <div className="tree-edit-actions">
        <button type="submit" className="tree-edit-button" disabled={run.held || !request}>
          Park
        </button>
        <button type="button" className="tree-edit-button quiet" disabled={run.held} onClick={onDone}>
          Cancel
        </button>
      </div>
    </form>
  );
}

interface RunControlsProps {
  run: RunControl;
  task: BoardTask;
  machines: readonly Machine[] | undefined;
}

/** Start, Park and Resume for `task`, as `runControls` gives them; the page starts nothing itself, Start copies a command. */
export function RunControls({ run, task, machines }: RunControlsProps) {
  const [open, setOpen] = useState<'start' | 'park'>();
  // After a resume, Start is how a session picks the task up, so it stays offered once the task is active.
  const [resumed, setResumed] = useState(false);
  const controls = runControls(task);
  const start = controls.start || (resumed && controls.park);
  const resume = async () => {
    if (!(await run.send(unparkRequest(run.repo, task.slug), 'unparked'))) return;
    setResumed(true);
    setOpen('start');
  };

  return (
    <>
      {(start || controls.park || controls.resume) && (
        <div className="tree-edit">
          {start && (
            <button className="tree-edit-button" aria-expanded={open === 'start'} title="Pick a machine, then copy the command that starts the task in a T3 thread" onClick={() => setOpen(open === 'start' ? undefined : 'start')}>
              Start…
            </button>
          )}
          {controls.resume && (
            <button className="tree-edit-button quiet" disabled={run.held} title="Unpark the task; Start then gives the command for a session" onClick={resume}>
              Resume
            </button>
          )}
          {controls.park && (
            <button className="tree-edit-button quiet" aria-expanded={open === 'park'} disabled={run.held} title="Set the task aside, with a reason" onClick={() => setOpen(open === 'park' ? undefined : 'park')}>
              Park…
            </button>
          )}
        </div>
      )}
      {open === 'start' && start && <StartBox repo={run.repo} task={task} machines={machines} onClose={() => setOpen(undefined)} />}
      {open === 'park' && controls.park && <ParkForm run={run} task={task} onDone={() => setOpen(undefined)} />}
      <WriteNotice status={run.status} onDismiss={run.dismiss} />
    </>
  );
}
