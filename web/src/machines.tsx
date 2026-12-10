import { useEffect, useId, useState } from 'react';
import { commonCommit, lowDisk, machineDetails, recordAge, type Machine, type MachineDetail } from './machines.ts';

/** Ages are shown to the minute, so a tick twice a minute keeps them right without re-rendering every second. */
const TICK_MS = 30_000;

function useNow() {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), TICK_MS);
    return () => clearInterval(timer);
  }, []);
  return now;
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

/** Every machine of the cluster with its host record; the same list in every repo. */
export function MachinesView({ machines }: { machines: readonly Machine[] | undefined }) {
  const now = useNow();
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  if (!machines) return <p className="muted empty canvas-note">Waiting for ledger serve…</p>;

  const toggle = (host: string) =>
    setOpen((shown) => {
      const next = new Set(shown);
      if (!next.delete(host)) next.add(host);
      return next;
    });
  const common = commonCommit(machines);
  return (
    <div className="machines">
      {machines.length === 0 ? (
        <p className="muted small">No machine records yet.</p>
      ) : (
        <>
          <p className="machines-bar muted small">
            {plural(machines.length, 'machine')}
            {common.commit && (
              <>
                {' · ledger '}
                <code>{common.commit}</code> on {common.count} of {machines.length}
              </>
            )}
          </p>
          <ul className="machine-list">
            {machines.map((machine) => (
              <MachineRow
                key={machine.host}
                machine={machine}
                now={now}
                open={open.has(machine.host)}
                onToggle={() => toggle(machine.host)}
                differs={common.differs.has(machine.host)}
                leadingCommit={common.commit}
              />
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

interface RowProps {
  machine: Machine;
  now: number;
  open: boolean;
  onToggle: () => void;
  /** Whether the machine runs another ledger commit than the leading one, or, with none leading, than some other machine. */
  differs: boolean;
  leadingCommit: string | undefined;
}

function MachineRow({ machine, now, open, onToggle, differs, leadingCommit }: RowProps) {
  const detailsId = useId();
  const { host, shortName, kind, ledgerCommit, freeGb, diskWarnGb, writtenAt } = machine;
  const age = recordAge(writtenAt, now);
  return (
    <li className="machine">
      <button className="machine-row" aria-expanded={open} aria-controls={detailsId} onClick={onToggle}>
        <span className="machine-disclosure" aria-hidden="true">
          {open ? '▾' : '▸'}
        </span>
        <span className="machine-host">
          {host}
          {shortName && <span className="muted"> · {shortName}</span>}
        </span>
        <span className="machine-kind muted">{kind}</span>
        <span className="machine-commit">
          {ledgerCommit ? <code>{ledgerCommit}</code> : <span className="muted">—</span>}
          {differs && (
            <span className="pill tone-info" title={leadingCommit ? `Most machines run ${leadingCommit}` : 'The machines run different commits, and none runs on most'}>
              differs
            </span>
          )}
        </span>
        <span className="machine-age muted">{age.ago}</span>
        <span className="machine-marks">
          <span className={`pill ${age.stale ? 'tone-warn' : 'tone-good'}`} title={age.note}>
            {age.stale ? 'stale' : 'fresh'}
          </span>
          {lowDisk(machine) && (
            <span className="pill tone-bad" title={`${freeGb} GB free, below the ${diskWarnGb} GB warning level`}>
              low disk
            </span>
          )}
        </span>
      </button>
      <dl id={detailsId} className="facts machine-details" hidden={!open}>
        {open && machineDetails(machine, now).map((detail) => <Detail key={detail.label} detail={detail} />)}
      </dl>
    </li>
  );
}

function Detail({ detail: { label, lines, format } }: { detail: MachineDetail }) {
  return (
    <>
      <dt>{label}</dt>
      <dd>
        {lines.map((line) => (
          <div key={line}>
            {format === 'code' ? (
              <code>{line}</code>
            ) : format === 'link' ? (
              <a href={line} target="_blank" rel="noopener noreferrer">
                {line}
              </a>
            ) : (
              line
            )}
          </div>
        ))}
      </dd>
    </>
  );
}
